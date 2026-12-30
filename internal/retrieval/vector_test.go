package retrieval

import (
	"math"
	"testing"
)

func TestCosineIndex(t *testing.T) {
	q := []float64{1, 0}
	for _, v := range [][]float64{nil, {1}, {0, 0}, {1, 2}, {math.Inf(1), 0}, {math.NaN(), 0}} {
		if _, err := Cosine(q, Encode(v)); err == nil {
			t.Fatal(v)
		}
	}
	if _, err := Cosine(q, []byte{0}); err == nil {
		t.Fatal("partial float")
	}
	if n, err := Cosine(q, Encode([]float64{.6, .8})); err != nil || n != .6 {
		t.Fatal(n, err)
	}
	var top TopVectors
	for _, id := range []string{"z", "b", "a", "d", "x"} {
		top.Add(VectorHit{ID: id, Score: .9}, 2)
	}
	top.Add(VectorHit{ID: "c", Score: 1}, 2)
	hits := top.Best()
	if len(hits) != 2 || hits[0].ID != "c" || hits[1].ID != "a" {
		t.Fatal(hits)
	}
}
