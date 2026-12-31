package main

import (
	"context"
	"encoding/json"
	"io"
	"strings"

	"github.com/sunerien/mnemic/internal/memory"
	ws "github.com/sunerien/mnemic/internal/workspace"
)

// These commands never open a project and cannot import project data. Read
// values from stdin rather than leaving them in the process argument list.
func personalCommand(ctx context.Context, in io.Reader, out io.Writer, cmd, home, key, id string, confirm bool) error {
	enc := json.NewEncoder(out)
	if cmd == "preferences" {
		if confirm {
			return memory.ErrInvalid
		}
		items, err := ws.PersonalList(ctx, home)
		if err != nil {
			return err
		}
		return enc.Encode(items)
	}
	if !confirm {
		return memory.ErrConfirm
	}
	if cmd == "preference-delete" {
		if err := ws.DeletePreference(ctx, home, id, true); err != nil {
			return err
		}
		return enc.Encode(map[string]string{"id": id, "status": "deleted"})
	}
	if in == nil || key == "" {
		return memory.ErrInvalid
	}
	if ctx.Done() != nil {
		input := &commandInput{ctx: ctx, source: in}
		defer input.close()
		in = input
	}
	data, err := io.ReadAll(io.LimitReader(in, 2051))
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || len(data) > 2050 {
		return memory.ErrInvalid
	}
	value := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
	next, err := ws.SavePreference(ctx, home, key, value, id, true)
	if err != nil {
		return err
	}
	return enc.Encode(map[string]string{"id": next})
}
