package memory

import (
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/sunerien/mnemic/internal/retrieval"
)

// Select from the already ranked pool. Read publication, pin and link metadata
// under the same snapshot as the final citation check. No service calls here.
func (s *Store) selectContext(tx *sql.Tx, o SearchOptions, ranked []retrieval.Match, anchors map[string]string, pool map[string]Memory, at time.Time, candidates int, result *SearchResult) ([]retrieval.Match, error) {
	input := make([]retrieval.ContextItem, len(ranked))
	byID := make(map[string]int, len(ranked))
	for i, r := range ranked {
		m := pool[r.ID]
		if !ValidID(m.ID) || !ValidID(m.EvidenceID) || !ValidID(anchors[r.ID]) {
			return nil, ErrUnsafe
		}
		item := retrieval.ContextItem{ID: m.ID, EvidenceID: m.EvidenceID, Key: m.Key, Value: m.CurrentValue, JSON: m.JSON, Relevance: r.Score}
		var recorded string
		err := tx.QueryRow(`SELECT o.kind,o.recorded_at,EXISTS(SELECT 1 FROM profile_members p WHERE p.record_id=m.id)
 FROM current_memory m JOIN observations o ON o.record_id=m.id
 JOIN evidence e ON e.record_id=m.id AND e.id=o.evidence_id
 WHERE m.id=? AND m.evidence_id=? AND m.status='active' AND o.evidence_id=? AND o.intent<>'RETRACT'`, m.ID, anchors[r.ID], m.EvidenceID).Scan(&item.Kind, &recorded, &item.Pinned)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrConflict
		}
		if err != nil {
			return nil, err
		}
		since, err := time.Parse(time.RFC3339Nano, recorded)
		if err != nil {
			return nil, ErrUnsafe
		}
		if o.Replay {
			item.Pinned = false
		}
		item.AgeDays = max(0, int(at.Sub(since)/(24*time.Hour)))
		input[i] = item
		byID[m.ID] = i
	}
	if o.ContextPolicy == retrieval.TaskPolicy && !o.Replay && len(input) > 1 {
		if err := contextLinks(tx, s.ID, input, byID); err != nil {
			return nil, err
		}
	}
	block, err := retrieval.SelectContext(input, o.ContextPolicy, *o.Budget)
	if err != nil {
		return nil, err
	}
	selected := make([]retrieval.Match, 0, len(block.IDs))
	for _, id := range block.IDs {
		selected = append(selected, ranked[byID[id]])
	}
	block.Report.BeforeSelection = candidates - len(input)
	result.Selection = &block.Report
	result.Context = block.Text
	result.Tokens = &block.Tokens
	return selected, nil
}

// Only explicit relationships between two candidates can affect their order.
// Never infer a connection from a shared label or carry a vote across an edit.
func contextLinks(tx *sql.Tx, project string, items []retrieval.ContextItem, byID map[string]int) error {
	ids := make([]string, len(items))
	for i, m := range items {
		ids[i] = m.ID
	}
	data, _ := json.Marshal(ids)
	rows, err := tx.Query(visibleLink+` AND l.ended_at IS NULL
 AND l.source_id IN (SELECT value FROM json_each(?2))
 AND l.target_id IN (SELECT value FROM json_each(?2))`, project, string(data))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		link, err := scanLink(rows)
		if err != nil {
			return err
		}
		a, b := &items[byID[link.SourceID]], &items[byID[link.TargetID]]
		if a.EvidenceID != link.SourceEvidence || b.EvidenceID != link.TargetEvidence {
			continue
		}
		switch link.Kind {
		case "depends_on":
			b.Prerequisite = true
		case "causes":
			a.Prerequisite = true
		case "supersedes":
			a.Replacement = true
			b.Superseded = true
		}
	}
	return rows.Err()
}
