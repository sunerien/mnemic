package memory

import (
	"context"
	"database/sql"
	"io"
	"time"

	"github.com/sunerien/mnemic/internal/legacy"
	"github.com/sunerien/mnemic/internal/memory/admission"
)

// ImportReport contains no values or identifiers from other projects.
type ImportReport struct {
	ProjectID string `json:"project_id"`
	SourceID  string `json:"source_project_id"`
	ExportID  string `json:"export_id"`
	Committed bool   `json:"committed"`
	Active    int    `json:"active"`
	Deleted   int    `json:"deleted"`
	Archived  int    `json:"archived"`
	Versions  int    `json:"versions"`
	Late      int    `json:"late_branches"`
	Excluded  int    `json:"excluded_observations"`
}

type Origin struct {
	ProjectID      string   `json:"source_project_id"`
	VersionID      string   `json:"version_id"`
	ConversationID string   `json:"conversation_id"`
	MessageID      string   `json:"message_id"`
	Status         string   `json:"original_status"`
	Count          int      `json:"original_evidence_count"`
	Confidence     *float64 `json:"version_confidence"`
	Salience       *float64 `json:"original_salience"`
}

func migratedCandidate(record legacy.Record, e legacy.Event) (Candidate, error) {
	c := Candidate{Key: record.Attribute, Subject: record.Subject, Entities: e.Entities, JSON: e.JSON, Intent: e.Intent, Valid: e.ValidFrom,
		Input: admission.Input{Kind: e.Kind, Value: e.Value, Importance: .5}}
	if e.Importance != nil {
		c.Importance = *e.Importance
	}
	if !validText(c.Key, 128) || !validText(c.Value, 8192) {
		return c, ErrInvalid
	}
	if secret.MatchString(c.Value) || secret.MatchString(c.Subject) || secret.MatchString(c.Key) {
		return c, ErrSecret
	}
	err := c.prepare()
	return c, err
}

func preflight(p legacy.Projection) (ImportReport, map[string]Candidate, error) {
	stats := ImportReport{SourceID: p.ProjectID, ExportID: p.ExportID, Excluded: p.ExcludedObservations}
	candidates := map[string]Candidate{}
	topics := map[string]bool{}
	members := 0
	for _, b := range p.Records {
		switch b.Status {
		case "active":
			stats.Active++
		case "deleted":
			stats.Deleted++
		default:
			stats.Archived++
		}
		if b.Profile {
			members++
		}
		for i, v := range b.Events {
			c, err := migratedCandidate(b, v)
			if err != nil {
				return stats, nil, err
			}
			if i == 0 {
				if topics[c.Key] {
					return stats, nil, ErrConflict
				}
				topics[c.Key] = true
			}
			candidates[v.ObservationID] = c
			if v.Branch {
				stats.Late++
			} else {
				stats.Versions++
			}
		}
	}
	if members > maxMembers {
		return stats, nil, ErrPoolLimit
	}
	return stats, candidates, nil
}

