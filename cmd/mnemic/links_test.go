package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestDecisionLinksCLI(t *testing.T) {
	call := runner(t)
	put := func(key, body string) (string, string) {
		var r memory.Receipt
		if err := json.Unmarshal([]byte(call("retain --key "+key+" --confirm", body, true)), &r); err != nil {
			t.Fatal(err)
		}
		return r.Decisions[0].BeliefID, r.EvidenceID
	}
	a, e := put("decision", "Choose embedded storage")
	b, f := put("requirement", "Network unavailable")
	args := "link --id " + a + " --evidence-id " + e + " --relation depends_on --target " + b + " --target-evidence " + f
	call(args, "", false)
	call(strings.Replace(args, e, f, 1)+" --confirm", "", false)
	var edge struct {
		ID string
		At string `json:"created_at"`
	}
	if err := json.Unmarshal([]byte(call(args+" --confirm", "", true)), &edge); err != nil || !memory.ValidID(edge.ID) {
		t.Fatal(err, edge)
	}
	call(args+" --confirm", "", false)
	from := "links --id " + b
	for _, bad := range []string{" --depth 0", " --depth 4", " --limit 51", " --limit -1", " --known-at=", " --known-at today"} {
		call(from+bad, "", false)
	}
	raw := "recall --hybrid --query embedded"
	if got := call(raw, "", true); strings.Contains(got, b) {
		t.Fatal("default recall expanded")
	}
	call("recall --query embedded --links", "", false)
	call(raw+" --links --replay", "", false)
	for _, q := range []string{raw + " --links", from + " --depth 2 --limit 1"} {
		got := call(q, "", true)
		if !strings.Contains(got, edge.ID) || !strings.Contains(got, f) || strings.Contains(got, "Network unavailable") || !strings.Contains(got, "depends_on") {
			t.Fatal(got)
		}
	}
	remove := "unlink --id " + edge.ID
	call(remove, "", false)
	call(remove+" --confirm", "", true)
	call(remove+" --confirm", "", false)
	if !strings.Contains(call(from, "", true), `"links":[]`) || !strings.Contains(call(from+" --known-at "+edge.At, "", true), edge.ID) {
		t.Fatal("wrong relationship interval")
	}
	if !strings.Contains(call("get --id "+b, "", true), "Network unavailable") {
		t.Fatal("unlink changed memory")
	}
}
