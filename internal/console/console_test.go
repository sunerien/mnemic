package console

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

func TestLocalConsole(t *testing.T) {
	db, err := memory.Open(filepath.Join(t.TempDir(), "private"), "demo", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a, err := db.Retain(t.Context(), "<script>demo()</script>", "db", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Retain(t.Context(), "candidate", "db", true); err != nil {
		t.Fatal(err)
	}
	h := handler(db, "127.0.0.1:4321", "private-key")
	for _, tc := range []struct {
		path   string
		status int
		part   string
	}{
		{"/", 200, "Mnemic"}, {"/app.js", 200, "textContent"}, {"/style.css", 200, "color"},
		{"/api/active", 200, `\u003cscript`}, {"/api/active?q=none", 200, "[]"},
		{"/api/deleted", 200, "[]"}, {"/api/pending", 200, "candidate"},
		{"/api/history?id=" + a.Decisions[0].BeliefID, 200, "revision"},
		{"/api/active?offset=-1", 400, ""}, {"/api/history?id=x", 400, ""},
		{"/api/active?offset=0&offset=0", 400, ""}, {"/api/active?project=foo", 400, ""},
		{"/.env", 404, ""},
	} {
		req := httptest.NewRequest("GET", "http://127.0.0.1:4321"+tc.path, nil)
		req.Header.Set("Authorization", "Bearer private-key")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.part) || strings.Contains(w.Body.String(), "private-key") || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Security-Policy") == "" {
			t.Error(tc.path, w.Code)
		}
	}
	for _, tc := range []struct{ method, host, auth string }{
		{"GET", "attacker.com", "Bearer private-key"}, {"GET", "127.0.0.1:4321", ""}, {"GET", "127.0.0.1:4321", "Bearer wrong"}, {"POST", "127.0.0.1:4321", "Bearer private-key"},
	} {
		req := httptest.NewRequest(tc.method, "http://"+tc.host+"/api/active", nil)
		req.Header.Set("Authorization", tc.auth)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code < 400 || strings.Contains(w.Body.String(), "demo") {
			t.Fatal("access allowed", tc)
		}
	}
}

