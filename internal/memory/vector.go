package memory

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/sunerien/mnemic/internal/provider"
	"github.com/sunerien/mnemic/internal/retrieval"
)

type IndexStats struct {
	Active    int `json:"active"`
	Indexed   int `json:"indexed"`
	Missing   int `json:"missing"`
	Dimension int `json:"dimension"`
}

const activeVectors = ` FROM current_memory m
 LEFT JOIN memory_vectors v ON v.record_id=m.id AND v.evidence_id=m.evidence_id AND v.space=?
 WHERE m.status='active' `

func (s *Store) IndexStatus(ctx context.Context, c *provider.Client) (IndexStats, error) {
	var info IndexStats
	if !c.HasEmbedding() {
		return info, provider.ErrModel
	}
	space := c.Space()
	err := s.db.QueryRowContext(ctx, `SELECT count(*),count(v.record_id),
 coalesce((SELECT dimension FROM embedding_spaces WHERE space=?),0)`+activeVectors, space, space).Scan(&info.Active, &info.Indexed, &info.Dimension)
	info.Missing = info.Active - info.Indexed
	return info, err
}

func (s *Store) Index(ctx context.Context, c *provider.Client, confirm bool) (IndexStats, error) {
	if !confirm {
		return IndexStats{}, ErrConfirm
	}
	if _, err := s.syncVectors(ctx, c, ""); err != nil {
		return IndexStats{}, err
	}
	info, err := s.IndexStatus(ctx, c)
	if err == nil && info.Missing != 0 {
		return IndexStats{}, ErrConflict
	}
	return info, err
}

// Each page is read and closed before inference. Use a keyset cursor so that
// large projects do not repeatedly scan the already indexed prefix.
func (s *Store) missingPage(ctx context.Context, space, after string, limit int) ([]Memory, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT m.id,m.evidence_id,m.topic,m.body`+activeVectors+
		`AND m.id>? AND v.record_id IS NULL ORDER BY m.id LIMIT ?`, space, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var batch []Memory
	size := 0
	for rows.Next() {
		var m Memory
		if err := rows.Scan(&m.ID, &m.EvidenceID, &m.Key, &m.CurrentValue); err != nil {
			return nil, err
		}
		n := len(content(m))
		if n > 65536 {
			return nil, ErrPoolLimit
		}
		if size+n > 65536 {
			break
		}
		batch = append(batch, m)
		size += n
	}
	return batch, rows.Err()
}

// A committed page is resumable. Concurrent writers may finish the same page,
// but cannot publish vectors for a replaced, deleted or retracted version.
func (s *Store) savePage(ctx context.Context, space string, docs []Memory, vec [][]float64) error {
	return s.transaction(ctx, func(tx *sql.Tx) error {
		dim := len(vec[0])
		if _, err := tx.Exec("INSERT INTO embedding_spaces VALUES(?,?) ON CONFLICT(space) DO NOTHING", space, dim); err != nil {
			return err
		}
		var pinned int
		if err := tx.QueryRow("SELECT dimension FROM embedding_spaces WHERE space=?", space).Scan(&pinned); err != nil {
			return err
		}
		if dim != pinned {
			return provider.ErrModel
		}
		for i, m := range docs {
			var current int
			if err := tx.QueryRow("SELECT count(*) FROM current_memory WHERE id=? AND evidence_id=? AND status='active'", m.ID, m.EvidenceID).Scan(&current); err != nil {
				return err
			}
			if current != 1 {
				return ErrConflict
			}
			if _, err := tx.Exec(`INSERT INTO memory_vectors(space,record_id,evidence_id,dimension,vector)
 VALUES(?,?,?,?,?) ON CONFLICT(space,record_id) DO NOTHING`, space, m.ID, m.EvidenceID, dim, retrieval.Encode(vec[i])); err != nil {
				return err
			}
		}
		return nil
	})
}

// Only the first request includes the query. Its vector never goes to disk.
// Bound work by the initial backlog, even under continuous writes.
func (s *Store) syncVectors(ctx context.Context, c *provider.Client, q string) ([]float64, error) {
	info, err := s.IndexStatus(ctx, c)
	if err != nil || info.Active == 0 {
		return nil, err
	}
	space, after := c.Space(), ""
	var query []float64
	for remaining := info.Missing; remaining > 0 || q != ""; {
		var docs []Memory
		if remaining > 0 {
			docs, err = s.missingPage(ctx, space, after, min(remaining, 32))
			if err != nil {
				return nil, err
			}
		}
		var texts []string
		if q != "" {
			texts = append(texts, q)
		}
		for _, m := range docs {
			texts = append(texts, content(m))
		}
		if len(texts) == 0 {
			break
		}
		vec, err := c.Embed(ctx, texts)
		if err != nil {
			return nil, err
		}
		if info.Dimension != 0 && len(vec[0]) != info.Dimension {
			return nil, provider.ErrModel
		}
		info.Dimension = len(vec[0])
		if q != "" {
			query, vec, q = vec[0], vec[1:], ""
		}
		if len(docs) == 0 {
			break
		}
		if err := s.savePage(ctx, space, docs, vec); err != nil {
			return nil, err
		}
		remaining -= len(docs)
		after = docs[len(docs)-1].ID
	}
	return query, nil
}

// Exact scan, bounded heap. Entity matches are selected independently.
func (s *Store) scanVectors(ctx context.Context, space, cut string, query []float64, cutoff float64) ([]retrieval.VectorHit, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT m.id,m.evidence_id,v.vector`+activeVectors+eligible, space, cut, cut)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var top retrieval.TopVectors
	for rows.Next() {
		var hit retrieval.VectorHit
		var raw sql.RawBytes
		if err := rows.Scan(&hit.ID, &hit.EvidenceID, &raw); err != nil {
			return nil, err
		}
		if raw == nil {
			return nil, ErrConflict
		}
		score, err := retrieval.Cosine(query, raw)
		if err != nil {
			return nil, provider.ErrModel
		}
		if score >= cutoff {
			hit.Score = score
			top.Add(hit, 200)
		}
	}
	return top.Best(), rows.Err()
}

