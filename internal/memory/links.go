package memory

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
)

// Relation pins approval to both current versions. A correction changes the
// visible version of a record, but never the evidence the operator linked.
type Relation struct {
	SourceID       string `json:"source_id"`
	SourceEvidence string `json:"source_evidence_id"`
	Kind           string `json:"relation"`
	TargetID       string `json:"target_id"`
	TargetEvidence string `json:"target_evidence_id"`
}

func (r Relation) valid() bool {
	return ValidID(r.SourceID) && ValidID(r.TargetID) && r.SourceID != r.TargetID && ValidID(r.SourceEvidence) && ValidID(r.TargetEvidence) &&
		(r.Kind == "depends_on" || r.Kind == "causes" || r.Kind == "supersedes")
}

type Link struct {
	ID string `json:"id"`
	Relation
	Origin    string    `json:"origin"`
	CreatedAt time.Time `json:"created_at"`
}

// Fixed precision gives interval boundaries the same order in SQLite and Go.
const linkTime = "2006-01-02T15:04:05.000000000Z"

func (s *Store) Link(ctx context.Context, r Relation, confirm bool) (Link, error) {
	if !confirm {
		return Link{}, ErrConfirm
	}
	if !r.valid() {
		return Link{}, ErrInvalid
	}
	var out Link
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		for id, pin := range map[string]string{r.SourceID: r.SourceEvidence, r.TargetID: r.TargetEvidence} {
			actual, err := linkAnchor(tx, s.ID, id, linkWindow{})
			if err != nil {
				return err
			}
			if actual != pin {
				return ErrConflict
			}
		}
		if err := checkOrder(tx, r); err != nil {
			return err
		}
		out = Link{ID: uuid.NewString(), Relation: r, Origin: "USER_EXPLICIT", CreatedAt: time.Now().UTC()}
		if _, err := tx.Exec(`INSERT INTO decision_links
     (id,project_id,kind,source_id,target_id,source_evidence_id,target_evidence_id,origin,created_at)
     VALUES(?,?,?,?,?,?,?,?,?)`, out.ID, s.ID, r.Kind, r.SourceID, r.TargetID, r.SourceEvidence, r.TargetEvidence, out.Origin, out.CreatedAt.Format(linkTime)); err != nil {
			return err
		}
		return audit(tx, "link", "created", out.ID)
	})
	if err != nil {
		return Link{}, err
	}
	return out, nil
}

// Normalize all three relations to "depends on". Include temporarily hidden
// records so restoring one cannot introduce a cycle. Refuse an inconclusive
// search rather than treating a truncated walk as proof of acyclicity.
func checkOrder(tx *sql.Tx, r Relation) error {
	dependent, prior := r.SourceID, r.TargetID
	if r.Kind == "causes" {
		dependent, prior = prior, dependent
	}
	var rejected bool
	err := tx.QueryRow(`WITH RECURSIVE walk(id) AS (
 SELECT ? UNION SELECT e.prerequisite FROM decision_links e JOIN walk w ON e.dependent=w.id
 WHERE e.ended_at IS NULL LIMIT 4097
 )
 SELECT count(*)>4096 OR max(id=?) OR EXISTS(
 SELECT 1 FROM decision_links WHERE source_id=? AND target_id=? AND kind=? AND ended_at IS NULL)
 FROM walk`, prior, dependent, r.SourceID, r.TargetID, r.Kind).Scan(&rejected)
	if err != nil {
		return err
	}
	if rejected {
		return ErrConflict
	}
	return nil
}

func (s *Store) Unlink(ctx context.Context, id string, confirm bool) (time.Time, error) {
	if !confirm {
		return time.Time{}, ErrConfirm
	}
	if !ValidID(id) {
		return time.Time{}, ErrInvalid
	}
	var end time.Time
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		row := tx.QueryRow(visibleLink+` AND l.id=? AND l.ended_at IS NULL`, s.ID, id)
		link, err := scanLink(row)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		for _, key := range []string{link.SourceID, link.TargetID} {
			if _, err := linkAnchor(tx, s.ID, key, linkWindow{}); err != nil {
				return err
			}
		}
		end = time.Now().UTC()
		if !end.After(link.CreatedAt) {
			return ErrConflict
		}
		if err = change(tx, "UPDATE decision_links SET ended_at=? WHERE project_id=? AND id=? AND ended_at IS NULL", end.Format(linkTime), s.ID, id); err != nil {
			return err
		}
		return audit(tx, "unlink", "completed", id)
	})
	if err != nil {
		return time.Time{}, err
	}
	return end, nil
}
