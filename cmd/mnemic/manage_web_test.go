package main

import (
	"context"
	"errors"
	"github.com/sunerien/mnemic/internal/memory"
	"io"
	"strings"
	"testing"
)

func TestWebManagementRequiresExplicitAuthority(t *testing.T) {
	t.Setenv("MNEMIC_HOME", t.TempDir()+"/private")
	for _, args := range []string{"--manage", "--manage --confirm", "--manage --root /tmp", "--root /tmp --confirm", "--all --confirm", "--manage --project foo --confirm --root /tmp", "--manage --workspace --confirm --root /tmp", "--manage --all --root /tmp --confirm", "--manage --manage --root /tmp --confirm"} {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := run(ctx, append([]string{"web"}, strings.Fields(args)...), strings.NewReader(""), io.Discard); !errors.Is(err, memory.ErrInvalid) && !errors.Is(err, memory.ErrConfirm) {
			t.Errorf("%q: %v", args, err)
		}
	}
}
