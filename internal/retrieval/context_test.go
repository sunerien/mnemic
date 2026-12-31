package retrieval

import (
	"math"
	"reflect"
	"strings"
	"testing"
)

func contextSample(id, text string, score float64) ContextItem {
	return ContextItem{ID: id, EvidenceID: "ev-" + id, Value: text, Relevance: score, Kind: "fact", AgeDays: 42}
}

func TestTaskContextFitsWholeEntries(t *testing.T) {
	high := contextSample("a", strings.Repeat("long ", 80), 1)
	small := contextSample("b", "中文\n[8] 😀", 0.75)
	exact := `[1] "中文\n[8] 😀"`
	n := (len(exact) + 2) / 3
	input := []ContextItem{high, small}
	for _, policy := range []string{"prefix", "task"} {
		for _, limit := range []int{0, n - 1, n, n + 1} {
			got, err := SelectContext(input, policy, limit)
			if err != nil || got.Tokens > limit || got.Tokens != (len(got.Text)+2)/3 || got.Report.Considered != 2 {
				t.Fatal(got, err)
			}
			if policy == "task" && limit >= n {
				if got.Text != exact || got.Tokens != n || len(got.IDs) != 1 || got.IDs[0] != "b" || len(got.Report.Omissions) != 1 || got.Report.Omissions[0].EvidenceID != "ev-a" || got.Report.Counts["budget"] != 1 {
					t.Fatal(got)
				}
			} else if got.Text != "" || got.Tokens != 0 || len(got.IDs) != 0 || len(got.Report.Omissions) != 2 {
				t.Fatal(got)
			}
		}
	}
	if got, err := SelectContext(nil, "task", 1); err != nil || len(got.IDs) != 0 || got.Text != "" {
		t.Fatal(got, err)
	}
	if got, err := SelectContext([]ContextItem{contextSample("a", "a", 1), contextSample("b", "b", 1)}, "task", 5); err != nil || got.Text != `[1] "a"`+"\n"+`[2] "b"` || got.Tokens != 5 {
		t.Fatal(got, err)
	}
}

func TestTaskPriorityAndDedupe(t *testing.T) {
	a := contextSample("a", "Policy for network access", 1)
	for _, modify := range []func(*ContextItem){
		func(b *ContextItem) { b.Pinned = true }, func(b *ContextItem) { b.Kind = "constraint" }, func(b *ContextItem) { b.AgeDays = 1 }, func(b *ContextItem) { b.Prerequisite = true }, func(b *ContextItem) { b.Replacement = true },
	} {
		b := contextSample("b", "Policy for network access", 1)
		modify(&b)
		for _, pair := range [][]ContextItem{{a, b}, {b, a}} {
			got, err := SelectContext(pair, "task", 40)
			if err != nil || !reflect.DeepEqual(got.IDs, []string{"b"}) || got.Report.Counts["duplicate"] != 1 {
				t.Fatal(got, err)
			}
		}
	}
	b := contextSample("b", "other", 1)
	other := []ContextItem{b, a}
	result, err := SelectContext(other, "task", 100)
	if err != nil || other[0] != b || !reflect.DeepEqual(result.IDs, []string{"a", "b"}) {
		t.Fatal(result, err)
	}
	many := []ContextItem{}
	for _, id := range []string{"h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r"} {
		many = append(many, contextSample(id, id, 1))
	}
	many = append(many, contextSample("a", "last", .5))
	res, err := SelectContext(many, "task", 100)
	if err != nil || len(res.IDs) != 5 || res.IDs[0] != "h" || res.Report.Counts["item_limit"] != 7 {
		t.Fatal(res, err)
	}
	for _, bad := range [][]ContextItem{{a, a}, make([]ContextItem, 21), {contextSample("x", "bad", math.Inf(1))}} {
		if _, err := SelectContext(bad, "task", 100); err == nil {
			t.Fatal("invalid pool")
		}
	}
}
