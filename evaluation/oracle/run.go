package main

import (
	"context"
	"fmt"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/memory/admission"
	"github.com/sunerien/mnemic/internal/provider"
)

type choices struct {
	turns          []string
	ranked, recent []int
}

// Use an isolated store for every question and the same order as the input,
// including when session dates are out of order.
func retrieve(ctx context.Context, in input, opts memory.SearchOptions) (choices, error) {
	var r choices
	err := memory.Experiment(ctx, memory.Controls{}, func(s *memory.Store) error {
		var err error
		r, err = selectTurns(ctx, s, in, opts)
		return err
	})
	return r, err
}
func selectTurns(ctx context.Context, s *memory.Store, in input, opts memory.SearchOptions) (choices, error) {
	var r choices
	ids := map[string]int{}
	for _, sess := range in.Sessions {
		for _, t := range sess.Turns {
			value := sess.Date + " " + t.Role + ": " + t.Content
			idx := len(r.turns)
			r.turns = append(r.turns, value)
			src := "AGENT_INFERENCE"
			if t.Role == "user" {
				src = "USER_EXPLICIT"
			}
			c := memory.Candidate{Key: fmt.Sprintf("turn %03d", idx+1), Intent: "ASSERT", Input: admission.Input{Kind: "fact", Value: value, Confidence: .9, Importance: .8}}
			v, err := s.Observe(ctx, c, src, true)
			if err != nil {
				return r, err
			}
			if v.Decisions[0].Decision == "WRITE" {
				ids[v.EvidenceID] = idx
			}
		}
	}
	result, err := s.Search(ctx, in.Question, opts)
	if err != nil {
		return r, err
	}
	for _, v := range result.Memories {
		idx, ok := ids[v.EvidenceID]
		if !ok {
			return r, invalid
		}
		r.ranked = append(r.ranked, idx)
	}
	for i := max(0, len(r.turns)-5); i < len(r.turns); i++ {
		r.recent = append(r.recent, i)
	}
	return r, nil
}

type metrics struct {
	Hits      int      `json:"any_at_5"`
	Complete  int      `json:"all_at_5"`
	Retrieved int      `json:"marked_turns_retrieved"`
	RR        float64  `json:"reciprocal_rank_sum"`
	MRR       *float64 `json:"mrr_at_5"`
}
type summary struct {
	Questions       int     `json:"questions"`
	Turns           int     `json:"turns"`
	Marked          int     `json:"marked_turns_scored"`
	Evaluated       int     `json:"scored"`
	AbstentionCases int     `json:"abstention_questions"`
	Unlabelled      int     `json:"other_unlabelled"`
	Mnemic          metrics `json:"mnemic"`
	Recent          metrics `json:"last_five"`
}

func (s *summary) record(q question, r choices) {
	s.Questions++
	s.Turns += len(r.turns)
	if q.abstain {
		s.AbstentionCases++
		return
	}
	if len(q.gold) == 0 {
		s.Unlabelled++
		return
	}
	s.Evaluated++
	s.Marked += len(q.gold)
	add := func(m *metrics, selection []int) {
		hits := 0
		for i, n := range selection {
			if !q.gold[n] {
				continue
			}
			if hits == 0 {
				m.Hits++
				m.RR += 1 / float64(i+1)
			}
			m.Retrieved++
			hits++
		}
		if hits == len(q.gold) {
			m.Complete++
		}
		avg := m.RR / float64(s.Evaluated)
		m.MRR = &avg
	}
	add(&s.Mnemic, r.ranked)
	add(&s.Recent, r.recent)
}

type answer struct {
	provider.Prediction
	Turns   int `json:"turns"`
	Clipped int `json:"clipped"`
}
type pair struct {
	ID       string `json:"case_id"`
	Mnemic   answer `json:"mnemic"`
	Baseline answer `json:"baseline"`
}

func generate(ctx context.Context, model *provider.Reader, in input, r choices) (pair, error) {
	var p pair
	read := func(sel []int) (answer, error) {
		history := make([]string, len(sel))
		for i, n := range sel {
			history[i] = r.turns[n]
		}
		prompt, clipped := render(in, history)
		v, err := model.Generate(ctx, prompt)
		return answer{v, len(sel), clipped}, err
	}
	var err error
	if p.Mnemic, err = read(r.ranked); err != nil {
		return pair{}, err
	}
	p.Baseline, err = read(r.recent)
	return p, err
}
