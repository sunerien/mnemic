package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

// Only local commands can enroll a store. Connecting a host never grants trust.
func manageWorkspace(ctx context.Context, out io.Writer, cmd, home, root, id, name string, confirm bool) error {
	var result any
	var err error
	switch cmd {
	case "projects":
		result, err = workspace.Projects(home)
	case "forget":
		if !confirm {
			return memory.ErrConfirm
		}
		err = workspace.Forget(home, id)
		result = map[string]string{"forgotten": id}
	case "register":
		if !confirm {
			return memory.ErrConfirm
		}
		result, err = workspace.Register(home, root, id)
	case "migrate":
		if confirm {
			if !memory.ValidID(id) {
				return memory.ErrInvalid
			}
			result, err = workspace.Init(ctx, home, root, "", id)
		} else {
			if id != "" {
				return memory.ErrInvalid
			}
			result, err = workspace.Preview(home, root)
		}
	case "init":
		if !confirm {
			return memory.ErrConfirm
		}
		db, e := workspace.Open(home, root, true)
		if errors.Is(e, memory.ErrUninitialized) {
			if _, err = workspace.Init(ctx, home, root, name, ""); err != nil {
				return err
			}
			db, e = workspace.Open(home, root, true)
		} else if e == nil && name != "" {
			db.Close()
			return memory.ErrConflict
		}
		if e != nil {
			return e
		}
		defer db.Close()
		result = map[string]string{"project": db.Name, "project_id": db.ID}
	default:
		return memory.ErrInvalid
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(result)
}
