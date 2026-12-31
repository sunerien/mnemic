//go:build darwin || linux

package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/workspace"
)

func TestPersonalScopeOnLiveMCP(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	check(err)
	home, root := filepath.Join(dir, "operator"), filepath.Join(dir, "repo")
	check(os.Mkdir(root, 0700))
	_, err = workspace.Init(ctx, home, root, "", "")
	check(err)
	db, err := workspace.Open(home, root, false)
	check(err)
	defer db.Close()
	access, err := workspace.LocalAccess(home, root, db)
	check(err)
	const marker = "private-operator-color"
	_, err = workspace.SavePreference(ctx, home, "palette", marker, "", true)
	check(err)
	access, err = access.SetPreferences(ctx, true, true)
	check(err)
	left, right := mcp.NewInMemoryTransports()
	server, err := WithOptions(db, Options{Access: access, History: true}).Connect(ctx, left, nil)
	check(err)
	defer server.Close()
	client, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, right, nil)
	check(err)
	defer client.Close()
	list, err := client.ListTools(ctx, nil)
	check(err)
	for _, op := range list.Tools {
		if strings.Contains(op.Name, "preference") {
			t.Fatal("exposed preference controls")
		}
		if op.Name == "recall" && !strings.Contains(op.Description, "personal") {
			t.Fatal("missing scope guidance")
		}
	}
	call := func(name string, args map[string]any, reject, visible bool) {
		t.Helper()
		r, err := client.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil && reject {
			return
		}
		check(err)
		if r.IsError != reject || len(r.Content) != 1 || strings.Contains(r.Content[0].(*mcp.TextContent).Text, marker) != visible {
			t.Fatal("unexpected scope", name)
		}
	}
	for _, field := range []string{"personal", "preferences", "workspace", "project", "store"} {
		call("recall", map[string]any{"query": "palette", field: true}, true, false)
	}
	query := map[string]any{"query": "palette"}
	call("recall", query, false, true)
	call("recall_at", map[string]any{"query": "palette", "known_at": "2000-01-01T00:00:00Z"}, false, false)
	_, err = access.SetPreferences(ctx, false, true)
	check(err)
	call("recall", query, false, false)
}
