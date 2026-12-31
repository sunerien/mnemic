package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func personalFixture(t *testing.T, home, root string) (*memory.Store, Access) {
	t.Helper()
	_, err := Init(t.Context(), home, root, "", "")
	check(t, err)
	db, err := Open(home, root, false)
	check(t, err)
	t.Cleanup(func() { db.Close() })
	a, err := LocalAccess(home, root, db)
	check(t, err)
	return db, a
}

func encodedSearch(t *testing.T, a Access, s *memory.Store, query string, opt memory.SearchOptions) string {
	t.Helper()
	r, err := a.Search(t.Context(), s, query, opt)
	check(t, err)
	data, err := json.Marshal(r)
	check(t, err)
	return string(data)
}

func TestPersonalConsentAndSeparateScopes(t *testing.T) {
	ctx := t.Context()
	home, root := fixture(t)
	other := filepath.Join(filepath.Dir(root), "two")
	check(t, os.Mkdir(other, 0700))
	db, a := personalFixture(t, home, root)
	second, b := personalFixture(t, home, other)
	const marker = "violet-private-preference"
	id, err := SavePreference(ctx, home, "UI / Theme", marker, "", true)
	check(t, err)
	ask := func(a Access, db *memory.Store) string {
		return encodedSearch(t, a, db, "theme", memory.SearchOptions{})
	}
	check(t, os.WriteFile(filepath.Join(root, folder, "config.json"), []byte(`{"id":"`+db.ID+`","personal":true,"permissions":{"personal":true}}`), 0600))
	if strings.Contains(ask(a, db), marker) || strings.Contains(ask(b, second), marker) {
		t.Fatal("consent from project file")
	}
	first, err := a.SetPreferences(ctx, true, true)
	check(t, err)
	if !strings.Contains(ask(first, db), marker) || !strings.Contains(ask(first, db), "personal_fallback") || strings.Contains(ask(b, second), marker) || strings.Contains(ask(first, second), marker) {
		t.Fatal("invalid scope")
	}
	if strings.Contains(encodedSearch(t, first, db, "violet", memory.SearchOptions{}), marker) {
		t.Fatal("matched value")
	}
	b, err = b.SetPreferences(ctx, true, true)
	check(t, err)
	r, err := db.Retain(ctx, "project-one-exclusive", "ui / theme", true)
	check(t, err)
	if got := ask(first, db); strings.Contains(got, marker) || !strings.Contains(got, "project_override") || !strings.Contains(got, r.EvidenceID) {
		t.Fatal("project override missing")
	}
	if got := ask(b, second); !strings.Contains(got, marker) || strings.Contains(got, "project-one-exclusive") {
		t.Fatal("cross-project override")
	}
	effective, err := first.Preferences(ctx)
	check(t, err)
	data, _ := json.Marshal(effective)
	if !bytes.Contains(data, []byte("project_override")) || bytes.Contains(data, []byte(marker)) {
		t.Fatal("incorrect inspection")
	}
	// A stale settings view cannot implicitly change capture rights or opt in again.
	if _, err := a.SetPreferences(ctx, true, true); !errors.Is(err, memory.ErrConflict) {
		t.Fatal("stale grant")
	}
	b2, err := b.SetPreferences(ctx, false, true)
	check(t, err)
	if strings.Contains(ask(b, second), marker) {
		t.Fatal("server cached permission")
	}
	b3, err := b2.SetPreferences(ctx, true, true)
	check(t, err)
	if strings.Contains(ask(b, second), marker) {
		t.Fatal("regrant revived stale session")
	}
	restarted, err := Open(home, other, false)
	check(t, err)
	defer restarted.Close()
	fresh, err := LocalAccess(home, other, restarted)
	check(t, err)
	if !strings.Contains(ask(fresh, restarted), marker) {
		t.Fatal("restart lost opt-in")
	}
	newID, err := SavePreference(ctx, home, "ui / theme", "revised-private", id, true)
	check(t, err)
	if newID == id || !strings.Contains(ask(b3, second), "revised-private") {
		t.Fatal("correction not live")
	}
	if _, err = SavePreference(ctx, home, "ui / theme", "wrong", id, true); !errors.Is(err, memory.ErrConflict) {
		t.Fatal(err)
	}
	check(t, DeletePreference(ctx, home, newID, true))
	if strings.Contains(ask(b3, second), "revised-private") {
		t.Fatal("stale value")
	}
}

