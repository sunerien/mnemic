package evaluation_test

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
	"github.com/sunerien/mnemic/internal/memory/resolution"
)

// These expected decisions were exported from the TypeScript memory-core
// package before porting the algorithms. Keep the oracle independent of Go.
func TestLegacyOracle(t *testing.T) {
	var oracle struct {
		Sources      map[string]admission.Trust
		Gate, Policy [][]json.RawMessage
	}
	b, err := os.ReadFile("testdata/legacy.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &oracle); err != nil {
		t.Fatal(err)
	}
	if len(oracle.Sources) != 7 || len(oracle.Gate) != 40 || len(oracle.Policy) != 448 {
		t.Fatal("incomplete fixture")
	}
	for k, w := range oracle.Sources {
		a, ok := admission.Source(k)
		if !ok || a != w {
			t.Error(k, a, w)
		}
	}
	decode := func(row []json.RawMessage, values ...any) {
		t.Helper()
		if len(row) != len(values) {
			t.Fatal(len(row))
		}
		for i, r := range row {
			if err := json.Unmarshal(r, values[i]); err != nil {
				t.Fatal(err)
			}
		}
	}
	for i, row := range oracle.Gate {
		var c admission.Input
		var exists bool
		var want string
		var scores [5]float64
		decode(row, &c.Value, &c.Anchored, &c.Confidence, &c.Importance, &c.Kind, &exists, &want, &scores)
		g, err := admission.Evaluate(c, exists)
		if err != nil || g.Action != want || [5]float64{g.Importance, g.Novelty, g.FutureUtility, g.Specificity, g.Confidence} != scores {
			t.Errorf("gate row %d: %+v %v", i, g, err)
		}
	}
	for i, row := range oracle.Policy {
		var in resolution.Event
		var days int
		var enabled bool
		var want resolution.Decision
		decode(row, &in.Source, &in.Intent, &in.Value, &days, &enabled, &want.Action, &want.Reason)
		in.Valid = time.Unix(int64(days)*86400, 0)
		old := resolution.Event{Value: "SQL", Source: "PROJECT_FILE", Valid: time.Unix(0, 0)}
		got, err := resolution.Decide(&old, in, enabled)
		if err != nil || got != want {
			t.Errorf("policy row %d got %+v want %+v", i, got, want)
		}
	}
}

func TestLegacyStructuredValues(t *testing.T) {
	var ref struct {
		Values    []json.RawMessage
		Relations []string
	}
	raw, err := os.ReadFile("testdata/structured.json")
	if err != nil || json.Unmarshal(raw, &ref) != nil || len(ref.Values) != 32 || len(ref.Relations) != 32 {
		t.Fatal(err)
	}
	event := func(v json.RawMessage) resolution.Event {
		return resolution.Event{JSON: true, Value: string(v), Intent: "UPDATE", Valid: time.Unix(100, 0), Source: "PROJECT_FILE"}
	}
	for i, before := range ref.Values {
		if len(ref.Relations[i]) != len(ref.Values) {
			t.Fatal("incomplete oracle", i)
		}
		for j, after := range ref.Values {
			c := event(before)
			got, err := resolution.Decide(&c, event(after), true)
			expected := map[byte]string{'=': "strengthen", '+': "extend", '!': "supersede"}[ref.Relations[i][j]]
			if err != nil || expected == "" || got.Action != expected {
				t.Errorf("%d -> %d: expected %s, got %s, %v", i, j, expected, got.Action, err)
			}
		}
	}
}
