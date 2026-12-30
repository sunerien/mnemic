package memory

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestProfilePublications(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "db")
	db := open(t, root, "p", true)
	a := keep(t, db, "SQLite", "db")
	id := a.Decisions[0].BeliefID
	if _, err := db.Profile(ctx, 0); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if err := db.SetProfile(ctx, id, true, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	if err := db.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if err := db.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"待解决问题", "milestone", "author"} {
		r := keep(t, db, "data for "+k, k)
		if err := db.SetProfile(ctx, r.Decisions[0].BeliefID, true, true); err != nil {
			t.Fatal(err)
		}
	}
	keep(t, db, "not public", "excluded")
	if report, err := db.Consolidate(ctx, false); err != nil || !report.ProfileChanged || report.ProfileRevision != 0 || report.Members != 4 || report.Committed {
		t.Fatal(report, err)
	}
	if _, err := db.Profile(ctx, 0); !errors.Is(err, ErrNotFound) {
		t.Fatal("preview published", err)
	}
	for i := range 2 {
		report, err := db.Consolidate(ctx, true)
		if err != nil || report.ProfileChanged != (i == 0) || report.ProfileRevision != 1 || !report.Committed {
			t.Fatal(report, err)
		}
	}
	db.Close()
	db = open(t, root, "p", false)
	snap, err := db.Profile(ctx, 0)
	if err != nil || len(snap.Items) != 4 || snap.Unavailable != 0 || snap.Revision != 1 {
		t.Fatal(snap, err)
	}
	for i, k := range []string{"stack", "progress", "issues", "other"} {
		if snap.Items[i].Section != k {
			t.Fatal(snap.Items)
		}
	}
	if snap.Items[0].EvidenceID != a.EvidenceID || snap.Items[0].Value != "SQLite" {
		t.Fatal(snap)
	}
	var stored int
	if err = db.db.QueryRow("SELECT count(*) FROM pragma_table_info('profile_items') WHERE name IN ('value','body','key','topic')").Scan(&stored); err != nil || stored != 0 {
		t.Fatal("copied body", err)
	}
	p := keep(t, db, "postgresql", "db").Decisions[0].PendingID
	if err = db.Review(ctx, p, true, true); err != nil {
		t.Fatal(err)
	}
	if v, err := db.Profile(ctx, 0); err != nil || v.Unavailable != 1 || len(v.Items) != 3 {
		t.Fatal("outdated publication", v, err)
	}
	if v, err := db.Profile(ctx, 1); err != nil || v.Items[0].Value != "SQLite" {
		t.Fatal("must resolve historical version", v, err)
	}
	if r, err := db.Consolidate(ctx, true); err != nil || r.ProfileRevision != 2 {
		t.Fatal(r, err)
	}
	if v, err := db.Profile(ctx, 0); err != nil || v.Items[0].Value != "postgresql" {
		t.Fatal(v, err)
	}
	if _, err = db.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	for rev := range 3 {
		v, err := db.Profile(ctx, rev)
		data, _ := json.Marshal(v)
		if err != nil || v.Unavailable != 1 || strings.Contains(string(data), "SQLite") || strings.Contains(string(data), "postgresql") {
			t.Fatal(v, err)
		}
	}
	if err = db.SetProfile(ctx, id, true, true); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = db.SetDeleted(ctx, id, false, true); err != nil {
		t.Fatal(err)
	}
	if err = db.SetProfile(ctx, id, false, true); err != nil {
		t.Fatal(err)
	}
	if v, err := db.Profile(ctx, 1); err != nil || v.Unavailable != 1 {
		t.Fatal(err, v)
	}
	if p, err := db.Consolidate(ctx, true); err != nil || p.ProfileRevision != 3 {
		t.Fatal(p, err)
	}
	if history, err := db.ProfileHistory(ctx, Filter{Limit: 2, Offset: 1}); err != nil || len(history) != 2 || history[0].Revision != 2 || history[1].Members != 4 {
		t.Fatal(history, err)
	}
	if _, err = db.Profile(ctx, -1); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err = db.Profile(ctx, 7); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}

