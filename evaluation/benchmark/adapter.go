package main

import (
	"math"
	"sort"

	"github.com/sunerien/mnemic/evaluation/internal/binarymodel"
)

// Index only the visible prefix. Equal cosine scores prefer earlier sessions.
type vectorIndex struct{ items [][]float64 }

func (v *vectorIndex) top(query string, prefix []string) []string { return v.selectK(query, prefix, 3) }
func (v *vectorIndex) selectK(query string, prefix []string, k int) []string {
	for len(v.items) < len(prefix) {
		v.items = append(v.items, binarymodel.Embed(prefix[len(v.items)]))
	}
	q := binarymodel.Embed(query)
	scores := make([]float64, len(prefix))
	var keep []int
	for i, x := range v.items[:len(prefix)] {
		both, n, m := binarymodel.Overlap(q, x)
		scores[i] = both / math.Sqrt(max(n*m, 1))
		keep = append(keep, i)
	}
	sort.SliceStable(keep, func(i, j int) bool { return scores[keep[i]] > scores[keep[j]] })
	keep = keep[:min(len(keep), k)]
	sort.Ints(keep)
	var out []string
	for _, i := range keep {
		out = append(out, prefix[i])
	}
	return out
}
