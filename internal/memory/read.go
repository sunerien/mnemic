package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"unicode"
)

type Memory struct {
	JSON          bool   `json:"json,omitempty"`
	Replayed      bool   `json:"replayed,omitempty"`
	ID            string `json:"id"`
	ProjectID     string `json:"project_id"`
	Key           string `json:"key"`
	CurrentValue  string `json:"current_value"`
	Revision      int    `json:"revision,omitempty"`
	EvidenceID    string `json:"evidence_id"`
	EvidenceCount int    `json:"evidence_count,omitempty"`
	Status        string `json:"status"`
	CreatedAt     string `json:"created_at"`
}

type Filter struct {
	Q             string
	Limit, Offset int
	Deleted       bool
}

func (f Filter) valid() bool {
	return f.Limit >= 1 && f.Limit <= 100 && f.Offset >= 0 && int64(f.Offset) <= 9007199254740991 && (f.Q == "" || validText(f.Q, 200))
}

const memoryColumns = `SELECT r.id,r.topic,r.body,r.revision,r.evidence_id,
 (SELECT count(*) FROM evidence e LEFT JOIN pending p ON e.id=p.id
   LEFT JOIN observations o ON o.evidence_id=e.id WHERE e.record_id=r.id AND (o.action IS NULL OR o.action NOT IN ('weaken','ignore','retract')) AND (p.state IS NULL OR p.state='accepted')),
 r.status,r.created_at,coalesce(j.is_json,0)`
const memoryFrom = ` FROM current_memory r LEFT JOIN evidence_meta j ON j.id=r.evidence_id `

const selectMemory = memoryColumns + memoryFrom

func (m *Memory) columns() []any {
	return []any{&m.ID, &m.Key, &m.CurrentValue, &m.Revision, &m.EvidenceID, &m.EvidenceCount, &m.Status, &m.CreatedAt, &m.JSON}
}