func TestConsolidationExpiresOnlyGatedCandidatesAndRollsBack(t *testing.T) {
	ctx := t.Context()
	db := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	given := sample("new")
	given.Confidence = .4
	first, err := db.Observe(ctx, given, "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	v := keep(t, db, "published", "db")
	if err = db.SetProfile(ctx, v.Decisions[0].BeliefID, true, true); err != nil {
		t.Fatal(err)
	}
	manual := keep(t, db, "held", "db")
	given.Key = "db"
	other, err := db.Observe(ctx, given, "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now().UTC().Add(-7*24*time.Hour - time.Minute).Format(time.RFC3339Nano)
	for _, q := range []string{"UPDATE proposals SET received=?", "UPDATE evidence SET received=? WHERE id IN (SELECT id FROM pending)"} {
		if _, err = db.db.Exec(q, start); err != nil {
			t.Fatal(err)
		}
	}
	given.Key = "recent"
	recent, err := db.Observe(ctx, given, "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	if p, err := db.Consolidate(ctx, false); err != nil || p.Expired != 2 {
		t.Fatal(p, err)
	}
	if _, err = db.db.Exec("CREATE TRIGGER constraint_failure BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'test'); END"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Consolidate(ctx, true); err == nil {
		t.Fatal("must abort")
	}
	if before, err := db.Pending(ctx, Filter{Limit: 10}); err != nil || len(before) != 4 {
		t.Fatal(err, before)
	}
	if _, err = db.Profile(ctx, 0); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = db.db.Exec("DROP TRIGGER constraint_failure"); err != nil {
		t.Fatal(err)
	}
	if p, err := db.Consolidate(ctx, true); err != nil || p.Expired != 2 || p.ProfileRevision != 1 {
		t.Fatal(p, err)
	}
	for _, r := range []Receipt{first, other} {
		if err := db.Review(ctx, r.EvidenceID, true, true); !errors.Is(err, ErrNotFound) {
			t.Fatal(err)
		}
	}
	for _, r := range []Receipt{recent, manual} {
		if err := db.Review(ctx, r.EvidenceID, true, true); err != nil {
			t.Fatal(err)
		}
	}
	if p, err := db.Consolidate(ctx, true); err != nil || p.Expired != 0 {
		t.Fatal(p, err)
	}
}

func TestConsolidationOnlyPromotesVerifiedMatchingSupport(t *testing.T) {
	ctx := t.Context()
	db := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	candidate := sample("SQLite")
	candidate.Confidence = .5
	p, err := db.Observe(ctx, candidate, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	candidate.Value = "Postgres"
	conflict, err := db.Observe(ctx, candidate, "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	candidate.Value = "SQLite"
	candidate.Confidence = .31
	weak, err := db.Observe(ctx, candidate, "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	old := keep(t, db, "SQLite", "stack")
	id := old.Decisions[0].BeliefID
	if r, err := db.Consolidate(ctx, false); err != nil || r.Corroborated != 1 {
		t.Fatal(r, err)
	}
	if r, err := db.Consolidate(ctx, true); err != nil || r.Corroborated != 1 {
		t.Fatal(r, err)
	}
	if r, err := db.Consolidate(ctx, true); err != nil || r.Corroborated != 0 {
		t.Fatal(r, err)
	}
	if m, err := db.Get(ctx, id); err != nil || m.EvidenceCount != 2 || m.Revision != 1 || m.EvidenceID != old.EvidenceID {
		t.Fatal(m, err)
	}
	if rows, err := db.Timeline(ctx, id, Filter{Limit: 10}); err != nil || rows[0].EvidenceID != p.EvidenceID || rows[0].Action != "strengthen" || rows[0].Source != "PROJECT_FILE" {
		t.Fatal(rows, err)
	}
	for _, r := range []Receipt{weak, conflict} {
		if err := db.Review(ctx, r.EvidenceID, false, true); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Consolidate(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if r, err := db.Consolidate(ctx, true); err != nil || r.ProfileRevision != 2 || r.Members != 0 {
		t.Fatal(r, err)
	}
	if v, err := db.Profile(ctx, 0); err != nil || len(v.Items) != 0 {
		t.Fatal(v, err)
	}
}
