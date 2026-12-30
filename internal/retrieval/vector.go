package retrieval

import (
	"container/heap"
	"encoding/binary"
	"math"
	"sort"
)

// Encode stores normalized coordinates without rounding or platform-specific layout.
func Encode(v []float64) []byte {
	b := make([]byte, 8*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint64(b[i*8:], math.Float64bits(x))
	}
	return b
}

// Cosine validates both unit vectors before the score can enter the ranking.
func Cosine(q []float64, b []byte) (float64, error) {
	if len(q) == 0 || len(q) > 8192 || len(b) != 8*len(q) {
		return 0, ErrInvalid
	}
	var dot, qn, vn float64
	for i, x := range q {
		y := math.Float64frombits(binary.LittleEndian.Uint64(b[i*8:]))
		dot += x * y
		qn += x * x
		vn += y * y
	}
	if !(math.Abs(qn-1) < 1e-6 && math.Abs(vn-1) < 1e-6) {
		return 0, ErrInvalid
	}
	return max(-1, min(1, dot)), nil
}

type VectorHit struct {
	ID, EvidenceID string
	Score          float64
}

// TopVectors keeps the worst retained hit at the root. Ties match Fuse.
type TopVectors []VectorHit

func (h TopVectors) Len() int { return len(h) }
func (h TopVectors) Less(i, j int) bool {
	if h[i].Score == h[j].Score {
		return h[i].ID > h[j].ID
	}
	return h[i].Score < h[j].Score
}
func (h TopVectors) Swap(i, j int) { h[i], h[j] = h[j], h[i] }
func (h *TopVectors) Push(x any)   { *h = append(*h, x.(VectorHit)) }
func (h *TopVectors) Pop() any     { n := len(*h) - 1; v := (*h)[n]; *h = (*h)[:n]; return v }

func (h *TopVectors) Add(v VectorHit, k int) {
	if k < 1 {
		return
	}
	if len(*h) < k {
		heap.Push(h, v)
		return
	}
	worst := (*h)[0]
	if v.Score > worst.Score || v.Score == worst.Score && v.ID < worst.ID {
		(*h)[0] = v
		heap.Fix(h, 0)
	}
}

func (h TopVectors) Best() []VectorHit {
	out := append(TopVectors(nil), h...)
	sort.Sort(sort.Reverse(out))
	return out
}
