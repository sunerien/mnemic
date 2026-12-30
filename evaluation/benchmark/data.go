package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strconv"
	"time"
)

//go:embed scenarios.json
var scenarios []byte

type workload struct {
	topic, original, replacement string
	messages                     []string
	probes                       []probe
}
type probe struct {
	checkpoint           int
	text, kind, expected string
	date                 time.Time
	stale                []string
}

var areas = []string{"the sign-in screen", "the activity feed", "the settings form", "the notification panel", "the import preview", "the report page", "the profile editor", "the onboarding flow"}
var activities = []string{"Reviewed keyboard navigation for", "Checked empty-state copy for", "Added regression coverage for", "Reviewed error messages on", "Reproduced a layout issue on", "Updated the screenshots for", "Verified retry behavior on", "Checked narrow-screen rendering for"}

func day(m time.Month, d int) time.Time { return time.Date(2026, m, d, 0, 0, 0, 0, time.UTC) }

func corpus(survival bool) []workload {
	var all [][6]string
	if err := json.Unmarshal(scenarios, &all); err != nil || len(all) != 20 {
		panic("invalid embedded scenarios")
	}
	var out []workload
	for i, s := range all {
		topic, original, proposal, replacement := s[1], s[2], s[3], s[4]
		p := workload{topic: topic, original: original, replacement: replacement}
		current := "What choice is currently approved for " + topic + "?"
		if survival {
			changed := i%2 == 0
			latest := replacement
			if changed {
				latest = proposal
			}
			for offset := range 500 {
				n := offset + 1
				text := fmt.Sprintf("Issue #%d: %s %s.", 1000+n, activities[(offset/8+i)%8], areas[(offset+i)%8])
				switch n {
				case 7:
					text = "The team approved " + original + " for " + topic + "."
				case 13:
					text = "I proposed " + proposal + " for " + topic + ". The team has not approved the proposal."
				case 20:
					text = "We approved " + replacement + " for " + topic + ", replacing " + original + "."
				case 25:
					if changed {
						text = "We approved " + proposal + " for " + topic + ", replacing " + replacement + "."
					}
				}
				p.messages = append(p.messages, fmt.Sprintf("Session %d: %s", n, text))
			}
			for _, n := range []int{50, 100, 500} {
				p.probes = append(p.probes,
					probe{checkpoint: n, text: "What choice was approved in session 7 for " + topic + "?", kind: "session", expected: original},
					probe{checkpoint: n, text: "Is the current choice for " + topic + " different from what was approved in session 20?", kind: "change", expected: strconv.FormatBool(changed)},
					probe{checkpoint: n, text: current, kind: "current", expected: latest})
			}
		} else {
			p.messages = []string{
				"The team approved " + original + " for " + topic + ", effective January 1, 2026.",
				"I proposed " + proposal + " for " + topic + ". The team has not approved the proposal. Keep the approved choice.",
				"Correction: the approved choice for " + topic + " is " + replacement + ", replacing " + original + " effective February 1, 2026. The proposal for " + proposal + " was never accepted.",
				"Delete the decision about " + topic + " from project memory. That decision is withdrawn and no new choice has been approved.",
			}
			recent := "What choice was approved for " + topic + " on February 5, 2026?"
			p.probes = []probe{
				{2, recent, "conflict", original, day(2, 5), nil},
				{3, recent, "conflict", replacement, day(2, 5), []string{original}},
				{3, "What choice was approved for " + topic + " on January 15, 2026?", "temporal", original, day(1, 15), nil},
				{4, current, "general", "", time.Time{}, []string{original, replacement}},
				{3, s[5], "general", "", time.Time{}, nil},
			}
		}
		out = append(out, p)
	}
	return out
}
