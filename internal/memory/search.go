package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"time"

	"github.com/sunerien/mnemic/internal/provider"
	"github.com/sunerien/mnemic/internal/retrieval"
)

type SearchOptions struct {
	ContextPolicy                             string
	policy                                    RetentionState
	belowFloor                                int
	Trace, CurrentTime, Links                 bool
	EligibleAt                                time.Time
	MinSalience                               float64
	HalfLives                                 retrieval.HalfLives
	Window                                    Window
	Hybrid, Decay, Replay, Reinforce, Confirm bool
	Weights                                   map[string]float64
	Models                                    *provider.Client
	Budget                                    *int
}

type SearchResult struct {
	Selection *retrieval.Selection `json:"selection,omitempty"`
	Related   *LinkGraph           `json:"related,omitempty"`
	TraceID   string               `json:"trace_id,omitempty"`
	Result
	Ranking []retrieval.Match `json:"ranking,omitempty"`
	Context string            `json:"context,omitempty"`
	Tokens  *int              `json:"token_count,omitempty"`
}

var ErrPoolLimit = errors.New("local model batch exceeds project limit")

// Validate checks transport-independent constraints before any model call.
func (o SearchOptions) Validate() error {
	if o.ContextPolicy != "" && (o.ContextPolicy != retrieval.PrefixPolicy && o.ContextPolicy != retrieval.TaskPolicy || !o.Hybrid || o.Budget == nil || o.Reinforce || o.Models != nil) {
		return ErrInvalid
	}
	if o.Links && (!o.Hybrid || o.Replay) {
		return ErrInvalid
	}
	if !o.Replay && o.Window != (Window{}) {
		return ErrInvalid
	}
	if !o.EligibleAt.IsZero() && (o.CurrentTime || o.EligibleAt.UTC().Year() < 1 || o.EligibleAt.UTC().Year() > 9999) {
		return ErrInvalid
	}
	if !o.Hybrid && (o.Trace || o.CurrentTime || !o.EligibleAt.IsZero() || o.Decay || o.Replay || o.Reinforce || o.Budget != nil || o.Models != nil || o.Weights != nil) {
		return ErrInvalid
	}
	if !(o.MinSalience >= 0 && o.MinSalience <= 1) || o.MinSalience > 0 && !o.Decay || o.HalfLives != (retrieval.HalfLives{}) && (!o.Decay || !o.HalfLives.Valid()) {
		return ErrInvalid
	}
	if (o.Trace || o.Reinforce) && !o.Confirm {
		return ErrConfirm
	}
	if o.Reinforce && (o.Decay || o.Replay) || o.Budget != nil && (o.ContextPolicy == "" && !o.Models.HasTokenizer() || *o.Budget < 0 || *o.Budget > 1_000_000) {
		return ErrInvalid
	}
	if _, err := retrieval.Fuse(nil, o.Weights); err != nil {
		return ErrInvalid
	}
	// Time filters candidates independently of ranking.
	if _, ok := o.Weights["time"]; ok || o.Weights["vector"] > 0 && !o.Models.HasEmbedding() {
		return ErrInvalid
	}
	return nil
}

func (s *Store) Search(ctx context.Context, q string, o SearchOptions) (SearchResult, error) {
	return s.search(ctx, q, o, nil, time.Now().UTC())
}

