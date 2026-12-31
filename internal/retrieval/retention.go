package retrieval

import (
	"math"
	"strconv"
	"strings"
)

// Policy periods are whole days. Keep short-lived notes below engineering
// decisions and never make a constraint decay faster than a decision.
type Policy struct {
	Constraint int `json:"constraint"`
	Decision   int `json:"decision"`
	Preference int `json:"preference"`
	Progress   int `json:"progress"`
}

func DefaultPolicy() Policy { return Policy{365, 90, 30, 7} }

func (p Policy) Valid() bool {
	return p.Constraint <= 36500 && p.Constraint >= p.Decision && p.Lives().Valid()
}

func (p Policy) Lives() HalfLives { return HalfLives{p.Decision, p.Preference, p.Progress} }

func ParsePolicy(value string) (Policy, error) {
	var p Policy
	values := strings.Split(value, ",")
	if len(values) != 4 {
		return Policy{}, ErrInvalid
	}
	for i, field := range []*int{&p.Constraint, &p.Decision, &p.Preference, &p.Progress} {
		n, err := strconv.Atoi(values[i])
		if err != nil || strconv.Itoa(n) != values[i] {
			return Policy{}, ErrInvalid
		}
		*field = n
	}
	if !p.Valid() {
		return Policy{}, ErrInvalid
	}
	return p, nil
}

// Projection describes only ranking inputs. It must never carry evidence text.
type Projection struct {
	Kind     string  `json:"kind"`
	Baseline float64 `json:"baseline"`
	Age      float64 `json:"age_days"`
	HalfLife int     `json:"half_life_days"`
	Pinned   bool    `json:"pinned"`
	Before   float64 `json:"score_before_decay"`
}

func (p Policy) Project(kind string, baseline, days float64, pinned bool) (Projection, float64) {
	r := Projection{Kind: kind, Baseline: baseline, Age: max(0, days), Pinned: pinned}
	switch kind {
	case "constraint":
		r.HalfLife = p.Constraint
	case "decision", "experience":
		r.HalfLife = p.Decision
	case "preference":
		r.HalfLife = p.Preference
	case "progress":
		r.HalfLife = p.Progress
	default:
		r.Kind = "fact"
	}
	if pinned {
		return r, 1
	}
	if r.HalfLife == 0 {
		return r, baseline
	}
	return r, baseline * math.Exp2(-r.Age/float64(r.HalfLife))
}
