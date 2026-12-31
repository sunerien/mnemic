package memory

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestTaskSelectionWithVerifiedLinks(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "offline", true)
	ctx := t.Context()
	before := keep(t, s, "build choice private AAA", "prior")
	after := keep(t, s, "build choice private BBB", "newer")
	edge := mustLink(t, s, linkInput(after, before, "supersedes"))
	if err := s.SetProfile(ctx, edge.TargetID, true, true); err != nil {
		t.Fatal(err)
	}
	budget := 14
	o := SearchOptions{Hybrid: true, ContextPolicy: "task", Budget: &budget}
	changes := func() int {
		var n int
		if err := s.db.QueryRow("SELECT total_changes()").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	t0 := time.Now().UTC()
	run := func() SearchResult {
		t.Helper()
		r, err := s.search(ctx, "build", o, nil, t0)
		if err != nil || r.Selection == nil || r.Tokens == nil || *r.Tokens != (len(r.Context)+2)/3 || *r.Tokens > budget || len(r.Memories) != 1 || len(r.Ranking) != 1 || r.Memories[0].ID != r.Ranking[0].ID || !strings.Contains(r.Context, r.Memories[0].CurrentValue) {
			t.Fatal(err, r)
		}
		return r
	}
	n := changes()
	first := run()
	if first.Memories[0].EvidenceID != after.EvidenceID || !reflect.DeepEqual(run(), first) || changes() != n {
		t.Fatal("pin won over replacement, unstable order or write", first)
	}
	o.Trace, o.Confirm = true, true
	run()
	trace, err := s.Traces(ctx, Filter{Limit: 10})
	if err != nil || len(trace) != 1 || trace[0].Selection == nil || trace[0].Selection.Counts["budget"] != 1 || trace[0].Selection.Omissions[0].EvidenceID != before.EvidenceID || trace[0].Hits[0].EvidenceID != after.EvidenceID {
		t.Fatal(trace, err)
	}
	data, _ := json.Marshal(trace)
	if strings.Contains(string(data), "build") || strings.Contains(string(data), "private") {
		t.Fatal("trace leaked content")
	}
	o.Trace, o.Confirm = false, false
	pending := keep(t, s, "build competing pending", "prior")
	if r := run(); r.Memories[0].EvidenceID != after.EvidenceID || strings.Contains(r.Context, "pending") {
		t.Fatal(r)
	}
	if err := s.Review(ctx, pending.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	if r := run(); r.Memories[0].EvidenceID != pending.EvidenceID {
		t.Fatal("stale supersession applied after correction", r)
	}
	if _, err = s.SetDeleted(ctx, edge.TargetID, true, true); err != nil {
		t.Fatal(err)
	}
	if r := run(); r.Memories[0].EvidenceID != after.EvidenceID || r.Selection.Considered != 1 {
		t.Fatal("hidden endpoint", r)
	}
}

func TestTaskContextBeyondPrefixAndReplay(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "candidates", true)
	ctx := t.Context()
	for i := 0; i < 6; i++ {
		keep(t, s, strings.Repeat("probe ", 100), "probe"+string(rune('a'+i)))
	}
	hit := keep(t, s, "probe 目标", "storage")
	budget := 15
	opts := SearchOptions{ContextPolicy: "task", Budget: &budget, Hybrid: true}
	r, err := s.Search(ctx, "probe", opts)
	if err != nil || len(r.Memories) != 1 || r.Memories[0].EvidenceID != hit.EvidenceID || r.Selection.Counts["budget"] != 6 {
		t.Fatal(r, err)
	}
	opts.ContextPolicy = "prefix"
	pre, err := s.Search(ctx, "probe", opts)
	if err != nil || !pre.Abstained || pre.Selection.Counts["prefix_stopped"] != 6 || pre.Context != "" {
		t.Fatal(err, pre)
	}
	opts.ContextPolicy = "task"
	r, err = s.Search(ctx, "absent", opts)
	if err != nil || !r.Abstained || r.Selection.Considered != 0 || r.Tokens == nil || *r.Tokens != 0 {
		t.Fatal(r, err)
	}
	old, err := s.Observe(ctx, sample("SQLite"), "USER_EXPLICIT", true)
	if err != nil {
		t.Fatal(err)
	}
	now := sample("Redis")
	now.Valid = now.Valid.Add(time.Hour)
	if _, err = s.Observe(ctx, now, "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	opts.Replay = true
	opts.Window.ValidAt = now.Valid.Add(-time.Minute)
	r, err = s.Search(ctx, "stack", opts)
	if err != nil || len(r.Memories) != 1 || r.Memories[0].EvidenceID != old.EvidenceID || !strings.Contains(r.Context, "SQLite") || strings.Contains(r.Context, "Redis") {
		t.Fatal(r, err)
	}
}

func TestSelectionTraceNeverReturnsUnverifiedExplanation(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "privacy", true)
	keep(t, s, "private instruction", "confidential")
	ctx := t.Context()
	budget := 1
	r, err := s.Search(ctx, "confidential", SearchOptions{Hybrid: true, Trace: true, Confirm: true, ContextPolicy: "task", Budget: &budget})
	if err != nil || !r.Abstained || r.Selection.Counts["budget"] != 1 {
		t.Fatal(r, err)
	}
	if _, err := s.Traces(ctx, Filter{Limit: 1}); err != nil {
		t.Fatal(err)
	}
	var original string
	if err := s.db.QueryRow("SELECT snapshot FROM recall_trace").Scan(&original); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"$.selection.omissions[0].id", "$.selection.omissions[0].reason", "$.selection.estimator", "$.selection.counts.raw"} {
		var value any = "raw private text"
		if path == "$.selection.counts.raw" {
			value = 1
		}
		if _, err := s.db.Exec("UPDATE recall_trace SET snapshot=json_set(?,?,?)", original, path, value); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Traces(ctx, Filter{Limit: 1}); err == nil {
			t.Fatal("unverified selection returned", path)
		}
	}
}
