package memory

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestInspectNoMutationOrPriorEvidenceLeak(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "inspect", true)
	ctx := t.Context()
	info, err := s.Inspect(ctx, "needle")
	if err != nil || info.Reason != "empty_project" || info.Sample != nil || info.Result == nil || !info.Result.Abstained {
		t.Fatal(info, err)
	}
	first := keep(t, s, "outdated", "topic")
	traced := SearchOptions{Hybrid: true, Confirm: true, Trace: true}
	if _, err := s.Search(ctx, "topic", traced); err != nil {
		t.Fatal(err)
	}
	p := keep(t, s, "replacement", "topic")
	if err := s.Review(ctx, p.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	keep(t, s, "private proposal", "topic")
	d := keep(t, s, "hidden", "archived")
	if _, err := s.SetDeleted(ctx, d.Decisions[0].BeliefID, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Search(ctx, "noplace", traced); err != nil {
		t.Fatal(err)
	}
	current, err := s.Inspect(ctx, "topic")
	if err != nil || current.Active != 1 || current.Deleted != 1 || current.Pending != 1 || current.Conflicts != 1 || current.Bytes <= 0 || current.Sample == nil || current.Sample.Requests != 2 || current.Sample.Matched != 1 || current.Sample.Hits[current.Result.Memories[0].EvidenceID] != 0 {
		t.Fatal(current, err)
	}
	raw, _ := json.Marshal(current)
	for _, marker := range []string{"outdated", "private proposal", "hidden", first.EvidenceID} {
		if strings.Contains(string(raw), marker) {
			t.Fatal("disclosed historical data")
		}
	}
	for query, want := range map[string]string{"outdated": "no_match", "hidden": "no_match", "!!!": "no_terms"} {
		v, err := s.Inspect(ctx, query)
		if err != nil || !v.Result.Abstained || v.Reason != want {
			t.Fatal(query, v, err)
		}
	}
	for i := 0; i < 8; i++ {
		keep(t, s, fmt.Sprintf("needle value%d", i), fmt.Sprintf("item%d", i))
	}
	q := "needle item1"
	baseline, err := s.Search(ctx, q, traced)
	if err != nil {
		t.Fatal(err)
	}
	baseline.TraceID = ""
	changes := func() int {
		var n int
		if err := s.db.QueryRow("SELECT total_changes()").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := changes()
	for range 3 {
		info, err = s.Inspect(ctx, q)
		if err != nil || info.Candidates != 8 || info.Reason != "top_five" || !reflect.DeepEqual(baseline, *info.Result) || len(info.Result.Memories) != 5 || info.Sample.Hits[info.Result.Memories[0].EvidenceID] != 1 {
			t.Fatal(info, err)
		}
	}
	next, err := s.Search(ctx, q, SearchOptions{Hybrid: true})
	if err != nil || !reflect.DeepEqual(next, baseline) || before != changes() {
		t.Fatal("inspection changed ranking or database", err)
	}
}

func TestInspectorTieBreakMatchesHybridSearch(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "ties", true)
	n := 0
	s.recordID = func() string { n++; return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }
	// Entity favors the lower ID. Keyword rank favors the shorter text.
	keep(t, s, "a longer piece of source material for the first record", "alpha")
	keep(t, s, "short", "beta")
	want, err := s.Search(t.Context(), "alpha beta", SearchOptions{Hybrid: true})
	if err != nil || len(want.Ranking) != 2 || want.Ranking[0].Score != want.Ranking[1].Score || want.Ranking[0].ID >= want.Ranking[1].ID {
		t.Fatal(err, want)
	}
	actual, err := s.Inspect(t.Context(), "alpha beta")
	if err != nil || !reflect.DeepEqual(want, *actual.Result) {
		t.Fatal(err, actual)
	}
}

func TestInspectUsesBoundedValidSample(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "stats", true)
	ctx := t.Context()
	keep(t, s, "data", "local")
	opt := SearchOptions{Hybrid: true, Confirm: true, Trace: true}
	if _, err := s.Search(ctx, "data", opt); err != nil {
		t.Fatal(err)
	}
	for range 100 {
		if _, err := s.Search(ctx, "missing", opt); err != nil {
			t.Fatal(err)
		}
	}
	info, err := s.Inspect(ctx, "")
	if err != nil || info.Result != nil || info.Sample == nil || info.Sample.Requests != 100 || info.Sample.Matched != 0 || info.Sample.First == "" || info.Sample.Last == "" {
		t.Fatal(info, err)
	}
	if _, err := s.db.Exec(`UPDATE recall_trace SET snapshot=json_set(snapshot,'$.at','poison'),at='poison' WHERE seq=(SELECT max(seq) FROM recall_trace)`); err != nil {
		t.Fatal(err)
	}
	info, err = s.Inspect(ctx, "local")
	if err != nil || info.Sample != nil || info.Result.Abstained {
		t.Fatal("invalid telemetry treated as data or blocked inspection")
	}
}
