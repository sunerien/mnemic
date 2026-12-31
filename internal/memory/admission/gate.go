// Package admission scores extracted candidates before they enter memory.
package admission

import (
	"errors"
	"strings"
	"unicode/utf16"
)

type Trust struct {
	Authority   int     `json:"authority"`
	Reliability float64 `json:"reliability"`
}

var sources = map[string]Trust{
	"USER_CORRECTION": {70, .98}, "USER_EXPLICIT": {60, .95}, "PROJECT_FILE": {50, .9},
	"TOOL_OBSERVATION": {40, .85}, "DOCUMENT": {30, .7}, "WEB_CONTENT": {20, .5}, "AGENT_INFERENCE": {10, .4},
}

func Source(name string) (Trust, bool) { s, ok := sources[name]; return s, ok }

type Input struct {
	Value      string  `json:"value"`
	Kind       string  `json:"kind"`
	Confidence float64 `json:"confidence"`
	Importance float64 `json:"importance"`
	Anchored   bool    `json:"anchored"`
}

type Score struct {
	ReviewOnly    bool    `json:"review_only,omitempty"`
	Action        string  `json:"action"`
	Importance    float64 `json:"importance"`
	Novelty       float64 `json:"novelty"`
	FutureUtility float64 `json:"future_utility"`
	Specificity   float64 `json:"specificity"`
	Confidence    float64 `json:"confidence"`
}

// ValidStored checks the bounded fields of a persisted admission score.
// Only published or pending observations have a stored score.
func (s Score) ValidStored(kind string) bool {
	if _, ok := utilities[kind]; !ok || s.Action != "WRITE" && s.Action != "PENDING" {
		return false
	}
	for _, n := range [...]float64{s.Importance, s.Novelty, s.FutureUtility, s.Specificity, s.Confidence} {
		if !(n >= 0 && n <= 1) {
			return false
		}
	}
	return true
}

func specificity(in Input) float64 {
	for _, p := range []string{"还行", "可以", "不错", "挺好", "随便", "再看看", "差不多"} {
		if strings.Contains(in.Value, p) {
			return .2
		}
	}
	// The original policy measured JS string length in UTF-16 code units.
	long := len(utf16.Encode([]rune(in.Value))) >= 4
	switch {
	case long && in.Anchored:
		return .8
	case in.Anchored:
		return .7
	case long:
		return .6
	default:
		return .4
	}
}

var utilities = map[string]float64{"constraint": .8, "decision": .8, "experience": .8, "progress": .7, "preference": .6, "fact": .5}

func Validate(in Input) error {
	_, ok := utilities[in.Kind]
	if !ok || strings.TrimSpace(in.Value) == "" || !(in.Importance >= 0 && in.Importance <= 1 && in.Confidence >= 0 && in.Confidence <= 1) {
		return errors.New("invalid gate input")
	}
	return nil
}
func Evaluate(in Input, exists bool) (Score, error) {
	if err := Validate(in); err != nil {
		return Score{}, err
	}
	utility := utilities[in.Kind]
	s := Score{Action: "WRITE", Importance: in.Importance, Novelty: 1, FutureUtility: utility, Specificity: specificity(in), Confidence: in.Confidence}
	if exists {
		s.Novelty = .5
	}
	switch {
	case s.Confidence < .3 || s.Importance < .4 && s.Specificity < .5:
		s.Action = "SKIP"
	case s.Confidence < .6 || s.Specificity < .5:
		s.Action = "PENDING"
	}
	return s, nil
}
