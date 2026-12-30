package memory

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/provider"
)

type embedLog struct {
	mu       sync.Mutex
	requests [][]string
	respond  func(int, []string) [][]float64
	server   *httptest.Server
}

func fakeEmbed(t *testing.T) *embedLog {
	t.Helper()
	log := &embedLog{}
	log.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Input []string }
		if r.URL.Path != "/v1/embeddings" || json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Input) == 0 {
			t.Error("invalid embedding request")
			w.WriteHeader(400)
			return
		}
		log.mu.Lock()
		log.requests = append(log.requests, body.Input)
		n := len(log.requests)
		custom := log.respond
		log.mu.Unlock()
		var vectors [][]float64
		if custom != nil {
			vectors = custom(n, body.Input)
		} else {
			for _, text := range body.Input {
				v := []float64{0, 1}
				if strings.Contains(text, "bicycle") || strings.Contains(text, "bike") {
					v = []float64{1, 0}
				}
				vectors = append(vectors, v)
			}
		}
		if vectors == nil {
			w.WriteHeader(503)
			return
		}
		data := []map[string]any{}
		for i, v := range vectors {
			data = append(data, map[string]any{"index": i, "embedding": v})
		}
		json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	t.Cleanup(log.server.Close)
	return log
}
func (l *embedLog) options(t *testing.T, name string) SearchOptions {
	t.Helper()
	c, err := provider.Parse(fmt.Sprintf(`{"base":%q,"embed":%q}`, l.server.URL, name))
	if err != nil {
		t.Fatal(err)
	}
	return SearchOptions{Hybrid: true, Models: c}
}
func (l *embedLog) inputs() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Concat(l.requests...)
}
func TestSemanticRestart(t *testing.T) {
	ctx := t.Context()
	home := filepath.Join(t.TempDir(), "data")
	log := fakeEmbed(t)
	opt := log.options(t, "one")
	s := open(t, home, "atlas", true)
	id := keep(t, s, "bicycle", "transport").Decisions[0].BeliefID
	keep(t, s, "tea", "drink")
	if basic, err := s.Recall(ctx, "bike"); err != nil || !basic.Abstained {
		t.Fatal(basic, err)
	}
	for i := range 2 {
		r, err := s.Search(ctx, "bike", opt)
		if err != nil || len(r.Memories) != 1 || r.Memories[0].ID != id || r.Ranking[0].Components[0].Route != "vector" {
			t.Fatal(i, r, err)
		}
		if i == 0 {
			s.Close()
			s = open(t, home, "atlas", false)
		}
	}
	if got := log.inputs(); len(got) != 4 || got[3] != "bike" {
		t.Fatalf("restart should embed only query, got %v", got)
	}
	keep(t, s, "bicycle", "transport")
	p := keep(t, s, "bus", "transport").Decisions[0].PendingID
	if _, err := s.Search(ctx, "bike", opt); err != nil || len(log.inputs()) != 5 {
		t.Fatal(err, log.inputs())
	}
	if err := s.Review(ctx, p, true, true); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Search(ctx, "bike", opt); err != nil || !r.Abstained || len(log.inputs()) != 7 || !slices.Contains(log.inputs()[5:], "transport = bus") {
		t.Fatal(r, err, log.inputs())
	}
	if _, err := s.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Search(ctx, "bus", opt); err != nil || len(r.Memories) != 1 || r.Memories[0].Key != "drink" || len(log.inputs()) != 8 {
		t.Fatal(r, err, log.inputs())
	}
	if _, err := s.SetDeleted(ctx, id, false, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Search(ctx, "bike", opt); err != nil || len(log.inputs()) != 10 {
		t.Fatal(err, log.inputs())
	}
	if _, err := s.Search(ctx, "bike", log.options(t, "other")); err != nil || len(log.inputs()) != 13 {
		t.Fatal(err, log.inputs())
	}
	if _, err := s.Search(ctx, "bike", opt); err != nil || len(log.inputs()) != 14 {
		t.Fatal(err, log.inputs())
	}
}
func TestSemanticLargeProject(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "data"), "large", true)
	log := fakeEmbed(t)
	opt := log.options(t, "one")
	for i := range 160 {
		keep(t, s, strings.Repeat("a", 800), fmt.Sprintf("doc%d", i))
	}
	id := keep(t, s, "bicycle", "target").Decisions[0].BeliefID
	r, err := s.Search(ctx, "bike", opt)
	if err != nil || len(r.Memories) != 1 || r.Memories[0].ID != id || len(log.inputs()) != 162 {
		t.Fatal(err, len(log.inputs()))
	}
	log.mu.Lock()
	defer log.mu.Unlock()
	for _, req := range log.requests {
		if len(req) > 129 || len(strings.Join(req, "")) > 65536+4000 {
			t.Fatal("unbounded batch")
		}
	}
}
func TestSemanticStaleWrite(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "demo", true)
	id := keep(t, s, "bicycle", "vehicle").Decisions[0].BeliefID
	log := fakeEmbed(t)
	log.respond = func(_ int, texts []string) [][]float64 {
		if _, err := s.SetDeleted(t.Context(), id, true, true); err != nil {
			t.Error(err)
		}
		return [][]float64{{1, 0}, {1, 0}}
	}
	if r, err := s.Search(t.Context(), "bike", log.options(t, "one")); !errors.Is(err, ErrConflict) || len(r.Memories) != 0 {
		t.Fatal(r, err)
	}
	var count int
	if err := s.db.QueryRow("SELECT count(*) FROM memory_vectors").Scan(&count); err != nil || count != 0 {
		t.Fatal(err, count)
	}
}
func TestDimensionChange(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "store"), "demo", true)
	keep(t, s, "bicycle", "transport")
	log := fakeEmbed(t)
	log.respond = func(n int, in []string) [][]float64 {
		out := make([][]float64, len(in))
		for i := range out {
			out[i] = []float64{1, 0}
			if n == 2 {
				out[i] = []float64{1, 0, 0}
			}
		}
		return out
	}
	opt := log.options(t, "one")
	if _, err := s.Search(t.Context(), "bike", opt); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Search(t.Context(), "bike", opt); err == nil || !r.Abstained && len(r.Memories) != 0 {
		t.Fatal("dimension drift", r, err)
	}
	if r, err := s.Search(t.Context(), "bike", opt); err != nil || r.Abstained || len(log.inputs()) != 4 {
		t.Fatal(err, r)
	}
}

