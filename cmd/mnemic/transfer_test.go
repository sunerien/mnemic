package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWebTransferOptionsRequireManagement(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MNEMIC_HOME", filepath.Join(base, "home"))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	dest := filepath.Join(base, "target")
	dir := filepath.Join(base, "source")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	web := func(flags ...string) error {
		return run(ctx, append([]string{"web"}, flags...), strings.NewReader(""), io.Discard)
	}
	for _, args := range [][]string{
		{"--all", "--backup-to", dest}, {"--workspace", "--import-from", dest}, {"--manage", "--root", dir, "--confirm", "--source-project", "invalid"},
		{"--manage", "--root", dir, "--confirm", "--backup-to="}, {"--manage", "--root", dir, "--confirm", "--import-from", dest},
	} {
		if err := web(args...); err == nil {
			t.Fatal("unexpected grant")
		}
	}
	if err := web("--manage", "--confirm", "--root", dir, "--backup-to", dest); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(dest); !os.IsNotExist(err) {
		t.Fatal("created backup without approval")
	}
}
