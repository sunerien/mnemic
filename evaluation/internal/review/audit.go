package review

import (
	"reflect"
	"strings"
)

type Counts struct {
	Wins        int `json:"wins"`
	Losses      int `json:"losses"`
	BothCorrect int `json:"bothCorrect"`
	BothWrong   int `json:"bothWrong"`
}

func (c *Counts) add(a, b bool) {
	switch {
	case a && b:
		c.BothCorrect++
	case a:
		c.Wins++
	case b:
		c.Losses++
	default:
		c.BothWrong++
	}
}

type threshold struct {
	Agreed int     `json:"agreed"`
	Rate   float64 `json:"rate"`
	Passed bool    `json:"passed"`
}
type agreement struct {
	Questions int       `json:"questions"`
	Mnemic    threshold `json:"mnemic"`
	Baseline  threshold `json:"baseline"`
	Passed    bool      `json:"passed"`
}

func verify(original, s Sheet, pairs []ranked) (Counts, *agreement, error) {
	if s.Version != 1 || original.Batch != s.Batch || len(original.Rows) != len(s.Rows) {
		return Counts{}, nil, invalid
	}
	keys := map[string]int{}
	for i, row := range original.Rows {
		keys[row.ID] = i
	}
	var result Counts
	var left, right int
	for _, row := range s.Rows {
		idx, ok := keys[row.ID]
		if !ok || row.ACorrect == nil || row.BCorrect == nil {
			return Counts{}, nil, invalid
		}
		delete(keys, row.ID)
		a, b := *row.ACorrect, *row.BCorrect
		row.ACorrect, row.BCorrect = nil, nil
		if !reflect.DeepEqual(row, original.Rows[idx]) {
			return Counts{}, nil, invalid
		}
		p := pairs[idx]
		if !p.first {
			a, b = b, a
		}
		result.add(a, b)
		if a == p.leftOK {
			left++
		}
		if b == p.rightOK {
			right++
		}
	}
	n := len(s.Rows)
	score := func(correct int) threshold {
		return threshold{correct, float64(correct) / float64(n), correct*100 >= 85*n}
	}
	v := agreement{Questions: n, Mnemic: score(left), Baseline: score(right)}
	v.Passed = v.Mnemic.Passed && v.Baseline.Passed
	return result, &v, nil
}

// Check reports human decisions only. It cannot imply judge agreement.
func (r Run) Check(completed Sheet) (Counts, error) {
	s, pairs, err := r.prepare()
	if err != nil {
		return Counts{}, err
	}
	c, _, err := verify(s, completed, pairs)
	return c, err
}

type accuracy struct {
	Correct  int      `json:"correct"`
	Total    int      `json:"total"`
	Accuracy *float64 `json:"accuracy"`
}

func (a *accuracy) record(ok bool) {
	a.Total++
	if ok {
		a.Correct++
	}
	v := float64(a.Correct) / float64(a.Total)
	a.Accuracy = &v
}

type category struct {
	Type string `json:"type"`
	accuracy
}
type metrics struct {
	Overall    accuracy   `json:"overall"`
	Tasks      []category `json:"tasks"`
	TaskMean   *float64   `json:"taskMean"`
	Abstention accuracy   `json:"abstention"`
}

func score(pairs []ranked, left bool) metrics {
	var m metrics
	byGroup := map[string]*accuracy{}
	for _, t := range tasks {
		byGroup[t] = &accuracy{}
	}
	for _, p := range pairs {
		correct := p.rightOK
		if left {
			correct = p.leftOK
		}
		m.Overall.record(correct)
		byGroup[p.Ref.Task].record(correct)
		if strings.Contains(p.Ref.ID, "_abs") {
			m.Abstention.record(correct)
		}
	}
	var total float64
	complete := true
	for _, t := range tasks {
		v := byGroup[t]
		m.Tasks = append(m.Tasks, category{t, *v})
		if v.Total == 0 {
			complete = false
			continue
		}
		total += *v.Accuracy
	}
	if complete {
		avg := total / float64(len(tasks))
		m.TaskMean = &avg
	}
	return m
}

type Report struct {
	Version   int        `json:"schemaVersion"`
	Subset    string     `json:"subset"`
	Judge     string     `json:"judge"`
	Questions int        `json:"questions"`
	Coverage  string     `json:"coverage"`
	Mnemic    metrics    `json:"mnemic"`
	Baseline  metrics    `json:"baseline"`
	Paired    Counts     `json:"paired"`
	Review    *agreement `json:"review"`
}

func (r Run) Audit() (Report, error) {
	s, pairs, err := r.prepare()
	if err != nil || r.Mnemic[0].Eval == nil {
		return Report{}, invalid
	}
	out := Report{Version: 1, Subset: r.Subset, Judge: Judge, Questions: len(pairs), Coverage: "partial", Mnemic: score(pairs, true), Baseline: score(pairs, false)}
	if len(pairs) == 500 {
		out.Coverage = "500-rows"
	}
	for _, p := range pairs {
		out.Paired.add(p.leftOK, p.rightOK)
	}
	if r.Review != nil {
		_, out.Review, err = verify(s, *r.Review, pairs)
		if err != nil {
			return Report{}, err
		}
	}
	return out, nil
}
