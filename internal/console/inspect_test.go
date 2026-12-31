package console

import (
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestReadOnlyInspectorBoundToSelection(t *testing.T) {
	s := newSessionTest(t)
	other := s.seed(1, "other hidden")
	id := s.seed(0, "target SQLite 中文")
	path := "projects/" + id + "/inspect"
	request := func(query string, status int) string {
		r := s.request("GET", path, "")
		if query != "" {
			r.Header.Set("X-Mnemic-Query", url.PathEscape(query))
		}
		return s.send(r, status)
	}
	if body := request("", 200); strings.Contains(body, "SQLite") || !strings.Contains(body, `"active":1`) {
		t.Fatal("unexpected snapshot")
	}
	body := request("中文 private-request", 200)
	for _, v := range []string{"SQLite", id, "evidence_id", "contribution"} {
		if !strings.Contains(body, v) {
			t.Fatal("missing", v)
		}
	}
	for _, v := range []string{"private-request", "other hidden", other, s.roots[0]} {
		if strings.Contains(body, v) {
			t.Fatal("unexpected disclosure")
		}
	}
	s.get(path+"?q=secret", 400)
	s.get(path+"?trace=1", 400)
	r := s.request("GET", path, "")
	r.Header.Set("X-Mnemic-Query", "%ZZ")
	s.send(r, 400)
	r.Header.Set("X-Mnemic-Query", "one")
	r.Header.Add("X-Mnemic-Query", "two")
	s.send(r, 400)
	request(strings.Repeat("q", 1001), 400)
	s.selectSlot(1)
	request("target", 403)
}

func TestInspectorViewerUsesSameOfflineRanking(t *testing.T) {
	s := newSessionTest(t)
	s.seed(0, "alpha project")
	db, err := s.m.grants[0].OpenRead()
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h := handler(db, testHost, "secret")
	w := httptest.NewRecorder()
	req := s.request("GET", "inspect", "")
	req.Header.Set("X-Mnemic-Query", "alpha")
	h.ServeHTTP(w, req)
	var got struct{ Result *memory.SearchResult }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Result == nil || len(got.Result.Ranking) != 1 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Code)
	}
	req.Header.Del("Authorization")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
}
