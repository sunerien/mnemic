package console

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

func reviewBody(card memory.ReviewCard, action string) string {
	b, _ := json.Marshal(map[string]string{"action": action, "id": card.ID, "version": card.Version})
	return string(b)
}
func (s *sessionTest) reviews(id string) []memory.ReviewCard {
	s.t.Helper()
	var cards []memory.ReviewCard
	if json.Unmarshal([]byte(s.get("projects/"+id+"/pending", 200)), &cards) != nil {
		s.t.Fatal("invalid queue")
	}
	return cards
}

func TestWebReviewAgainstCLIAndSwitch(t *testing.T) {
	s := newSessionTest(t)
	ctx := t.Context()
	other := s.seed(1, "other marker")
	id := s.seed(0, "Original")
	db, err := workspace.Open(s.home, s.roots[0], false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	proposed, err := db.Retain(ctx, "Proposal", "topic", true)
	if err != nil {
		t.Fatal(err)
	}
	card := s.reviews(id)[0]
	if card.Version == "" || card.Existing == nil || card.ID != proposed.EvidenceID || card.Current != "Original" || card.Existing.Source != "USER_EXPLICIT" {
		t.Fatal("incomplete comparison")
	}
	body := reviewBody(card, "accept")
	preview := s.post("preview", body, 200)
	if !strings.Contains(preview, "Original") || !strings.Contains(preview, "Proposal") || strings.Contains(preview, "other marker") {
		t.Fatal("wrong scope")
	}
	s.post("preview", strings.TrimSuffix(body, "}")+`,"record":"another"}`, 400)
	req := s.preview(body)
	s.selectSlot(1)
	s.post("confirm", req, 409)
	s.post("preview", body, 409)
	if len(s.reviews(other)) != 0 {
		t.Fatal("wrong project")
	}
	s.selectSlot(0)
	req = s.preview(body)
	alt, err := db.Retain(ctx, "CLI correction", "topic", true)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Review(ctx, alt.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	s.post("confirm", req, 409)
	next := s.reviews(id)[0]
	if !next.Stale || next.Current != "CLI correction" {
		t.Fatal(next)
	}
	s.post("preview", reviewBody(next, "accept"), 409)
	req = s.preview(reviewBody(next, "reject"))
	s.refresh(s.post("confirm", req, 200))
	if len(s.reviews(id)) != 0 || s.card(id, "active").CurrentValue != "CLI correction" {
		t.Fatal("correction overwritten")
	}
}

func TestSeparateReviewersAndViewer(t *testing.T) {
	a := newSessionTest(t)
	id := a.seed(0, "Original")
	db, err := workspace.Open(a.home, a.roots[0], false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	r, err := db.Retain(t.Context(), "Approved", "topic", true)
	if err != nil {
		t.Fatal(err)
	}
	b := *a
	b.m, err = newManagement(a.home, a.roots, a.m.now)
	if err != nil {
		t.Fatal(err)
	}
	b.h = consoleHandler(nil, b.home, testHost, "secret", b.m)
	b.refresh(b.get("projects", 200))
	b.selectSlot(0)
	card := a.reviews(id)[0]
	accept, reject := a.preview(reviewBody(card, "accept")), b.preview(reviewBody(card, "reject"))
	w := httptest.NewRecorder()
	viewer(nil, a.home, testHost, "secret").ServeHTTP(w, a.request("POST", "manage/confirm", accept))
	if w.Code != 403 {
		t.Fatal("viewer can review")
	}
	a.refresh(a.post("confirm", accept, 200))
	b.post("confirm", reject, 409)
	got := b.card(id, "active")
	if got.EvidenceID != r.EvidenceID || got.EvidenceCount != 2 || len(b.reviews(id)) != 0 {
		t.Fatal(got)
	}
}
