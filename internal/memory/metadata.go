package memory

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strings"

	"github.com/sunerien/mnemic/internal/memory/resolution"
	"golang.org/x/text/unicode/norm"
)

var aliases = map[string]string{"postgres": "postgresql", "pgsql": "postgresql", "node": "nodejs", "k8s": "kubernetes", "ts": "typescript", "js": "javascript", "py": "python", "mongo": "mongodb"}

func term(s string) string {
	s = strings.ToLower(strings.Join(strings.Fields(norm.NFKC.String(s)), " "))
	if alias, ok := aliases[s]; ok {
		return alias
	}
	return s
}

func checkedJSON(text string) error {
	_, err := resolution.ReadJSON(text, func(value string, key bool) error {
		check := norm.NFKC.String(value)
		if key {
			check += "=sensitive"
		}
		if secret.MatchString(check) {
			return ErrSecret
		}
		return nil
	})
	if err != nil && !errors.Is(err, ErrSecret) {
		return ErrInvalid
	}
	return err
}

func (c *Candidate) prepare() error {
	if c.EventID != "" && !ValidID(c.EventID) || len(c.Entities) > 32 {
		return ErrInvalid
	}
	if c.Subject != "" {
		if !validText(c.Subject, 128) || strings.ContainsAny(c.Subject+c.Key, "\r\n\t") {
			return ErrInvalid
		}
		c.Subject, c.Key = term(c.Subject), term(c.Key)
		if strings.Contains(c.Subject, " / ") || strings.Contains(c.Key, " / ") {
			return ErrInvalid
		}
		c.Key = c.Subject + " / " + c.Key
		if !validText(c.Key, 263) {
			return ErrInvalid
		}
		if secret.MatchString(c.Key) {
			return ErrSecret
		}
	}
	if c.JSON {
		if err := checkedJSON(c.Value); err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	var normalized []string
	for _, label := range c.Entities {
		if !validText(label, 128) || strings.ContainsAny(label, "\r\n\t") {
			return ErrInvalid
		}
		label = strings.ToLower(strings.TrimSpace(norm.NFKC.String(label)))
		if !validText(label, 128) {
			return ErrInvalid
		}
		if secret.MatchString(label) {
			return ErrSecret
		}
		if !seen[label] {
			seen[label] = true
			normalized = append(normalized, label)
		}
	}
	sort.Strings(normalized)
	c.Entities = normalized
	return nil
}

func saveMeta(tx *sql.Tx, eid string, c Candidate) error {
	if !c.JSON && len(c.Entities) == 0 && c.Subject == "" {
		return nil
	}
	if _, err := tx.Exec("INSERT INTO evidence_meta VALUES(?,?,?,?)", eid, c.Subject, strings.TrimPrefix(c.Key, c.Subject+" / "), c.JSON); err != nil {
		return err
	}
	for _, label := range c.Entities {
		if _, err := tx.Exec("INSERT INTO evidence_entities VALUES(?,?)", eid, label); err != nil {
			return err
		}
	}
	return nil
}

// Detect retries before assigning an implicit valid time. Keep only the input
// digest and original receipt, never another copy of evidence or a raw path.
func (s *Store) deliver(tx *sql.Tx, c Candidate, source string, explicit bool) (Receipt, error) {
	if c.EventID == "" {
		return s.ingest(tx, c, source, explicit)
	}
	hash, saved, err := s.eventReceipt(tx, c, source, explicit)
	if err != nil {
		return Receipt{}, err
	}
	if saved != nil {
		return *saved, nil
	}
	r, err := s.ingest(tx, c, source, explicit)
	if err != nil {
		return Receipt{}, err
	}
	b, err := json.Marshal(r)
	if err != nil {
		return Receipt{}, err
	}
	_, err = tx.Exec("INSERT INTO event_receipts VALUES(?,?,?)", c.EventID, hash, string(b))
	return r, err
}

// eventReceipt is read-only. Preview and delivery must agree on which input
// a client event identifies, even after restart or permanent erasure.
func (s *Store) eventReceipt(tx *sql.Tx, c Candidate, source string, explicit bool) ([]byte, *Receipt, error) {
	var retired bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM retired_event_ids WHERE event_id=?)", c.EventID).Scan(&retired); err != nil {
		return nil, nil, err
	}
	if retired {
		return nil, nil, ErrConflict
	}
	identity := []any{c, source, explicit}
	if c.reviewOnly {
		identity = append(identity, "review-only")
	}
	data, err := json.Marshal(identity)
	if err != nil {
		return nil, nil, ErrInvalid
	}
	hash := sha256.Sum256(data)
	var fingerprint []byte
	var raw string
	err = tx.QueryRow("SELECT fingerprint,receipt FROM event_receipts WHERE event_id=?", c.EventID).Scan(&fingerprint, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return hash[:], nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if !bytes.Equal(fingerprint, hash[:]) {
		return nil, nil, ErrConflict
	}
	var saved Receipt
	if json.Unmarshal([]byte(raw), &saved) != nil || saved.ProjectID != s.ID || len(saved.Decisions) != 1 {
		return nil, nil, ErrUnsafe
	}
	saved.Decisions[0].Duplicate = true
	return hash[:], &saved, nil
}
