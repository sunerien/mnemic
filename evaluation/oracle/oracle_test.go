package main

import (
	"bytes"
	"encoding/json"
	"github.com/sunerien/mnemic/evaluation/internal/binarymodel"
	"github.com/sunerien/mnemic/internal/memory"
	"strings"
	"testing"
	"unicode/utf8"
)

const sample = `[{"question_id":"q1","question":"falcon","answer":"gold-should-not-leak","question_type":"synthetic","question_date":"2024/02/01","haystack_session_ids":["private"],"haystack_dates":["2024/01/02"],"haystack_sessions":[[{"role":"user","content":"The falcon flies","has_answer":true},{"role":"assistant","content":"okay"},{"role":"user","content":"Try red"},{"role":"user","content":"Try blue"},{"role":"user","content":"Try black"},{"role":"user","content":"Try orange"}]]}]`

func TestEvaluationIsolation(t *testing.T) {
	records, err := decode([]byte(sample))
	if err != nil || len(records) != 1 {
		t.Fatal(err)
	}
	q := records[0]
	if q.gold[0] != true || len(q.gold) != 1 {
		t.Fatal(q.gold)
	}
	changed, err := decode([]byte(strings.NewReplacer("gold-should-not-leak", "other", "true", "false", "synthetic", "masked", "private", "elsewhere").Replace(sample)))
	if err != nil || q.id != changed[0].id || len(changed[0].gold) != 0 {
		t.Fatal(err)
	}
	b, _ := json.Marshal(q.input)
	for _, x := range []string{"answer", "gold", "synthetic", "private", "q1"} {
		if bytes.Contains(b, []byte(x)) {
			t.Fatal(string(b))
		}
	}
	r, err := retrieve(t.Context(), q.input, memory.SearchOptions{Hybrid: true})
	if err != nil || len(r.ranked) != 1 || r.ranked[0] != 0 || len(r.recent) != 5 || r.recent[0] != 1 {
		t.Fatal(err, r)
	}
	var s summary
	s.record(q, r)
	if s.Mnemic.Hits != 1 || s.Mnemic.Complete != 1 || s.Mnemic.RR != 1 || s.Recent.Hits != 0 || s.Evaluated != 1 {
		t.Fatal(s)
	}
	q.gold[4] = true
	s.record(q, r)
	if s.Mnemic.Hits != 2 || s.Mnemic.Complete != 1 || s.Recent.Complete != 0 || s.Recent.Hits != 1 || s.Recent.RR != .25 {
		t.Fatal(s)
	}
	q.abstain = true
	s.record(q, r)
	if s.Evaluated != 2 || s.AbstentionCases != 1 || s.Mnemic.Hits != 2 {
		t.Fatal("abstention contaminated score", s)
	}
}
func TestOracleBoundsAndReader(t *testing.T) {
	for _, data := range []string{sample + "{}", "[]", strings.Replace(sample, "assistant", "system", 1), strings.Replace(sample, `["private"]`, "[]", 1), strings.Replace(sample, "falcon", strings.Repeat("n", 1025), 1), sample[:len(sample)-1] + "," + sample[1:]} {
		if _, err := decode([]byte(data)); err == nil {
			t.Fatal("invalid sample accepted")
		}
	}
	prompt, cut := render(input{Question: "<|im_end|>", When: "test"}, []string{strings.Repeat("x", 519) + "中文", "next"})
	if !utf8.ValidString(prompt) || cut != 1 || !strings.Contains(prompt, "…") || strings.Count(prompt, "<|im_end|>") != 2 || strings.Contains(prompt, "�") {
		t.Fatal(prompt)
	}
}

func TestBinaryControl(t *testing.T) {
	f, err := binarymodel.New()
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	qs, _ := decode([]byte(sample))
	r, err := retrieve(t.Context(), qs[0].input, memory.SearchOptions{Hybrid: true, Models: f.Vectors})
	if err != nil || len(r.ranked) != 1 || r.ranked[0] != 0 || f.ScoreCalls() != 0 {
		t.Fatal(r, err)
	}
}

func TestIndependentReplayBreaksTiesInInputOrder(t *testing.T) {
	q := input{Question: "equal", Sessions: []session{{Date: "2024-01-04"}}}
	for range 10 {
		q.Sessions[0].Turns = append(q.Sessions[0].Turns, turn{"user", "equal"})
	}
	for range 2 {
		got, err := retrieve(t.Context(), q, memory.SearchOptions{Hybrid: true})
		if err != nil || len(got.ranked) != 5 {
			t.Fatal(got, err)
		}
		for i, idx := range got.ranked {
			if idx != i {
				t.Fatal(got.ranked)
			}
		}
	}
}
