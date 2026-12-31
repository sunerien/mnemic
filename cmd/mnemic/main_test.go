package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/memory"
)

func TestCommands(t *testing.T) {
	t.Setenv("MNEMIC_HOME", filepath.Join(t.TempDir(), "test db #1"))
	call := func(args, text string, success bool) string {
		t.Helper()
		var result bytes.Buffer
		err := run(t.Context(), strings.Fields(args), strings.NewReader(text), &result)
		if (err == nil) != success || success && !json.Valid(result.Bytes()) || !success && result.Len() != 0 {
			t.Fatal(args, result.String(), err)
		}
		return result.String()
	}
	call("list --project atlas", "", false)
	call("init", "", false)
	call("init --project ../atlas", "", false)
	p := call("init --project atlas", "", true)
	if p != call("init --project atlas", "", true) {
		t.Fatal("changed id")
	}
	call("retain --project atlas", "one", false)
	call("retain --project atlas --confirm", strings.Repeat("x", 33000), false)
	call("list --project atlas --limit 101", "", false)
	call("list --project atlas --project other", "", false)
	call("init --project bad --confirm", "", false)
	save := func(value string) memory.Decision {
		var r memory.Receipt
		if err := json.Unmarshal([]byte(call("retain --project atlas --key db --confirm", value, true)), &r); err != nil {
			t.Fatal(err)
		}
		return r.Decisions[0]
	}
	id := save("one").BeliefID
	proposal := save("two").PendingID
	review := "review --project atlas --id " + proposal
	call(review+" --confirm", "", false)
	call(review+" --accept --reject --confirm", "", false)
	call(review+" --accept", "", false)
	if !strings.Contains(call("pending --project atlas", "", true), proposal) {
		t.Fatal("no proposal")
	}
	call(review+" --accept --confirm", "", true)
	byID := " --project atlas --id " + id
	if !strings.Contains(call("get"+byID, "", true), "two") {
		t.Fatal("current value")
	}
	if !strings.Contains(call("history"+byID, "", true), "one") {
		t.Fatal("history")
	}
	call("delete"+byID, "", false)
	call("delete"+byID+" --confirm", "", true)
	if !strings.Contains(call("list --project atlas --deleted", "", true), id) {
		t.Fatal("deleted")
	}
	call("restore"+byID+" --confirm", "", true)
	if !strings.Contains(call("recall --project atlas --query two", "", true), id) {
		t.Fatal("restored")
	}
}

func TestMain(m *testing.M) {
	if os.Getenv("MNEMIC_STDIO_TEST") == "hints" {
		os.Exit(mainCode([]string{"serve", "--workspace", "--task-hints"}))
	}
	if os.Getenv("MNEMIC_STDIO_TEST") == "workspace" {
		os.Exit(mainCode([]string{"serve", "--workspace", "--history"}))
	}
	if os.Getenv("MNEMIC_STDIO_TEST") != "1" {
		os.Exit(m.Run())
	}
	os.Exit(mainCode([]string{"serve", "--project", "atlas"}))
}

func TestStdioRestart(t *testing.T) {
	t.Setenv("MNEMIC_HOME", filepath.Join(t.TempDir(), "private"))
	var out bytes.Buffer
	if err := run(t.Context(), []string{"init", "--project", "atlas"}, nil, &out); err != nil {
		t.Fatal(err)
	}
	for i := range 2 {
		cmd := exec.CommandContext(t.Context(), os.Args[0])
		cmd.Env = append(os.Environ(), "MNEMIC_STDIO_TEST=1")
		c, err := mcp.NewClient(&mcp.Implementation{Name: "stdio-test", Version: "0"}, nil).Connect(t.Context(), &mcp.CommandTransport{Command: cmd}, nil)
		if err != nil {
			t.Fatal(err)
		}
		req := &mcp.CallToolParams{Name: "retain", Arguments: map[string]any{"text": "sample fact", "confirm": true}}
		check := "created"
		if i == 1 {
			req = &mcp.CallToolParams{Name: "recall", Arguments: map[string]any{"query": "sample"}}
			check = "sample fact"
		}
		r, err := c.CallTool(t.Context(), req)
		if err != nil || r.IsError || !strings.Contains(r.Content[0].(*mcp.TextContent).Text, check) {
			t.Fatal(r, err)
		}
		if err := c.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestBackupAndAuditCommands(t *testing.T) {
	root := t.TempDir()
	dst := filepath.Join(root, "new folder")
	t.Setenv("MNEMIC_HOME", filepath.Join(root, "db"))
	call := func(success bool, args ...string) string {
		var out bytes.Buffer
		if err := run(t.Context(), append(args, "--project", "atlas"), strings.NewReader(""), &out); (err == nil) != success || success && !json.Valid(out.Bytes()) {
			t.Fatal(args, err, out.String())
		}
		return out.String()
	}
	call(true, "init")
	call(false, "backup", "--to", dst)
	call(true, "backup", "--to", dst, "--confirm")
	if !strings.Contains(call(true, "audit"), `"outcome":"prepared"`) {
		t.Fatal("missing audit event")
	}
}

func TestInterruptedOneShotNeverReportsSuccess(t *testing.T) {
	for _, command := range []string{"backup", "import-legacy", "observe", "consolidate", "recall", "index", "purge", "serve", "web"} {
		var stderr bytes.Buffer
		status := exitCode([]string{command}, fmt.Errorf("private content: %w", context.Canceled), &stderr)
		if command == "serve" || command == "web" {
			if status != 0 || stderr.Len() != 0 {
				t.Errorf("shutdown %s: %d %q", command, status, stderr.String())
			}
			continue
		}
		if status != 130 || !strings.Contains(stderr.String(), "interrupted") || strings.Contains(stderr.String(), "private") {
			t.Errorf("interruption %s: %d %q", command, status, stderr.String())
		}
	}
}

func TestInterruptedInputDoesNotWritePartialData(t *testing.T) {
	t.Setenv("MNEMIC_HOME", filepath.Join(t.TempDir(), "store"))
	if err := run(t.Context(), []string{"init", "--project", "p"}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"retain", "--project", "p", "--confirm"},
		{"import-legacy", "--project", "p", "--source-project", "01910000-1000-7000-8000-000000000001", "--confirm"},
	} {
		ctx, cancel := context.WithCancel(t.Context())
		in, w := io.Pipe()
		done := make(chan error, 1)
		go func() { done <- run(ctx, args, in, io.Discard) }()
		if _, err := io.WriteString(w, "partial record"); err != nil {
			cancel()
			t.Fatal(err)
		}
		cancel()
		select {
		case err := <-done:
			if err != context.Canceled {
				t.Errorf("%s returned %v", args[0], err)
			}
		case <-time.After(2 * time.Second):
			t.Errorf("%s still waiting for stdin after cancellation", args[0])
			w.Close()
			<-done
		}
		w.Close()
		in.Close()
	}
	var buf bytes.Buffer
	if err := run(t.Context(), []string{"list", "--project", "p"}, nil, &buf); err != nil || strings.TrimSpace(buf.String()) != "[]" {
		t.Fatal(err, buf.String())
	}
}
