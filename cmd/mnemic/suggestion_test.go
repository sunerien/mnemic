package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/memory"
)

func TestStdioSuggestions(t *testing.T) {
	root := filepath.Join(t.TempDir(), "private")
	t.Setenv("MNEMIC_HOME", root)
	db, err := memory.Open(root, "atlas", true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cmd := exec.CommandContext(t.Context(), os.Args[0])
	cmd.Env = append(os.Environ(), "MNEMIC_STDIO_TEST=1")
	c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(t.Context(), &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	list, err := c.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, tool := range list.Tools {
		if tool.Name == "suggest_memory" {
			found = tool.Annotations != nil && tool.Annotations.ReadOnlyHint && !*tool.Annotations.OpenWorldHint
		}
	}
	if !found {
		t.Fatal("missing read-only suggest_memory")
	}
	call := func(name string, args map[string]any, want string, fail bool) string {
		t.Helper()
		r, err := c.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || r.IsError != fail {
			t.Fatal(name, r, err)
		}
		text := r.Content[0].(*mcp.TextContent).Text
		if !strings.Contains(text, want) || strings.Contains(text, "private") {
			t.Fatalf("%s: %s", name, text)
		}
		return text
	}
	call("suggest_memory", map[string]any{"text": "We use password=private for sessions."}, "skip", false)
	call("suggest_memory", map[string]any{"text": "We use Redis for sessions.", "source": "USER_CORRECTION"}, "INVALID_INPUT", true)
	var preview map[string]any
	if err := json.Unmarshal([]byte(call("suggest_memory", map[string]any{"text": "We switched sessions to Redis."}, "new", false)), &preview); err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"text": preview["text"], "key": preview["key"], "event_id": preview["event_id"], "preview_id": preview["preview_id"]}
	call("retain", args, "CONFIRMATION_REQUIRED", true)
	args["confirm"] = true
	delete(args, "event_id")
	call("retain", args, "INVALID_INPUT", true)
	args["event_id"] = preview["event_id"]
	call("retain", args, "created", false)
	call("retain", args, `"duplicate":true`, false)
	call("list_memories", map[string]any{}, `"evidence_count":1`, false)
}
