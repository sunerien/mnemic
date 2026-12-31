// Package legacy reads a bounded, operator-supplied Mnemic JSONL export.
// It has no database, model, filesystem or network access.
package legacy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

var ErrArchive = errors.New("invalid or unsupported memory export")
var tables = []string{"projects", "conversations", "messages", "observations", "beliefs", "belief_versions", "memory_embeddings", "audit_log"}

const (
	maxRows = 10000
	maxLine = 1 << 20
	// MaxBytes bounds both the approved file read and decoder.
	MaxBytes = 16 << 20
)

type fields map[string]json.RawMessage
type archive map[string]map[string]fields

func identifier(s string) bool {
	id, err := uuid.Parse(s)
	return err == nil && id.String() == s
}

func (v fields) str(k string) string {
	var s string
	if json.Unmarshal(v[k], &s) != nil || strings.ContainsRune(s, utf8.RuneError) {
		return ""
	}
	return s
}
func (v fields) number(k string) int {
	var n int
	if string(v[k]) == "null" || json.Unmarshal(v[k], &n) != nil {
		return -1
	}
	return n
}
func instant(v string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339Nano, v)
	t = t.UTC()
	return t, err == nil && !t.IsZero() && t.Year() >= 1 && t.Year() <= 9999
}

// Decode objects with exact, case-sensitive field names. Go's ordinary
// struct decoder accepts repeated keys and matches case-insensitively.
func object(b []byte, keys ...string) (fields, bool) {
	if !json.Valid(b) {
		return nil, false
	}
	d := json.NewDecoder(bytes.NewReader(b))
	if t, e := d.Token(); e != nil || t != json.Delim('{') {
		return nil, false
	}
	f := fields{}
	for d.More() {
		k, e := d.Token()
		s, ok := k.(string)
		if e != nil || !ok || f[s] != nil || len(f) >= 128 {
			return nil, false
		}
		var val json.RawMessage
		if d.Decode(&val) != nil {
			return nil, false
		}
		f[s] = val
	}
	if len(keys) > 0 {
		if len(f) != len(keys) {
			return nil, false
		}
		for _, name := range keys {
			if f[name] == nil {
				return nil, false
			}
		}
	}
	return f, true
}

// Decode verifies the original bytes including line feeds, then projects one
// selected source namespace. A digest proves consistency, not authorship.
func Decode(r io.Reader, project string) (Projection, error) {
	if !identifier(project) || r == nil {
		return Projection{}, ErrArchive
	}
	b, err := io.ReadAll(io.LimitReader(r, MaxBytes+1))
	if err != nil || len(b) > MaxBytes || len(b) == 0 || b[len(b)-1] != '\n' || !utf8.Valid(b) || bytes.IndexByte(b, '\r') >= 0 {
		return Projection{}, ErrArchive
	}
	n := bytes.Count(b, []byte{'\n'})
	if n < 2 || n > maxRows+2 {
		return Projection{}, ErrArchive
	}
	lines := bytes.Split(b[:len(b)-1], []byte{'\n'})
	for _, line := range lines {
		if len(line) == 0 || len(line) > maxLine {
			return Projection{}, ErrArchive
		}
	}
	header, ok := object(lines[0], "kind", "format", "schema_version", "export_id", "created_at", "tables")
	var names []string
	_, clock := instant(header.str("created_at"))
	if !ok || !clock || header.str("kind") != "manifest" || header.str("format") != "mnemic-memory-jsonl" || header.number("schema_version") != 1 || !identifier(header.str("export_id")) || len(header["tables"]) > 1024 || json.Unmarshal(header["tables"], &names) != nil || !slices.Equal(tables, names) {
		return Projection{}, ErrArchive
	}
	final := lines[n-1]
	end, ok := object(final, "kind", "record_count", "counts", "sha256")
	digest := sha256.Sum256(b[:len(b)-len(final)-1])
	if !ok || end.str("kind") != "end" || end.number("record_count") != n-2 || end.str("sha256") != hex.EncodeToString(digest[:]) {
		return Projection{}, ErrArchive
	}
	counts, ok := object(end["counts"], tables...)
	if !ok {
		return Projection{}, ErrArchive
	}
	a := archive{}
	for _, name := range tables {
		a[name] = map[string]fields{}
	}
	for _, line := range lines[1 : n-1] {
		row, ok := object(line, "kind", "table", "row_json")
		table := a[row.str("table")]
		raw := row.str("row_json")
		if !ok || row.str("kind") != "row" || table == nil || strings.ContainsAny(raw, "\r\n") {
			return Projection{}, ErrArchive
		}
		data, ok := object([]byte(raw))
		id := data.str("id")
		if !ok || !identifier(id) || table[id] != nil {
			return Projection{}, ErrArchive
		}
		table[id] = data
	}
	for _, name := range tables {
		if counts.number(name) != len(a[name]) {
			return Projection{}, ErrArchive
		}
	}
	return a.selectProject(project, header.str("export_id"))
}
