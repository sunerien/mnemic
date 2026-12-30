package main

import (
	"github.com/sunerien/mnemic/internal/memory"
	"reflect"
	"testing"
)

func TestMetrics(t *testing.T) {
	var m metrics
	results := []memory.Memory{{Key: "first"}, {Key: "second"}}
	m.add("second", results)
	m.add("first", results)
	m.add("missing", nil)
	m.add("", nil)
	m.add("", results)
	s := m.report()
	if s.Top1 != 1.0/3 || s.Recall5 != 2.0/3 || s.MRR5 != .5 || s.Abstention != .5 {
		t.Fatal(s)
	}
}
func TestOfflineComparison(t *testing.T) {
	t.Setenv("MNEMIC_LOCAL_MODELS", "invalid")
	t.Setenv("MNEMIC_HOME", "do-not-use")
	if _, err := experiment(t.Context(), true); err == nil {
		t.Fatal("invalid configuration accepted")
	}
	a, err := experiment(t.Context(), false)
	if err != nil {
		t.Fatal(err)
	}
	b, err := experiment(t.Context(), false)
	if err != nil || !reflect.DeepEqual(a, b) {
		t.Fatal("unstable comparison", err, a, b)
	}
	if a.Mode != "synthetic" || a.Documents < 10 || a.Positive < 12 || a.Negative < 3 || len(a.Runs) != 5 || a.ColdInputs != a.Documents || a.WarmInputs != 0 {
		t.Fatal(a)
	}
	if a.Runs["rrf"].Recall5 <= a.Runs["keyword"].Recall5 || a.Runs["vector"].Recall5 == 0 || a.Runs["reranked"].Top1 == 0 {
		t.Fatal(a)
	}
}
