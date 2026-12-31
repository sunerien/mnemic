package main

import (
	"context"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/retrieval"
)

func retention(ctx context.Context, db *memory.Store, days string, reset, confirm bool) (memory.RetentionState, error) {
	var empty memory.RetentionState
	if reset && days != "" || confirm && !reset && days == "" {
		return empty, memory.ErrInvalid
	}
	current, err := db.Retention(ctx)
	if err != nil || !reset && days == "" {
		return current, err
	}
	next := current.Defaults
	if !reset {
		next, err = retrieval.ParsePolicy(days)
		if err != nil {
			return empty, memory.ErrInvalid
		}
	}
	return db.SetRetention(ctx, current.Revision, next, confirm)
}
