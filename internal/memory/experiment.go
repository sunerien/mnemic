package memory

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync/atomic"
)

// Controls belong to disposable evaluation stores only. Neither Open nor an
// MCP client can disable admission or override the production authority rule.
type Controls struct{ DisableGate, DisableAuthority bool }

func Experiment(ctx context.Context, controls Controls, run func(*Store) error) (err error) {
	if err = ctx.Err(); err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "mnemic-study-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	s, err := Open(dir, "experiment", true)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, s.Close()) }()
	s.controls = controls
	// Rank ties fall back to record ID. Replaying the same ordered synthetic
	// events in fresh stores must give the same order, even on perfect ties.
	var seq atomic.Uint64
	s.recordID = func() string { return fmt.Sprintf("00000000-0000-4000-8000-%012x", seq.Add(1)) }
	return run(s)
}