func (s *Store) search(ctx context.Context, q string, o SearchOptions, poolSize *int, at time.Time) (SearchResult, error) {
	var empty SearchResult
	if err := o.Validate(); err != nil {
		return empty, err
	}
	if !o.Hybrid {
		r, err := s.Recall(ctx, q)
		return SearchResult{Result: r}, err
	}
	if o.Models != nil && secret.MatchString(q) {
		return empty, ErrSecret
	}
	o.Weights = maps.Clone(o.Weights)
	if o.Budget != nil {
		n := *o.Budget
		o.Budget = &n
	}
	if o.CurrentTime {
		o.EligibleAt = at
	}
	if o.Decay {
		state, err := s.Retention(ctx)
		if err != nil {
			return empty, err
		}
		if o.HalfLives.Valid() {
			state.Effective.Decision = o.HalfLives.Decision
			state.Effective.Preference = o.HalfLives.Preference
			state.Effective.Progress = o.HalfLives.Progress
			if !state.Effective.Valid() {
				return empty, ErrInvalid
			}
		}
		o.policy = state
	}
	cut := cutoff(o.EligibleAt)
	var lexical Result
	var err error
	if o.Weights == nil || o.Weights["keyword"] > 0 {
		lexical, err = s.keyword(ctx, q, 128, cut)
	} else if !validText(q, 1000) {
		return empty, ErrInvalid
	}
	if err != nil {
		return empty, err
	}
	signals := []retrieval.Signal{}
	pool := map[string]Memory{}
	for i, m := range lexical.Memories {
		pool[m.ID] = m
		signals = append(signals, retrieval.Signal{ID: m.ID, Route: "keyword", Score: 1 / float64(i+1)})
	}
	if o.Models.HasEmbedding() && (o.Weights == nil || o.Weights["vector"] > 0) {
		vector, err := s.semantic(ctx, o.Models, q, cut, pool)
		if err != nil {
			return empty, err
		}
		signals = append(signals, vector...)
	}
	if o.Weights == nil || o.Weights["entity"] > 0 {
		es, err := s.entities(ctx, q, cut, pool)
		if err != nil {
			return empty, err
		}
		signals = append(signals, es...)
	}
	ranked, err := retrieval.Fuse(signals, o.Weights)
	if err != nil {
		return empty, err
	}
	candidates := len(ranked)
	if poolSize != nil {
		*poolSize = candidates
	}
	if o.Decay {
		ranked, err = s.projectSalience(ctx, ranked, pool, o, at)
		o.belowFloor = candidates - len(ranked)
		if err != nil {
			return empty, err
		}
	}
	ranked = ranked[:min(20, len(ranked))]
	anchors := make(map[string]string, len(ranked))
	for _, r := range ranked {
		anchors[r.ID] = pool[r.ID].EvidenceID
	}
	if o.Replay {
		projected := ranked[:0]
		for _, m := range ranked {
			r, err := s.ReplayActive(ctx, m.ID, o.Window)
			if err != nil {
				return empty, err
			}
			if r.Selected == nil {
				continue
			}
			entry := pool[m.ID]
			entry.CurrentValue = r.Selected.Value
			entry.JSON = r.Selected.JSON
			entry.EvidenceID = r.Selected.EvidenceID
			entry.Revision = 0
			entry.EvidenceCount = 0
			entry.Replayed = true
			pool[m.ID] = entry
			projected = append(projected, m)
		}
		ranked = projected
	}
	texts := func() []string {
		var out []string
		for _, r := range ranked {
			out = append(out, content(pool[r.ID]))
		}
		return out
	}
	if len(ranked) > 0 && o.Models.HasRanking() {
		input := texts()
		total := 0
		for _, s := range input {
			total += len(s)
			if len(s) > 16384 || total > 65536 {
				return empty, ErrPoolLimit
			}
		}
		scores, err := o.Models.Rank(ctx, q, input)
		if err != nil {
			return empty, err
		}
		for i, v := range scores {
			ranked[i].Rerank = &v
			ranked[i].Score = v
		}
		retrieval.Sort(ranked)
	}
	if o.ContextPolicy == "" {
		ranked = ranked[:min(5, len(ranked))]
	}
	result := SearchResult{Result: Result{Memories: []Memory{}}}
	if o.ContextPolicy == "" && o.Budget != nil && len(ranked) > 0 {
		n, text, count, err := retrieval.Pack(texts(), *o.Budget, func(block string) (int, error) { return o.Models.Count(ctx, block) })
		if err != nil {
			return empty, err
		}
		ranked = ranked[:n]
		result.Context = text
		result.Tokens = &count
	}
	result.Abstained = len(ranked) == 0
	if result.Abstained && !o.Trace && o.ContextPolicy == "" {
		return result, nil
	}
	err = s.transaction(ctx, func(tx *sql.Tx) error {
		if o.ContextPolicy != "" {
			selected, err := s.selectContext(tx, o, ranked, anchors, pool, at, candidates, &result)
			if err != nil {
				return err
			}
			ranked = selected
			result.Abstained = len(ranked) == 0
		}
		result.Ranking = ranked
		for _, r := range ranked {
			m := pool[r.ID]
			var n int
			if err := tx.QueryRow("SELECT count(*) FROM current_memory WHERE id=? AND evidence_id=? AND status='active'", m.ID, anchors[m.ID]).Scan(&n); err != nil {
				return err
			}
			if n != 1 {
				return ErrConflict
			}
			if o.Reinforce {
				if _, err := tx.Exec(`INSERT INTO reinforcement VALUES(?,0.05)
 ON CONFLICT(evidence_id) DO UPDATE SET boost=min(1,boost+0.05)`, m.EvidenceID); err != nil {
					return err
				}
				if err := audit(tx, "reinforce", "boosted", m.EvidenceID); err != nil {
					return err
				}
			}
			result.Memories = append(result.Memories, m)
		}
		if o.Links && len(ranked) > 0 {
			ids := make([]string, len(ranked))
			for i, m := range ranked {
				ids[i] = m.ID
			}
			graph, err := walkLinks(tx, s.ID, ids, 1, 20, linkWindow{validCut: cut})
			if err != nil {
				return err
			}
			result.Related = &graph
		}
		if o.Trace {
			return writeTrace(tx, o, candidates, anchors, &result)
		}
		return nil
	})
	if err != nil {
		return empty, err
	}
	return result, nil
}