func (s *Store) records(ctx context.Context, clause string, args ...any) ([]Memory, error) {
	rows, err := s.db.QueryContext(ctx, selectMemory+clause, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Memory{}
	for rows.Next() {
		m := Memory{ProjectID: s.ID}
		if err = rows.Scan(m.columns()...); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) Get(ctx context.Context, id string) (Memory, error) {
	if !ValidID(id) {
		return Memory{}, ErrInvalid
	}
	rows, err := s.records(ctx, "WHERE r.id=? AND r.status='active'", id)
	if err != nil {
		return Memory{}, err
	}
	if len(rows) == 0 {
		return Memory{}, ErrNotFound
	}
	return rows[0], nil
}

const listFilter = `WHERE r.status=? AND (instr(lower(r.topic), lower(?))>0 OR instr(lower(r.body), lower(?))>0)
 ORDER BY r.created_at DESC,r.id LIMIT ? OFFSET ?`

func (f Filter) args() []any {
	status := "active"
	if f.Deleted {
		status = "deleted"
	}
	return []any{status, f.Q, f.Q, f.Limit, f.Offset}
}

func (s *Store) List(ctx context.Context, f Filter) ([]Memory, error) {
	if !f.valid() {
		return nil, ErrInvalid
	}
	return s.records(ctx, listFilter, f.args()...)
}

type Pending struct {
	Subject   string    `json:"subject,omitempty"`
	Attribute string    `json:"attribute,omitempty"`
	JSON      bool      `json:"json,omitempty"`
	Entities  []string  `json:"entities,omitempty"`
	Proposal  *Proposal `json:"proposal,omitempty"`
	ID        string    `json:"id"`
	RecordID  string    `json:"record_id"`
	Key       string    `json:"key"`
	Candidate string    `json:"candidate"`
	Current   string    `json:"current_value"`
	Base      int       `json:"base_revision"`
	Revision  int       `json:"current_revision"`
}

func (s *Store) Pending(ctx context.Context, f Filter) ([]Pending, error) {
	if !f.valid() || f.Q != "" || f.Deleted {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT w.*,coalesce(m.subject,''),coalesce(m.attribute,w.topic),coalesce(m.is_json,0),
 (SELECT json_group_array(label) FROM evidence_entities WHERE evidence_id=w.id), `+gateProjection+`
 FROM (SELECT p.id AS id,r.id AS rid,r.topic,e.body,r.body,p.base_revision,r.revision
 FROM pending p JOIN current_memory r ON p.record_id=r.id JOIN evidence e ON e.id=p.id AND e.record_id=r.id
 WHERE p.state='pending' AND r.status='active' UNION ALL SELECT id,'',topic,body,'',0,0 FROM proposals) w
 LEFT JOIN evidence_meta m ON m.id=w.id
 LEFT JOIN gate_results g ON g.id=w.id
 LEFT JOIN proposal_intent i ON i.id=w.id
 ORDER BY w.id LIMIT ? OFFSET ?`, f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Pending{}
	for rows.Next() {
		var p Pending
		var entities string
		var proposal *string
		if err = rows.Scan(&p.ID, &p.RecordID, &p.Key, &p.Candidate, &p.Current, &p.Base, &p.Revision, &p.Subject, &p.Attribute, &p.JSON, &entities, &proposal); err != nil {
			return nil, err
		}
		if json.Unmarshal([]byte(entities), &p.Entities) != nil {
			return nil, ErrUnsafe
		}
		if p.Proposal, err = decodeProposal(proposal); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type Version struct {
	Revision   int    `json:"revision"`
	Value      string `json:"value"`
	EvidenceID string `json:"evidence_id"`
	Received   string `json:"received_at"`
	Recorded   string `json:"recorded_at"`
}

func (s *Store) History(ctx context.Context, id string) ([]Version, error) {
	if !ValidID(id) {
		return nil, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, `SELECT v.revision,e.body,e.id,e.received,v.recorded FROM versions v
 JOIN evidence e ON e.record_id=v.record_id AND e.id=v.evidence_id WHERE v.record_id=? ORDER BY v.revision DESC LIMIT 100`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Version
	for rows.Next() {
		var v Version
		if err = rows.Scan(&v.Revision, &v.Value, &v.EvidenceID, &v.Received, &v.Recorded); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, ErrNotFound
	}
	return out, nil
}

// Segment Han runs into overlapping pairs so short Chinese queries match a longer sentence.
// Other scripts use whole words. Only letters and numbers reach the FTS expression.
func tokens(text string, index bool) []string {
	var words []string
	var word strings.Builder
	flush := func() {
		if word.Len() > 0 {
			words = append(words, word.String())
			word.Reset()
		}
	}
	var prev rune
	single := false
	endHan := func() {
		if single && !index {
			words = append(words, string(prev))
		}
		prev = 0
		single = false
	}
	for _, r := range strings.ToLower(text) {
		if unicode.Is(unicode.Han, r) {
			flush()
			if index {
				words = append(words, string(r))
			}
			single = prev == 0
			if prev != 0 {
				words = append(words, string([]rune{prev, r}))
			}
			prev = r
			continue
		}
		endHan()
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			word.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	endHan()
	return words
}

func reindex(tx *sql.Tx, id string) error {
	if _, err := tx.Exec("DELETE FROM search WHERE record_id=?", id); err != nil {
		return err
	}
	var key, text string
	err := tx.QueryRow("SELECT topic,body FROM current_memory WHERE id=? AND status='active'", id).Scan(&key, &text)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec("INSERT INTO search(record_id,terms) VALUES(?,?)", id, strings.Join(tokens(key+" "+text, true), " "))
	return err
}

type Result struct {
	Abstained bool     `json:"abstained"`
	Memories  []Memory `json:"memories"`
}

func (s *Store) Recall(ctx context.Context, query string) (Result, error) {
	return s.keyword(ctx, query, 5, "")
}

func (s *Store) keyword(ctx context.Context, query string, limit int, cut string) (Result, error) {
	if !validText(query, 1000) {
		return Result{}, ErrInvalid
	}
	words := tokens(query, false)
	if len(words) == 0 {
		return Result{true, []Memory{}}, nil
	}
	items, err := s.records(ctx, `JOIN search ON search.record_id=r.id
 WHERE r.status='active' AND search MATCH ? `+strings.ReplaceAll(eligible, "m.", "r.")+` ORDER BY rank,r.id LIMIT ?`, keywordExpression(words), cut, cut, limit)
	return Result{len(items) == 0, items}, err
}

func keywordExpression(words []string) string {
	expr := make([]string, 0, 32)
	seen := map[string]bool{}
	for _, w := range words {
		if seen[w] {
			continue
		}
		seen[w] = true
		expr = append(expr, `"`+w+`"`)
		if len(expr) == 32 {
			break
		}
	}
	return strings.Join(expr, " OR ")
}
