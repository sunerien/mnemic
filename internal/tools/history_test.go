package tools

import (
	"encoding/json"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/memory/admission"
	"path/filepath"
	"strings"
	"testing"
)

func TestOptionalHistoryTools(t *testing.T) {
	ctx := t.Context()
	db, err := memory.Open(filepath.Join(t.TempDir(), "db"), "p", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	put, err := db.Retain(ctx, "SQLite", "db", true)
	if err != nil {
		t.Fatal(err)
	}
	id := put.Decisions[0].BeliefID
	if err = db.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Consolidate(ctx, true); err != nil {
		t.Fatal(err)
	}
	a, b := mcp.NewInMemoryTransports()
	srv, err := WithOptions(db, Options{History: true}).Connect(ctx, a, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	tools, err := c.ListTools(ctx, nil)
	if err != nil || len(tools.Tools) != 13 {
		t.Fatal(tools, err)
	}
	for _, x := range tools.Tools {
		if x.Name != "retain" && x.Name != "delete_memory" && (!x.Annotations.ReadOnlyHint || *x.Annotations.OpenWorldHint) {
			t.Fatal(x)
		}
	}
	call := func(name, args, expected string, fail bool) string {
		t.Helper()
		r, err := c.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: json.RawMessage(args)})
		if err != nil || r.IsError != fail {
			t.Fatal(name, r, err)
		}
		data := r.Content[0].(*mcp.TextContent).Text
		if !strings.Contains(data, expected) {
			t.Fatal(name, data)
		}
		return data
	}
	key := `"id":"` + id + `"`
	call("memory_links", "{"+key+"}", `"links":[]`, false)
	call("memory_links", "{"+key+`,"known_at":"tomorrow"}`, "INVALID_INPUT", true)
	call("memory_links", "{"+key+`,"project":"elsewhere"}`, "INVALID_INPUT", true)
	call("memory_links", "{"+key+`,"depth":4}`, "INVALID_INPUT", true)
	call("memory_links", "{"+key+`,"limit":51}`, "INVALID_INPUT", true)
	call("get_profile", "{}", "SQLite", false)
	call("get_profile", `{"revision":1}`, "SQLite", false)
	call("get_profile", `{"revision":-1}`, "INVALID_INPUT", true)
	call("get_profile", `{"project":"other"}`, "INVALID_INPUT", true)
	call("memory_lineage", "{"+key+`,"evidence_id":"`+put.EvidenceID+`","depth":2}`, "SQLite", false)
	call("memory_lineage", "{"+key+`,"evidence_id":"`+id+`","depth":1}`, "CONFLICT", true)
	call("memory_lineage", "{"+key+`,"evidence_id":"`+put.EvidenceID+`","depth":3}`, "INVALID_INPUT", true)
	call("memory_timeline", "{"+key+"}", put.EvidenceID, false)
	call("memory_timeline", "{"+key+`,"limit":1,"offset":1}`, "[]", false)
	call("replay_memory", "{"+key+`,"valid_at":"1999-01-01T00:00:00Z"}`, `"selected":null`, false)
	call("replay_memory", "{"+key+"}", "SQLite", false)
	call("recall_at", `{"query":"db","known_at":"1999-01-01T00:00:00Z"}`, `"abstained":true`, false)
	call("recall_at", `{"query":"db","known_at":"2999-01-01T00:00:00Z"}`, "SQLite", false)
	for _, bad := range []string{`{"query":"db"}`, `{"query":"db","valid_at":"tomorrow"}`, `{"query":"db","known_at":"0001-01-01T00:00:00Z"}`, `{"query":"db","project":"alt"}`, `{"query":"db","without_authority":true}`} {
		call("recall_at", bad, "INVALID_INPUT", true)
	}
	other, err := db.Retain(ctx, "retired-private", "other", true)
	if err != nil {
		t.Fatal(err)
	}
	before, err := db.Get(ctx, other.Decisions[0].BeliefID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Observe(ctx, memory.Candidate{Key: "other", Intent: "RETRACT", Input: admission.Input{Value: "withdrawn", Kind: "fact", Confidence: 1, Importance: 1}}, "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	call("replay_memory", `{"id":"`+before.ID+`","known_at":"1999-01-01T00:00:00Z"}`, "NOT_FOUND", true)
	call("memory_timeline", `{"id":"`+before.ID+`"}`, "NOT_FOUND", true)
	if _, err = db.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"memory_timeline", "replay_memory"} {
		call(op, "{"+key+"}", "NOT_FOUND", true)
	}
	if strings.Contains(call("get_profile", "{}", `"unavailable":1`, false), "SQLite") {
		t.Fatal("deleted")
	}
}
