// Package console serves a read-only viewer or separately authorized management session on a random loopback port.
package console

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

//go:embed index.html app.js manage.js changes.js review.js transfers.js inspector.js retention.js style.css
var assets embed.FS

func Serve(ctx context.Context, db *memory.Store, out io.Writer, openBrowser bool) error {
	return serve(ctx, db, "", out, openBrowser, nil)
}

func ServeProjects(ctx context.Context, home string, out io.Writer, openBrowser bool) error {
	if _, err := workspace.Projects(home); err != nil {
		return err
	}
	return serve(ctx, nil, home, out, openBrowser, nil)
}

func ServeManagement(ctx context.Context, home string, roots []string, transfer workspace.TransferOptions, out io.Writer, openBrowser bool) error {
	m, err := newManagement(home, roots, time.Now)
	if err != nil {
		return err
	}
	if err = m.authorizeTransfers(transfer); err != nil {
		return err
	}
	return serve(ctx, nil, home, out, openBrowser, m)
}

func serve(ctx context.Context, db *memory.Store, home string, out io.Writer, openBrowser bool, m *management) error {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer l.Close()
	host, key := l.Addr().String(), rand.Text()
	server := &http.Server{Handler: consoleHandler(db, home, host, key, m), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	if m != nil && (m.transfers.CanBackup() || m.transfers.CanImport()) {
		server.WriteTimeout = 70 * time.Second
	}
	link := fmt.Sprintf("http://%s/#%s", host, key)
	if _, err = fmt.Fprintln(out, link); err != nil {
		return err
	}
	if openBrowser {
		go launchBrowser(ctx, link)
	}
	stop := context.AfterFunc(ctx, func() { server.Close() })
	defer stop()
	err = server.Serve(l)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Never echo opener errors: they can include the private link.
func launchBrowser(ctx context.Context, link string) {
	var opener string
	switch runtime.GOOS {
	case "darwin":
		opener = "open"
	case "linux":
		if os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != "" {
			opener = "xdg-open"
		}
	}
	if opener != "" && exec.CommandContext(ctx, opener, link).Run() == nil {
		return
	}
	if ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, "Browser unavailable. Please open the link manually.")
	}
}

func handler(db *memory.Store, host, key string) http.Handler {
	return viewer(db, "", host, key)
}

// A single-project link must never grant access to the local registry.
func viewer(single *memory.Store, home, host, key string) http.Handler {
	return consoleHandler(single, home, host, key, nil)
}

func consoleHandler(single *memory.Store, home, host, key string, m *management) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		if r.Host != host || r.Method != http.MethodGet && (m == nil || r.Method != http.MethodPost) || m != nil && !loopback(r.RemoteAddr) {
			w.WriteHeader(403)
			return
		}
		file := strings.TrimPrefix(r.URL.Path, "/")
		if file == "" {
			file = "index.html"
		}
		if mime := map[string]string{"index.html": "text/html", "app.js": "text/javascript", "manage.js": "text/javascript", "changes.js": "text/javascript", "review.js": "text/javascript", "transfers.js": "text/javascript", "inspector.js": "text/javascript", "retention.js": "text/javascript", "style.css": "text/css"}[file]; mime != "" && r.Method == http.MethodGet {
			data, err := assets.ReadFile(file)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			h.Set("Content-Type", mime+"; charset=utf-8")
			w.Write(data)
			return
		}
		if len(r.Header.Values("Authorization")) != 1 || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+key)) != 1 {
			w.WriteHeader(403)
			return
		}
		if !strings.HasPrefix(file, "api/") {
			w.WriteHeader(404)
			return
		}
		view := strings.TrimPrefix(file, "api/")
		if m != nil {
			m.mu.Lock()
			defer m.mu.Unlock()
			if !m.live() {
				w.WriteHeader(403)
				return
			}
			if r.Method == http.MethodPost {
				m.write(w, r, view)
				return
			}
		}
		if view == "projects" {
			if r.URL.RawQuery != "" {
				w.WriteHeader(400)
				return
			}
			h.Set("Content-Type", "application/json")
			if m != nil {
				m.index(w, nil)
				return
			}
			if single != nil {
				json.NewEncoder(w).Encode(map[string]string{"single": single.Name})
				return
			}
			entries, err := workspace.Projects(home)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			json.NewEncoder(w).Encode(map[string]any{"projects": entries})
			return
		}
		db := single
		if single == nil {
			parts := strings.Split(view, "/")
			if len(parts) != 3 || parts[0] != "projects" || !memory.ValidID(parts[1]) {
				w.WriteHeader(404)
				return
			}
			var err error
			if m != nil {
				if !m.selectionMatches(r) || m.selected < 0 || m.grants[m.selected].Choice().ID != parts[1] || m.grants[m.selected].Choice().Status != "registered" {
					w.WriteHeader(403)
					return
				}
				db, err = m.grants[m.selected].OpenRead()
			} else {
				db, err = workspace.OpenID(home, parts[1])
			}
			if err != nil {
				w.WriteHeader(404)
				return
			}
			defer db.Close()
			view = parts[2]
		}
		data, err := read(r, db, view, m != nil)
		switch {
		case errors.Is(err, memory.ErrInvalid):
			w.WriteHeader(400)
		case errors.Is(err, memory.ErrNotFound):
			w.WriteHeader(404)
		case err != nil:
			w.WriteHeader(500)
		default:
			h.Set("Content-Type", "application/json")
			h.Set("X-Project", db.Name)
			json.NewEncoder(w).Encode(data)
		}
	})
}

func accepts(view, field string) bool {
	switch view {
	case "active", "deleted":
		return field == "q" || field == "offset"
	case "pending":
		return field == "offset"
	case "timeline":
		return field == "id" || field == "offset"
	case "history":
		return field == "id"
	default:
		return false
	}
}

func read(r *http.Request, db *memory.Store, view string, managed bool) (any, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, memory.ErrInvalid
	}
	for k, values := range q {
		if len(values) != 1 || !accepts(view, k) {
			return nil, memory.ErrInvalid
		}
	}
	ctx := r.Context()
	// The extra row tells the UI whether another page exists.
	f := memory.Filter{Limit: 21, Q: q.Get("q"), Deleted: view == "deleted"}
	if q.Has("offset") {
		f.Offset, err = strconv.Atoi(q.Get("offset"))
		if err != nil {
			return nil, memory.ErrInvalid
		}
	}
	switch view {
	case "retention":
		return db.Retention(ctx)
	case "inspect", "inspect-decay":
		// Leave query text out of request URLs, history and referrers.
		const field = "X-Mnemic-Query"
		if len(r.Header.Values(field)) > 1 || len(r.Header.Get(field)) > 12000 || r.URL.RawQuery != "" {
			return nil, memory.ErrInvalid
		}
		text, err := url.PathUnescape(r.Header.Get(field))
		if err != nil {
			return nil, memory.ErrInvalid
		}
		if view == "inspect-decay" {
			return db.InspectDecay(ctx, text)
		}
		return db.Inspect(ctx, text)
	case "profile":
		snapshot, err := db.Profile(ctx, 0)
		if errors.Is(err, memory.ErrNotFound) {
			return nil, nil // No profile has been published yet.
		}
		return snapshot, err
	case "timeline":
		return db.ActiveTimeline(ctx, q.Get("id"), f)
	case "history":
		return db.History(ctx, q.Get("id"))
	case "active", "deleted":
		if managed {
			return db.ManagedList(ctx, f)
		}
		return db.List(ctx, f)
	case "pending":
		return db.ReviewCards(ctx, f)
	default:
		return nil, memory.ErrNotFound
	}
}