func TestSemanticRetry(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "demo", true)
	for i := range 40 {
		keep(t, s, strings.Repeat("b", 3000), fmt.Sprintf("doc%d", i))
	}
	log := fakeEmbed(t)
	log.respond = func(n int, in []string) [][]float64 {
		if n == 2 {
			return nil
		}
		out := make([][]float64, len(in))
		for i := range out {
			out[i] = []float64{1, 0}
		}
		return out
	}
	opt := log.options(t, "model")
	if r, err := s.Search(t.Context(), "bike", opt); err == nil || len(r.Memories) > 0 {
		t.Fatal(r, err)
	}
	var committed int
	if err := s.db.QueryRow("SELECT count(*) FROM memory_vectors").Scan(&committed); err != nil || committed < 1 || committed >= 40 {
		t.Fatal(committed, err)
	}
	n := len(log.inputs())
	if r, err := s.Search(t.Context(), "bike", opt); err != nil || r.Abstained || len(log.inputs())-n != 41-committed {
		t.Fatal(err, r.Abstained, len(log.inputs())-n)
	}
	if _, err := s.db.Exec("UPDATE memory_vectors SET vector=zeroblob(16)"); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Search(t.Context(), "bike", opt); err == nil || len(r.Memories) != 0 {
		t.Fatal("corrupt cache accepted")
	}
	opt.Weights = map[string]float64{"keyword": 1}
	n = len(log.inputs())
	if _, err := s.Search(t.Context(), "bike", opt); err != nil || len(log.inputs()) != n {
		t.Fatal(err)
	}
}