func TestPersonalContextAndNoExports(t *testing.T) {
	ctx := t.Context()
	home, root := fixture(t)
	db, a := personalFixture(t, home, root)
	const marker = "personal-only-marker"
	id, err := SavePreference(ctx, home, "locale", marker, "", true)
	check(t, err)
	a, err = a.SetPreferences(ctx, true, true)
	check(t, err)
	limit := 1
	opt := memory.SearchOptions{Hybrid: true, ContextPolicy: "task", Budget: &limit, Trace: true, Confirm: true}
	if strings.Contains(encodedSearch(t, a, db, "locale", opt), marker) {
		t.Fatal("over budget")
	}
	limit = 100
	out := encodedSearch(t, a, db, "locale", opt)
	if !strings.Contains(out, marker) {
		t.Fatal("missing authorized context")
	}
	if strings.Contains(encodedSearch(t, a, db, "locale", memory.SearchOptions{Hybrid: true, Replay: true}), marker) {
		t.Fatal("replay contains live preference")
	}
	backup := filepath.Join(t.TempDir(), "copy")
	_, err = db.Backup(ctx, backup, true)
	check(t, err)
	for _, dir := range []string{backup, filepath.Join(root, folder)} {
		entries, err := os.ReadDir(dir)
		check(t, err)
		for _, file := range entries {
			raw, err := os.ReadFile(filepath.Join(dir, file.Name()))
			check(t, err)
			if bytes.Contains(raw, []byte(marker)) || bytes.Contains(raw, []byte(id)) {
				t.Fatal("project file contained personal data")
			}
		}
	}
}

func TestPersonalUnavailableReplacedOrForgotten(t *testing.T) {
	ctx := t.Context()
	home, root := fixture(t)
	db, a := personalFixture(t, home, root)
	_, err := db.Retain(ctx, "independent project rule", "guide", true)
	check(t, err)
	const marker = "personal-only-in-store"
	_, err = SavePreference(ctx, home, "style", marker, "", true)
	check(t, err)
	a, err = a.SetPreferences(ctx, true, true)
	check(t, err)
	file := filepath.Join(home, "personal.db")
	check(t, os.Rename(file, file+".old"))
	verify := func() {
		t.Helper()
		out := encodedSearch(t, a, db, "guide style", memory.SearchOptions{})
		if strings.Contains(out, marker) || !strings.Contains(out, "independent project rule") {
			t.Fatal("project lost or scope exposed")
		}
	}
	verify()
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("missing store recreated")
	}
	check(t, os.Symlink(file+".old", file))
	verify()
	if _, err := SavePreference(ctx, home, "language", "unwanted", "", true); err == nil {
		t.Fatal("followed symlink")
	}
	check(t, os.Remove(file))
	raw, err := os.ReadFile(file + ".old")
	check(t, err)
	check(t, os.WriteFile(file, raw, 0600))
	verify()
	off, err := a.SetPreferences(ctx, false, true)
	check(t, err)
	if _, err = off.SetPreferences(ctx, true, false); !errors.Is(err, memory.ErrConfirm) {
		t.Fatal(err)
	}
	a, err = off.SetPreferences(ctx, true, true)
	check(t, err)
	check(t, Forget(home, db.ID))
	verify()
	_, err = Register(home, root, db.ID)
	check(t, err)
	verify()
}

func TestPersonalStoreRejectsRepositoryAndUnsafeValues(t *testing.T) {
	home, root := fixture(t)
	_, _ = personalFixture(t, home, root)
	for _, v := range []string{"visible\x00hidden", "Bearer abcdef1234567890", strings.Repeat("A", 513), " "} {
		if _, err := SavePreference(context.Background(), home, "key", v, "", true); err == nil {
			t.Fatal("accepted invalid value")
		}
	}
	for _, p := range []string{filepath.Join(root, folder), root} {
		if _, err := SavePreference(t.Context(), p, "theme", "light", "", true); err == nil {
			t.Fatal("saved in checkout")
		}
	}
}

