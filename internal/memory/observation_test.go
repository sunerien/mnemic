package memory

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
)

func sample(text string) Candidate {
	return Candidate{Input: admission.Input{Value: text, Kind: "decision", Importance: .8, Confidence: .9, Anchored: true}, Key: "stack", Intent: "UPDATE", Valid: time.Date(2024, 3, 2, 0, 0, 0, 0, time.UTC)}
}

func TestObservationPolicy(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "private"), "test", true)
	ctx := t.Context()
	write := func(c Candidate, source, action string) Receipt {
		t.Helper()
		r, err := s.Observe(ctx, c, source, true)
		if err != nil || len(r.Decisions) != 1 || r.Decisions[0].Route != action {
			t.Fatal(r, err)
		}
		return r
	}
	first := write(sample("SQLite"), "PROJECT_FILE", "create")
	id := first.Decisions[0].BeliefID
	a := sample("MariaDB")
	a.Valid = a.Valid.Add(-24 * time.Hour)
	write(a, "PROJECT_FILE", "weaken")
	write(sample("PostgreSQL"), "AGENT_INFERENCE", "weaken")
	asof, err := s.Replay(ctx, id, Window{ValidAt: a.Valid})
	if err != nil || asof.Selected == nil || asof.Selected.Value != "MariaDB" {
		t.Fatal(asof, err)
	}
	live, err := s.Replay(ctx, id, Window{})
	if err != nil || len(live.Steps) != 3 || live.Selected.EvidenceID != first.EvidenceID || live.Steps[1].Reason != "late_evidence" || live.Steps[2].Reason != "authority" {
		t.Fatal(live, err)
	}
	alt, err := s.Replay(ctx, id, Window{WithoutAuthority: true})
	if err != nil || alt.Selected.Value != "PostgreSQL" {
		t.Fatal(alt, err)
	}
	row, err := s.Get(ctx, id)
	if err != nil || row.CurrentValue != "SQLite" || row.Revision != 1 || row.EvidenceCount != 1 {
		t.Fatal(row, err)
	}
	write(sample("Redis"), "USER_CORRECTION", "supersede")
	old, err := s.Replay(ctx, id, Window{KnownAt: live.Selected.Recorded})
	if err != nil || old.Selected.Value != "SQLite" || len(old.Steps) != 1 {
		t.Fatal(old, err)
	}
	a.Intent = "ASSERT"
	write(a, "USER_EXPLICIT", "ignore")
	a.Intent = "RETRACT"
	write(a, "AGENT_INFERENCE", "ignore")
	write(a, "USER_EXPLICIT", "retract")
	if r, err := s.Recall(ctx, "Redis"); err != nil || !r.Abstained {
		t.Fatal(r, err)
	}
	if _, err := s.Get(ctx, id); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	replay, err := s.Replay(ctx, id, Window{})
	if err != nil || replay.Selected != nil {
		t.Fatal(replay, err)
	}
	a.Intent = "ASSERT"
	write(a, "USER_EXPLICIT", "ignore")
	a.Intent = "UPDATE"
	write(a, "USER_EXPLICIT", "supersede")
	if _, err := s.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Replay(ctx, id, Window{}); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := s.Observe(ctx, a, "USER_CORRECTION", true); !errors.Is(err, ErrDeleted) {
		t.Fatal(err)
	}
}

