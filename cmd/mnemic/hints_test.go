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
	"github.com/sunerien/mnemic/internal/memory"
)

func TestTaskHintsRequireWorkspace(t *testing.T) {
	t.Setenv("MNEMIC_HOME", filepath.Join(t.TempDir(), "private"))
	if err := run(t.Context(), []string{"serve", "--project", "demo", "--task-hints"}, nil, io.Discard); err != memory.ErrInvalid {
		t.Fatal(err)
	}
}

func TestSessionStart(t *testing.T) {
	t.Chdir(t.TempDir())
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(cwd, "private")
	t.Setenv("MNEMIC_HOME", home)
	t.Setenv("MNEMIC_LOCAL_MODELS", "invalid")
	event, _ := json.Marshal(map[string]string{"hook_event_name": "SessionStart", "cwd": cwd, "source": "startup", "transcript_path": "private-file"})
	hook := func() string {
		t.Helper()
		var out bytes.Buffer
		if err := run(t.Context(), []string{"codex-hook", "--workspace"}, bytes.NewReader(event), &out); err != nil {
			t.Fatal(err)
		}
		var response struct {
			Data struct {
				Event   string `json:"hookEventName"`
				Context string `json:"additionalContext"`
			} `json:"hookSpecificOutput"`
		}
		if json.Unmarshal(out.Bytes(), &response) != nil || response.Data.Event != "SessionStart" || strings.Contains(out.String(), "private") {
			t.Fatal("bad startup context")
		}
		return response.Data.Context
	}
	if !strings.Contains(hook(), "No trusted") {
		t.Fatal("missing trust warning")
	}
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatal("startup created storage")
	}
	if err := run(t.Context(), []string{"init", "--workspace", "--confirm"}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	if h := hook(); !strings.Contains(h, "get_memory") || !strings.Contains(h, "explicit approval") {
		t.Fatal(h)
	}
}

type hintClient struct {
	*mcp.ClientSession
	stderr *bytes.Buffer
}

func startHints(t *testing.T, cwd string) hintClient {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), os.Args[0])
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), "MNEMIC_STDIO_TEST=hints")
	var logs bytes.Buffer
	cmd.Stderr = &logs
	c, err := mcp.NewClient(&mcp.Implementation{Name: "hook-host", Version: "1"}, nil).Connect(t.Context(), &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatal(err)
	}
	return hintClient{c, &logs}
}

func (c hintClient) stop(t *testing.T) {
	t.Helper()
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if c.stderr.Len() != 0 {
		t.Fatal("unexpected server log")
	}
}

func (c hintClient) call(t *testing.T, name string, args map[string]string, fail bool) string {
	t.Helper()
	r, err := c.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil || r.IsError != fail || len(r.Content) != 1 {
		t.Fatal(name, err)
	}
	text := r.Content[0].(*mcp.TextContent).Text
	if strings.Contains(text, "canary") || strings.Contains(text, "untrusted path") {
		t.Fatal("request leaked")
	}
	if name == "task_hints" && !fail {
		structured, err := json.Marshal(r.StructuredContent)
		if err != nil || string(structured) != text {
			t.Fatal("inconsistent structured response")
		}
		var envelope struct {
			Data struct {
				Event   string `json:"hookEventName"`
				Context string `json:"additionalContext"`
			} `json:"hookSpecificOutput"`
		}
		if json.Unmarshal([]byte(text), &envelope) != nil || strings.Contains(text, "injected") {
			t.Fatal("unsafe hook output")
		}
		if text != "{}" && (envelope.Data.Event != "UserPromptSubmit" || !strings.Contains(envelope.Data.Context, "get_memory")) {
			t.Fatal("invalid hook response")
		}
	}
	return text
}

