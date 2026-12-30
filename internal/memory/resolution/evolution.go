package resolution

import "time"

// State tracks belief-level feedback independently from the immutable version.
type State struct {
	Confidence *float64
	Confirmed  time.Time
}

// Advance is called once per admitted observation. A replacement is not a
// confirmation. Late evidence can change history without penalizing the winner.
func Advance(s State, d Decision, incoming *float64, recorded time.Time) State {
	score := .5
	if s.Confidence != nil {
		score = *s.Confidence
	}
	switch d.Action {
	case "strengthen":
		score = min(1, score+.1)
		if recorded.After(s.Confirmed) {
			s.Confirmed = recorded
		}
	case "weaken":
		if d.Reason == "late_evidence" {
			return s
		}
		score = max(0, score-.2)
	case "create", "extend", "supersede":
		if incoming == nil {
			return s
		}
		score = *incoming
	default:
		return s
	}
	s.Confidence = &score
	return s
}