func TestObservationGate(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "private"), "test", true)
	a := sample("secret proposal")
	if _, err := s.Observe(ctx, a, "USER_EXPLICIT", false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	a.Confidence = .2
	r, err := s.Observe(ctx, a, "DOCUMENT", true)
	if err != nil || r.Decisions[0].Decision != "SKIP" {
		t.Fatal(r, err)
	}
	a.Confidence = .4
	r, err = s.Observe(ctx, a, "DOCUMENT", true)
	if err != nil || r.Decisions[0].Decision != "PENDING" {
		t.Fatal(r, err)
	}
	p, err := s.Pending(ctx, Filter{Limit: 20})
	if err != nil || len(p) != 1 || p[0].Base != 0 || p[0].Candidate != a.Value {
		t.Fatal(p, err)
	}
	if rows, err := s.List(ctx, Filter{Limit: 20}); err != nil || len(rows) > 0 {
		t.Fatal(rows, err)
	}
	if err = s.Review(ctx, p[0].ID, true, true); err != nil {
		t.Fatal(err)
	}
	rows, err := s.List(ctx, Filter{Limit: 20})
	if err != nil || len(rows) != 1 || rows[0].CurrentValue != a.Value {
		t.Fatal(rows, err)
	}
	a.Value = "changed"
	r, err = s.Observe(ctx, a, "AGENT_INFERENCE", true)
	if err != nil || r.Decisions[0].Decision != "PENDING" {
		t.Fatal(r, err)
	}
	if err = s.Review(ctx, r.Decisions[0].PendingID, true, true); err != nil {
		t.Fatal(err)
	}
	replay, err := s.Replay(ctx, rows[0].ID, Window{})
	if err != nil || replay.Selected.Source != "USER_CORRECTION" || replay.Selected.Value != "changed" {
		t.Fatal(replay, err)
	}
	a.Value = "api_key=hello"
	if _, err = s.Observe(ctx, a, "USER_EXPLICIT", true); !errors.Is(err, ErrSecret) {
		t.Fatal(err)
	}
}

func TestUpgradeV1(t *testing.T) {
	home := filepath.Join(t.TempDir(), "private")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "project-demo.db")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	id := "11111111-1111-4111-8111-111111111111"
	_, err = db.Exec(schema + `
 INSERT INTO project VALUES(1,'demo','11111111-1111-4111-8111-111111111110');
 INSERT INTO records VALUES('11111111-1111-4111-8111-111111111111','storage',1,'active','2024-01-01T00:00:00Z');
 INSERT INTO evidence VALUES('11111111-1111-4111-8111-111111111112','11111111-1111-4111-8111-111111111111','SQLite','2024-01-01T00:00:00Z');
 INSERT INTO versions VALUES('11111111-1111-4111-8111-111111111111',1,'11111111-1111-4111-8111-111111111112','2024-01-02T00:00:00Z');
 INSERT INTO search VALUES('11111111-1111-4111-8111-111111111111','sqlite');`)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	for range 2 {
		s := open(t, home, "demo", false)
		r, err := s.Replay(t.Context(), id, Window{})
		if err != nil || len(r.Steps) != 1 || r.Selected.Value != "SQLite" || r.Selected.Recorded.Day() != 2 {
			t.Fatal(r, err)
		}
		s.Close()
	}
}

func TestReplayRejectsOversizeHistory(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "demo", true)
	id := keep(t, s, "UTC", "zone").Decisions[0].BeliefID
	for range 199 {
		keep(t, s, "UTC", "zone")
	}
	if r, err := s.Replay(t.Context(), id, Window{}); err != nil || len(r.Steps) != 200 {
		t.Fatal(err)
	}
	keep(t, s, "UTC", "zone")
	if r, err := s.Replay(t.Context(), id, Window{}); !errors.Is(err, ErrReplayLimit) || r.Selected != nil {
		t.Fatal(err)
	}
}

func TestUpgradeV2Atomic(t *testing.T) {
	home := filepath.Join(t.TempDir(), "private")
	if err := os.Mkdir(home, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "project-demo.db")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	const projectID = "11111111-1111-4111-8111-111111111110"
	if _, err := raw.Exec(schema+v2+`INSERT INTO project VALUES(1,'demo',?);
 CREATE TABLE memory_vectors(dummy TEXT);`, projectID); err != nil {
		t.Fatal(err)
	}
	if s, err := Open(home, "demo", false); err == nil {
		s.Close()
		t.Fatal("partial migration accepted")
	}
	var v, spaces int
	if err := raw.QueryRow("SELECT user_version,(SELECT count(*) FROM sqlite_schema WHERE name='embedding_spaces') FROM pragma_user_version").Scan(&v, &spaces); err != nil || v != 2 || spaces != 0 {
		t.Fatal(v, spaces, err)
	}
	if _, err := raw.Exec("DROP TABLE memory_vectors"); err != nil {
		t.Fatal(err)
	}
	s := open(t, home, "demo", false)
	if err := s.db.QueryRow("PRAGMA user_version").Scan(&v); err != nil || v != schemaVersion || s.ID != projectID {
		t.Fatal(err, v, s.ID)
	}
}
