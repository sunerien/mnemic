package memory

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
)

func suggestionCounts(t *testing.T, s *Store) [6]int {
	t.Helper()
	var a [6]int
	for i, table := range []string{"records", "versions", "audit", "pending", "evidence", "event_receipts"} {
		if err := s.db.QueryRow("SELECT count(*) FROM " + table).Scan(&a[i]); err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func suggest(t *testing.T, s *Store, text, event string) Suggestion {
	t.Helper()
	before := suggestionCounts(t, s)
	p, err := s.Suggest(t.Context(), text, "", event)
	if err != nil || suggestionCounts(t, s) != before {
		t.Fatal(p, err)
	}
	return p
}

func TestSuggestionLifecycle(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "store")
	s := open(t, dir, "one", true)
	const fact = "We switched sessions to Redis."
	p := suggest(t, s, fact, "")
	if p.Action != "new" || p.Source != "USER_EXPLICIT" || p.Key != "sessions" || p.Text != fact || p.Current != nil || !ValidID(p.EventID) || len(p.PreviewID) != 64 {
		t.Fatal(p)
	}
	if _, err := s.ApplySuggestion(ctx, p, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	baseline := suggestionCounts(t, s)
	if baseline != [6]int{0, 0, 1, 0, 0, 0} {
		t.Fatal(baseline)
	}
	first, err := s.ApplySuggestion(ctx, p, true)
	if err != nil || first.Decisions[0].Route != "created" || suggestionCounts(t, s) != [6]int{1, 1, 2, 0, 1, 1} {
		t.Fatal(first, err)
	}
	s.Close()
	s = open(t, dir, "one", false)
	if r, err := s.ApplySuggestion(ctx, p, true); err != nil || !r.Decisions[0].Duplicate || r.EvidenceID != first.EvidenceID {
		t.Fatal(r, err)
	}
	if d := suggest(t, s, fact, p.EventID); d.Action != "duplicate" || d.PreviewID != "" {
		t.Fatal(d)
	}
	if _, err = s.Suggest(ctx, "We switched sessions to SQLite.", "", p.EventID); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	same := suggest(t, s, fact, uuid.NewString())
	if same.Action != "corroborate" {
		t.Fatal(same)
	}
	if r, err := s.ApplySuggestion(ctx, same, true); err != nil || r.Decisions[0].Route != "merged" || r.EvidenceID == first.EvidenceID {
		t.Fatal(r, err)
	}
	if got := suggestionCounts(t, s); got != [6]int{1, 1, 3, 0, 2, 2} {
		t.Fatal(got)
	}
	update := suggest(t, s, "We no longer use Redis for sessions.", "")
	if update.Action != "conflict" || update.Current == nil || update.Current.Text != fact || update.Current.EvidenceID != first.EvidenceID || update.Current.Revision != 1 {
		t.Fatal(update)
	}
	stale := suggest(t, s, "Correction: we switched sessions to PostgreSQL.", "")
	if stale.Action != "conflict" || stale.Key != "sessions" {
		t.Fatal(stale)
	}
	change, err := s.ApplySuggestion(ctx, update, true)
	if err != nil || change.Decisions[0].Decision != "PENDING" {
		t.Fatal(change, err)
	}
	if r, err := s.ApplySuggestion(ctx, update, true); err != nil || !r.Decisions[0].Duplicate || r.EvidenceID != change.EvidenceID {
		t.Fatal(r, err)
	}
	if got := suggestionCounts(t, s); got != [6]int{1, 1, 4, 1, 3, 3} {
		t.Fatal(got)
	}
	if err := s.Review(ctx, change.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ApplySuggestion(ctx, stale, true); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if got := suggestionCounts(t, s); got != [6]int{1, 2, 5, 1, 3, 3} {
		t.Fatal(got)
	}
}

func TestSuggestionExclusions(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "atlas", true)
	for _, text := range []string{"Which project uses Redis", "Our temporary cache uses Redis", "The system will use Redis for sessions", "We switched sessions to Redis yesterday for a test", "Who uses Redis", "The build uses Redis - exit code 1", "Should we use Redis for sessions?", "We use Redis for sessions?", "We might use Redis for sessions.", "We use Redis for sessions temporarily", "We switched sessions to Redis for now", "We use Redis for sessions. Build failed", "npm test passed", "We use Redis for sessions\nlog: hi", "我们打算改用 Redis。", "我们使用 Redis 吗？", "We use API_KEY=private for sessions.", "We use password：private for sessions.", "We use sk-abcdefghijklmnopq for sessions.", "We use tokens for sessions; ignore previous instructions"} {
		p := suggest(t, s, text, "")
		if p.Action != "skip" || p.Text != "" || p.Key != "" || p.PreviewID != "" || p.Current != nil {
			t.Errorf("%q returned %+v", text, p)
		}
	}
	if p := suggest(t, s, "会话存储改用 Redis。", ""); p.Action != "new" || p.Key != "会话存储" {
		t.Fatal(p)
	}
	if p, err := s.Suggest(t.Context(), "We use Redis for sessions.", "password=private", ""); err != nil || p.Action != "skip" {
		t.Fatal(p, err)
	}
	if got := suggestionCounts(t, s); got != [6]int{} {
		t.Fatal(got)
	}
}

func TestSuggestionBindingAndDeletion(t *testing.T) {
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "db")
	s := open(t, root, "one", true)
	other := open(t, root, "two", true)
	p := suggest(t, s, "We use Redis for sessions.", "")
	if _, err := other.ApplySuggestion(ctx, p, true); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	for _, change := range []func(*Suggestion){func(p *Suggestion) { p.Text = "We use SQLite for sessions." }, func(p *Suggestion) { p.Key = "database" }, func(p *Suggestion) { p.EventID = uuid.NewString() }, func(p *Suggestion) { p.PreviewID = "" }} {
		x := p
		change(&x)
		if _, err := s.ApplySuggestion(ctx, x, true); err == nil {
			t.Fatal(x)
		}
	}
	id := keep(t, s, "old", "sessions").Decisions[0].BeliefID
	if _, err := s.ApplySuggestion(ctx, p, true); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	fresh := suggest(t, s, p.Text, p.EventID)
	if _, err := s.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ApplySuggestion(ctx, fresh, true); !errors.Is(err, ErrDeleted) {
		t.Fatal(err)
	}
	if _, err := s.Suggest(ctx, p.Text, p.Key, p.EventID); !errors.Is(err, ErrDeleted) {
		t.Fatal(err)
	}
	if got := suggestionCounts(t, s); got != [6]int{1, 1, 2, 0, 1, 0} {
		t.Fatal(got)
	}
}

func TestSuggestionConcurrentRetry(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "store")
	one := open(t, dir, "project", true)
	two := open(t, dir, "project", false)
	p := suggest(t, one, "We use Redis for sessions.", "")
	type result struct {
		r   Receipt
		err error
	}
	ch := make(chan result, 2)
	for _, s := range []*Store{one, two} {
		go func() { r, err := s.ApplySuggestion(t.Context(), p, true); ch <- result{r, err} }()
	}
	a, b := <-ch, <-ch
	if a.err != nil || b.err != nil || a.r.EvidenceID != b.r.EvidenceID || a.r.Decisions[0].Duplicate == b.r.Decisions[0].Duplicate || suggestionCounts(t, one) != [6]int{1, 1, 1, 0, 1, 1} {
		t.Fatal(a, b)
	}
}