func TestConsoleEvidenceAndProfile(t *testing.T) {
	ctx := t.Context()
	db, err := memory.Open(filepath.Join(t.TempDir(), "private"), "demo", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a, err := db.Retain(ctx, "SQLite", "storage", true)
	if err != nil {
		t.Fatal(err)
	}
	id := a.Decisions[0].BeliefID
	timeline := "/api/timeline?id=" + id
	const profile = "/api/profile"
	h := handler(db, "127.0.0.1:4321", "private-key")
	get := func(path string, auth bool, status int, want string) {
		t.Helper()
		req := httptest.NewRequest("GET", "http://127.0.0.1:4321"+path, nil)
		if auth {
			req.Header.Set("Authorization", "Bearer private-key")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != status || !strings.Contains(w.Body.String(), want) || (want != "SQLite" && strings.Contains(w.Body.String(), "SQLite")) || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
	get(profile, true, 200, "null")
	if err = db.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Consolidate(ctx, true); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{timeline, profile} {
		get(path, false, 403, "")
		get(path, true, 200, "SQLite")
	}
	get(timeline+"&offset=1", true, 200, "[]")
	for _, path := range []string{"/api/timeline", timeline + "&id=" + id, timeline + "&offset=-1", timeline + "&q=storage", timeline + "&project=second", profile + "?offset=0", profile + "?revision=1", profile + "?q=test", profile + "?project=other"} {
		get(path, true, 400, "")
	}
	if _, err = db.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	get(timeline, true, 404, "")
	get(profile, true, 200, `"unavailable":1`)
}

// Exercise the actual listener so a change to the printed URL or bind address
// cannot silently make the browser unusable or expose it beyond loopback.
func TestPrivateViewerProcess(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	db, err := memory.Open(filepath.Join(t.TempDir(), "private"), "demo", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Retain(ctx, "offline", "scope", true); err != nil {
		t.Fatal(err)
	}
	reader, out := io.Pipe()
	defer reader.Close()
	done := make(chan error, 1)
	go func() {
		done <- Serve(ctx, db, out, false)
		out.Close()
	}()
	stop := context.AfterFunc(ctx, func() { reader.Close() })
	defer stop()
	line, err := bufio.NewReader(reader).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	link, err := url.Parse(strings.TrimSpace(line))
	if err != nil || link.Scheme != "http" || link.Hostname() != "127.0.0.1" || link.Port() == "" || link.Path != "/" || link.RawQuery != "" || link.Fragment == "" {
		t.Fatal("expected a private loopback link with the token only in its fragment")
	}
	client := &http.Client{Transport: &http.Transport{}, Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()
	for _, tc := range []struct {
		auth   bool
		status int
	}{{false, 403}, {true, 200}} {
		req, err := http.NewRequestWithContext(ctx, "GET", link.JoinPath("api", "active").String(), nil)
		if err != nil {
			t.Fatal("could not construct a viewer request")
		}
		if tc.auth {
			req.Header.Set("Authorization", "Bearer "+link.Fragment)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal("viewer unreachable")
		}
		b, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || res.StatusCode != tc.status || strings.Contains(string(b), "offline") != tc.auth || strings.Contains(string(b), link.Fragment) {
			t.Fatalf("unexpected viewer response with auth=%v, status=%d", tc.auth, res.StatusCode)
		}
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("listener stayed open after shutdown")
	}
}

func TestWorkspaceViewer(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(base, "global")
	var entries []workspace.Project
	var ids []string
	for _, val := range []string{"apricot", "blueberry"} {
		root := filepath.Join(base, val, "demo")
		if err = os.MkdirAll(root, 0700); err != nil {
			t.Fatal(err)
		}
		p, err := workspace.Init(t.Context(), home, root, "", "")
		if err != nil {
			t.Fatal(err)
		}
		entries = append(entries, p)
		db, err := workspace.Open(home, root, false)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		r, err := db.Retain(t.Context(), val, "fruit", true)
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, r.Decisions[0].BeliefID)
	}
	h := viewer(nil, home, "localhost", "token")
	get := func(path string, auth bool, status int) string {
		t.Helper()
		req := httptest.NewRequest("GET", "http://localhost/api/"+path, nil)
		if auth {
			req.Header.Set("Authorization", "Bearer token")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: %d", path, w.Code)
		}
		return w.Body.String()
	}
	if get("projects", false, 403) != "" {
		t.Fatal("leaked registry")
	}
	index := get("projects", true, 200)
	var directory struct{ Projects []workspace.Project }
	if err := json.Unmarshal([]byte(index), &directory); err != nil || len(directory.Projects) != 2 ||
		directory.Projects[0] != entries[0] || directory.Projects[1] != entries[1] || strings.Contains(index, "db_key") {
		t.Fatal(index)
	}
	single, err := workspace.Open(home, entries[0].Path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer single.Close()
	multiple := h
	h = handler(single, "localhost", "token")
	if strings.Contains(get("projects", true, 200), base) {
		t.Fatal("single-project link disclosed registry")
	}
	get("projects/"+entries[1].ID+"/active", true, 404)
	h = multiple
	prefix := "projects/" + entries[1].ID + "/"
	get(prefix+"active", false, 403)
	get("projects?path=/tmp", true, 400)
	get("active", true, 404)
	get("projects/../active", true, 404)
	get("projects/00000000-0000-0000-0000-000000000000/active", true, 404)
	get(prefix+"active?project=x", true, 400)
	get(prefix+"history?id="+ids[0], true, 404)
	for i, e := range entries {
		body := get("projects/"+e.ID+"/active", true, 200)
		if !strings.Contains(body, ids[i]) || strings.Contains(body, ids[1-i]) {
			t.Fatal("cross-project read")
		}
	}
	if err = workspace.Forget(home, entries[1].ID); err != nil {
		t.Fatal(err)
	}
	get(prefix+"active", true, 404)
}
