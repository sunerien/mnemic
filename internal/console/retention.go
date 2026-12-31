package console

import (
	"context"
	"net/http"
	"strconv"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/retrieval"
	"github.com/sunerien/mnemic/internal/workspace"
)

func (m *management) previewRetention(w http.ResponseWriter, r *http.Request, f fields, g workspace.Grant) {
	reset := f["action"] == "retention-reset"
	version, err := strconv.ParseInt(f["revision"], 10, 64)
	if err != nil || version < 0 || strconv.FormatInt(version, 10) != f["revision"] || !f.only("action", "days", "revision") || reset && len(f) != 2 {
		w.WriteHeader(400)
		return
	}
	next := retrieval.DefaultPolicy()
	if !reset {
		next, err = retrieval.ParsePolicy(f["days"])
		if err != nil {
			w.WriteHeader(400)
			return
		}
	}
	db, err := g.OpenRead()
	if err != nil {
		w.WriteHeader(409)
		return
	}
	defer db.Close()
	current, err := db.Retention(r.Context())
	if err != nil || version != current.Revision {
		w.WriteHeader(409)
		return
	}
	m.offer(w, g.Choice(), f["action"], map[string]any{"before": current.Effective, "after": next}, func(ctx context.Context) (workspace.Grant, error) {
		return g, g.WithStore(ctx, func(store *memory.Store) error {
			_, err := store.SetRetention(ctx, version, next, true)
			return err
		})
	})
}
