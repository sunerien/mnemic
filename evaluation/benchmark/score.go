package main

import (
	"slices"
	"strings"
)

// Keep counts for independent re-scoring. A missing denominator cannot earn
// either zero or full credit. Report bounds on the six-way mean instead.
type rate struct {
	Numerator   int      `json:"numerator"`
	Denominator int      `json:"denominator"`
	Value       *float64 `json:"value"`
}

func ratio(n, d int) rate {
	r := rate{Numerator: n, Denominator: d}
	if d > 0 {
		v := float64(n) / float64(d)
		r.Value = &v
	}
	return r
}

type metrics struct {
	Questions                                                            int             `json:"questions"`
	Correct                                                              int             `json:"correct"`
	Writes                                                               int             `json:"writes"`
	Bytes                                                                int             `json:"answer_input_bytes"`
	Measures                                                             map[string]rate `json:"measures"`
	Lower                                                                float64         `json:"mean_lower"`
	Upper                                                                float64         `json:"mean_upper"`
	good, conflicts, conflictOK, dated, datedOK, decisions, stale, facts int
}

// Only the scorer joins labels to the outputs. This corpus has no neutral
// writes. A proposal, extra write or wrong transition counts as noise.
func (m *metrics) write(p workload, step int, d decision, action string) {
	m.Writes++
	if d.topic != p.topic {
		return
	}
	switch step {
	case 1:
		if action == "create" && d.choice == p.original && d.valid().Equal(day(1, 1)) {
			m.good++
		}
	case 3:
		if action == "supersede" && d.choice == p.replacement && d.valid().Equal(day(2, 1)) {
			m.good++
		}
	case 4:
		if action == "retract" && d.intent == "RETRACT" {
			m.good++
		}
	}
}

func inputBytes(query string, visible []string) int {
	return len(query) + len(strings.Join(visible, "\n"))
}

func (m *metrics) score(q probe, visible []string) bool {
	return m.grade(q, visible, answer(q.text, visible))
}
func (m *metrics) grade(q probe, visible []string, got string) bool {
	correct := got == q.expected
	m.Questions++
	m.Bytes += inputBytes(q.text, visible)
	if correct {
		m.Correct++
	}
	if (got == "") == (q.expected == "") {
		m.decisions++
	}
	switch q.kind {
	case "conflict":
		m.conflicts++
		if correct {
			m.conflictOK++
		}
	case "temporal":
		m.dated++
		if correct {
			m.datedOK++
		}
	}
	for _, text := range visible {
		if d := parse(text); d != nil && d.choice != "" {
			m.facts++
			if slices.Contains(q.stale, d.choice) {
				m.stale++
			}
		}
	}
	return correct
}

func (m *metrics) finish() {
	m.Measures = map[string]rate{
		"write_precision":     ratio(m.good, m.Writes),
		"noise_rate":          ratio(m.Writes-m.good, m.Writes),
		"conflict_accuracy":   ratio(m.conflictOK, m.conflicts),
		"temporal_accuracy":   ratio(m.datedOK, m.dated),
		"stale_recall_rate":   ratio(m.stale, m.facts),
		"abstention_accuracy": ratio(m.decisions, m.Questions),
	}
	m.Lower, m.Upper = 0, 0
	var missing int
	for _, k := range []string{"write_precision", "noise_rate", "conflict_accuracy", "temporal_accuracy", "stale_recall_rate", "abstention_accuracy"} {
		v := m.Measures[k].Value
		if v == nil {
			missing++
			continue
		}
		if lowerBetter(k) {
			m.Lower += 1 - *v
		} else {
			m.Lower += *v
		}
	}
	m.Upper = (m.Lower + float64(missing)) / 6
	m.Lower /= 6
}

func lowerBetter(k string) bool { return k == "stale_recall_rate" || k == "noise_rate" }

type comparison struct {
	Control      string              `json:"control"`
	Enabled      bool                `json:"variant_enabled"`
	Variant      metrics             `json:"variant"`
	Delta        map[string]*float64 `json:"delta_percentage_points"`
	Contribution map[string]*float64 `json:"contribution_percentage_points"`
}

func compare(key string, base, variant metrics, enabled bool) comparison {
	c := comparison{key, enabled, variant, map[string]*float64{}, map[string]*float64{}}
	for k, r := range base.Measures {
		v := variant.Measures[k].Value
		if r.Value == nil || v == nil {
			c.Delta[k] = nil
			c.Contribution[k] = nil
			continue
		}
		delta := (*v - *r.Value) * 100
		gain := delta
		if enabled == lowerBetter(k) {
			gain = -gain
		}
		if gain == 0 {
			gain = 0
		}
		c.Delta[k] = &delta
		c.Contribution[k] = &gain
	}
	return c
}
