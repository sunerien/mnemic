package tools

import (
	"path/filepath"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

func TestForeignCaptureGrant(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home")
	a, err := memory.Open(home, "p", true)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := memory.Open(home, "q", true)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	grant, err := workspace.LocalAccess(home, "", a)
	if err != nil {
		t.Fatal(err)
	}
	grant, err = grant.SetCapture("drafts", true)
	if err != nil {
		t.Fatal(err)
	}
	x, y := mcp.NewInMemoryTransports()
	ctx := t.Context()
	s, err := WithOptions(b, Options{Access: grant}).Connect(ctx, x, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	c, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, nil).Connect(ctx, y, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	list, err := c.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range list.Tools {
		if tool.Name == "queue_suggestion" || tool.Name == "suggest_memory" {
			t.Fatal("foreign authorization", tool.Name)
		}
	}
}
