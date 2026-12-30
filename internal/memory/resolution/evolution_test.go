package resolution

import (
	"math"
	"testing"
	"time"
)

func TestEvolution(t *testing.T) {
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	x := .71
	y := .97
	var s State
	for i, tt := range []struct {
		action, why  string
		input        *float64
		want         float64
		confirmation int
	}{
		{"create", "", &x, .71, 0},
		{"strengthen", "equivalent", &y, .81, 1},
		{"weaken", "authority", &y, .61, 1},
		{"weaken", "late_evidence", &x, .61, 1},
		{"ignore", "", &x, .61, 1},
		{"extend", "contained", &y, .97, 1},
		{"strengthen", "equivalent", &x, 1, 6},
		{"retract", "", &x, 1, 6},
		{"supersede", "review", &x, .71, 6},
	} {
		prev := s
		s = Advance(s, Decision{tt.action, tt.why}, tt.input, base.Add(time.Duration(i)*time.Hour))
		if s.Confidence == nil || math.Abs(*s.Confidence-tt.want) > 1e-9 {
			t.Fatal(tt, s)
		}
		if tt.confirmation > 0 && !s.Confirmed.Equal(base.Add(time.Duration(tt.confirmation)*time.Hour)) || tt.confirmation == 0 && !s.Confirmed.IsZero() {
			t.Fatal(tt, s)
		}
		if prev.Confidence != nil && prev.Confidence == s.Confidence && *s.Confidence != tt.want && tt.action == "strengthen" {
			t.Fatal("mutated prior state")
		}
	}
	if s = Advance(s, Decision{"strengthen", "equivalent"}, &x, base); s.Confirmed != base.Add(6*time.Hour) {
		t.Fatal("clock regressed")
	}
	for range 8 {
		s = Advance(s, Decision{"weaken", "authority"}, &x, base)
	}
	if *s.Confidence != 0 {
		t.Fatal("not clamped")
	}
	if s = Advance(State{}, Decision{"create", "legacy"}, nil, base); s.Confidence != nil {
		t.Fatal("fabricated confidence")
	}
}
