package workspace

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestWorkspaceCaptureConsent(t *testing.T) {
	home, root := fixture(t)
	p, err := Init(t.Context(), home, root, "", "")
	check(t, err)
	db, err := Open(home, root, false)
	check(t, err)
	defer db.Close()
	// Project-controlled metadata must not grant permissions.
	check(t, os.WriteFile(filepath.Join(root, folder, "config.json"), []byte(`{"id":"`+p.ID+`","capture":"drafts"}`), 0600))
	a, err := LocalAccess(home, root, db)
	check(t, err)
	if a.Mode() != "confirm" {
		t.Fatal(a.Mode())
	}
	if _, err := a.SetCapture("drafts", false); !errors.Is(err, memory.ErrConfirm) {
		t.Fatal(err)
	}
	if _, err := a.SetCapture("active", true); !errors.Is(err, memory.ErrInvalid) {
		t.Fatal(err)
	}
	_, err = a.SetCapture("drafts", true)
	check(t, err)
	if err = a.UseCapture(func(string) error { t.Fatal("stale session"); return nil }); !errors.Is(err, memory.ErrConflict) {
		t.Fatal(err)
	}
	latest, err := LocalAccess(home, root, db)
	check(t, err)
	if latest.Mode() != "drafts" {
		t.Fatal(latest.Mode())
	}
	if err := latest.UseCapture(func(epoch string) error {
		if !memory.ValidID(epoch) {
			t.Fatal("missing epoch")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	viewer, err := Open(home, root, true)
	check(t, err)
	check(t, viewer.Close())
	check(t, Forget(home, p.ID))
	if err := latest.UseCapture(func(string) error { t.Fatal("forgotten"); return nil }); err == nil {
		t.Fatal("no registration")
	}
	_, err = Register(home, root, p.ID)
	check(t, err)
	latest, err = LocalAccess(home, root, db)
	check(t, err)
	if latest.Mode() != "confirm" {
		t.Fatal("re-registration brought consent back")
	}
}

func TestNamedCaptureConsent(t *testing.T) {
	home, _ := fixture(t)
	s, err := memory.Open(home, "a", true)
	check(t, err)
	defer s.Close()
	other, err := memory.Open(home, "b", true)
	check(t, err)
	defer other.Close()
	a, err := LocalAccess(home, "", s)
	check(t, err)
	d, err := a.SetCapture("drafts", true)
	check(t, err)
	b, err := LocalAccess(home, "", other)
	check(t, err)
	if d.Mode() != "drafts" || b.Mode() != "confirm" {
		t.Fatal(d.Mode(), b.Mode())
	}
	manual, err := d.SetCapture("manual", true)
	check(t, err)
	if err := manual.UseCapture(func(string) error { t.Fatal("manual capture"); return nil }); !errors.Is(err, memory.ErrConflict) {
		t.Fatal(err)
	}
	enabled, err := manual.SetCapture("drafts", true)
	check(t, err)
	if err := d.UseCapture(func(string) error { t.Fatal("revoked session accepted"); return nil }); !errors.Is(err, memory.ErrConflict) {
		t.Fatal(err)
	}
	if err := enabled.UseCapture(func(string) error { return nil }); err != nil {
		t.Fatal(err)
	}
	// A different named database cannot inherit permission from an old file.
	check(t, s.Close())
	check(t, os.Rename(filepath.Join(home, "project-a.db"), filepath.Join(home, "old.db")))
	fresh, err := memory.Open(home, "a", true)
	check(t, err)
	defer fresh.Close()
	if err := enabled.UseCapture(func(string) error { t.Fatal("replaced store"); return nil }); err == nil {
		t.Fatal("no identity check")
	}
	access, err := LocalAccess(home, "", fresh)
	check(t, err)
	if access.Mode() != "confirm" {
		t.Fatal("inherited grant")
	}
}