func TestPersonalPreferenceBoundaries(t *testing.T) {
	ctx := t.Context()
	home, root := fixture(t)
	db, a := personalFixture(t, home, root)
	for _, key := range []string{"___", "\u202euser"} {
		if _, err := SavePreference(ctx, home, key, "x", "", true); !errors.Is(err, memory.ErrInvalid) {
			t.Fatal("unusable key accepted")
		}
	}
	_, err := SavePreference(ctx, home, "主题", "浅色", "", true)
	check(t, err)
	a, err = a.SetPreferences(ctx, true, true)
	check(t, err)
	limit := 500
	opts := memory.SearchOptions{Hybrid: true, ContextPolicy: "task", Budget: &limit}
	got, err := a.Search(ctx, db, "主题", opts)
	check(t, err)
	if got.Preferences == nil || got.Preferences.Tokens == nil || *got.Preferences.Tokens != (len(got.Preferences.Context)+2)/3 || len(got.Preferences.Items) != 1 {
		t.Fatal("missing personal context")
	}
	limit = *got.Preferences.Tokens
	if !strings.Contains(encodedSearch(t, a, db, "主题", opts), "浅色") {
		t.Fatal("exact fit rejected")
	}
	limit--
	if strings.Contains(encodedSearch(t, a, db, "主题", opts), "浅色") {
		t.Fatal("over budget")
	}
	r, err := db.Retain(ctx, strings.Repeat("项目专属", 60), "主题", true)
	check(t, err)
	got, err = a.Search(ctx, db, "主题", opts)
	check(t, err)
	data, err := json.Marshal(got.Preferences)
	check(t, err)
	if out := string(data); strings.Contains(out, "浅色") || strings.Contains(out, r.EvidenceID) || !strings.Contains(out, "project_override") {
		t.Fatal("budget omission exposed excluded project metadata or restored personal value")
	}
	before := a
	a, err = a.SetCapture("drafts", true)
	check(t, err)
	if !a.HasPreferences() {
		t.Fatal("lost unrelated grant")
	}
	if _, err = before.SetPreferences(ctx, false, true); err != nil {
		t.Fatal(err)
	}
	if err = a.UseCapture(func(epoch string) error {
		if epoch == "" {
			t.Fatal("lost capture authorization")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	a, err = LocalAccess(home, root, db)
	check(t, err)
	a, err = a.SetPreferences(ctx, true, true)
	check(t, err)
	check(t, os.WriteFile(filepath.Join(home, "personal.db"), []byte("not a database"), 0600))
	if out := encodedSearch(t, a, db, "主题", memory.SearchOptions{}); !strings.Contains(out, "项目专属") || strings.Contains(out, "浅色") {
		t.Fatal("project recall depends on personal store")
	}
}

func TestPersonalCancelledFirstSaveDoesNotStrandStore(t *testing.T) {
	home, _ := fixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := SavePreference(ctx, home, "theme", "first", "", true); err == nil {
		t.Fatal("cancelled write")
	}
	if _, err := os.Lstat(filepath.Join(home, "personal.db")); !os.IsNotExist(err) {
		t.Fatal("cancelled write published a file")
	}
	id, err := SavePreference(t.Context(), home, "theme", "next", "", true)
	check(t, err)
	if !memory.ValidID(id) {
		t.Fatal("no new preference")
	}
}

func TestPersonalCorrectOnce(t *testing.T) {
	home, _ := fixture(t)
	ctx := t.Context()
	old, err := SavePreference(ctx, home, "theme", "old", "", true)
	check(t, err)
	results := make(chan error, 8)
	for i := 0; i < cap(results); i++ {
		go func() { _, e := SavePreference(ctx, home, "THEME", "new", old, true); results <- e }()
	}
	accepted := 0
	for i := 0; i < cap(results); i++ {
		if e := <-results; e == nil {
			accepted++
		} else if !errors.Is(e, memory.ErrConflict) {
			t.Fatal(e)
		}
	}
	if accepted != 1 {
		t.Fatal("accepted concurrent corrections", accepted)
	}
}
