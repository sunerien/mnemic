package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"maps"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/sunerien/mnemic/internal/retrieval"
)

// Stored instants are UTC RFC3339Nano. Remove the final Z before comparing so
// an exact second sorts before the same second plus one nanosecond. SQLite's
// built-in datetime functions would round submillisecond boundaries.
func cutoff(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return strings.TrimSuffix(t.UTC().Format(time.RFC3339Nano), "Z")
}

const eligible = ` AND (?='' OR EXISTS (SELECT 1 FROM observations clock
 WHERE clock.evidence_id=m.evidence_id AND clock.record_id=m.id AND rtrim(clock.valid_at,'Z')<=?)) `

type RetrievalSettings struct {
	ConstraintDays int                  `json:"constraint_days,omitempty"`
	PolicyRevision *int64               `json:"policy_revision,omitempty"`
	BelowFloor     int                  `json:"below_floor,omitempty"`
	Weights        map[string]float64   `json:"weights,omitempty"`
	Vector         bool                 `json:"vector"`
	Rerank         bool                 `json:"rerank"`
	Replay         bool                 `json:"replay"`
	Authority      bool                 `json:"authority"`
	Reinforce      bool                 `json:"reinforce"`
	Decay          bool                 `json:"decay"`
	MinSalience    float64              `json:"min_salience,omitempty"`
	HalfLives      *retrieval.HalfLives `json:"half_lives,omitempty"`
	Budget         *int                 `json:"budget,omitempty"`
	EligibleAt     *time.Time           `json:"eligible_at,omitempty"`
	ValidAt        *time.Time           `json:"valid_at,omitempty"`
	KnownAt        *time.Time           `json:"known_at,omitempty"`
}

type Hit struct {
	retrieval.Match
	Anchor     string `json:"anchor_evidence_id"`
	EvidenceID string `json:"evidence_id"`
}

type Trace struct {
	Selection  *retrieval.Selection `json:"selection,omitempty"`
	ID         string               `json:"id"`
	At         string               `json:"at"`
	Settings   RetrievalSettings    `json:"settings"`
	Candidates int                  `json:"candidates"`
	Abstained  bool                 `json:"abstained"`
	Hits       []Hit                `json:"hits"`
	Tokens     *int                 `json:"token_count,omitempty"`
}

func point(v time.Time) *time.Time {
	if v.IsZero() {
		return nil
	}
	return &v
}

func writeTrace(tx *sql.Tx, o SearchOptions, count int, anchors map[string]string, r *SearchResult) error {
	s := RetrievalSettings{
		Weights: o.Weights, Vector: o.Models.HasEmbedding() && (o.Weights == nil || o.Weights["vector"] > 0),
		Rerank: o.Models.HasRanking(), Replay: o.Replay, Authority: !o.Window.WithoutAuthority, Reinforce: o.Reinforce,
		Decay: o.Decay, MinSalience: o.MinSalience, Budget: o.Budget, EligibleAt: point(o.EligibleAt),
		ValidAt: point(o.Window.ValidAt), KnownAt: point(o.Window.KnownAt),
	}
	if o.Decay {
		v := o.policy.Effective.Lives()
		s.HalfLives = &v
		s.ConstraintDays = o.policy.Effective.Constraint
		s.PolicyRevision = &o.policy.Revision
		s.BelowFloor = o.belowFloor
	}
	t := Trace{Selection: r.Selection, ID: uuid.NewString(), At: now(), Settings: s, Candidates: count, Abstained: r.Abstained, Hits: []Hit{}, Tokens: r.Tokens}
	for i, m := range r.Memories {
		t.Hits = append(t.Hits, Hit{Match: r.Ranking[i], Anchor: anchors[m.ID], EvidenceID: m.EvidenceID})
	}
	data, err := json.Marshal(t)
	if err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT INTO recall_trace(id,at,snapshot) VALUES(?,?,?)", t.ID, t.At, string(data)); err != nil {
		return err
	}
	r.TraceID = t.ID
	return nil
}

func (s *Store) Traces(ctx context.Context, f Filter) ([]Trace, error) {
	if !f.valid() || f.Deleted || f.Q != "" {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id,at,CASE WHEN length(CAST(snapshot AS BLOB))<=65536 THEN snapshot ELSE '' END FROM recall_trace ORDER BY seq DESC LIMIT ? OFFSET ?`, f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	traces := []Trace{}
	for rows.Next() {
		var id, at, raw string
		var t Trace
		if err = rows.Scan(&id, &at, &raw); err != nil {
			return nil, err
		}
		if !ValidID(id) || len(raw) > 64<<10 || json.Unmarshal([]byte(raw), &t) != nil || t.At != at || t.ID != id || !t.validSelection() || len(t.Hits) > 5 || t.Abstained != (len(t.Hits) == 0) {
			return nil, ErrUnsafe
		}
		traces = append(traces, t)
	}
	return traces, rows.Err()
}

// Keep arbitrary metadata out of responses even if a stored explanation was
// damaged. Older traces have no estimated context selection.
func (t Trace) validSelection() bool {
	s := t.Selection
	if s == nil {
		return true
	}
	if s.Policy != retrieval.PrefixPolicy && s.Policy != retrieval.TaskPolicy || !s.Estimated || s.Estimator != retrieval.EstimatedTokens ||
		t.Settings.Budget == nil || t.Tokens == nil || *t.Tokens < 0 || *t.Tokens > *t.Settings.Budget ||
		s.Considered > 20 || s.Considered != len(t.Hits)+len(s.Omissions) || s.BeforeSelection < 0 || s.BeforeSelection != t.Candidates-s.Considered {
		return false
	}
	counts := map[string]int{}
	seen := map[string]bool{}
	for _, h := range t.Hits {
		if !ValidID(h.ID) || !ValidID(h.EvidenceID) || seen[h.ID] {
			return false
		}
		seen[h.ID] = true
	}
	for _, o := range s.Omissions {
		if !ValidID(o.ID) || !ValidID(o.EvidenceID) || seen[o.ID] {
			return false
		}
		switch o.Reason {
		case "budget", "byte_limit", "duplicate", "item_limit", "prefix_stopped":
		default:
			return false
		}
		seen[o.ID] = true
		counts[o.Reason]++
	}
	return maps.Equal(counts, s.Counts)
}
