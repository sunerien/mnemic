package memory

import (
	"context"
	"strings"

	"github.com/sunerien/mnemic/internal/retrieval"
	"golang.org/x/text/unicode/norm"
)

// Only active, published tags participate, including in the denominator.
// Exact topic matches are a separate fallback for untagged earlier stores.
func (s *Store) entities(ctx context.Context, q, cut string, pool map[string]Memory) ([]retrieval.Signal, error) {
	normalized := strings.ToLower(norm.NFKC.String(q))
	rows, err := s.db.QueryContext(ctx, `WITH wanted AS MATERIALIZED (
 SELECT DISTINCT e.label FROM evidence_entities e
 JOIN current_memory m ON m.evidence_id=e.evidence_id
 WHERE m.status='active' `+eligible+` AND instr(?,e.label)>0
 ORDER BY length(e.label) DESC,e.label LIMIT 32
 ), signals AS (
 SELECT e.evidence_id,count(*)*1.0/(SELECT count(*) FROM wanted) AS score
 FROM evidence_entities e JOIN wanted w ON w.label=e.label GROUP BY e.evidence_id
 UNION ALL SELECT evidence_id,1.0 FROM current_memory
 WHERE status='active' AND topic<>'' AND instr(?,topic)>0
 )
 SELECT m.id,m.evidence_id,max(s.score) AS strength
 FROM signals s JOIN current_memory m ON m.evidence_id=s.evidence_id
 WHERE m.status='active' `+eligible+` GROUP BY m.id,m.evidence_id ORDER BY strength DESC,m.id LIMIT 200`, cut, cut, normalized, normalized, cut, cut)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var hits []retrieval.VectorHit
	for rows.Next() {
		var h retrieval.VectorHit
		if err = rows.Scan(&h.ID, &h.EvidenceID, &h.Score); err != nil {
			return nil, err
		}
		hits = append(hits, h)
	}
	if err = rows.Err(); err != nil || len(hits) == 0 {
		return nil, err
	}
	return s.hydrate(ctx, pool, hits, "entity")
}
