package console

import (
	"context"
	"errors"
	"net/http"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

func (m *management) previewMemory(w http.ResponseWriter, r *http.Request, f fields, g workspace.Grant) {
	action := f["action"]
	if !f.only("id", "version", "action", "value") || !memory.ValidID(f["id"]) || f["version"] == "" || action != "edit" && len(f) != 3 {
		w.WriteHeader(400)
		return
	}
	db, err := g.OpenRead()
	if err != nil {
		w.WriteHeader(409)
		return
	}
	defer db.Close()
	change, err := db.PreviewAction(r.Context(), f["id"], f["version"], action, f["value"])
	if errors.Is(err, memory.ErrInvalid) || errors.Is(err, memory.ErrSecret) {
		w.WriteHeader(400)
		return
	}
	if err != nil {
		w.WriteHeader(409)
		return
	}
	m.offer(w, g.Choice(), action, change, func(ctx context.Context) (workspace.Grant, error) {
		return g, g.WithStore(ctx, func(db *memory.Store) error { return db.ApplyAction(ctx, change, true) })
	})
}
