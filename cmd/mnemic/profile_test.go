package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestProfileCommands(t *testing.T) {
	call := runner(t)
	var r memory.Receipt
	if err := json.Unmarshal([]byte(call("retain --key db --confirm", "SQLite", true)), &r); err != nil {
		t.Fatal(err)
	}
	id := r.Decisions[0].BeliefID
	for _, cmd := range []string{"profile-set --id " + id + " --include", "profile-set --id " + id + " --confirm", "profile-set --id " + id + " --include --exclude --confirm", "profile --revision -1", "profile-history --limit 0"} {
		call(cmd, "", false)
	}
	call("profile-set --id "+id+" --include --confirm", "", true)
	if !strings.Contains(call("consolidate", "", true), `"committed":false`) {
		t.Fatal("requires approval")
	}
	call("profile", "", false)
	call("consolidate --confirm", "", true)
	for _, cmd := range []string{"profile", "profile --revision 1", "profile-history --limit 1"} {
		if !strings.Contains(call(cmd, "", true), `"revision":1`) {
			t.Fatal(cmd)
		}
	}
	var out bytes.Buffer
	if err := run(t.Context(), strings.Fields("profile --project demo --markdown"), nil, &out); err != nil || !strings.Contains(out.String(), "## Technology stack") || !strings.Contains(out.String(), "SQLite") {
		t.Fatal(out.String(), err)
	}
	call("profile-set --id "+id+" --exclude --confirm", "", true)
	if strings.Contains(call("profile", "", true), "SQLite") {
		t.Fatal("selection leaked")
	}
}
func TestPurgeCommand(t *testing.T) {
	call := runner(t)
	var r memory.Receipt
	if err := json.Unmarshal([]byte(call("retain --confirm", "purge this", true)), &r); err != nil {
		t.Fatal(err)
	}
	by := " --id " + r.Decisions[0].BeliefID
	call("purge"+by+" --confirm", "", false)
	call("delete"+by+" --confirm", "", true)
	call("purge"+by, "", false)
	call("purge"+by+" --confirm", "", true)
	call("restore"+by+" --confirm", "", false)
}
func TestLineageCommand(t *testing.T) {
	call := runner(t)
	var r memory.Receipt
	if err := json.Unmarshal([]byte(call("retain --key choice --confirm", "one", true)), &r); err != nil {
		t.Fatal(err)
	}
	by := " --id " + r.Decisions[0].BeliefID + " --evidence-id " + r.EvidenceID
	if !strings.Contains(call("lineage"+by, "", true), "one") {
		t.Fatal("missing anchor")
	}
	call("lineage"+by+" --depth 0", "", false)
}
