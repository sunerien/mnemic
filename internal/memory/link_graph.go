package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

type RelatedLink struct {
	Link
	Depth          int    `json:"depth"`
	ResolvedSource string `json:"resolved_source_evidence_id"`
	ResolvedTarget string `json:"resolved_target_evidence_id"`
}

type LinkGraph struct {
	Links     []RelatedLink `json:"links"`
	Truncated bool          `json:"truncated"`
}

// Validate the original publications independently of the current endpoints.
// A detached ID, another project or unpublished evidence is never a shortcut.
const visibleLink = `SELECT l.id,l.source_id,l.source_evidence_id,l.kind,l.target_id,l.target_evidence_id,l.origin,l.created_at
 FROM decision_links l
 JOIN project p ON p.singleton=1 AND p.id=l.project_id
 JOIN versions sv ON sv.record_id=l.source_id AND sv.evidence_id=l.source_evidence_id
 JOIN versions tv ON tv.record_id=l.target_id AND tv.evidence_id=l.target_evidence_id
 JOIN evidence se ON se.record_id=l.source_id AND se.id=sv.evidence_id
 JOIN evidence te ON te.record_id=l.target_id AND te.id=tv.evidence_id
 WHERE l.project_id=?`

func scanLink(row interface{ Scan(...any) error }) (Link, error) {
	var l Link
	var raw string
	if err := row.Scan(&l.ID, &l.SourceID, &l.SourceEvidence, &l.Kind, &l.TargetID, &l.TargetEvidence, &l.Origin, &raw); err != nil {
		return Link{}, err
	}
	t, err := time.Parse(linkTime, raw)
	if err != nil || t.IsZero() || !ValidID(l.ID) || !l.Relation.valid() || l.Origin != "USER_EXPLICIT" {
		return Link{}, ErrUnsafe
	}
	l.CreatedAt = t
	return l, nil
}

type linkWindow struct {
	known    time.Time
	validCut string
}

// Historical links are gated by current visibility as well. Compare the UTC
// portion before Z because the older versions table uses RFC3339Nano with
// variable precision. Equal timestamps resolve by publication revision.
func linkAnchor(tx *sql.Tx, project, id string, w linkWindow) (string, error) {
	const current = `SELECT m.evidence_id FROM current_memory m
 JOIN project p ON p.singleton=1 AND p.id=? WHERE m.id=? AND m.status='active'`
	row := func() *sql.Row {
		if w.known.IsZero() {
			return tx.QueryRow(current+eligible, project, id, w.validCut, w.validCut)
		}
		cut := cutoff(w.known)
		return tx.QueryRow(`SELECT v.evidence_id
 FROM versions v JOIN observations o ON o.record_id=v.record_id AND o.evidence_id=v.evidence_id
 JOIN evidence e ON e.record_id=v.record_id AND e.id=v.evidence_id
 WHERE v.record_id=? AND o.intent<>'RETRACT'
 AND EXISTS(`+current+`)
 AND v.revision=(SELECT max(revision) FROM versions WHERE record_id=v.record_id AND rtrim(recorded,'Z')<=?)
 AND coalesce((SELECT outcome FROM audit WHERE target=v.record_id AND action IN ('delete_memory','restore')
 AND outcome IN ('active','deleted') AND rtrim(at,'Z')<=? ORDER BY rowid DESC LIMIT 1),'active')='active'`, id, project, id, cut, cut)
	}()
	var evidence string
	err := row.Scan(&evidence)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if !ValidID(evidence) {
		return "", ErrUnsafe
	}
	return evidence, nil
}

func (s *Store) Links(ctx context.Context, id string, depth, limit int, at time.Time) (LinkGraph, error) {
	if !ValidID(id) || depth < 1 || depth > 3 || limit < 1 || limit > 50 || at.UTC().Year() < 1 || at.UTC().Year() > 9999 {
		return LinkGraph{}, ErrInvalid
	}
	var out LinkGraph
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		var err error
		out, err = walkLinks(tx, s.ID, []string{id}, depth, limit, linkWindow{known: at})
		return err
	})
	if err != nil {
		return LinkGraph{}, err
	}
	return out, nil
}

// Traverse both directions so callers can see both the original constraint
// and later replacements. Only fully visible edges may expand the frontier.
func walkLinks(tx *sql.Tx, project string, roots []string, depth, limit int, w linkWindow) (LinkGraph, error) {
	out := LinkGraph{Links: []RelatedLink{}}
	anchors := map[string]string{}
	resolve := func(id string) (string, error) {
		if known, ok := anchors[id]; ok {
			return known, nil
		}
		val, err := linkAnchor(tx, project, id, w)
		if errors.Is(err, ErrNotFound) {
			err = nil
		}
		anchors[id] = val
		return val, err
	}
	seen := map[string]bool{}
	for _, root := range roots {
		v, err := resolve(root)
		if err != nil {
			return LinkGraph{}, err
		}
		if v == "" {
			return LinkGraph{}, ErrNotFound
		}
		seen[root] = true
	}
	visited := map[string]bool{}
	remaining := 512
	front := roots
	for hop := 1; hop <= depth && len(front) > 0; hop++ {
		edges, err := adjacent(tx, project, front, w.known, remaining+1)
		if err != nil {
			return LinkGraph{}, err
		}
		front = nil
		for _, e := range edges {
			if remaining == 0 {
				out.Truncated = true
				return out, nil
			}
			remaining--
			if visited[e.ID] {
				continue
			}
			visited[e.ID] = true
			a, err := resolve(e.SourceID)
			if err != nil {
				return LinkGraph{}, err
			}
			b, err := resolve(e.TargetID)
			if err != nil {
				return LinkGraph{}, err
			}
			if a == "" || b == "" {
				continue
			}
			if len(out.Links) == limit {
				out.Truncated = true
				return out, nil
			}
			out.Links = append(out.Links, RelatedLink{e, hop, a, b})
			for _, id := range []string{e.SourceID, e.TargetID} {
				if !seen[id] {
					front = append(front, id)
					seen[id] = true
				}
			}
		}
	}
	return out, nil
}

func adjacent(tx *sql.Tx, project string, ids []string, at time.Time, maxRows int) ([]Link, error) {
	data, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	query := visibleLink + ` AND (l.source_id IN (SELECT value FROM json_each(?2)) OR l.target_id IN (SELECT value FROM json_each(?2)))`
	args := []any{project, string(data)}
	if at.IsZero() {
		query += " AND l.ended_at IS NULL"
	} else {
		query += " AND l.created_at<=?3 AND (l.ended_at IS NULL OR l.ended_at>?3)"
		args = append(args, at.UTC().Format(linkTime))
	}
	rows, err := tx.Query(query+" ORDER BY l.source_id,l.target_id,l.kind,l.id LIMIT ?", append(args, maxRows)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var edges []Link
	for rows.Next() {
		l, err := scanLink(rows)
		if err != nil {
			return nil, err
		}
		edges = append(edges, l)
	}
	return edges, rows.Err()
}
