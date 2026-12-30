// Package review implements the offline version-one LongMemEval review
// worksheet and adjudication protocol. It has no model or network access.
package review

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

var invalid = errors.New("invalid or inconsistent evaluation inputs")

const Judge = "gpt-4o-2024-08-06"

var tasks = []string{"single-session-user", "single-session-preference", "single-session-assistant", "multi-session", "temporal-reasoning", "knowledge-update"}

type Reference struct {
	ID       string `json:"question_id"`
	Task     string `json:"question_type"`
	Question string `json:"question"`
	Answer   any    `json:"answer"`
}
type Judgment struct {
	Model string `json:"model"`
	Label *bool  `json:"label"`
}
type Prediction struct {
	ID         string    `json:"question_id"`
	Hypothesis *string   `json:"hypothesis"`
	Eval       *Judgment `json:"autoeval_label,omitempty"`
}
type Run struct {
	Version    int          `json:"schemaVersion"`
	Subset     string       `json:"subset"`
	Seed       int64        `json:"seed"`
	Size       int          `json:"sampleSize"`
	References []Reference  `json:"references"`
	Mnemic     []Prediction `json:"mnemic"`
	Baseline   []Prediction `json:"baseline"`
	Review     *Sheet       `json:"review,omitempty"`
}

type Sheet struct {
	Version int    `json:"schemaVersion"`
	Batch   string `json:"batch"`
	Rows    []Row  `json:"rows"`
}
type Row struct {
	ID       string `json:"id"`
	Question string `json:"question"`
	Answer   any    `json:"answer"`
	A        string `json:"a"`
	B        string `json:"b"`
	ACorrect *bool  `json:"aCorrect"`
	BCorrect *bool  `json:"bCorrect"`
}

// encoding/json otherwise accepts repeated fields and lets the last vote
// silently replace a previous one. Compare decoded keys before binding to a
// struct, where case variants would also refer to the same field.
func uniqueFields(d *json.Decoder, depth int) bool {
	if depth > 16 {
		return false
	}
	t, err := d.Token()
	if err != nil {
		return false
	}
	if t != json.Delim('{') && t != json.Delim('[') {
		return true
	}
	seen := map[string]bool{}
	for d.More() {
		if t == json.Delim('{') {
			token, err := d.Token()
			k, ok := token.(string)
			k = strings.ToLower(k)
			if err != nil || !ok || seen[k] {
				return false
			}
			seen[k] = true
		}
		if !uniqueFields(d, depth+1) {
			return false
		}
	}
	_, err = d.Token()
	return err == nil
}

func Decode(rd io.Reader, out any) error {
	raw, err := io.ReadAll(io.LimitReader(rd, 32<<20+1))
	if err != nil || len(raw) > 32<<20 || !utf8.Valid(raw) || !uniqueFields(json.NewDecoder(bytes.NewReader(raw)), 0) {
		return invalid
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(out) != nil || d.Decode(new(any)) != io.EOF {
		return invalid
	}
	return nil
}

func index(rows []Prediction, n int, judged bool) (map[string]Prediction, error) {
	if len(rows) != n {
		return nil, invalid
	}
	byID := make(map[string]Prediction, n)
	for _, v := range rows {
		if _, ok := byID[v.ID]; ok || v.Hypothesis == nil || len(*v.Hypothesis) > 16384 || judged != (v.Eval != nil) {
			return nil, invalid
		}
		if v.Eval != nil && (v.Eval.Model != Judge || v.Eval.Label == nil) {
			return nil, invalid
		}
		byID[v.ID] = v
	}
	return byID, nil
}

// Preserve JSON.stringify field order and literal UTF-8 for the original
// review-v1 digests, including angle brackets and Unicode line separators.
func digest(parts ...any) string {
	var data bytes.Buffer
	e := json.NewEncoder(&data)
	e.SetEscapeHTML(false)
	if err := e.Encode(parts); err != nil {
		return ""
	}
	raw := data.Bytes()[:data.Len()-1]
	var out []byte
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' && i+1 < len(raw) {
			if i+6 <= len(raw) && (string(raw[i:i+6]) == `\u2028` || string(raw[i:i+6]) == `\u2029`) {
				out = append(out, 0xe2, 0x80, 0xa8+raw[i+5]-'8')
				i += 5
				continue
			}
			out = append(out, raw[i])
			i++
		}
		out = append(out, raw[i])
	}
	sum := sha256.Sum256(out)
	return hex.EncodeToString(sum[:])
}

type ranked struct {
	ID              string    `json:"id"`
	Ref             Reference `json:"ref"`
	Left            string    `json:"left"`
	Right           string    `json:"right"`
	first           bool
	leftOK, rightOK bool
}

func (r Run) prepare() (Sheet, []ranked, error) {
	var sheet Sheet
	n := len(r.References)
	if r.Size == 0 {
		r.Size = 30
	}
	if r.Version != 1 || r.Subset != "oracle" && r.Subset != "m" && r.Subset != "s" || r.Seed < -(1<<53-1) || r.Seed > 1<<53-1 || r.Size < 30 || r.Size > n || n > 500 || len(r.Mnemic) != n {
		return sheet, nil, invalid
	}
	judged := r.Mnemic[0].Eval != nil
	left, err := index(r.Mnemic, n, judged)
	if err != nil {
		return sheet, nil, err
	}
	right, err := index(r.Baseline, n, judged)
	if err != nil {
		return sheet, nil, err
	}
	pairs := make([]ranked, 0, n)
	for _, ref := range r.References {
		if ref.ID == "" || len(ref.ID) > 256 || strings.IndexFunc(ref.ID, unicode.IsSpace) != -1 || ref.Question == "" || !slices.Contains(tasks, ref.Task) {
			return sheet, nil, invalid
		}
		switch ref.Answer.(type) {
		case string, float64:
		default:
			return sheet, nil, invalid
		}
		l, ok := left[ref.ID]
		if !ok {
			return sheet, nil, invalid
		}
		b, ok := right[ref.ID]
		if !ok {
			return sheet, nil, invalid
		}
		delete(left, ref.ID)
		p := ranked{ID: digest("sample", r.Seed, ref.ID), Ref: ref, Left: *l.Hypothesis, Right: *b.Hypothesis}
		if judged {
			p.leftOK, p.rightOK = *l.Eval.Label, *b.Eval.Label
		}
		p.first = digest("order", r.Seed, p.ID) < "8"
		pairs = append(pairs, p)
	}
	sort.Slice(pairs, func(i, j int) bool { return pairs[i].ID < pairs[j].ID })
	sheet.Version = 1
	sheet.Batch = digest("review-v1", r.Subset, r.Seed, r.Size, pairs)
	if sheet.Batch == "" {
		return Sheet{}, nil, invalid
	}
	for _, p := range pairs[:r.Size] {
		row := Row{ID: p.ID, Question: p.Ref.Question, Answer: p.Ref.Answer, A: p.Left, B: p.Right}
		if !p.first {
			row.A, row.B = row.B, row.A
		}
		sheet.Rows = append(sheet.Rows, row)
	}
	return sheet, pairs, nil
}
func (r Run) Prepare() (Sheet, error) {
	sheet, _, err := r.prepare()
	return sheet, err
}
