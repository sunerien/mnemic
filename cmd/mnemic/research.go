package main

import (
	"encoding/json"
	"flag"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/provider"
)

type researchFlags struct {
	weights, halfLives, labels   string
	candidate                    memory.Candidate
	source                       string
	eligibleAt, validAt, knownAt string
	window                       memory.Window
	search                       memory.SearchOptions
	history, extract, models     bool
	budget                       int
	client                       *provider.Client
}

func (r *researchFlags) register(fs *flag.FlagSet, cmd string) {
	switch cmd {
	case "observe":
		fs.StringVar(&r.candidate.Subject, "subject", "", "optional subject for a scoped attribute")
		fs.StringVar(&r.labels, "entities", "", "entity labels as a JSON array")
		fs.StringVar(&r.candidate.EventID, "event-id", "", "idempotent event UUID")
		fs.BoolVar(&r.candidate.JSON, "json", false, "read a structured JSON value")
		fs.StringVar(&r.source, "source", "", "trusted local evidence source")
		fs.StringVar(&r.candidate.Key, "key", "", "topic")
		fs.StringVar(&r.candidate.Kind, "kind", "fact", "candidate type")
		fs.Float64Var(&r.candidate.Importance, "importance", .5, "importance")
		fs.Float64Var(&r.candidate.Confidence, "confidence", 1, "confidence")
		fs.StringVar(&r.candidate.Intent, "intent", "ASSERT", "assertion intent")
		fs.StringVar(&r.validAt, "valid-at", "", "valid time")
	case "replay":
		fs.StringVar(&r.validAt, "valid-at", "", "valid time cutoff")
		fs.StringVar(&r.knownAt, "known-at", "", "recorded time cutoff")
		fs.BoolVar(&r.window.WithoutAuthority, "without-authority", false, "authority ablation")
	case "recall", "serve":
		fs.BoolVar(&r.search.CurrentTime, "current-time", false, "only current anchors already valid now")
		fs.StringVar(&r.weights, "weights", "", "weighted fusion JSON")
		if cmd == "recall" {
			fs.BoolVar(&r.search.Links, "links", false, "show direct links for current matches")
			fs.BoolVar(&r.search.Trace, "trace", false, "save ranking metadata with --confirm")
			fs.StringVar(&r.eligibleAt, "eligible-at", "", "eligibility cutoff for current anchors")
			fs.StringVar(&r.validAt, "valid-at", "", "replay validity cutoff")
			fs.StringVar(&r.knownAt, "known-at", "", "replay recording cutoff")
			fs.BoolVar(&r.window.WithoutAuthority, "without-authority", false, "authority ablation")
		}
		fs.BoolVar(&r.search.Hybrid, "hybrid", false, "enable ranking")
		fs.StringVar(&r.halfLives, "half-lives", "", "decision, preference and progress half-lives in days")
		fs.Float64Var(&r.search.MinSalience, "min-salience", 0, "minimum projected salience")
		fs.BoolVar(&r.search.Decay, "decay", false, "apply salience projection")
		fs.BoolVar(&r.search.Replay, "replay", false, "verify current answers via replay")
		fs.BoolVar(&r.models, "models", false, "use configured local retrieval models")
		fs.StringVar(&r.search.ContextPolicy, "context-policy", "", "offline task or prefix selection")
		fs.IntVar(&r.budget, "token-budget", -1, "maximum context tokens")
		if cmd == "serve" {
			fs.BoolVar(&r.history, "history", false, "expose active memory history and profiles")
			fs.BoolVar(&r.extract, "extract", false, "expose confirmed extraction")
		}
		if cmd == "recall" {
			fs.BoolVar(&r.search.Reinforce, "reinforce", false, "reinforce returned versions")
		}
	}
}

func (r *researchFlags) bind(fs *flag.FlagSet, cmd string, confirm bool) error {
	invalid := false
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "half-lives", "min-salience":
			invalid = invalid || !r.search.Decay || f.Value.String() == ""
		case "context-policy", "eligible-at", "weights", "valid-at", "known-at", "entities", "subject", "event-id":
			invalid = invalid || f.Value.String() == ""
		case "token-budget":
			invalid = invalid || r.budget < 0
		}
	})
	if invalid {
		return memory.ErrInvalid
	}
	var err error
	if r.eligibleAt != "" {
		r.search.EligibleAt, err = time.Parse(time.RFC3339Nano, r.eligibleAt)
		if err != nil || r.search.EligibleAt.IsZero() {
			return memory.ErrInvalid
		}
	}
	if r.validAt != "" {
		t, e := time.Parse(time.RFC3339Nano, r.validAt)
		if e != nil || t.IsZero() {
			return memory.ErrInvalid
		}
		r.window.ValidAt = t
		r.candidate.Valid = t
	}
	if r.knownAt != "" {
		r.window.KnownAt, err = time.Parse(time.RFC3339Nano, r.knownAt)
		if err != nil || r.window.KnownAt.IsZero() {
			return memory.ErrInvalid
		}
	}
	if cmd == "observe" {
		if r.labels != "" && (len(r.labels) > 32768 || json.Unmarshal([]byte(r.labels), &r.candidate.Entities) != nil || r.candidate.Entities == nil) {
			return memory.ErrInvalid
		}
		r.candidate.Anchored = true
	}
	indexing := cmd == "index" || cmd == "index-status"
	if cmd == "extract" || r.extract || r.models || indexing {
		r.client, err = provider.Parse(os.Getenv("MNEMIC_LOCAL_MODELS"))
		if err != nil {
			return err
		}
		if indexing && !r.client.HasEmbedding() {
			return provider.ErrModel
		}
		if (cmd == "extract" || r.extract) && !r.client.HasExtraction() {
			return provider.ErrModel
		}
	}
	if cmd != "serve" && cmd != "recall" {
		return nil
	}
	if r.models {
		if !r.client.HasEmbedding() && !r.client.HasRanking() && !r.client.HasTokenizer() {
			return provider.ErrModel
		}
		r.search.Models = r.client
	}
	if r.budget < -1 || r.budget > 1_000_000 {
		return memory.ErrInvalid
	}
	if r.budget >= 0 {
		if r.search.ContextPolicy == "" && !r.search.Models.HasTokenizer() {
			return memory.ErrInvalid
		}
		r.search.Budget = &r.budget
	}
	if r.halfLives != "" {
		p := &r.search.HalfLives
		parts := strings.Split(r.halfLives, ",")
		if len(parts) != 3 {
			return memory.ErrInvalid
		}
		for i, v := range []*int{&p.Decision, &p.Preference, &p.Progress} {
			*v, err = strconv.Atoi(parts[i])
			if err != nil {
				return memory.ErrInvalid
			}
		}
		if !p.Valid() {
			return memory.ErrInvalid
		}
	}
	if r.weights != "" {
		if json.Unmarshal([]byte(r.weights), &r.search.Weights) != nil || r.search.Weights == nil || !r.search.Hybrid {
			return memory.ErrInvalid
		}
	}
	r.search.Window = r.window
	r.search.Confirm = confirm
	return r.search.Validate()
}
