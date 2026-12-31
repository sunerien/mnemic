package console

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

func (s *sessionTest) card(id, state string) memory.ManagedMemory {
	s.t.Helper()
	var cards []memory.ManagedMemory
	body := s.get("projects/"+id+"/"+state, 200)
	if err := json.Unmarshal([]byte(body), &cards); err != nil || len(cards) != 1 || cards[0].Version == "" {
		s.t.Fatal("missing managed card", err)
	}
	return cards[0]
}
func actionBody(card memory.ManagedMemory, action, value string) string {
	body := map[string]string{"id": card.ID, "version": card.Version, "action": action}
	if value != "" {
		body["value"] = value
	}
	b, _ := json.Marshal(body)
	return string(b)
}

func (s *sessionTest) seed(slot int, text string) string {
	s.t.Helper()
	id := s.create(slot)
	db, err := workspace.Open(s.home, s.roots[slot], false)
	if err != nil {
		s.t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Retain(s.t.Context(), text, "topic", true); err != nil {
		s.t.Fatal(err)
	}
	return id
}

func TestManagedMemoryActions(t *testing.T) {
	s := newSessionTest(t)
	id := s.seed(0, "Alpha")
	a := s.card(id, "active")
	s.post("preview", actionBody(a, "edit", "password=test-only"), 400)
	s.post("preview", actionBody(a, "purge", ""), 400)
	s.post("preview", actionBody(a, "pin", "bad"), 400)
	raw := s.post("preview", actionBody(a, "edit", "Beta"), 200)
	for _, part := range []string{id, a.ID, "Alpha", "Beta", s.roots[0]} {
		if !strings.Contains(raw, part) {
			t.Fatal("incomplete preview")
		}
	}
	if s.card(id, "active") != a {
		t.Fatal("preview mutated card")
	}
	var p struct{ Ticket string }
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		t.Fatal(err)
	}
	req, _ := json.Marshal(map[string]string{"ticket": p.Ticket})
	s.refresh(s.post("confirm", string(req), 200))
	s.post("preview", actionBody(a, "delete", ""), 409)
	b := s.card(id, "active")
	if b.CurrentValue != "Beta" || b.Revision != 2 {
		t.Fatal(b)
	}
	for _, action := range []string{"pin", "delete", "restore", "unpin"} {
		state := "active"
		if action == "restore" {
			state = "deleted"
		}
		req := s.preview(actionBody(s.card(id, state), action, ""))
		s.refresh(s.post("confirm", req, 200))
		switch action {
		case "pin", "unpin":
			if s.card(id, "active").Pinned != (action == "pin") {
				t.Fatal(action)
			}
		case "delete":
			if s.get("projects/"+id+"/active", 200) != "[]\n" {
				t.Fatal("deleted remained active")
			}
			s.post("preview", actionBody(s.card(id, "deleted"), "edit", "restored?"), 409)
		}
	}
	h := s.get("projects/"+id+"/history?id="+a.ID, 200)
	if !strings.Contains(h, "Alpha") || !strings.Contains(h, "Beta") {
		t.Fatal("history lost")
	}
}

func TestManagedChangeConflictsAndScope(t *testing.T) {
	s := newSessionTest(t)
	b := s.seed(1, "Other")
	a := s.seed(0, "First")
	original := s.card(a, "active")
	body := actionBody(original, "edit", "Second")
	req := s.preview(body)
	s.selectSlot(1)
	s.post("confirm", req, 409)
	s.post("preview", body, 409)
	if s.card(b, "active").CurrentValue != "Other" {
		t.Fatal("foreign memory changed")
	}
	s.selectSlot(0)
	req = s.preview(body)
	db, err := workspace.Open(s.home, s.roots[0], false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = db.SetProfile(t.Context(), original.ID, true, true); err != nil {
		t.Fatal(err)
	}
	s.post("confirm", req, 409)
	after := s.card(a, "active")
	if !after.Pinned || after.CurrentValue != "First" {
		t.Fatal("stale confirmation succeeded")
	}
	req = s.preview(actionBody(after, "delete", ""))
	if err = workspace.Forget(s.home, a); err != nil {
		t.Fatal(err)
	}
	s.post("confirm", req, 409)
	if _, err = db.Get(t.Context(), original.ID); err != nil {
		t.Fatal(err)
	}
}
