// Package retrieval owns deterministic ranking and context packing.
package retrieval

import (
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
)

type Signal struct {
	ID, Route string
	Score     float64
}

type Component struct {
	Route        string  `json:"route"`
	Rank         int     `json:"rank"`
	Score        float64 `json:"score"`
	Contribution float64 `json:"contribution"`
}

type Match struct {
	ID         string      `json:"id"`
	Score      float64     `json:"score"`
	Components []Component `json:"components"`
	Projected  *float64    `json:"salience,omitempty"`
	Rerank     *float64    `json:"rerank,omitempty"`
}

var routes = []string{"entity", "keyword", "time", "vector"}
var ErrInvalid = errors.New("invalid retrieval parameters")

func Sort(rows []Match) {
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.Score == b.Score {
			return a.ID < b.ID
		}
		return a.Score > b.Score
	})
}

// Fuse uses reciprocal rank when weights are nil. A document contributes
// at most once per route, using its best score and a deterministic tie break.
func Fuse(items []Signal, weights map[string]float64) ([]Match, error) {
	if weights != nil {
		sum := 0.0
		for k, v := range weights {
			switch k {
			case "entity", "keyword", "time", "vector":
			default:
				return nil, ErrInvalid
			}
			if !(v >= 0 && v <= 1) {
				return nil, ErrInvalid
			}
			sum += v
		}
		if math.Abs(sum-1) > 1e-9 {
			return nil, ErrInvalid
		}
	}
	matches := map[string]*Match{}
	for _, route := range routes {
		if weights != nil && weights[route] == 0 {
			continue
		}
		best := map[string]float64{}
		for _, s := range items {
			if s.ID == "" || s.Route != route || math.IsInf(s.Score, 0) || math.IsNaN(s.Score) {
				continue
			}
			if v, ok := best[s.ID]; !ok || s.Score > v {
				best[s.ID] = s.Score
			}
		}
		var ranked []Match
		for id, v := range best {
			ranked = append(ranked, Match{ID: id, Score: v})
		}
		Sort(ranked)
		for i, m := range ranked[:min(len(ranked), 200)] {
			v := 1 / float64(61+i)
			if weights != nil {
				v = m.Score * weights[route]
			}
			if matches[m.ID] == nil {
				matches[m.ID] = &Match{ID: m.ID}
			}
			a := matches[m.ID]
			a.Score += v
			a.Components = append(a.Components, Component{route, i + 1, m.Score, v})
		}
	}
	out := make([]Match, 0, len(matches))
	for _, m := range matches {
		out = append(out, *m)
	}
	Sort(out)
	return out, nil
}

type HalfLives struct{ Decision, Preference, Progress int }

func (p HalfLives) Valid() bool {
	return p.Decision > p.Preference && p.Preference > p.Progress && p.Progress > 0
}
func (p HalfLives) Project(kind string, baseline, days float64) float64 {
	var half int
	switch kind {
	case "decision", "experience":
		half = p.Decision
	case "preference":
		half = p.Preference
	case "progress":
		half = p.Progress
	default:
		return baseline
	}
	return baseline * math.Exp2(-max(0, days)/float64(half))
}

func Decay(kind string, baseline, days float64) float64 {
	return HalfLives{90, 30, 7}.Project(kind, baseline, days)
}

func Adjust(base, salience, weight float64) float64 {
	return base - math.Abs(base)*weight*(1-salience)
}

// Pack counts the entire rendered prefix each time because token boundaries
// can change between fragments. An oversized entry ends the prefix.
func Pack(items []string, limit int, count func(string) (int, error)) (int, string, int, error) {
	if len(items) > 800 || limit < 0 || limit > 1_000_000 || count == nil {
		return 0, "", 0, ErrInvalid
	}
	total := 0
	for _, s := range items {
		total += len(s)
		if len(s) == 0 || len(s) > 16384 || total > 65536 {
			return 0, "", 0, ErrInvalid
		}
	}
	text := "（无相关记忆）"
	used, err := count(text)
	if err != nil {
		return 0, "", 0, err
	}
	if used < 0 || used > limit {
		return 0, "", 0, ErrInvalid
	}
	lines := []string{}
	for i, s := range items {
		lines = append(lines, fmt.Sprintf("[%d] %s", i+1, s))
		next := strings.Join(lines, "\n")
		n, err := count(next)
		if err != nil {
			return 0, "", 0, err
		}
		if n < 0 {
			return 0, "", 0, ErrInvalid
		}
		if n > limit {
			return i, text, used, nil
		}
		used, text = n, next
	}
	return len(lines), text, used, nil
}
