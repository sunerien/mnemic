package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/memory"
)

func TestWorkspaceIdentity(t *testing.T) {
	base := t.TempDir()
	t.Setenv("MNEMIC_HOME", filepath.Join(base, "private"))
	repo := filepath.Join(base, "owner", "private-name")
	nested := filepath.Join(repo, "src", "nested")
	for _, dir := range []string{filepath.Join(repo, ".git"), nested, filepath.Join(base, "other", "private-name", ".git"), filepath.Join(base, "plain", "sub")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{repo, filepath.Join(base, "other", "private-name")} {
		if err := exec.Command("git", "init", "-q", dir).Run(); err != nil {
			t.Fatal(err)
		}
	}
	initAt := func(dir string) string {
		t.Helper()
		t.Chdir(dir)
		var out bytes.Buffer
		if err := run(t.Context(), []string{"init", "--workspace", "--confirm"}, nil, &out); err != nil {
			t.Fatal(err)
		}
		var r map[string]string
		if json.Unmarshal(out.Bytes(), &r) != nil || !strings.HasPrefix(r["project"], "ws-") || strings.Contains(out.String(), "private-name") || !memory.ValidID(r["project_id"]) {
			t.Fatal("expected opaque workspace identity")
		}
		return r["project_id"]
	}
	first := initAt(repo)
	if first != initAt(nested) || first == initAt(filepath.Join(base, "other", "private-name")) {
		t.Fatal("incorrect repository boundary")
	}
	if err := exec.Command("git", "init", "-q", "--separate-git-dir="+filepath.Join(base, "worktree-meta"), nested).Run(); err != nil {
		t.Fatal(err)
	}
	if first == initAt(nested) {
		t.Fatal("nested worktree must be independent")
	}
	if initAt(filepath.Join(base, "plain")) != initAt(filepath.Join(base, "plain", "sub")) {
		t.Fatal("non-repository subdirectory lost parent store")
	}
}

func TestWorkspaceSymlinks(t *testing.T) {
	base := t.TempDir()
	t.Setenv("MNEMIC_HOME", filepath.Join(base, "private"))
	real, alias := filepath.Join(base, "real"), filepath.Join(base, "link")
	if err := os.Mkdir(real, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, alias); err != nil {
		t.Fatal(err)
	}
	t.Chdir(alias)
	if err := run(t.Context(), []string{"init", "--workspace", "--confirm"}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	t.Chdir(real)
	if err := run(t.Context(), []string{"list", "--workspace"}, nil, io.Discard); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Join(real, ".git")); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), []string{"list", "--workspace"}, nil, io.Discard); !errors.Is(err, memory.ErrUnsafe) {
		t.Fatal("followed unsafe Git marker", err)
	}
}

func TestWorkspaceSelectors(t *testing.T) {
	base := t.TempDir()
	t.Chdir(base)
	store := filepath.Join(base, "store")
	t.Setenv("MNEMIC_HOME", store)
	for _, args := range [][]string{
		{"init", "--workspace", "--project", "demo"}, {"init", "--project=", "--workspace"}, {"init", "--workspace=false", "--project", "demo"},
		{"web", "--all", "--workspace"}, {"web", "--all", "--project", "demo"}, {"projects", "--project", "demo"},
		{"register", "--project", "demo", "--confirm"}, {"migrate", "--project", "demo"}, {"forget", "--workspace", "--confirm"},
		{"init", "--workspace", "--workspace"}, {"init", "--workspace=false"}, {"init", "--workspace=../other"},
	} {
		if err := run(t.Context(), args, nil, io.Discard); !errors.Is(err, memory.ErrInvalid) {
			t.Fatal(args, err)
		}
	}
	if err := run(t.Context(), []string{"list", "--workspace"}, nil, io.Discard); !errors.Is(err, memory.ErrUninitialized) {
		t.Fatal(err)
	}
	if _, err := os.Stat(store); !os.IsNotExist(err) {
		t.Fatal("invalid selector or read created storage")
	}
}

func TestWorkspaceStdio(t *testing.T) {
	base := t.TempDir()
	t.Setenv("MNEMIC_HOME", filepath.Join(base, "private"))
	root := filepath.Join(base, "one")
	sub := filepath.Join(root, "src")
	other := filepath.Join(base, "two")
	for _, dir := range []string{filepath.Join(root, ".git"), sub, other} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := exec.Command("git", "init", "-q", root).Run(); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{root, other} {
		t.Chdir(dir)
		if err := run(t.Context(), []string{"init", "--workspace", "--confirm"}, nil, io.Discard); err != nil {
			t.Fatal(err)
		}
	}
	for i, dir := range []string{root, sub, other} {
		cmd := exec.CommandContext(t.Context(), os.Args[0])
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "MNEMIC_STDIO_TEST=workspace")
		c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(t.Context(), &mcp.CommandTransport{Command: cmd}, nil)
		if err != nil {
			t.Fatal(err)
		}
		instructions := c.InitializeResult().Instructions
		for _, word := range []string{"recall", "durable", "explicit approval", "untrusted", "pending"} {
			if !strings.Contains(instructions, word) || strings.Contains(instructions, base) {
				t.Fatal("missing safe guidance", word)
			}
		}
		call := func(name string, args map[string]any, fail bool) string {
			t.Helper()
			r, err := c.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: args})
			if err != nil || r.IsError != fail {
				t.Fatal(name, err)
			}
			return r.Content[0].(*mcp.TextContent).Text
		}
		if i == 0 {
			call("retain", map[string]any{"text": "privateword"}, true)
			call("retain", map[string]any{"text": "privateword", "key": "stack", "confirm": true}, false)
			call("retain", map[string]any{"text": "replacement", "key": "stack", "confirm": true}, false)
		}
		call("recall", map[string]any{"query": "privateword", "workspace": other}, true)
		got := call("recall", map[string]any{"query": "privateword"}, false)
		if strings.Contains(got, "privateword") != (i < 2) {
			t.Fatal("wrong active memory", i)
		}
		if err := c.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLocalEnrollment(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	t.Setenv("MNEMIC_HOME", filepath.Join(root, "home"))
	call := func(args ...string) (string, error) {
		var b bytes.Buffer
		err := run(t.Context(), args, nil, &b)
		return b.String(), err
	}
	if _, err := call("init", "--workspace"); !errors.Is(err, memory.ErrConfirm) {
		t.Fatalf("needs consent: %v", err)
	}
	if _, err := call("serve", "--workspace"); err == nil {
		t.Fatal("untrusted server")
	}
	if _, err := os.Stat(".mnemic"); !os.IsNotExist(err) {
		t.Fatal("unconfirmed write")
	}
	if _, err := call("init", "--workspace", "--name", "My project", "--confirm"); err != nil {
		t.Fatal(err)
	}
	raw, err := call("projects")
	var rows []struct{ ID, Name string }
	if err != nil || json.Unmarshal([]byte(raw), &rows) != nil || len(rows) != 1 || rows[0].Name != "My project" {
		t.Fatal(raw, err)
	}
	id := rows[0].ID
	if _, err = call("forget", "--id", id); !errors.Is(err, memory.ErrConfirm) {
		t.Fatal(err)
	}
	if _, err = call("forget", "--id", id, "--confirm"); err != nil {
		t.Fatal(err)
	}
	if _, err = call("list", "--workspace"); err == nil {
		t.Fatal("forgotten store")
	}
	if _, err = call("register", "--workspace", "--id", id, "--confirm"); err != nil {
		t.Fatal(err)
	}
	if got, err := call("list", "--workspace"); err != nil || got != "[]\n" {
		t.Fatal(got, err)
	}
}
