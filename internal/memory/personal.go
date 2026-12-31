package memory

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"golang.org/x/text/unicode/norm"
)

// PersonalDB has its own format and no attachment to project databases. The
// workspace layer owns file identity, process locking and project consent.
type PersonalDB struct {
	db *sql.DB
	ID string
}

type Preference struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

func PreferenceInput(key, value string) (Preference, error) {
	if !validText(key, 128) || !validText(value, 512) || len(tokens(key, false)) == 0 {
		return Preference{}, ErrInvalid
	}
	if strings.ContainsAny(key+value, "\r\n\t\u2028\u2029") || strings.IndexFunc(key+value, func(r rune) bool { return unicode.Is(unicode.Cf, r) }) >= 0 {
		return Preference{}, ErrInvalid
	}
	key = strings.ToLower(strings.TrimSpace(key))
	value = strings.TrimSpace(value)
	if secret.MatchString(norm.NFKC.String(key + " = " + value)) {
		return Preference{}, ErrSecret
	}
	return Preference{Key: key, Value: value}, nil
}

func OpenPersonal(ctx context.Context, file string, create, writable bool) (*PersonalDB, error) {
	mode := "mode=ro"
	if writable {
		mode = "mode=rw&_txlock=immediate&_pragma=secure_delete(1)"
	}
	db, err := sql.Open("sqlite", fileURI(file, mode+"&_pragma=trusted_schema(0)&_pragma=busy_timeout(1000)"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	var id string
	if create {
		id = uuid.NewString()
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			db.Close()
			return nil, err
		}
		if _, err = tx.Exec(`CREATE TABLE personal_store (
     singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL CHECK(version=1),id TEXT NOT NULL
   ) STRICT;
   CREATE TABLE preferences (
     id TEXT PRIMARY KEY, topic TEXT UNIQUE NOT NULL CHECK(length(topic) BETWEEN 1 AND 128),
     value TEXT NOT NULL CHECK(length(value) BETWEEN 1 AND 512)
   ) STRICT;
   INSERT INTO personal_store VALUES(1,1,?)`, id); err != nil {
			tx.Rollback()
			db.Close()
			return nil, err
		}
		if err = tx.Commit(); err != nil {
			db.Close()
			return nil, err
		}
	}
	var actual string
	if err := db.QueryRowContext(ctx, `SELECT id FROM personal_store WHERE singleton=1 AND version=1
 AND (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('preferences','personal_store'))=2`).Scan(&actual); err != nil || !ValidID(actual) || create && id != actual {
		db.Close()
		return nil, ErrUnsafe
	}
	return &PersonalDB{db: db, ID: actual}, nil
}

func (p *PersonalDB) Close() error { return p.db.Close() }

func (p *PersonalDB) Save(ctx context.Context, input Preference, expected string, confirm bool) (string, error) {
	if !confirm {
		return "", ErrConfirm
	}
	clean, err := PreferenceInput(input.Key, input.Value)
	if err != nil {
		return "", err
	}
	id := uuid.NewString()
	var result sql.Result
	if expected == "" {
		result, err = p.db.ExecContext(ctx, `INSERT INTO preferences(id,topic,value)
 SELECT ?,?,? WHERE (SELECT count(*) FROM preferences)<128 ON CONFLICT(topic) DO NOTHING`, id, clean.Key, clean.Value)
	} else {
		if !ValidID(expected) {
			return "", ErrInvalid
		}
		result, err = p.db.ExecContext(ctx, "UPDATE preferences SET id=?,value=? WHERE topic=? AND id=?", id, clean.Value, clean.Key, expected)
	}
	if err != nil {
		return "", err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return "", ErrConflict
	}
	return id, nil
}

func (p *PersonalDB) Delete(ctx context.Context, id string, confirm bool) error {
	if !confirm {
		return ErrConfirm
	}
	if !ValidID(id) {
		return ErrInvalid
	}
	result, err := p.db.ExecContext(ctx, "DELETE FROM preferences WHERE id=?", id)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return ErrNotFound
	}
	return nil
}

func (p *PersonalDB) List(ctx context.Context) ([]Preference, error) {
	rows, err := p.db.QueryContext(ctx, `SELECT id,topic,value FROM preferences ORDER BY topic LIMIT 129`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Preference{}
	for rows.Next() {
		var pref Preference
		if err := rows.Scan(&pref.ID, &pref.Key, &pref.Value); err != nil {
			return nil, err
		}
		v, err := PreferenceInput(pref.Key, pref.Value)
		if err != nil || !ValidID(pref.ID) || v.Key != pref.Key || v.Value != pref.Value || len(out) >= 128 {
			return nil, ErrUnsafe
		}
		out = append(out, pref)
	}
	return out, rows.Err()
}

type PreferenceChoice struct {
	Origin     string `json:"origin"`
	Reason     string `json:"reason"`
	Key        string `json:"key"`
	ID         string `json:"id,omitempty"`
	EvidenceID string `json:"evidence_id,omitempty"`
	Value      string `json:"value,omitempty"`
}

// An empty query means explicit inspection by the local operator. Check
// overrides against all active topics even if a budget omitted their values.
func (s *Store) PreferenceChoices(ctx context.Context, prefs []Preference, query string) ([]PreferenceChoice, error) {
	terms := map[string]bool{}
	for _, v := range tokens(query, false) {
		terms[v] = true
	}
	out := []PreferenceChoice{}
	err := s.transaction(ctx, func(tx *sql.Tx) error {
		for _, p := range prefs {
			if query != "" {
				match := false
				for _, v := range tokens(p.Key, true) {
					if terms[v] {
						match = true
						break
					}
				}
				if !match {
					continue
				}
			}
			choice := PreferenceChoice{Key: p.Key}
			err := tx.QueryRow(`SELECT id,evidence_id FROM current_memory WHERE topic=? AND status='active'`, p.Key).Scan(&choice.ID, &choice.EvidenceID)
			switch {
			case errors.Is(err, sql.ErrNoRows):
				choice.ID = p.ID
				choice.Value = p.Value
				choice.Origin, choice.Reason = "personal", "personal_fallback"
			case err != nil:
				return err
			case !ValidID(choice.ID) || !ValidID(choice.EvidenceID):
				return ErrUnsafe
			default:
				choice.Origin, choice.Reason = "project", "project_override"
			}
			out = append(out, choice)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
