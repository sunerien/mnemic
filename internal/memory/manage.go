package memory

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"github.com/google/uuid"
)

// The management projection stays separate from the public MCP result.
type ManagedMemory struct {
	Memory
	Pinned   bool   `json:"pinned"`
	Archived bool   `json:"archived"`
	Version  string `json:"version"`
}

// Deleting and restoring do not advance the evidence revision. Include the
// last lifecycle change so returning to the old state cannot revive a preview.
const managedSelect = memoryColumns + `,
 EXISTS(SELECT 1 FROM profile_members p WHERE p.record_id=r.id),
 EXISTS(SELECT 1 FROM legacy_records l WHERE l.record_id=r.id AND l.status NOT IN ('active','deleted')),
 (SELECT coalesce(max(rowid),0) FROM audit WHERE target=r.id AND action IN ('delete_memory','restore','profile'))` + memoryFrom

func (s *Store) scanManaged(row interface{ Scan(...any) error }) (ManagedMemory, error) {
	m := ManagedMemory{Memory: Memory{ProjectID: s.ID}}
	var epoch int64
	if err := row.Scan(append(m.columns(), &m.Pinned, &m.Archived, &epoch)...); err != nil {
		return ManagedMemory{}, err
	}
	data, err := json.Marshal([]any{m, epoch})
	if err != nil {
		return ManagedMemory{}, err
	}
	fingerprint := sha256.Sum256(data)
	m.Version = hex.EncodeToString(fingerprint[:])
	return m, nil
}

func (s *Store) ManagedList(ctx context.Context, f Filter) ([]ManagedMemory, error) {
	if !f.valid() {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, managedSelect+listFilter, f.args()...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ManagedMemory{}
	for rows.Next() {
		m, err := s.scanManaged(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

type MemoryChange struct {
	Current  ManagedMemory `json:"current"`
	Proposed string        `json:"proposed,omitempty"`
	Affected int           `json:"affected,omitempty"`
	pending  [sha256.Size]byte
	action   string
}

func (s *Store) PreviewAction(ctx context.Context, id, version, action, value string) (MemoryChange, error) {
	if !ValidID(id) || version == "" {
		return MemoryChange{}, ErrInvalid
	}
	current, err := s.scanManaged(s.db.QueryRowContext(ctx, managedSelect+" WHERE r.id=?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return MemoryChange{}, ErrConflict
	}
	if err != nil {
		return MemoryChange{}, err
	}
	if current.Version != version {
		return MemoryChange{}, ErrConflict
	}
	c := MemoryChange{Current: current, Proposed: strings.TrimSpace(value), action: action}
	if action != "edit" && value != "" {
		return MemoryChange{}, ErrInvalid
	}
	if err := c.validate(); err != nil {
		return MemoryChange{}, err
	}
	if action == "delete" {
		c.Affected, c.pending, err = affectedProposals(ctx, s.db, current)
	}
	return c, err
}

func (c MemoryChange) validate() error {
	m := c.Current
	if m.Archived || m.Status != "active" && !(c.action == "restore" && m.Status == "deleted") {
		return ErrConflict
	}
	switch c.action {
	case "edit":
		if !validText(c.Proposed, 8192) || c.Proposed == m.CurrentValue {
			return ErrInvalid
		}
		if secret.MatchString(c.Proposed) {
			return ErrSecret
		}
		if m.JSON {
			return checkedJSON(c.Proposed)
		}
	case "pin", "unpin":
		if m.Pinned == (c.action == "pin") {
			return ErrConflict
		}
	case "restore":
		if m.Status != "deleted" {
			return ErrConflict
		}
	case "delete":
	default:
		return ErrInvalid
	}
	return nil
}

// ApplyAction re-reads the complete projection under BEGIN IMMEDIATE before
// handing off to the same publication, membership and deletion code as the CLI.
func (s *Store) ApplyAction(ctx context.Context, c MemoryChange, confirm bool) error {
	if !confirm {
		return ErrConfirm
	}
	if err := c.validate(); err != nil {
		return err
	}
	return s.transaction(ctx, func(tx *sql.Tx) error {
		id := c.Current.ID
		current, err := s.scanManaged(tx.QueryRow(managedSelect+" WHERE r.id=?", id))
		if errors.Is(err, sql.ErrNoRows) || err == nil && current != c.Current {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		switch c.action {
		case "edit":
			return correctMemory(tx, current, c.Proposed)
		case "pin", "unpin":
			return setProfile(tx, id, c.action == "pin")
		case "delete", "restore":
			if c.action == "delete" {
				n, stamp, err := affectedProposals(ctx, tx, current)
				if err != nil {
					return err
				}
				if n != c.Affected || stamp != c.pending {
					return ErrConflict
				}
			}
			return setDeleted(tx, id, c.action == "delete")
		}
		return ErrInvalid
	})
}

// Deletion rejects pending candidates too. Their set can change without
// advancing the published revision, even if the count stays the same.
func affectedProposals(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, m ManagedMemory) (int, [sha256.Size]byte, error) {
	var stamp [sha256.Size]byte
	rows, err := q.QueryContext(ctx, `SELECT id FROM pending WHERE record_id=? AND state='pending'
 UNION ALL SELECT id FROM proposals WHERE topic=? ORDER BY id`, m.ID, m.Key)
	if err != nil {
		return 0, stamp, err
	}
	defer rows.Close()
	h := sha256.New()
	n := 0
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return 0, stamp, err
		}
		if !ValidID(id) {
			return 0, stamp, ErrUnsafe
		}
		h.Write([]byte(id))
		n++
	}
	copy(stamp[:], h.Sum(nil))
	return n, stamp, rows.Err()
}

// Correct by identity, including records with no topic. Carry the structured
// key and JSON type forward. Entity tags describe only the old evidence.
func correctMemory(tx *sql.Tx, m ManagedMemory, value string) error {
	if m.Key == "" {
		var duplicate bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM current_memory WHERE topic='' AND body=? AND id<>?)", value, m.ID).Scan(&duplicate); err != nil {
			return err
		}
		if duplicate {
			return ErrConflict
		}
	}
	if err := change(tx, "UPDATE records SET revision=revision+1 WHERE id=? AND revision=? AND status='active'", m.ID, m.Revision); err != nil {
		return err
	}
	eid := uuid.NewString()
	if _, err := tx.Exec("INSERT INTO evidence VALUES(?,?,?,?)", eid, m.ID, value, now()); err != nil {
		return err
	}
	if _, err := tx.Exec("INSERT INTO evidence_meta SELECT ?,subject,attribute,is_json FROM evidence_meta WHERE id=?", eid, m.EvidenceID); err != nil {
		return err
	}
	if err := approve(tx, m.ID, eid, m.Revision+1); err != nil {
		return err
	}
	return audit(tx, "retain", "supersede", eid)
}