func TestVectorCutoffDoesNotReindex(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "demo", true)
	keep(t, s, "bicycle", "commute")
	log := fakeEmbed(t)
	log.respond = func(_ int, input []string) [][]float64 {
		out := make([][]float64, len(input))
		for i, v := range input {
			if v == "transport" {
				out[i] = []float64{1, 0}
			} else {
				out[i] = []float64{3, 4}
			}
		}
		return out
	}
	for i, tt := range []struct {
		cutoff  float64
		abstain bool
	}{{.6, false}, {.61, true}, {1, true}, {.1, false}} {
		c, err := provider.Parse(fmt.Sprintf(`{"base":%q,"embed":"one","min_cosine":%g}`, log.server.URL, tt.cutoff))
		if err != nil {
			t.Fatal(err)
		}
		r, err := s.Search(t.Context(), "transport", SearchOptions{Models: c, Hybrid: true})
		if err != nil || r.Abstained != tt.abstain || len(log.inputs()) != i+2 {
			t.Fatal(i, r, err, len(log.inputs()))
		}
	}
	for _, bad := range []string{`"embed":"one","min_cosine":-1`, `"embed":"one","min_cosine":0`, `"embed":"one","min_cosine":1.01`, `"extract":"other","min_cosine":0.3`, `"extract":"other","embed_revision":"v1"`} {
		if _, err := provider.Parse(fmt.Sprintf(`{"base":%q,%s}`, log.server.URL, bad)); err == nil {
			t.Fatal("accepted", bad)
		}
	}
}

func TestVectorRetractionAndScope(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	ctx := t.Context()
	db := open(t, home, "a", true)
	other := open(t, home, "b", true)
	keep(t, other, "secret business decision", "stack")
	log := fakeEmbed(t)
	opt := log.options(t, "model")
	if _, err := db.Observe(ctx, sample("bicycle"), "PROJECT_FILE", true); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Index(ctx, opt.Models, true); err != nil {
		t.Fatal(err)
	}
	if state, err := other.IndexStatus(ctx, opt.Models); err != nil || state.Indexed != 0 || state.Missing != 1 {
		t.Fatal(err, state)
	}
	c := sample("bicycle")
	c.Intent = "RETRACT"
	if _, err := db.Observe(ctx, c, "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	if r, err := db.Search(ctx, "bike", opt); err != nil || !r.Abstained {
		t.Fatal(r, err)
	}
	var count int
	if err := db.db.QueryRow("SELECT count(*) FROM memory_vectors").Scan(&count); err != nil || count != 0 || !slices.Equal(log.inputs(), []string{"stack = bicycle"}) {
		t.Fatal(err, count, log.inputs())
	}
}

func TestVectorRollbackAndConcurrentIndexers(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	ctx := t.Context()
	db := open(t, home, "a", true)
	other := open(t, home, "a", false)
	id := keep(t, db, "bicycle", "commute").Decisions[0].BeliefID
	log := fakeEmbed(t)
	c := log.options(t, "model").Models
	ready := make(chan struct{})
	log.respond = func(n int, _ []string) [][]float64 {
		if n == 2 {
			close(ready)
		}
		select {
		case <-ready:
		case <-time.After(4 * time.Second):
			t.Error("inference blocked by database lock")
		}
		return [][]float64{{1, 0}}
	}
	result := make(chan error, 2)
	for _, s := range []*Store{db, other} {
		go func() { _, err := s.Index(ctx, c, true); result <- err }()
	}
	for range 2 {
		if err := <-result; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.db.Exec("DROP TABLE audit"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetDeleted(ctx, id, true, true); err == nil {
		t.Fatal("expected transaction failure")
	}
	if state, err := db.IndexStatus(ctx, c); err != nil || state.Indexed != 1 || state.Active != 1 || len(log.inputs()) != 2 {
		t.Fatal(err, state)
	}
}
