package console

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

type management struct {
	mu              sync.Mutex // One active selection across tabs, including outstanding writes.
	now             func() time.Time
	until           time.Time
	csrf, selection string
	grants          []workspace.Grant
	selected        int
	pending         *proposal
	transfers       workspace.Transfers
}

type proposal struct {
	receipt *transferReceipt
	ticket  string
	until   time.Time
	apply   func(context.Context) (workspace.Grant, error)
}

func newManagement(home string, roots []string, now func() time.Time) (*management, error) {
	grants, err := workspace.ApproveRoots(home, roots)
	if err != nil {
		return nil, err
	}
	return &management{now: now, until: now().Add(15 * time.Minute), csrf: rand.Text(), selection: rand.Text(), selected: -1, grants: grants}, nil
}

func loopback(peer string) bool {
	host, _, err := net.SplitHostPort(peer)
	return err == nil && net.ParseIP(host).IsLoopback()
}

func (m *management) live() bool {
	if m.now().Before(m.until) {
		return true
	}
	m.grants = nil
	m.transfers = workspace.Transfers{}
	m.pending = nil
	m.selected = -1
	return false
}

func (m *management) index(w http.ResponseWriter, receipt *transferReceipt) {
	type entry struct {
		workspace.Choice
		Slot string `json:"slot"`
	}
	items := make([]entry, 0, len(m.grants))
	for i, g := range m.grants {
		if g.Choice().Path != "" {
			items = append(items, entry{g.Choice(), strconv.Itoa(i)})
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"projects": items, "transfer": receipt, "management": map[string]any{
		"backup": m.transfers.CanBackup(), "import": m.transfers.CanImport(),
		"csrf": m.csrf, "selection": m.selection, "selected": strconv.Itoa(m.selected), "remaining_ms": m.until.Sub(m.now()).Milliseconds(),
	}})
}

func matches(r *http.Request, header, want string) bool {
	return len(r.Header.Values(header)) == 1 && subtle.ConstantTimeCompare([]byte(r.Header.Get(header)), []byte(want)) == 1
}

func (m *management) selectionMatches(r *http.Request) bool {
	return matches(r, "X-Mnemic-Selection", m.selection)
}

// Accept a single flat object. Decoding a struct directly would allow
// duplicate fields and case-insensitive matches on security-sensitive IDs.
type fields map[string]string

func readFields(w http.ResponseWriter, r *http.Request) (fields, error) {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return nil, memory.ErrInvalid
	}
	out := fields{}
	for d.More() {
		field, err := d.Token()
		k, ok := field.(string)
		if err != nil || !ok || len(out) >= 16 {
			return nil, memory.ErrInvalid
		}
		if _, exists := out[k]; exists {
			return nil, memory.ErrInvalid
		}
		token, err := d.Token()
		value, ok := token.(string)
		if !ok || err != nil {
			return nil, memory.ErrInvalid
		}
		out[k] = value
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return nil, memory.ErrInvalid
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, memory.ErrInvalid
	}
	return out, nil
}

func (f fields) only(names ...string) bool {
	for k := range f {
		if !slices.Contains(names, k) {
			return false
		}
	}
	return true
}

func (m *management) write(w http.ResponseWriter, r *http.Request, view string) {
	if r.URL.RawQuery != "" || r.URL.ForceQuery || !matches(r, "Origin", "http://"+r.Host) ||
		!matches(r, "X-Mnemic-CSRF", m.csrf) || !matches(r, "Content-Type", "application/json") ||
		len(r.Header.Values("Sec-Fetch-Site")) != 0 && !matches(r, "Sec-Fetch-Site", "same-origin") ||
		view != "manage/revoke" && !m.selectionMatches(r) {
		w.WriteHeader(403)
		return
	}
	f, err := readFields(w, r)
	if err != nil {
		w.WriteHeader(400)
		return
	}
	if !m.live() {
		w.WriteHeader(403)
		return
	}
	var receipt *transferReceipt
	switch view {
	case "manage/revoke":
		if len(f) != 0 {
			w.WriteHeader(400)
			return
		}
		m.until = m.now()
		m.live()
		w.WriteHeader(200)
		return
	case "manage/select":
		i, err := strconv.Atoi(f["slot"])
		if err != nil || strconv.Itoa(i) != f["slot"] || i < 0 || i >= len(m.grants) || m.grants[i].Choice().Path == "" || len(f) != 1 {
			w.WriteHeader(400)
			return
		}
		m.selected = i
	case "manage/preview":
		m.pending = nil
		if m.selected < 0 {
			w.WriteHeader(409)
			return
		}
		m.preview(w, r, f, m.grants[m.selected])
		return
	case "manage/cancel":
		if len(f) != 1 || m.pending == nil || f["ticket"] != m.pending.ticket {
			w.WriteHeader(409)
			return
		}
		m.pending = nil
		w.WriteHeader(200)
		return
	case "manage/confirm":
		p := m.pending
		m.pending = nil
		if len(f) != 1 || p == nil || f["ticket"] != p.ticket || !m.now().Before(p.until) {
			w.WriteHeader(409)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), p.until.Sub(m.now()))
		defer cancel()
		next, err := p.apply(ctx)
		if err != nil {
			w.WriteHeader(409)
			return
		}
		receipt = p.receipt
		m.grants[m.selected] = next
		if next.Choice().Path == "" {
			m.selected = -1
		}
	default:
		w.WriteHeader(404)
		return
	}
	m.pending = nil
	m.selection = rand.Text()
	m.index(w, receipt)
}

func (m *management) preview(w http.ResponseWriter, r *http.Request, f fields, g workspace.Grant) {
	switch f["action"] {
	case "retention", "retention-reset":
		m.previewRetention(w, r, f, g)
		return
	case "backup", "import":
		m.previewTransfer(w, r, f, g)
		return
	case "edit", "delete", "restore", "pin", "unpin", "accept", "reject":
		m.previewMemory(w, r, f, g)
		return
	}
	action, name := f["action"], f["name"]
	if action == "" || !f.only("action", "name") || action != "create" && len(f) != 1 {
		w.WriteHeader(400)
		return
	}
	c, err := g.Preview(action, name)
	if err != nil {
		w.WriteHeader(409)
		return
	}
	m.offer(w, c, action, nil, func(ctx context.Context) (workspace.Grant, error) { return g.Apply(ctx, action, name) })
}

func (m *management) offer(w http.ResponseWriter, c workspace.Choice, action string, details any, apply func(context.Context) (workspace.Grant, error)) {
	if !m.live() {
		w.WriteHeader(403)
		return
	}
	until := m.now().Add(time.Minute)
	if m.until.Before(until) {
		until = m.until
	}
	m.pending = &proposal{ticket: rand.Text(), until: until, apply: apply}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"project": c, "action": action, "ticket": m.pending.ticket, "details": details})
}
