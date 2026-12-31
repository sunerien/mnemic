package console

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRetentionPreviewScopesAndRevision(t *testing.T) {
	s := newSessionTest(t)
	other := s.create(1)
	id := s.seed(0, "local")
	view := "projects/" + id + "/retention"
	if !strings.Contains(s.get(view, 200), `"constraint":365`) {
		t.Fatal("defaults unavailable")
	}
	s.post("preview", `{"action":"retention","days":"bad","revision":"0"}`, 400)
	s.post("preview", `{"action":"retention","days":"180,90,30,7","revision":"0","project":"bad"}`, 400)
	const change = `{"action":"retention","days":"180,90,30,7","revision":"0"}`
	const reset = `{"action":"retention-reset","revision":"1"}`
	ticket := s.preview(change)
	s.selectSlot(1)
	s.post("confirm", ticket, 409)
	s.selectSlot(0)
	s.refresh(s.post("confirm", s.preview(change), 200))
	if !strings.Contains(s.get(view, 200), `"constraint":180`) {
		t.Fatal("policy missing")
	}
	s.post("preview", change, 409)
	s.get("projects/"+other+"/retention", 403)
	r := s.request("GET", "projects/"+id+"/inspect-decay", "")
	r.Header.Set("X-Mnemic-Query", "local")
	if !strings.Contains(s.send(r, 200), `"half_life_days":0`) {
		t.Fatal("missing fact projection")
	}
	s.refresh(s.post("confirm", s.preview(reset), 200))
	if strings.Contains(s.get(view, 200), `"constraint":180`) {
		t.Fatal("reset failed")
	}
	w := httptest.NewRecorder()
	viewer(nil, s.home, testHost, "secret").ServeHTTP(w, s.request("POST", "manage/preview", change))
	if w.Code != 403 {
		t.Fatal("viewer wrote settings")
	}
}
