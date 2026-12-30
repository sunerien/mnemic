// Package resolution compares scalar and structured observations. Write-time and replay
// decisions share the same pure policy.
package resolution

import (
	"errors"
	"reflect"
	"strings"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
)

type Event struct {
	JSON   bool      `json:"json,omitempty"`
	Value  string    `json:"value"`
	Source string    `json:"source"`
	Intent string    `json:"intent"`
	Valid  time.Time `json:"valid_at"`
}

type Decision struct {
	Action string `json:"action"`
	Reason string `json:"reason,omitempty"`
}

func (d Decision) Replaces() bool {
	return d.Action == "create" || d.Action == "extend" || d.Action == "supersede" || d.Action == "retract"
}

func Decide(current *Event, in Event, authority bool) (Decision, error) {
	incoming, ok := admission.Source(in.Source)
	invalid := errors.New("invalid observation")
	if !ok || in.Valid.IsZero() || strings.TrimSpace(in.Value) == "" {
		return Decision{}, invalid
	}
	b, err := compared(in)
	if err != nil {
		return Decision{}, err
	}
	switch in.Intent {
	case "RETRACT":
		if in.Source == "USER_EXPLICIT" || in.Source == "USER_CORRECTION" {
			return Decision{"retract", ""}, nil
		}
		return Decision{"ignore", ""}, nil
	case "UPDATE", "ASSERT", "CORRECT":
	default:
		return Decision{}, invalid
	}
	if current == nil {
		return Decision{"create", ""}, nil
	}
	prior, ok := admission.Source(current.Source)
	if !ok || current.Valid.IsZero() {
		return Decision{}, invalid
	}
	if current.Intent == "RETRACT" {
		if in.Intent == "ASSERT" {
			return Decision{"ignore", ""}, nil
		}
		return Decision{"supersede", ""}, nil
	}
	a, err := compared(*current)
	if err != nil {
		return Decision{}, err
	}
	switch {
	case reflect.DeepEqual(a, b):
		return Decision{"strengthen", "equivalent"}, nil
	case contains(b, a):
		return Decision{"extend", "contained"}, nil
	case contains(a, b):
		return Decision{"strengthen", "equivalent"}, nil
	case in.Intent == "ASSERT":
		return Decision{"ignore", ""}, nil
	case authority && incoming.Authority > prior.Authority:
		return Decision{"supersede", "authority"}, nil
	case authority && incoming.Authority < prior.Authority:
		return Decision{"weaken", "authority"}, nil
	case in.Valid.Before(current.Valid):
		return Decision{"weaken", "late_evidence"}, nil
	default:
		return Decision{"supersede", "temporal"}, nil
	}
}
