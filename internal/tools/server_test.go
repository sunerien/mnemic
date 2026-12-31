package tools

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/memory"
)

func TestTools(t *testing.T) {
	ctx := t.Context()
	db, err := memory.Open(filepath.Join(t.TempDir(), "private"), "atlas", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a, b := mcp.NewInMemoryTransports()
	srv, err := New(db).Connect(ctx, a, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	list, err := c.ListTools(ctx, nil)
	if err != nil || len(list.Tools) != 7 {
		t.Fatal(list, err)
	}
	for _, tool := range list.Tools {
		if tool.Annotations == nil || tool.Annotations.ReadOnlyHint == (tool.Name == "retain" || tool.Name == "delete_memory") {
			t.Fatal(tool.Name)
		}
	}
	call := func(name, args string, fail bool, part string) string {
		t.Helper()
		r, err := c.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: json.RawMessage(args)})
		if err != nil || r.IsError != fail || len(r.Content) != 1 {
			t.Fatal(name, r, err)
		}
		s := r.Content[0].(*mcp.TextContent).Text
		if !json.Valid([]byte(s)) || !strings.Contains(s, part) || fail && strings.Contains(s, "private") {
			t.Fatal(name, s)
		}
		return s
	}
	for _, arg := range []string{`{"text":"private"}`, `{"text":"private","confirm":false}`, `{"text":"private","confirm":"true"}`} {
		call("retain", arg, true, "CONFIRMATION_REQUIRED")
	}
	call("retain", `{"text":"private","project":"xx","confirm":true}`, true, "INVALID_INPUT")
	call("retain", `{"text":"password=private","confirm":true}`, true, "SECRET")
	call("list_memories", "{}", false, "[]")
	for _, arg := range []string{`{"limit":0}`, `{"limit":101}`, `{"offset":-1}`, `{"q":null}`, `{"Q":"private"}`, `{"limit":"2"}`, `{"deleted":true}`} {
		call("list_memories", arg, true, "INVALID_INPUT")
	}
	var receipt memory.Receipt
	if err = json.Unmarshal([]byte(call("retain", `{"text":"Prefer Go","key":"stack","confirm":true}`, false, "WRITE")), &receipt); err != nil {
		t.Fatal(err)
	}
	id := receipt.Decisions[0].BeliefID
	arg := `{"id":"` + id + `"}`
	call("get_memory", arg, false, "Prefer Go")
	call("retain", `{"text":"Prefer Rust","key":"stack","confirm":true}`, false, "PENDING")
	call("list_pending", "{}", false, "Prefer Rust")
	call("recall", `{"query":"Go"}`, false, id)
	call("delete_memory", arg, true, "CONFIRMATION_REQUIRED")
	call("delete_memory", `{"id":"`+id+`","confirm":true}`, false, "deleted")
	call("get_memory", arg, true, "NOT_FOUND")
	call("recall", `{"query":"Go"}`, false, `"abstained":true`)
	call("list_pending", "{}", false, "[]")
}

func TestAmbiguousInputs(t *testing.T) {
	for _, raw := range []string{`{"confirm":false,"confirm":true}`, `{"id":"x","id":"y"}`, "[]", "{}{}", `{"q":{}}`, strings.Repeat(" ", 65537) + "{}"} {
		if _, err := fields([]byte(raw), 5); err == nil {
			t.Error("ambiguous payload")
		}
	}
}

func TestResultBounds(t *testing.T) {
	for _, tc := range []struct {
		size int
		fail bool
	}{{(2 << 20) - 2, false}, {(2 << 20) - 1, true}} {
		r := result(strings.Repeat("x", tc.size), nil)
		if r.IsError != tc.fail || len(r.Content[0].(*mcp.TextContent).Text) > 2<<20 {
			t.Fatal(tc)
		}
	}
}

func TestHybridBinding(t *testing.T) {
	ctx := t.Context()
	db, err := memory.Open(filepath.Join(t.TempDir(), "private"), "atlas", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Retain(ctx, "Store in UTC", "timezone", true); err != nil {
		t.Fatal(err)
	}
	a, b := mcp.NewInMemoryTransports()
	srv, err := Configured(db, memory.SearchOptions{Hybrid: true}, nil).Connect(ctx, a, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, b, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for _, args := range []string{`{"query":"UTC"}`, `{"query":"UTC","models":"http://attacker"}`} {
		r, err := c.CallTool(ctx, &mcp.CallToolParams{Name: "recall", Arguments: json.RawMessage(args)})
		if err != nil || r.IsError != strings.Contains(args, "attacker") || !r.IsError && !strings.Contains(r.Content[0].(*mcp.TextContent).Text, "ranking") {
			t.Fatal(r, err)
		}
	}
}
