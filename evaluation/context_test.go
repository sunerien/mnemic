package evaluation_test

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/retrieval"
)

// Synthetic ranked inputs isolate selection from retrieval quality. Gold IDs
// are consumed only after the production selector has returned.
func TestContextPolicies(t *testing.T) {
	type item = retrieval.ContextItem
	sample := func(id, body, kind string, age int) item {
		return item{ID: id, EvidenceID: "ev-" + id, Kind: kind, Value: body, AgeDays: age}
	}
	a := sample("A", "Use legacy mode", "decision", 45)
	a.Pinned, a.Superseded = true, true
	b := sample("B", "Use strict mode", "decision", 1)
	b.Replacement = true
	needed := sample("D", "Keep snapshots", "fact", 50)
	needed.Prerequisite = true
	dupe := sample("E", "Never upload local project data", "constraint", 20)
	copyOf := dupe
	copyOf.ID = "F"
	copyOf.EvidenceID = "ev-F"
	tasks := []struct {
		name   string
		budget int
		rows   []item
		gold   []string
	}{
		{"long-first", 30, []item{sample("L", strings.Repeat("progress ", 500), "progress", 45), sample("C", "保留本地备份", "constraint", 5), sample("B", "Prefer offline mode", "decision", 3)}, []string{"C", "B"}},
		{"duplicates", 31, []item{dupe, copyOf, sample("G", "Encrypt local backups", "decision", 10)}, []string{"E", "G"}},
		{"changed-rule", 8, []item{a, b}, []string{"B"}},
		{"prerequisite", 7, []item{sample("X", "Build locally", "fact", 50), needed}, []string{"D"}},
		{"freshness", 8, []item{sample("X", "Build complete", "progress", 90), sample("W", "Run new tests", "progress", 2)}, []string{"W"}},
		{"miss-type", 8, []item{sample("A", "Today: test CLI", "progress", 0), sample("X", "Always use UTC", "constraint", 50)}, []string{"A"}},
		{"tiny", 1, []item{sample("B", "Use SQLite", "decision", 1)}, []string{"B"}},
		{"alias", 30, []item{dupe, copyOf}, []string{"E"}},
		{"no-match", 12, nil, nil},
	}
	for _, policy := range []string{retrieval.PrefixPolicy, retrieval.TaskPolicy} {
		hits, gold, cost := 0, 0, 0
		for _, tc := range tasks {
			for i := range tc.rows {
				tc.rows[i].Relevance = 1 / float64(i+1)
			}
			r, err := retrieval.SelectContext(tc.rows, policy, tc.budget)
			if err != nil || r.Tokens != (len(r.Text)+2)/3 || r.Tokens > tc.budget || len(r.IDs)+len(r.Report.Omissions) != len(tc.rows) {
				t.Fatal(policy, tc.name, err, r)
			}
			rev := slices.Clone(tc.rows)
			slices.Reverse(rev)
			replay, err := retrieval.SelectContext(rev, policy, tc.budget)
			if err != nil || !reflect.DeepEqual(r, replay) {
				t.Fatal("unstable selection", tc.name)
			}
			n := 0
			for _, expected := range tc.gold {
				if slices.Contains(r.IDs, expected) {
					n++
				}
			}
			hits += n
			gold += len(tc.gold)
			cost += r.Tokens
			t.Logf("%s %s %d/%d tokens=%d", policy, tc.name, n, len(tc.gold), r.Tokens)
		}
		t.Logf("total %s %d/%d tokens=%d", policy, hits, gold, cost)
		want := map[string][3]int{retrieval.PrefixPolicy: {3, 10, 78}, retrieval.TaskPolicy: {8, 10, 80}}
		if [3]int{hits, gold, cost} != want[policy] {
			t.Fatal("frozen selection changed, review the reported trade-offs")
		}
	}
}
