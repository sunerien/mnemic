package console

import (
	"bytes"
	"context"
	"errors"
	"net/http"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/workspace"
)

type transferReceipt struct {
	File     string               `json:"file"`
	Verified bool                 `json:"verified"`
	Snapshot *memory.Snapshot     `json:"snapshot,omitempty"`
	Import   *memory.ImportReport `json:"import,omitempty"`
}

func (m *management) authorizeTransfers(options workspace.TransferOptions) error {
	transfers, err := workspace.ApproveTransfers(m.grants, options)
	if err != nil {
		return err
	}
	m.transfers = transfers
	return nil
}

// Only the operation is chosen in the browser. Both endpoints are captured
// by value from the launch grant, and checked again before writing.
func (m *management) previewTransfer(w http.ResponseWriter, r *http.Request, f fields, g workspace.Grant) {
	if len(f) != 1 {
		w.WriteHeader(400)
		return
	}
	t, action := m.transfers, f["action"]
	if action == "backup" && !t.CanBackup() || action == "import" && !t.CanImport() {
		w.WriteHeader(403)
		return
	}
	db, err := g.OpenRead()
	if err != nil {
		w.WriteHeader(409)
		return
	}
	defer db.Close()
	receipt := &transferReceipt{}
	var apply func(context.Context, *memory.Store) error
	var details any
	switch action {
	case "backup":
		path, err := t.Destination()
		if err != nil {
			w.WriteHeader(409)
			return
		}
		storeName := db.Name
		receipt.File = "project-" + storeName + ".db"
		details = map[string]any{"destination": path, "file": receipt.File}
		apply = func(ctx context.Context, live *memory.Store) error {
			dest, err := t.Destination()
			if err != nil || dest != path || live.Name != storeName {
				return memory.ErrConflict
			}
			snapshot, err := live.Backup(ctx, dest, true)
			if err == nil {
				receipt.Snapshot = &snapshot
				receipt.Verified = true
			}
			return err
		}
	case "import":
		data, source, name, err := t.ReadImport()
		if err != nil {
			w.WriteHeader(409)
			return
		}
		report, err := db.Import(r.Context(), bytes.NewReader(data), source, false)
		if err != nil {
			if errors.Is(err, memory.ErrConflict) {
				w.WriteHeader(409)
			} else {
				w.WriteHeader(422)
			}
			return
		}
		receipt.File = name
		details = map[string]any{"file": name, "report": report}
		apply = func(ctx context.Context, live *memory.Store) error {
			checked, id, _, err := t.ReadImport()
			if err != nil {
				return err
			}
			committed, err := live.Import(ctx, bytes.NewReader(checked), id, true)
			if err == nil {
				receipt.Import = &committed
			}
			return err
		}
	}
	m.offer(w, g.Choice(), action, details, func(ctx context.Context) (workspace.Grant, error) {
		return g, g.WithStore(ctx, func(db *memory.Store) error { return apply(ctx, db) })
	})
	if m.pending != nil {
		m.pending.receipt = receipt
	}
}
