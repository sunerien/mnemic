package memory

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/legacy"
)

const sourceID = "01910000-1000-7000-8000-000000000001"
const activeID = "01910000-1000-7000-8000-000000000020"

func legacySample(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("../legacy/testdata/example.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestLegacyProjectMigration(t *testing.T) {
	raw := legacySample(t)
	home := filepath.Join(t.TempDir(), "m")
	s := open(t, home, "p", true)
	ctx := t.Context()
	for _, apply := range []bool{false, true} {
		stats, err := s.Import(ctx, bytes.NewReader(raw), sourceID, apply)
		if err != nil || stats.Committed != apply || stats.Active != 1 || stats.Deleted != 1 || stats.Archived != 1 || stats.Versions != 4 || stats.Late != 1 || stats.Excluded != 1 || stats.ProjectID != s.ID {
			t.Fatal(stats, err)
		}
		var n int
		if err = s.db.QueryRow("SELECT count(*) FROM records").Scan(&n); err != nil || !apply && n != 0 || apply && n != 3 {
			t.Fatal("wrong count", n, err)
		}
	}
	s.Close()
	file, err := os.ReadFile(filepath.Join(home, "project-p.db"))
	if err != nil {
		t.Fatal(err)
	}
	for _, absent := range []string{"foreign", "unlinked stale", "excluded conversation", "excluded embedding", "excluded audit"} {
		if bytes.Contains(file, []byte(absent)) {
			t.Fatal("copied excluded data", absent)
		}
	}
	s = open(t, home, "p", false)
	if _, err = s.Import(ctx, bytes.NewReader(raw), sourceID, true); !errors.Is(err, ErrConflict) {
		t.Fatal("nonempty", err)
	}
	m, err := s.Get(ctx, activeID)
	if err != nil || m.Revision != 2 || m.Key != "atlas / database" || !m.JSON || !strings.Contains(m.CurrentValue, "SQLite") {
		t.Fatal(err, m)
	}
	r, err := s.Search(ctx, "Atlas", SearchOptions{Hybrid: true, Replay: true})
	if err != nil || len(r.Memories) != 1 || r.Memories[0].EvidenceID != m.EvidenceID {
		t.Fatal(err, r)
	}
	timeline, err := s.Timeline(ctx, activeID, Filter{Limit: 5})
	if err != nil || len(timeline) != 3 || timeline[0].Revision != 0 || timeline[0].ValidUntil.Day() != 4 || timeline[2].RecordedUntil.Day() != 4 || timeline[2].Origin == nil || timeline[2].Origin.VersionID != "01910000-1000-7000-8000-000000000030" || timeline[2].Origin.MessageID != "01910000-1000-7000-8000-000000000005" || timeline[2].Origin.ProjectID != sourceID || timeline[2].Origin.Count != 4 {
		t.Fatal(err, timeline)
	}
	point := func(day int) time.Time { return time.Date(2024, 1, day, 13, 0, 0, 0, time.UTC) }
	for _, tc := range []struct {
		window Window
		value  string
	}{
		{Window{}, "SQLite"}, {Window{KnownAt: point(3)}, "alpha"},
		{Window{ValidAt: point(1)}, "late"},
		{Window{KnownAt: point(3), ValidAt: point(1)}, ""},
		{Window{ValidAt: point(3), KnownAt: point(5)}, ""},
		{Window{ValidAt: point(4)}, "SQLite"},
	} {
		replay, err := s.Replay(ctx, activeID, tc.window)
		if err != nil || tc.value == "" && replay.Selected != nil || tc.value != "" && (replay.Selected == nil || !strings.Contains(replay.Selected.Value, tc.value)) {
			t.Fatal(tc, err, replay)
		}
	}
	if _, err = s.Consolidate(ctx, true); err != nil {
		t.Fatal(err)
	}
	p, err := s.Profile(ctx, 0)
	if err != nil || len(p.Items) != 1 || p.Items[0].EvidenceID != m.EvidenceID {
		t.Fatal(err, p)
	}
	deleted := "01910000-1000-7000-8000-000000000023"
	withdrawn := "01910000-1000-7000-8000-000000000024"
	for _, id := range []string{deleted, withdrawn} {
		if _, err = s.Get(ctx, id); !errors.Is(err, ErrNotFound) {
			t.Fatal(err)
		}
		if _, err = s.ReplayActive(ctx, id, Window{}); !errors.Is(err, ErrNotFound) {
			t.Fatal(err)
		}
	}
	if _, err = s.SetDeleted(ctx, withdrawn, false, true); !errors.Is(err, ErrConflict) {
		t.Fatal("retracted", err)
	}
	if _, err = s.SetDeleted(ctx, deleted, false, true); err != nil {
		t.Fatal("deleted", err)
	}
	proposal := keep(t, s, "next", "atlas / database")
	if err = s.Review(ctx, proposal.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	next, err := s.Replay(ctx, activeID, Window{})
	if err != nil || next.Selected == nil || next.Selected.Value != "next" {
		t.Fatal(err, next)
	}
	rows, err := s.Timeline(ctx, activeID, Filter{Limit: 5})
	if err != nil || rows[0].Origin != nil || rows[0].Before == nil || *rows[0].Before != .9 || rows[0].Confirmed.Day() != 5 {
		t.Fatal(err, rows)
	}
}

func TestLegacyRollback(t *testing.T) {
	raw := legacySample(t)
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	if _, err := s.Import(ctx, bytes.NewReader(raw[:len(raw)-1]), sourceID, true); !errors.Is(err, legacy.ErrArchive) {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("CREATE TRIGGER test_abort_import BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'test'); END"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Import(ctx, bytes.NewReader(raw), sourceID, true); err == nil {
		t.Fatal("no rollback")
	}
	for _, table := range []string{"records", "evidence", "observations", "legacy_sources", "profile_members", "decision_trace", "search", "audit"} {
		var n int
		if err := s.db.QueryRow("SELECT count(*) FROM " + table).Scan(&n); err != nil || n != 0 {
			t.Fatal(table, n, err)
		}
	}
}

func TestLegacyImportAfterBackingUpEmptyDestination(t *testing.T) {
	root := t.TempDir()
	ctx := t.Context()
	s := open(t, filepath.Join(root, "db"), "p", true)
	raw := legacySample(t)
	if _, err := s.Backup(ctx, filepath.Join(root, "clean-backup"), true); err != nil {
		t.Fatal(err)
	}
	for _, apply := range []bool{false, true} {
		stats, err := s.Import(ctx, bytes.NewReader(raw), sourceID, apply)
		if err != nil || stats.Committed != apply || stats.Active != 1 {
			t.Fatal(err, stats)
		}
	}
	a, err := s.Audit(ctx, Filter{Limit: 5})
	if err != nil || len(a) != 2 || a[0].Action != "import" || a[1].Action != "backup" {
		t.Fatal(err, a)
	}
}