func (s *Store) semantic(ctx context.Context, c *provider.Client, q, cut string, pool map[string]Memory) ([]retrieval.Signal, error) {
	query, err := s.syncVectors(ctx, c, q)
	if err != nil || query == nil {
		return nil, err
	}
	hits, err := s.scanVectors(ctx, c.Space(), cut, query, c.MinCosine())
	if err != nil || len(hits) == 0 {
		return nil, err
	}
	return s.hydrate(ctx, pool, hits, "vector")
}
func (s *Store) hydrate(ctx context.Context, pool map[string]Memory, hits []retrieval.VectorHit, route string) ([]retrieval.Signal, error) {
	ids := make([]string, 0, len(hits))
	var signals []retrieval.Signal
	for _, h := range hits {
		ids = append(ids, h.EvidenceID)
		if h.Score > 0 {
			signals = append(signals, retrieval.Signal{ID: h.ID, Route: route, Score: h.Score})
		}
	}
	encoded, _ := json.Marshal(ids)
	docs, err := s.records(ctx, `WHERE r.status='active' AND r.evidence_id IN (SELECT value FROM json_each(?))`, string(encoded))
	if err != nil {
		return nil, err
	}
	if len(docs) != len(hits) {
		return nil, ErrConflict
	}
	for _, m := range docs {
		if prev, ok := pool[m.ID]; ok && prev.EvidenceID != m.EvidenceID {
			return nil, ErrConflict
		}
		pool[m.ID] = m
	}
	for _, h := range hits {
		if pool[h.ID].EvidenceID != h.EvidenceID {
			return nil, ErrConflict
		}
	}
	return signals, nil
}
