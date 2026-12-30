package memory

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/sunerien/mnemic/internal/provider"
)

func TestHybrid(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "demo", true)
	id := keep(t, s, "always use UTC", "zone").Decisions[0].BeliefID
	keep(t, s, "status", "other")
	r, err := s.Search(t.Context(), "zone", SearchOptions{Hybrid: true, Decay: true, Replay: true})
	if err != nil || len(r.Memories) != 1 || r.Memories[0].ID != id || len(r.Ranking) != 1 || len(r.Ranking[0].Components) != 2 {
		t.Fatal(r, err)
	}
	if _, err = s.Search(t.Context(), "zone", SearchOptions{Hybrid: true, Reinforce: true}); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	if _, err = s.Search(t.Context(), "zone", SearchOptions{Hybrid: true, Reinforce: true, Confirm: true, Decay: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err = s.Search(t.Context(), "zone", SearchOptions{Hybrid: true, Reinforce: true, Confirm: true}); err != nil {
		t.Fatal(err)
	}
	if _, err = s.SetDeleted(t.Context(), id, true, true); err != nil {
		t.Fatal(err)
	}
	r, err = s.Search(t.Context(), "zone", SearchOptions{Hybrid: true})
	if err != nil || !r.Abstained || len(r.Ranking) != 0 {
		t.Fatal(r, err)
	}
}

func TestReplayProjection(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "data"), "project", true)
	first, err := s.Observe(ctx, sample("SQLite"), "USER_EXPLICIT", true)
	if err != nil {
		t.Fatal(err)
	}
	next, err := s.Observe(ctx, sample("Redis"), "DOCUMENT", true)
	if err != nil {
		t.Fatal(err)
	}
	opts := SearchOptions{Hybrid: true, Replay: true, Window: Window{WithoutAuthority: true}}
	result, err := s.Search(ctx, "stack", opts)
	if err != nil || len(result.Memories) != 1 || result.Memories[0].CurrentValue != "Redis" || result.Memories[0].EvidenceID != next.EvidenceID || result.Memories[0].Revision != 0 {
		t.Fatal(result, err)
	}
	opts.Window.ValidAt = sample("x").Valid.Add(-1)
	result, err = s.Search(ctx, "stack", opts)
	if err != nil || !result.Abstained || len(result.Memories) != 0 {
		t.Fatal(result, err)
	}
	row, err := s.Get(ctx, first.Decisions[0].BeliefID)
	if err != nil || row.EvidenceID != first.EvidenceID {
		t.Fatal(row, err)
	}
}

func TestGateAgainstModelOverwrite(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "project", true)
	keep(t, s, "SQLite", "stack")
	a := sample("SQLite is not allowed")
	a.Intent = "ASSERT"
	r, err := s.Observe(t.Context(), a, "AGENT_INFERENCE", true)
	if err != nil || r.Decisions[0].Decision != "PENDING" {
		t.Fatal(r, err)
	}
}

func TestReadReinforcement(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "project", true)
	a := sample("SQLite")
	a.Kind = "fact"
	a.Importance = .4
	r, err := s.Observe(t.Context(), a, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	strength := func() float64 {
		result, err := s.Search(t.Context(), "stack", SearchOptions{Hybrid: true, Decay: true})
		if err != nil || len(result.Ranking) != 1 {
			t.Fatal(result, err)
		}
		return *result.Ranking[0].Projected
	}
	if strength() != .4 || strength() != .4 {
		t.Fatal("read modified salience")
	}
	if _, err = s.Search(t.Context(), "stack", SearchOptions{Hybrid: true, Reinforce: true, Confirm: true}); err != nil {
		t.Fatal(err)
	}
	if strength() != .45 {
		t.Fatal(strength())
	}
	m, err := s.Get(t.Context(), r.Decisions[0].BeliefID)
	if err != nil || m.EvidenceCount != 1 || m.Revision != 1 {
		t.Fatal(m, err)
	}
}

func TestStaleSearch(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "data"), "project", true)
	id := keep(t, s, "confidential", "stack").Decisions[0].BeliefID
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if _, err := s.SetDeleted(r.Context(), id, true, true); err != nil {
			t.Error(err)
		}
		w.Write([]byte(`{"data":[{"index":0,"score":1}]}`))
	}))
	defer srv.Close()
	c, err := provider.Parse(`{"base":"` + srv.URL + `","rerank":"mock"}`)
	if err != nil {
		t.Fatal(err)
	}
	opt := SearchOptions{Hybrid: true, Models: c}
	if _, err = s.Search(t.Context(), "stack password=secret", opt); !errors.Is(err, ErrSecret) || calls.Load() != 0 {
		t.Fatal("secret query was not blocked", err)
	}
	r, err := s.Search(t.Context(), "stack", opt)
	if !errors.Is(err, ErrConflict) || len(r.Memories) != 0 || calls.Load() != 1 {
		t.Fatal(r, err)
	}
}
