package main

import (
	"context"
	"fmt"
	"github.com/sunerien/mnemic/evaluation/internal/binarymodel"
	"strings"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/memory/admission"
)

type arm struct {
	name, control string
	enabled       bool
}

var variants = []arm{
	{"retrieval_vector", "weighted", false},
	{"retrieval_keyword", "weighted", false},
	{"retrieval_entity", "weighted", true},
	{"retrieval_time", "weighted", true},
	{"memory_gate", "weighted", false},
	{"authority_resolution", "weighted", false},
	{"read_time_reinforcement", "weighted", true},
	{"decay", "rrf", true},
	{"reranker", "rrf", true},
	{"read_time_resolution", "rrf", true},
}

func instant(query string) time.Time {
	if parts := dated.FindStringSubmatch(query); parts != nil {
		v, _ := time.Parse(layout, parts[2])
		return v
	}
	return time.Time{}
}
func (a arm) options(f *binarymodel.Server, query string) memory.SearchOptions {
	o := memory.SearchOptions{Hybrid: true, Models: f.Vectors}
	if a.control == "weighted" {
		o.Weights = map[string]float64{"keyword": .5, "vector": .5}
	}
	switch a.name {
	case "retrieval_vector":
		o.Models = nil
		o.Weights = map[string]float64{"keyword": 1}
	case "retrieval_keyword":
		o.Weights = map[string]float64{"vector": 1}
	case "retrieval_entity":
		o.Weights = map[string]float64{"keyword": .4, "vector": .4, "entity": .2}
	case "retrieval_time":
		o.EligibleAt = instant(query)
		if o.EligibleAt.IsZero() {
			o.EligibleAt = day(4, 1)
		}
	case "read_time_reinforcement":
		o.Reinforce = true
		o.Confirm = true
	case "decay":
		o.Decay = true
	case "reranker":
		o.Models = f.Ranked
	case "read_time_resolution":
		o.Replay = true
		o.Window.ValidAt = instant(query)
	}
	return o
}

func observe(ctx context.Context, s *memory.Store, d decision) (string, error) {
	source := "USER_EXPLICIT"
	if d.intent == "CORRECT" {
		source = "USER_CORRECTION"
	}
	var entities []string
	for _, label := range strings.Fields(d.topic) {
		if len(label) > 3 {
			entities = append(entities, label)
		}
	}
	c := memory.Candidate{Subject: d.topic, Key: "choice", Intent: d.intent, Valid: d.valid(), Entities: entities,
		Input: admission.Input{Kind: "decision", Value: d.text, Anchored: true, Confidence: .95, Importance: .9}}
	if c.Intent == "RETRACT" {
		c.Valid = day(3, 1)
	}
	rec, err := s.Observe(ctx, c, source, true)
	if err != nil {
		return "", err
	}
	if len(rec.Decisions) != 1 {
		return "", fmt.Errorf("unexpected decision count")
	}
	e := rec.Decisions[0]
	if e.Decision != "WRITE" {
		return "", nil
	}
	facts, err := s.Timeline(ctx, e.BeliefID, memory.Filter{Limit: 1})
	if err != nil {
		return "", err
	}
	if len(facts) != 1 || facts[0].EvidenceID != rec.EvidenceID || facts[0].Value != d.text || facts[0].Action != e.Route || !facts[0].Valid.Equal(c.Valid) {
		return "", fmt.Errorf("published fact disagrees with receipt")
	}
	return e.Route, nil
}

type delivery [3][]string

// All history depths reuse a single retrieval. History is accessed only by
// following the evidence pinned to a retrieved, currently active decision.
func retrieve(ctx context.Context, s *memory.Store, q string, o memory.SearchOptions, history bool) (delivery, error) {
	var out delivery
	got, err := s.Search(ctx, q, o)
	if err != nil {
		return out, err
	}
	date := instant(q)
	for _, m := range got.Memories {
		out[0] = append(out[0], m.CurrentValue)
		if !history {
			continue
		}
		if date.IsZero() && !exact.MatchString(q) && !changed.MatchString(q) {
			for n := 1; n <= 2; n++ {
				out[n] = append(out[n], m.CurrentValue)
			}
			continue
		}
		versions, err := s.Lineage(ctx, m.ID, m.EvidenceID, 2)
		if err != nil {
			return out, err
		}
		for n := 1; n <= 2; n++ {
			for _, v := range versions[:min(n+1, len(versions))] {
				if !date.IsZero() && (date.Before(v.Valid) || v.ValidUntil != nil && !date.Before(*v.ValidUntil)) {
					continue
				}
				out[n] = append(out[n], v.Value)
				if !date.IsZero() {
					break
				}
			}
		}
	}
	return out, nil
}

// During replay each new message is ingested exactly once. Only completed
// outputs go to the evaluation callback, including any expected abstention.
func (a arm) replay(ctx context.Context, f *binarymodel.Server, p workload, history bool, score func(probe, delivery), writes *metrics) error {
	controls := memory.Controls{DisableGate: a.name == "memory_gate", DisableAuthority: a.name == "authority_resolution"}
	return memory.Experiment(ctx, controls, func(s *memory.Store) error {
		for i, text := range p.messages {
			if d := parse(text); d != nil {
				action, err := observe(ctx, s, *d)
				if err != nil {
					return fmt.Errorf("observe step %d: %w", i+1, err)
				}
				if writes != nil && action != "" {
					writes.write(p, i+1, *d, action)
				}
			}
			for _, q := range p.probes {
				if q.checkpoint != i+1 {
					continue
				}
				if !instant(q.text).Equal(q.date) {
					return fmt.Errorf("fixture date differs from question")
				}
				values, err := retrieve(ctx, s, q.text, a.options(f, q.text), history)
				if err != nil {
					return fmt.Errorf("recall step %d: %w", i+1, err)
				}
				score(q, values)
			}
		}
		return nil
	})
}