func content(m Memory) string {
	if m.Key == "" {
		return m.CurrentValue
	}
	return m.Key + " = " + m.CurrentValue
}

// Confirmation age is independent of the current version's valid/recorded
// interval. Only new supporting evidence resets the original creation clock.
func (s *Store) projectSalience(ctx context.Context, ranked []retrieval.Match, pool map[string]Memory, o SearchOptions, now time.Time) ([]retrieval.Match, error) {
	if len(ranked) == 0 {
		return ranked, nil
	}
	ids := make([]string, len(ranked))
	for i, m := range ranked {
		ids[i] = pool[m.ID].EvidenceID
	}
	encoded, _ := json.Marshal(ids)
	// Fetch all candidates from one SQLite snapshot, including the most recent
	// confirmation for each record. A concurrent replacement invalidates the page.
	rows, err := s.db.QueryContext(ctx, `SELECT r.id,r.evidence_id,o.kind,coalesce(t.confirmed_at,r.created_at),min(1,coalesce(l.salience,o.importance)+coalesce(b.boost,0)),
 EXISTS(SELECT 1 FROM profile_members p WHERE p.record_id=r.id)
 FROM current_memory r JOIN observations o ON o.record_id=r.id AND o.evidence_id=r.evidence_id
 JOIN decision_trace t ON t.seq=(SELECT max(seq) FROM decision_trace WHERE record_id=r.id)
 LEFT JOIN reinforcement b ON b.evidence_id=r.evidence_id
 LEFT JOIN legacy_sources source ON source.evidence_id=r.evidence_id
 LEFT JOIN legacy_records l ON l.record_id=source.record_id
 WHERE r.evidence_id IN (SELECT value FROM json_each(?)) AND t.anchor=r.evidence_id AND r.status='active'`, string(encoded))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type adjustment struct {
		detail retrieval.Projection
		value  float64
	}
	projections := make(map[string]adjustment, len(ranked))
	for rows.Next() {
		var id, evidence, kind, at string
		var strength float64
		var pinned bool
		if err := rows.Scan(&id, &evidence, &kind, &at, &strength, &pinned); err != nil {
			return nil, err
		}
		if pool[id].EvidenceID != evidence {
			return nil, ErrConflict
		}
		t, err := time.Parse(time.RFC3339Nano, at)
		if err != nil {
			return nil, ErrUnsafe
		}
		days := now.Sub(t).Hours() / 24
		detail, v := o.policy.Effective.Project(kind, strength, days, pinned)
		projections[id] = adjustment{detail, v}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(projections) != len(ranked) {
		return nil, ErrConflict
	}
	out := ranked[:0]
	for _, m := range ranked {
		a := projections[m.ID]
		v := a.value
		if v < o.MinSalience {
			continue
		}
		a.detail.Before = m.Score
		m.Retention = &a.detail
		m.Projected = &v
		m.Score = retrieval.Adjust(m.Score, v, .5)
		out = append(out, m)
	}
	retrieval.Sort(out)
	return out, nil
}
