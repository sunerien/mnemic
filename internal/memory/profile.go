package memory

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"

	"github.com/sunerien/mnemic/internal/profile"
)

const maxMembers = 128

func (s *Store) SetProfile(ctx context.Context, id string, include, confirm bool) error {
	if !confirm {
		return ErrConfirm
	}
	if !ValidID(id) {
		return ErrInvalid
	}
	return s.transaction(ctx, func(tx *sql.Tx) error { return setProfile(tx, id, include) })
}

func setProfile(tx *sql.Tx, id string, include bool) error {
	var active, member bool
	if err := tx.QueryRow(`SELECT status='active',EXISTS(SELECT 1 FROM profile_members WHERE record_id=?) FROM current_memory WHERE id=?`, id, id).Scan(&active, &member); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if include && !active {
		return ErrNotFound
	}
	if include == member {
		return nil
	}
	outcome := "excluded"
	if include {
		var count int
		if err := tx.QueryRow("SELECT count(*) FROM profile_members").Scan(&count); err != nil {
			return err
		}
		if count >= maxMembers {
			return ErrPoolLimit
		}
		if err := change(tx, "INSERT INTO profile_members VALUES(?)", id); err != nil {
			return err
		}
		outcome = "included"
	} else if err := change(tx, "DELETE FROM profile_members WHERE record_id=?", id); err != nil {
		return err
	}
	return audit(tx, "profile", outcome, id)
}

type reference struct{ section, id, evidence string }

func selectedProfile(tx *sql.Tx) ([]reference, error) {
	rows, err := tx.Query(`SELECT m.id,m.evidence_id,coalesce(j.attribute,m.topic),o.kind
 FROM profile_members p JOIN current_memory m ON p.record_id=m.id
 JOIN observations o ON m.id=o.record_id AND m.evidence_id=o.evidence_id
 LEFT JOIN evidence_meta j ON j.id=m.evidence_id
 WHERE m.status='active' ORDER BY m.topic,m.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var refs []reference
	for rows.Next() {
		var ref reference
		var attribute, kind string
		if err = rows.Scan(&ref.id, &ref.evidence, &attribute, &kind); err != nil {
			return nil, err
		}
		if len(refs) >= maxMembers {
			return nil, ErrPoolLimit
		}
		ref.section = profile.Section(attribute, kind)
		refs = append(refs, ref)
	}
	const order = "stack progress issues other"
	slices.SortStableFunc(refs, func(a, b reference) int { return strings.Index(order, a.section) - strings.Index(order, b.section) })
	return refs, rows.Err()
}

// The exact ordered list of source references is the dirty check. New evidence
// for the same version does not create a redundant publication.
func compileProfile(tx *sql.Tx, r *Consolidation) error {
	refs, err := selectedProfile(tx)
	if err != nil {
		return err
	}
	r.Members = len(refs)
	if err = tx.QueryRow("SELECT coalesce(max(revision),0) FROM profile_revisions").Scan(&r.ProfileRevision); err != nil {
		return err
	}
	rows, err := tx.Query("SELECT section,record_id,evidence_id FROM profile_items WHERE revision=? ORDER BY position", r.ProfileRevision)
	if err != nil {
		return err
	}
	defer rows.Close()
	var previous []reference
	for rows.Next() {
		var x reference
		if err = rows.Scan(&x.section, &x.id, &x.evidence); err != nil {
			return err
		}
		previous = append(previous, x)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	r.ProfileChanged = !slices.Equal(refs, previous)
	if !r.Committed || !r.ProfileChanged {
		return nil
	}
	r.ProfileRevision++
	if _, err = tx.Exec("INSERT INTO profile_revisions VALUES(?,?)", r.ProfileRevision, now()); err != nil {
		return err
	}
	for i, item := range refs {
		if _, err = tx.Exec("INSERT INTO profile_items VALUES(?,?,?,?,?)", r.ProfileRevision, i, item.section, item.id, item.evidence); err != nil {
			return err
		}
	}
	return audit(tx, "profile", "published", "")
}

func (s *Store) ProfileHistory(ctx context.Context, f Filter) ([]profile.Summary, error) {
	if !f.valid() || f.Deleted || f.Q != "" {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT p.revision,p.compiled_at,(SELECT count(*) FROM profile_items i WHERE i.revision=p.revision)
 FROM profile_revisions p ORDER BY p.revision DESC LIMIT ? OFFSET ?`, f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []profile.Summary{}
	for rows.Next() {
		var h profile.Summary
		if err = rows.Scan(&h.Revision, &h.CompiledAt, &h.Members); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// Revision zero is the live view of the latest publication. Hide superseded
// entries there. An explicit old revision may resolve the original version
// only while its record remains both active and selected.
func (s *Store) Profile(ctx context.Context, rev int) (profile.Snapshot, error) {
	var empty profile.Snapshot
	if rev < 0 {
		return empty, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `WITH published AS (
 SELECT * FROM profile_revisions WHERE ?=0 OR revision=? ORDER BY revision DESC LIMIT 1
 )
 SELECT p.revision,p.compiled_at,i.section,m.id,e.id,m.topic,e.body,coalesce(j.is_json,0)
 FROM published p LEFT JOIN profile_items i ON i.revision=p.revision
 LEFT JOIN profile_members s ON s.record_id=i.record_id
 LEFT JOIN current_memory m ON m.id=s.record_id AND m.status='active' AND (?<>0 OR m.evidence_id=i.evidence_id)
 LEFT JOIN versions v ON v.record_id=m.id AND v.evidence_id=i.evidence_id
 LEFT JOIN evidence e ON e.record_id=m.id AND e.id=v.evidence_id
 LEFT JOIN evidence_meta j ON j.id=e.id
 ORDER BY i.position`, rev, rev, rev)
	if err != nil {
		return empty, err
	}
	defer rows.Close()
	p := profile.Snapshot{ProjectID: s.ID, Items: []profile.Item{}}
	for rows.Next() {
		var section, id, eid, key, value *string
		var typed bool
		if err := rows.Scan(&p.Revision, &p.CompiledAt, &section, &id, &eid, &key, &value, &typed); err != nil {
			return empty, err
		}
		if section == nil {
			continue
		}
		p.Members++
		if p.Members > maxMembers {
			return empty, ErrUnsafe
		}
		if id == nil || eid == nil || key == nil || value == nil {
			p.Unavailable++
			continue
		}
		p.Items = append(p.Items, profile.Item{ID: *id, EvidenceID: *eid, Section: *section, Key: *key, Value: *value, JSON: typed})
	}
	if err := rows.Err(); err != nil {
		return empty, err
	}
	if p.Revision == 0 {
		return empty, ErrNotFound
	}
	return p, nil
}
