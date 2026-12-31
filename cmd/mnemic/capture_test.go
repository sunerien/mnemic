package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestCaptureModesStdio(t *testing.T) {
	ctx := t.Context()
	t.Setenv("MNEMIC_HOME", filepath.Join(t.TempDir(), "private"))
	cli := func(args, want string, fail bool) {
		t.Helper()
		var out bytes.Buffer
		err := run(ctx, strings.Fields(args), nil, &out)
		if (err != nil) != fail || !strings.Contains(out.String(), want) {
			t.Fatalf("%s: %v %s", args, err, out.String())
		}
	}
	cli("init --project atlas", "project_id", false)
	cli("init --project other", "project_id", false)
	cli("capture --project atlas", `"mode":"confirm"`, false)
	cli("capture --project atlas --mode drafts", "", true)
	cli("capture --project atlas --mode active --confirm", "", true)
	cli("capture --project atlas --mode drafts --mode manual --confirm", "", true)
	cli("capture --project atlas --mode manual --confirm", `"mode":"manual"`, false)
	start := func(mode string) *mcp.ClientSession {
		t.Helper()
		cmd := exec.CommandContext(ctx, os.Args[0])
		cmd.Env = append(os.Environ(), "MNEMIC_STDIO_TEST=1")
		c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		if !strings.Contains(c.InitializeResult().Instructions, "Capture mode: "+mode) {
			t.Fatal(c.InitializeResult().Instructions)
		}
		list, err := c.ListTools(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		var queue, suggest bool
		for _, tool := range list.Tools {
			if tool.Name == "queue_suggestion" {
				queue = true
				if tool.Annotations.ReadOnlyHint || *tool.Annotations.OpenWorldHint {
					t.Fatal("wrong write annotation")
				}
			}
			if tool.Name == "suggest_memory" {
				suggest = true
			}
		}
		if queue != (mode == "drafts") || suggest != (mode != "manual") {
			t.Fatal(mode, list)
		}
		return c
	}
	start("manual")
	cli("capture --project atlas --mode drafts --confirm", `"mode":"drafts"`, false)
	cli("capture --project other", `"mode":"confirm"`, false)
	d := start("drafts")
	call := func(c *mcp.ClientSession, name string, args map[string]any, want string, fail bool) map[string]any {
		t.Helper()
		r, err := c.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || r.IsError != fail {
			t.Fatal(name, r, err)
		}
		b := r.Content[0].(*mcp.TextContent).Text
		if !strings.Contains(b, want) {
			t.Fatal(b)
		}
		var out map[string]any
		if err := json.Unmarshal([]byte(b), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	preview := func(text string) map[string]any {
		p := call(d, "suggest_memory", map[string]any{"text": text}, "AGENT_INFERENCE", false)
		return map[string]any{"key": p["key"], "text": p["text"], "event_id": p["event_id"], "preview_id": p["preview_id"]}
	}
	call(d, "suggest_memory", map[string]any{"text": "We use SQLite for tests.", "mode": "drafts"}, "INVALID_INPUT", true)
	call(d, "retain", map[string]any{"text": "We use SQLite for tests."}, "CONFIRMATION_REQUIRED", true)
	p := preview("We switched sessions to Redis.")
	call(d, "queue_suggestion", p, "PENDING", false)
	call(d, "queue_suggestion", p, "duplicate", false)
	cli("pending --project atlas", "Redis", false)
	cli("list --project atlas", "[]", false)
	next := preview("We use SQLite for tests.")
	cli("capture --project atlas --mode confirm --confirm", `"mode":"confirm"`, false)
	call(d, "queue_suggestion", next, "CONFLICT", true)
	start("confirm")
	cli("capture --project atlas --mode drafts --confirm", `"mode":"drafts"`, false)
	call(d, "queue_suggestion", next, "CONFLICT", true)
	call(start("drafts"), "queue_suggestion", next, "CONFLICT", true)
	cli("capture --project atlas --mode manual --confirm", `"mode":"manual"`, false)
	var out bytes.Buffer
	if err := run(ctx, []string{"pending", "--project", "atlas"}, nil, &out); err != nil || strings.Contains(out.String(), "SQLite") || !strings.Contains(out.String(), "Redis") {
		t.Fatal(err, out.String())
	}
	if err := run(ctx, []string{"capture", "--project", "atlas", "--confirm"}, nil, io.Discard); err == nil {
		t.Fatal("ambiguous update")
	}
}
