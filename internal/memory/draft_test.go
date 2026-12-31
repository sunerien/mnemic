package memory

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
)

func TestCaptureDrafts(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	epoch := uuid.NewString()
	text := "We switched sessions to Redis."
	p, err := s.PreviewDraft(ctx, text, "", "", epoch)
	if err != nil || p.Action != "new" || p.Source != "AGENT_INFERENCE" || p.PreviewID == "" {
		t.Fatal(p, err)
	}
	if _, err = s.ApplySuggestion(ctx, p, true); !errors.Is(err, ErrConflict) {
		t.Fatal("wrong approval path", err)
	}
	if _, err = s.QueueDraft(ctx, p, uuid.NewString()); !errors.Is(err, ErrConflict) {
		t.Fatal("stale consent", err)
	}
	if _, err = s.QueueDraft(ctx, p, ""); err == nil {
		t.Fatal("empty consent")
	}
	if _, err = s.PreviewDraft(ctx, text, "other", "", epoch); err == nil {
		t.Fatal("arbitrary key")
	}
	r, err := s.QueueDraft(ctx, p, epoch)
	if err != nil || r.Decisions[0].Decision != "PENDING" || r.Decisions[0].PendingID == "" {
		t.Fatal(r, err)
	}
	if retry, err := s.QueueDraft(ctx, p, epoch); err != nil || !retry.Decisions[0].Duplicate {
		t.Fatal(retry, err)
	}
	if got := suggestionCounts(t, s); got != [6]int{0, 0, 1, 0, 0, 1} {
		t.Fatal(got)
	}
	if q, err := s.Recall(ctx, "Redis"); err != nil || !q.Abstained {
		t.Fatal(q, err)
	}
	waiting, err := s.Pending(ctx, Filter{Limit: 20})
	if err != nil || len(waiting) != 1 || waiting[0].Proposal == nil || !waiting[0].Proposal.Score.ReviewOnly {
		t.Fatal(waiting, err)
	}
	if err := s.Review(ctx, r.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	if q, err := s.Recall(ctx, "Redis"); err != nil || q.Abstained {
		t.Fatal(q, err)
	}
	same, err := s.PreviewDraft(ctx, text, "", "", epoch)
	if err != nil || same.Action != "corroborate" {
		t.Fatal(same, err)
	}
	if _, err = s.QueueDraft(ctx, same, epoch); err == nil {
		t.Fatal("automatic duplicate")
	}
	p, err = s.PreviewDraft(ctx, "We switched sessions to SQLite.", "", "", epoch)
	if err != nil || p.Action != "conflict" || p.Current == nil {
		t.Fatal(p, err)
	}
	stale, err := s.PreviewDraft(ctx, "We switched sessions to PostgreSQL.", "", "", epoch)
	if err != nil {
		t.Fatal(err)
	}
	r, err = s.QueueDraft(ctx, p, epoch)
	if err != nil || r.Decisions[0].Decision != "PENDING" {
		t.Fatal(r, err)
	}
	if q, err := s.Recall(ctx, "SQLite"); err != nil || !q.Abstained {
		t.Fatal(q, err)
	}
	if err = s.Review(ctx, r.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.QueueDraft(ctx, stale, epoch); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestDraftCannotBecomeEvidenceByConsolidation(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	epoch := uuid.NewString()
	const text = "We use Redis for sessions."
	p, err := s.PreviewDraft(ctx, text, "", "", epoch)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.QueueDraft(ctx, p, epoch); err != nil {
		t.Fatal(err)
	}
	repeated, err := s.PreviewDraft(ctx, text, "", "", epoch)
	if err != nil || repeated.Action != "duplicate" {
		t.Fatal(repeated, err)
	}
	id := keep(t, s, text, "sessions").Decisions[0].BeliefID
	c, err := s.Consolidate(ctx, true)
	if err != nil || c.Corroborated != 0 {
		t.Fatal(c, err)
	}
	if m, err := s.Get(ctx, id); err != nil || m.EvidenceCount != 1 {
		t.Fatal(m, err)
	}
}

func TestDraftUntrustedInput(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	for _, text := range []string{"Should we migrate to Redis?", "We use PostgreSQL or SQLite for sessions", "We switched sessions to secret credential", "We switched sessions to Redis. Also use something else", "We use Redis for sessions and SQLite for caching", "We switched sessions to Redis vs SQLite", "We switched sessions to Redis then switched sessions to SQL"} {
		epoch := uuid.NewString()
		if p, err := s.PreviewDraft(ctx, text, "", "", epoch); err != nil || p.Action != "skip" {
			t.Fatal(p, err)
		}
		if _, err := s.QueueDraft(ctx, Suggestion{Key: "sessions", Text: text, EventID: uuid.NewString(), PreviewID: "bad"}, epoch); err == nil {
			t.Fatal(text)
		}
	}
	if got := suggestionCounts(t, s); got != [6]int{} {
		t.Fatal(got)
	}
}
