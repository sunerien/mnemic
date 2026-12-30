// Command retrieval runs a project-isolated comparison on synthetic memories.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http/httptest"
	"os"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/provider"
)

type metrics struct {
	positive, negative, first, hits, rejected int
	reciprocal                                float64
}

type scores struct {
	Top1       float64 `json:"hit_at_1"`
	Recall5    float64 `json:"recall_at_5"`
	MRR5       float64 `json:"mrr_at_5"`
	Abstention float64 `json:"negative_abstention_rate"`
}

func (m *metrics) add(want string, hits []memory.Memory) {
	if want == "" {
		m.negative++
		if len(hits) == 0 {
			m.rejected++
		}
		return
	}
	m.positive++
	for i, h := range hits[:min(5, len(hits))] {
		if h.Key == want {
			if i == 0 {
				m.first++
			}
			m.hits++
			m.reciprocal += 1 / float64(i+1)
			return
		}
	}
}

func (m metrics) report() scores {
	n := float64(m.positive)
	return scores{float64(m.first) / n, float64(m.hits) / n, m.reciprocal / n, float64(m.rejected) / float64(m.negative)}
}

type report struct {
	MinCosine  float64           `json:"min_cosine"`
	Mode       string            `json:"mode"`
	Documents  int               `json:"documents"`
	Positive   int               `json:"positive"`
	Negative   int               `json:"negative"`
	ColdInputs int               `json:"initial_missing"`
	WarmInputs int               `json:"missing_after_reopen"`
	Dimension  int               `json:"dimension"`
	Runs       map[string]scores `json:"runs"`
}

func experiment(ctx context.Context, local bool) (report, error) {
	result := report{Mode: "synthetic", Documents: len(corpus), Runs: map[string]scores{}}
	var cfg string
	var stub fixture
	var ranker *provider.Client
	if local {
		result.Mode = "local"
		cfg = os.Getenv("MNEMIC_LOCAL_MODELS")
	} else {
		server := httptest.NewServer(&stub)
		defer server.Close()
		cfg = fmt.Sprintf(`{"base":%q,"embed":"fixture"}`, server.URL)
		var err error
		ranker, err = provider.Parse(fmt.Sprintf(`{"base":%q,"embed":"fixture","rerank":"fixture"}`, server.URL))
		if err != nil {
			return report{}, err
		}
	}
	client, err := provider.Parse(cfg)
	if err != nil || !client.HasEmbedding() || client.HasRanking() {
		return report{}, provider.ErrModel
	}
	result.MinCosine = client.MinCosine()
	home, err := os.MkdirTemp("", "mnemic-eval-")
	if err != nil {
		return report{}, err
	}
	defer os.RemoveAll(home)
	db, err := memory.Open(home, "test", true)
	if err != nil {
		return report{}, err
	}
	defer db.Close()
	for _, fact := range corpus {
		if _, err := db.Retain(ctx, fact[1], fact[0], true); err != nil {
			return report{}, err
		}
	}
	cold, err := db.IndexStatus(ctx, client)
	if err != nil {
		return report{}, err
	}
	result.ColdInputs = cold.Missing
	if _, err := db.Index(ctx, client, true); err != nil {
		return report{}, err
	}
	if err := db.Close(); err != nil {
		return report{}, err
	}
	db, err = memory.Open(home, "test", false)
	if err != nil {
		return report{}, err
	}
	defer db.Close()
	warm, err := db.IndexStatus(ctx, client)
	if err != nil {
		return report{}, err
	}
	result.WarmInputs, result.Dimension = warm.Missing, warm.Dimension
	if cold.Missing != len(corpus) || warm.Indexed != len(corpus) || warm.Missing != 0 {
		return report{}, errors.New("incomplete vector index")
	}
	runs := map[string]memory.SearchOptions{
		"keyword":  {},
		"vector":   {Hybrid: true, Models: client, Weights: map[string]float64{"vector": 1}},
		"rrf":      {Hybrid: true, Models: client},
		"weighted": {Hybrid: true, Models: client, Weights: map[string]float64{"keyword": .3, "entity": .1, "vector": .6}},
	}
	if ranker != nil {
		runs["reranked"] = memory.SearchOptions{Hybrid: true, Models: ranker}
	}
	for name, opts := range runs {
		var m metrics
		for _, p := range probes {
			r, err := db.Search(ctx, p[0], opts)
			if err != nil {
				return report{}, err
			}
			m.add(p[1], r.Memories)
		}
		result.Positive, result.Negative = m.positive, m.negative
		result.Runs[name] = m.report()
	}
	if !local && int(stub.inputs.Load()) != len(corpus)+(len(runs)-1)*len(probes) {
		return report{}, errors.New("unexpected embedding input count")
	}
	return result, nil
}

func main() {
	local := flag.Bool("local", false, "use an explicit loopback embedding model without reranking")
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	r, err := experiment(context.Background(), *local)
	if err != nil {
		fmt.Fprintln(os.Stderr, "retrieval comparison failed, check the temporary store and embedding configuration")
		os.Exit(1)
	}
	out := json.NewEncoder(os.Stdout)
	out.SetIndent("", "  ")
	if out.Encode(r) != nil {
		os.Exit(1)
	}
}
