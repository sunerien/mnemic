package retrieval

import (
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	EstimatedTokens = "utf8_bytes_div_3_v1"
	TaskPolicy      = "task"
	PrefixPolicy    = "prefix"
)

// ContextItem contains private material. Only Selection can go into a trace.
type ContextItem struct {
	ID, EvidenceID, Key, Value, Kind                    string
	JSON, Pinned, Prerequisite, Replacement, Superseded bool
	Relevance                                           float64
	AgeDays                                             int
}

type Omission struct {
	ID         string `json:"id"`
	EvidenceID string `json:"evidence_id"`
	Reason     string `json:"reason"`
}

type Selection struct {
	Policy          string         `json:"policy"`
	Estimator       string         `json:"estimator"`
	Estimated       bool           `json:"estimated"`
	Considered      int            `json:"considered"`
	BeforeSelection int            `json:"excluded_before_selection,omitempty"`
	Counts          map[string]int `json:"counts"`
	Omissions       []Omission     `json:"omissions"`
}

type ContextBlock struct {
	Report Selection
	IDs    []string
	Text   string
	Tokens int
}

// Input scores may be RRF or weighted scores. Use a shared rank for equal
// scores, so labels and freshness do not depend on SQLite iteration order.
func (m ContextItem) priority(rank int) int {
	p := -2 * rank
	switch m.Kind {
	case "constraint":
		p += 8
	case "decision", "experience":
		p += 6
	case "preference":
		p += 3
	case "progress":
	default:
		p += 2
	}
	if m.AgeDays < 7 {
		p += 4
	} else if m.AgeDays < 30 {
		p += 2
	}
	if m.Pinned {
		p += 5
	}
	if m.Prerequisite {
		p += 5
	}
	if m.Replacement {
		p += 8
	}
	if m.Superseded {
		p -= 8
	}
	return p
}

// Preserve distinct scoped scalars such as two settings with value "on".
// Compare longer prose exactly, never by substring or semantic similarity.
func (m ContextItem) duplicateKey() [2]string {
	if !m.JSON && utf8.RuneCountInString(m.Value) >= 16 {
		return [2]string{"", m.Value}
	}
	return [2]string{m.Key, m.Value}
}

func (m ContextItem) line(index int) string {
	text := m.Value
	if m.Key != "" {
		text = m.Key + " = " + text
	}
	raw, _ := json.Marshal(text)
	return "[" + strconv.Itoa(index) + "] " + string(raw)
}

// SelectContext is local and pure. Both policies account for the full frame,
// including each number, JSON escaping and newline. No item is truncated.
func SelectContext(input []ContextItem, policy string, limit int) (ContextBlock, error) {
	if limit < 0 || limit > 1_000_000 || len(input) > 20 || policy != TaskPolicy && policy != PrefixPolicy {
		return ContextBlock{}, ErrInvalid
	}
	priority := map[string]int{}
	rows := slices.Clone(input)
	for _, m := range rows {
		_, seen := priority[m.ID]
		if m.ID == "" || m.EvidenceID == "" || seen || m.Value == "" || math.IsNaN(m.Relevance) || math.IsInf(m.Relevance, 0) || !utf8.ValidString(m.Value) || !utf8.ValidString(m.Key) {
			return ContextBlock{}, ErrInvalid
		}
		priority[m.ID] = 0
	}
	byScore := func(a, b ContextItem) int {
		if a.Relevance > b.Relevance {
			return -1
		}
		if a.Relevance < b.Relevance {
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	}
	slices.SortFunc(rows, byScore)
	if policy == TaskPolicy {
		rank := 0
		for i, m := range rows {
			if i > 0 && m.Relevance != rows[i-1].Relevance {
				rank = i
			}
			priority[m.ID] = m.priority(rank)
		}
		slices.SortFunc(rows, func(a, b ContextItem) int {
			if d := priority[b.ID] - priority[a.ID]; d != 0 {
				return d
			}
			return byScore(a, b)
		})
	}
	block := ContextBlock{Report: Selection{Policy: policy, Estimator: EstimatedTokens, Estimated: true, Considered: len(rows), Counts: map[string]int{}, Omissions: []Omission{}}, IDs: []string{}}
	skip := func(m ContextItem, reason string) {
		block.Report.Counts[reason]++
		block.Report.Omissions = append(block.Report.Omissions, Omission{m.ID, m.EvidenceID, reason})
	}
	seen := map[[2]string]bool{}
	stopped := false
	for _, m := range rows {
		switch {
		case stopped:
			skip(m, "prefix_stopped")
			continue
		case len(block.IDs) == 5:
			skip(m, "item_limit")
			continue
		case policy == TaskPolicy && seen[m.duplicateKey()]:
			skip(m, "duplicate")
			continue
		}
		line := m.line(len(block.IDs) + 1)
		if len(block.IDs) > 0 {
			line = "\n" + line
		}
		size := len(block.Text) + len(line)
		cost := (size + 2) / 3
		if size > 65536 || cost > limit {
			if size > 65536 {
				skip(m, "byte_limit")
			} else {
				skip(m, "budget")
			}
			stopped = policy == PrefixPolicy
			continue
		}
		block.Text += line
		block.Tokens = cost
		block.IDs = append(block.IDs, m.ID)
		seen[m.duplicateKey()] = true
	}
	return block, nil
}