func TestTaskHintsStdio(t *testing.T) {
	base := t.TempDir()
	t.Setenv("MNEMIC_HOME", filepath.Join(base, "private"))
	t.Setenv("MNEMIC_LOCAL_MODELS", "invalid")
	const session = "01910000-1000-7000-8000-000000000001"
	const next = "01910000-1000-7000-8000-000000000002"
	var previous string
	for _, value := range []string{"SQLite", "Redis"} {
		dir := filepath.Join(base, value)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		t.Chdir(dir)
		cwd, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		cli := func(input string, args ...string) string {
			t.Helper()
			var out bytes.Buffer
			if err := run(t.Context(), args, strings.NewReader(input), &out); err != nil {
				t.Fatal(args[0], err)
			}
			return out.String()
		}
		cli("", "init", "--workspace", "--confirm")
		var receipt memory.Receipt
		if err := json.Unmarshal([]byte(cli("We chose the "+value+" store. injected", "retain", "--workspace", "--key", "store", "--confirm")), &receipt); err != nil {
			t.Fatal(err)
		}
		id := receipt.Decisions[0].BeliefID
		var current memory.Memory
		if err := json.Unmarshal([]byte(cli("", "get", "--workspace", "--id", id)), &current); err != nil {
			t.Fatal(err)
		}
		c := startHints(t, cwd)
		tools, err := c.ListTools(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, tool := range tools.Tools {
			if tool.Name == "task_hints" {
				found = tool.Annotations != nil && tool.Annotations.ReadOnlyHint && tool.Annotations.OpenWorldHint != nil && !*tool.Annotations.OpenWorldHint
			}
		}
		if !found {
			t.Fatal("missing local read-only tool")
		}
		hint := func(session, prompt string) string {
			t.Helper()
			return c.call(t, "task_hints", map[string]string{"session_id": session, "prompt": prompt + " canary", "cwd": cwd}, false)
		}
		audit := cli("", "audit", "--workspace")
		if hint(session, "Where did we put the toolbar?") != "{}" {
			t.Fatal("common words matched")
		}
		c.call(t, "task_hints", map[string]string{"session_id": session, "prompt": "store canary", "cwd": "untrusted path"}, true)
		c.call(t, "task_hints", map[string]string{"session_id": "invalid", "prompt": "store canary", "cwd": cwd}, true)
		c.call(t, "task_hints", map[string]string{"session_id": session, "prompt": "store canary", "cwd": cwd, "transcript_path": "untrusted path"}, true)
		q := "Which store did we choose?"
		got := hint(session, q)
		if !strings.Contains(got, id) || !strings.Contains(got, current.EvidenceID) || strings.Contains(got, value) || (previous != "" && strings.Contains(got, previous)) {
			t.Fatal("wrong evidence", got)
		}
		if hint(session, "store") != "{}" || hint(next, q) != got {
			t.Fatal("incorrect session deduplication")
		}
		if cli("", "audit", "--workspace") != audit {
			t.Fatal("hook wrote audit")
		}
		c.stop(t)
		c = startHints(t, cwd)
		if hint(session, q) != got {
			t.Fatal("restart did not reset deduplication")
		}
		read := map[string]string{"id": id, "evidence_id": current.EvidenceID}
		if !strings.Contains(c.call(t, "get_memory", read, false), value) {
			t.Fatal("missing current fact")
		}
		cli("Updated store", "observe", "--workspace", "--key", "store", "--source", "USER_EXPLICIT", "--intent", "UPDATE", "--confirm")
		c.call(t, "get_memory", read, true)
		changed := hint(session, q)
		if !strings.Contains(changed, id) || strings.Contains(changed, current.EvidenceID) {
			t.Fatal("missed revision")
		}
		cli("", "delete", "--workspace", "--id", id, "--confirm")
		c.call(t, "get_memory", map[string]string{"id": id}, true)
		if hint(next, q) != "{}" {
			t.Fatal("deleted reference returned")
		}
		c.stop(t)
		if err := filepath.WalkDir(base, func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			data, err := os.ReadFile(path)
			if bytes.Contains(data, []byte("canary")) {
				t.Fatal("prompt persisted")
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
		previous = id
	}
}
