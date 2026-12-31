package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func TestExplicitPersonalPreferences(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "private")
	t.Setenv("MNEMIC_HOME", home)
	root := filepath.Join(dir, "workspace")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(root)
	invoke := func(args, body string, want error) string {
		t.Helper()
		var out bytes.Buffer
		err := run(t.Context(), strings.Fields(args), strings.NewReader(body), &out)
		if !errors.Is(err, want) || err != nil && out.Len() != 0 {
			t.Fatalf("%s got %v, want %v", args, err, want)
		}
		return out.String()
	}
	invoke("init --workspace --confirm", "", nil)
	invoke("preference-set --key theme", "dark", memory.ErrConfirm)
	invoke("preference-set --key theme --confirm", "api_key=example", memory.ErrSecret)
	invoke("preferences --workspace --enable", "", memory.ErrConfirm)
	invoke("preferences --project fake --enable --confirm", "", memory.ErrInvalid)
	if _, err := os.Stat(filepath.Join(home, "personal.db")); !os.IsNotExist(err) {
		t.Fatal("implicit store", err)
	}
	var receipt struct {
		ID string `json:"id"`
	}
	save := func(args, value string) string {
		raw := invoke("preference-set --key theme --confirm"+args, value, nil)
		if json.Unmarshal([]byte(raw), &receipt) != nil || !memory.ValidID(receipt.ID) || strings.Contains(raw, value) {
			t.Fatal("unsafe receipt")
		}
		return receipt.ID
	}
	first := save("", "midnight-dark")
	invoke("preference-set --key theme --confirm", "light", memory.ErrConflict)
	if !strings.Contains(invoke("preferences --personal", "", nil), "midnight-dark") {
		t.Fatal("no explicit review")
	}
	recall := "recall --workspace --query theme"
	if strings.Contains(invoke(recall, "", nil), "midnight-dark") {
		t.Fatal("workspace not authorized")
	}
	invoke("preferences --workspace --enable --confirm", "", nil)
	if !strings.Contains(invoke(recall, "", nil), "midnight-dark") {
		t.Fatal("no authorized recall")
	}
	second := save(" --id "+first, "paper-light")
	invoke("preference-delete --id "+first+" --confirm", "", memory.ErrNotFound)
	invoke("preference-delete --id "+second, "", memory.ErrConfirm)
	if !strings.Contains(invoke("preferences --workspace", "", nil), "paper-light") {
		t.Fatal("correction missing")
	}
	invoke("preferences --workspace --disable --confirm", "", nil)
	if strings.Contains(invoke(recall, "", nil), "paper-light") {
		t.Fatal("revoked")
	}
	invoke("preference-delete --id "+second+" --confirm", "", nil)
	if strings.Contains(invoke("preferences --personal", "", nil), "paper-light") {
		t.Fatal("delete failed")
	}
}
