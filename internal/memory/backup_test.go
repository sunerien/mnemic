package memory

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestBackupSnapshotReopensAndPreservesProject(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	home := filepath.Join(root, "source")
	target := filepath.Join(root, "new backup #1")
	s := open(t, home, "p", true)
	r, err := s.Retain(ctx, "private synthetic", "sample", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Retain(ctx, "proposed", "sample", true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Backup(ctx, target, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("unconfirmed output")
	}
	for _, invalid := range []string{"", "test", home, root} {
		if _, err := s.Backup(ctx, invalid, true); err == nil {
			t.Fatal(invalid)
		}
	}
	receipt, err := s.Backup(ctx, target, true)
	if err != nil || receipt.ProjectID != s.ID || receipt.Version != schemaVersion || receipt.Bytes == 0 || !ValidID(receipt.ID) {
		t.Fatal(receipt, err)
	}
	if _, err = s.Backup(ctx, target, true); err == nil {
		t.Fatal("replaced backup")
	}
	copyFile := filepath.Join(target, "project-p.db")
	if runtime.GOOS != "windows" {
		for _, path := range []string{target, copyFile} {
			info, err := os.Stat(path)
			if err != nil || !private(info) {
				t.Fatal(err)
			}
		}
	}
	if _, err := s.SetDeleted(ctx, r.Decisions[0].BeliefID, true, true); err != nil {
		t.Fatal(err)
	}
	restored := open(t, target, "p", false)
	if restored.ID != s.ID {
		t.Fatal("changed project")
	}
	m, err := restored.Recall(ctx, "private")
	if err != nil || len(m.Memories) != 1 || m.Memories[0].EvidenceID != r.EvidenceID {
		t.Fatal(err, m)
	}
	proposals, err := restored.Pending(ctx, Filter{Limit: 5})
	if err != nil || len(proposals) != 1 {
		t.Fatal(err)
	}
	events, err := s.Audit(ctx, Filter{Limit: 1, Offset: 1})
	if err != nil || len(events) != 1 || events[0].Action != "backup" || events[0].Outcome != "prepared" || events[0].Target != receipt.ID {
		t.Fatal(err, events)
	}
	full, err := s.Audit(ctx, Filter{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(full)
	for _, needle := range []string{"private synthetic", "proposed", home, target} {
		if strings.Contains(string(raw), needle) {
			t.Fatal("audit disclosed content")
		}
	}
}

func TestBackupFailurePublishesNothing(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	s := open(t, filepath.Join(root, "home"), "p", true)
	target := filepath.Join(root, "backup")
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.Backup(cancelled, target, true); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	_, err := s.db.Exec(`CREATE TRIGGER fail_backup BEFORE INSERT ON audit WHEN NEW.action='backup' BEGIN SELECT RAISE(ABORT,'test'); END`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Backup(ctx, target, true); err == nil {
		t.Fatal("failed audit")
	}
	if _, err = os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("failed backup left output", err)
	}
	if _, err = s.db.Exec(`INSERT INTO audit VALUES('leaked value','oops',NULL,'2026-02-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Audit(ctx, Filter{Limit: 1}); !errors.Is(err, ErrUnsafe) {
		t.Fatal(err)
	}
	if _, err = s.Audit(ctx, Filter{Limit: 101}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
