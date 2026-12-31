package console

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/workspace"
)

const testHost = "127.0.0.1:32345"

type sessionTest struct {
	t               *testing.T
	m               *management
	h               http.Handler
	home            string
	roots           []string
	now             time.Time
	csrf, selection string
}

func newSessionTest(t *testing.T) *sessionTest {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	s := &sessionTest{t: t, home: filepath.Join(base, "private"), now: time.Now()}
	for _, name := range []string{"one", "two"} {
		root := filepath.Join(base, name, "Atlas")
		if err := os.MkdirAll(root, 0700); err != nil {
			t.Fatal(err)
		}
		s.roots = append(s.roots, root)
	}
	s.m, err = newManagement(s.home, s.roots, func() time.Time { return s.now })
	if err != nil {
		t.Fatal(err)
	}
	s.h = consoleHandler(nil, s.home, testHost, "secret", s.m)
	s.refresh(s.get("projects", 200))
	return s
}
func (s *sessionTest) request(method, path, body string) *http.Request {
	r := httptest.NewRequest(method, "http://"+testHost+"/api/"+path, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:54321"
	r.Header.Set("Authorization", "Bearer secret")
	r.Header.Set("Origin", "http://"+testHost)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Mnemic-CSRF", s.csrf)
	r.Header.Set("X-Mnemic-Selection", s.selection)
	return r
}
func (s *sessionTest) send(r *http.Request, code int) string {
	s.t.Helper()
	w := httptest.NewRecorder()
	s.h.ServeHTTP(w, r)
	if w.Code != code || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Access-Control-Allow-Origin") != "" {
		s.t.Fatalf("%s got %d want %d", r.URL.Path, w.Code, code)
	}
	if w.Code >= 400 && w.Body.Len() != 0 {
		s.t.Fatal("error reflects data")
	}
	return w.Body.String()
}
func (s *sessionTest) get(path string, code int) string {
	s.t.Helper()
	return s.send(s.request("GET", path, ""), code)
}
func (s *sessionTest) post(action, body string, code int) string {
	s.t.Helper()
	return s.send(s.request("POST", "manage/"+action, body), code)
}
func (s *sessionTest) refresh(body string) {
	s.t.Helper()
	var x struct {
		Management struct{ CSRF, Selection string }
	}
	if json.Unmarshal([]byte(body), &x) != nil || x.Management.CSRF == "" || x.Management.Selection == "" {
		s.t.Fatal("missing grant")
	}
	s.csrf, s.selection = x.Management.CSRF, x.Management.Selection
}
func (s *sessionTest) selectSlot(slot int) {
	s.t.Helper()
	s.refresh(s.post("select", fmt.Sprintf(`{"slot":"%d"}`, slot), 200))
}
func (s *sessionTest) preview(body string) string {
	s.t.Helper()
	response := s.post("preview", body, 200)
	var p struct {
		Ticket  string
		Project workspace.Project
	}
	if json.Unmarshal([]byte(response), &p) != nil || p.Ticket == "" || p.Project.Name == "" || p.Project.Path == "" {
		s.t.Fatal("missing preview")
	}
	return fmt.Sprintf(`{"ticket":%q}`, p.Ticket)
}
func (s *sessionTest) create(slot int) string {
	s.t.Helper()
	s.selectSlot(slot)
	req := s.preview(`{"action":"create","name":"Atlas"}`)
	s.refresh(s.post("confirm", req, 200))
	rows, err := workspace.Projects(s.home)
	if err != nil {
		s.t.Fatal(err)
	}
	for _, r := range rows {
		if r.Path == s.roots[slot] {
			return r.ID
		}
	}
	s.t.Fatal("missing project")
	return ""
}
func TestManagementRequestGuards(t *testing.T) {
	s := newSessionTest(t)
	s.selectSlot(0)
	req := s.preview(`{"action":"create"}`)
	for _, mutate := range []func(*http.Request){
		func(r *http.Request) { r.RemoteAddr = "192.0.2.1:80" },
		func(r *http.Request) { r.Host = "localhost" },
		func(r *http.Request) { r.Header.Del("Origin") },
		func(r *http.Request) { r.Header.Set("Origin", "http://attacker.invalid") },
		func(r *http.Request) { r.Header.Add("Origin", "http://"+testHost) },
		func(r *http.Request) { r.Header.Set("Authorization", "Bearer other") },
		func(r *http.Request) { r.Header.Add("Authorization", "Bearer secret") },
		func(r *http.Request) { r.Header.Del("X-Mnemic-CSRF") },
		func(r *http.Request) { r.Header.Set("X-Mnemic-CSRF", "bad") },
		func(r *http.Request) { r.Header.Del("X-Mnemic-Selection") },
		func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") },
		func(r *http.Request) { r.Method = "OPTIONS" },
		func(r *http.Request) { r.URL.RawQuery = "x=y" },
	} {
		r := s.request("POST", "manage/confirm", req)
		mutate(r)
		s.send(r, 403)
	}
	for _, b := range []string{`{"action":"create","path":"/bad"}`, `{"action":"create","action":"forget"}`, `{"Action":"create"}`, `{"action":"create"}{}`, `{"action":null}`, strings.Repeat(" ", 65537) + "{}"} {
		s.post("preview", b, 400)
	}
	if _, err := os.Stat(s.home); !os.IsNotExist(err) {
		t.Fatal("registry was created")
	}
	if _, err := os.Stat(filepath.Join(s.roots[0], ".mnemic")); !os.IsNotExist(err) {
		t.Fatal("database was created")
	}
	for _, h := range []http.Handler{viewer(nil, s.home, testHost, "secret"), handler(nil, testHost, "secret")} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, s.request("POST", "manage/confirm", req))
		if w.Code != 403 {
			t.Fatal("viewer accepted POST")
		}
	}
}
func TestManagementSelectionAndOneUse(t *testing.T) {
	s := newSessionTest(t)
	a, b := s.create(0), s.create(1)
	if a == b {
		t.Fatal("same-name scopes mixed")
	}
	readA := "projects/" + a + "/active"
	s.get(readA, 403)
	s.get("projects/"+b+"/active", 200)
	s.selectSlot(0)
	s.get(readA, 200)
	old := s.selection
	req := s.preview(`{"action":"forget"}`)
	s.selectSlot(1)
	s.selectSlot(0)
	stale := s.request("POST", "manage/confirm", req)
	stale.Header.Set("X-Mnemic-Selection", old)
	s.send(stale, 403)
	s.post("confirm", req, 409)
	s.get(readA, 200)
	req = s.preview(`{"action":"forget"}`)
	s.now = s.now.Add(time.Minute)
	s.post("confirm", req, 409)
	req = s.preview(`{"action":"forget"}`)
	s.refresh(s.post("confirm", req, 200))
	s.post("confirm", req, 409)
	s.get(readA, 403)
	s.refresh(s.post("confirm", s.preview(`{"action":"register"}`), 200))
	s.get(readA, 200)
}
func TestManagementRevokesAllRoutes(t *testing.T) {
	for _, mode := range []string{"expire", "revoke"} {
		t.Run(mode, func(t *testing.T) {
			s := newSessionTest(t)
			id := s.create(0)
			req := s.preview(`{"action":"forget"}`)
			if mode == "expire" {
				s.now = s.now.Add(15 * time.Minute)
			} else {
				s.post("revoke", "{}", 200)
			}
			s.post("confirm", req, 403)
			s.get("projects", 403)
			s.get("projects/"+id+"/active", 403)
			list, err := workspace.Projects(s.home)
			if err != nil || len(list) != 1 || list[0].ID != id {
				t.Fatal("changed after session ended")
			}
		})
	}
}