// Import only accepts a pre-initialized empty local namespace. Approval and
// preview both verify the entire file before opening the write transaction.
// Preview never inserts data (even temporarily) into the destination.
func (s *Store) Import(ctx context.Context, in io.Reader, source string, confirm bool) (ImportReport, error) {
	var empty ImportReport
	p, err := legacy.Decode(in, source)
	if err != nil {
		return empty, err
	}
	stats, candidates, err := preflight(p)
	if err != nil {
		return empty, err
	}
	stats.ProjectID = s.ID
	err = s.transaction(ctx, func(tx *sql.Tx) error {
		var occupied bool
		if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM records) OR EXISTS(SELECT 1 FROM legacy_import)
 OR EXISTS(SELECT 1 FROM gate_results) OR EXISTS(SELECT 1 FROM proposals)
 OR EXISTS(SELECT 1 FROM profile_revisions)
 OR EXISTS(SELECT 1 FROM audit WHERE action<>'backup' OR outcome<>'prepared')
 OR EXISTS(SELECT 1 FROM event_receipts) OR EXISTS(SELECT 1 FROM recall_trace)`).Scan(&occupied); err != nil {
			return err
		}
		if occupied {
			return ErrConflict
		}
		if !confirm {
			return nil
		}
		if _, err := tx.Exec("INSERT INTO legacy_import VALUES(1,?,?,?,?)", p.ExportID, p.ProjectID, p.ExcludedObservations, now()); err != nil {
			return err
		}
		for _, r := range p.Records {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := importRecord(tx, r, candidates); err != nil {
				return err
			}
		}
		return audit(tx, "import", "completed", p.ExportID)
	})
	if err != nil {
		return empty, err
	}
	stats.Committed = confirm
	return stats, nil
}

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }
func bound(t *time.Time) any {
	if t == nil {
		return nil
	}
	return stamp(*t)
}

func importRecord(tx *sql.Tx, r legacy.Record, cs map[string]Candidate) error {
	status := "deleted"
	if r.Status == "active" {
		status = "active"
	}
	rev := 0
	for _, v := range r.Events {
		if !v.Branch {
			rev++
		}
	}
	key := cs[r.Events[0].ObservationID].Key
	if _, err := tx.Exec("INSERT INTO records VALUES(?,?,?,?,?)", r.ID, key, rev, status, stamp(r.Created)); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO legacy_records VALUES(?,?,?,?,?,?,?)", r.ID, r.Status, r.Count, bound(r.Confirmed), r.Confidence, r.Importance, r.Salience); err != nil {
		return err
	}
	if r.Profile {
		if _, err := tx.Exec("INSERT INTO profile_members VALUES(?)", r.ID); err != nil {
			return err
		}
	}
	rev = 0
	var previous *string
	var score *float64
	for i, v := range r.Events {
		c := cs[v.ObservationID]
		if !v.Branch {
			rev++
		}
		if _, err := tx.Exec("INSERT INTO evidence VALUES(?,?,?,?)", v.ObservationID, r.ID, c.Value, stamp(v.Observed)); err != nil {
			return err
		}
		if err := saveMeta(tx, v.ObservationID, c); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO legacy_sources VALUES(?,?,?,nullif(?,''),?,?,?,?,?)", r.ID, v.ObservationID, v.VersionID, v.Previous, v.ConversationID, v.MessageID, bound(v.ValidTo), bound(v.RecordedTo), v.Confidence); err != nil {
			return err
		}
		action, reason := "create", "legacy_version"
		anchor, after := &v.ObservationID, v.Confidence
		if v.Branch {
			action, reason = "weaken", "late_evidence"
			anchor, after = previous, score
		} else {
			if rev > 1 {
				action = "supersede"
			}
			if _, err := tx.Exec("INSERT INTO versions VALUES(?,?,?,?)", r.ID, rev, v.ObservationID, stamp(v.RecordedFrom)); err != nil {
				return err
			}
		}
		event, err := tx.Exec(`INSERT INTO observations(record_id,evidence_id,source,intent,valid_at,recorded_at,kind,importance,action,reason,reviewed)
 VALUES(?,?,?,?,?,?,?,?,?,?,0)`, r.ID, v.ObservationID, v.Source, v.Intent, stamp(v.ValidFrom), stamp(v.RecordedFrom), v.Kind, c.Importance, action, reason)
		if err != nil {
			return err
		}
		seq, err := event.LastInsertId()
		if err != nil {
			return err
		}
		// The archive has aggregate belief state and immutable version snapshots,
		// but no resolution traces. Start subsequent decisions from the aggregate.
		var confirmed any
		if i == len(r.Events)-1 {
			after = r.Confidence
			confirmed = bound(r.Confirmed)
		}
		if _, err = tx.Exec("INSERT INTO decision_trace VALUES(?,?,?,?,?,?,?,?,'legacy-export')", seq, r.ID, v.ObservationID, previous, anchor, score, after, confirmed); err != nil {
			return err
		}
		previous, score = anchor, after
	}
	return reindex(tx, r.ID)
}
