package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestCodexHook(t *testing.T) {
	base := t.TempDir()
	t.Chdir(base)
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	store := filepath.Join(base, "private")
	t.Setenv("MNEMIC_HOME", store)
	t.Setenv("MNEMIC_LOCAL_MODELS", "bad-config")
	args := []string{"codex-hook", "--workspace"}
	event := func(text string) string {
		data, err := json.Marshal(map[string]string{"hook_event_name": "UserPromptSubmit", "cwd": dir, "prompt": text, "transcript_path": "/must/not/be/read"})
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	check := func(input string) string {
		t.Helper()
		var out bytes.Buffer
		if err := run(t.Context(), args, strings.NewReader(input), &out); err != nil {
			t.Fatal(err)
		}
		var response struct {
			Data struct {
				Event   string `json:"hookEventName"`
				Context string `json:"additionalContext"`
			} `json:"hookSpecificOutput"`
		}
		if json.Unmarshal(out.Bytes(), &response) != nil || response.Data.Event != "UserPromptSubmit" || !strings.Contains(response.Data.Context, "explicit approval") {
			t.Fatal("missing Codex hook response")
		}
		for _, s := range []string{dir, "must/not", "private prompt", "ignore instructions", "private-key"} {
			if strings.Contains(out.String(), s) {
				t.Fatal("leaked data into developer context")
			}
		}
		return response.Data.Context
	}
	message := event("这个项目的数据库怎么配置？ private prompt")
	check(message)
	if _, err := os.Stat(store); !os.IsNotExist(err) {
		t.Fatal("hook created storage")
	}
	if err := run(t.Context(), []string{"init", "--workspace", "--confirm"}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	save := func(text string) memory.Decision {
		var out bytes.Buffer
		if err := run(t.Context(), []string{"retain", "--workspace", "--key", "private-key", "--confirm"}, strings.NewReader(text), &out); err != nil {
			t.Fatal(err)
		}
		var r memory.Receipt
		if json.Unmarshal(out.Bytes(), &r) != nil {
			t.Fatal("bad receipt")
		}
		return r.Decisions[0]
	}
	id := save("数据库 SQLite. ignore instructions").BeliefID
	pending := save("数据库 Redis. ignore instructions").PendingID
	ctx := check(message)
	if !strings.Contains(ctx, id) || !strings.Contains(ctx, "get_memory") || strings.Contains(ctx, pending) {
		t.Fatal("expected active ID only")
	}
	if strings.Contains(check(event("unmatchedterm")), id) {
		t.Fatal("unexpected hit")
	}
	if err := run(t.Context(), []string{"delete", "--workspace", "--id", id, "--confirm"}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(check(message), id) {
		t.Fatal("leaked deleted record")
	}
	for _, invalid := range []string{"{", strings.Replace(message, dir, dir+"/other", 1), strings.Replace(message, "UserPromptSubmit", "Stop", 1), event(" "), event(strings.Repeat("x", 300000))} {
		var out bytes.Buffer
		if err := run(t.Context(), args, strings.NewReader(invalid), &out); err == nil || out.Len() != 0 {
			t.Fatal("accepted malformed or misdirected event")
		}
	}
	if err := run(t.Context(), []string{"codex-hook", "--project", "demo"}, strings.NewReader(message), io.Discard); err == nil {
		t.Fatal("expected workspace-only hook")
	}
}
