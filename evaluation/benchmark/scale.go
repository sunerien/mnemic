package main

import (
	"context"
	"errors"
	"strings"

	"github.com/sunerien/mnemic/evaluation/internal/binarymodel"
	"github.com/sunerien/mnemic/internal/provider"
)

type reader interface {
	Complete(context.Context, string, int) (provider.Prediction, error)
}
type measured struct {
	metrics
	Input  int `json:"input_tokens"`
	Output int `json:"output_tokens"`
	Length int `json:"length_stops"`
}
type cohort struct {
	Budget    int                  `json:"input_budget"`
	Questions int                  `json:"questions"`
	Methods   map[string]*measured `json:"methods"`
}
type measuredRun struct {
	Fit          cohort `json:"fit"`
	Overflow     cohort `json:"overflow"`
	Probes       int    `json:"probes"`
	ProbeTokens  int    `json:"probe_tokens"`
	Answers      int    `json:"answers"`
	AnswerTokens int    `json:"answer_tokens"`
}

type key struct {
	project, step int
	query         string
}
type request struct {
	key      key
	question probe
	method   string
	visible  []string
	prompt   string
	count    int
}

func scalePrompt(query string, visible []string) string {
	lines := []string{
		"<|im_start|>system",
		"Answer from these project records only. Use approvals effective on the requested date. Ignore proposals. Respect deletions. Reply with only the exact choice name. If unknown or deleted reply exactly: insufficient evidence<|im_end|>",
		"<|im_start|>user"}
	lines = append(lines, visible...)
	return strings.Join(append(lines, query+"<|im_end|>", "<|im_start|>assistant\n"), "\n")
}

var inconsistent = errors.New("inconsistent paired cohort or model token count")

// Rebuild each project independently for each pass. The tighter budget is
// derived from token counts alone, before comparing any answer to its label.
func prompts(ctx context.Context, n int, f *binarymodel.Server, only map[key]bool, out *cohort) ([]request, error) {
	var requests []request
	out.Methods = map[string]*measured{"mem0-style": {}, "mnemic": {}}
	for index, p := range corpus(false)[:n] {
		add := func(method string, q probe, visible []string) {
			k := key{index, q.checkpoint, q.text}
			if only != nil && (!only[k] || method == "full-context") {
				return
			}
			requests = append(requests, request{k, q, method, visible, scalePrompt(q.text, visible), 0})
		}
		baselineViews(p, 1, &out.Methods["mem0-style"].metrics, add)
		err := (arm{control: "rrf"}).replay(ctx, f, p, false, func(q probe, v delivery) { add("mnemic", q, v[0]) }, &out.Methods["mnemic"].metrics)
		if err != nil {
			return nil, err
		}
	}
	return requests, nil
}

func (r *measuredRun) answer(ctx context.Context, m reader, requests []request, out *cohort) error {

	for _, v := range requests {
		if v.count <= 0 || v.count > out.Budget {
			return inconsistent
		}
		a, err := m.Complete(ctx, v.prompt, 32)
		if err != nil {
			return err
		}
		if a.Input != v.count || a.Hypothesis == "" {
			return inconsistent
		}
		r.Answers++
		r.AnswerTokens += a.Input + a.Output
		row := out.Methods[v.method]
		if row == nil {
			row = &measured{}
			out.Methods[v.method] = row
		}
		row.Input += a.Input
		row.Output += a.Output
		if a.Finish == "length" {
			row.Length++
		}
		got := a.Hypothesis
		if got == "insufficient evidence" {
			got = ""
		}
		row.grade(v.question, v.visible, got)
	}
	for _, row := range out.Methods {
		if row.Questions != out.Questions {
			return inconsistent
		}
		row.finish()
	}
	return nil
}

func scale(ctx context.Context, n int, m reader) (measuredRun, error) {
	var r measuredRun
	if n < 1 || n > 20 {
		return r, inconsistent
	}
	f, err := binarymodel.New()
	if err != nil {
		return r, err
	}
	defer f.Close()
	wide, err := prompts(ctx, n, f, nil, &r.Fit)
	if err != nil {
		return r, err
	}
	if len(wide) != n*5*6 {
		return r, inconsistent
	}
	r.Fit.Budget, r.Fit.Questions = 1900, n*5
	counts := map[string]int{}
	for i := range wide {
		v := &wide[i]
		if counts[v.prompt] == 0 {
			probe, err := m.Complete(ctx, v.prompt, 1)
			if err != nil {
				return r, err
			}
			counts[v.prompt] = probe.Input
			r.Probes++
			r.ProbeTokens += probe.Input + probe.Output
		}
		v.count = counts[v.prompt]
		if v.count < 1 || v.count > r.Fit.Budget {
			return r, inconsistent
		}
		if v.method != "full-context" {
			r.Overflow.Budget = max(r.Overflow.Budget, v.count)
		}
	}
	excluded := map[key]bool{}
	for _, v := range wide {
		if v.method == "full-context" && v.count > r.Overflow.Budget {
			excluded[v.key] = true
		}
	}
	r.Overflow.Questions = len(excluded)
	if len(excluded) == 0 {
		return r, inconsistent
	}
	if err = r.answer(ctx, m, wide, &r.Fit); err != nil {
		return r, err
	}
	tight, err := prompts(ctx, n, f, excluded, &r.Overflow)
	if err != nil {
		return r, err
	}
	if len(tight) != 5*len(excluded) {
		return r, inconsistent
	}
	for i := range tight {
		tight[i].count = counts[tight[i].prompt]
	}
	if err = r.answer(ctx, m, tight, &r.Overflow); err != nil {
		return r, err
	}
	total := 0
	for _, cohort := range []cohort{r.Fit, r.Overflow} {
		for _, v := range cohort.Methods {
			total += v.Input + v.Output
		}
	}
	if r.Answers != 6*r.Fit.Questions+5*r.Overflow.Questions || r.AnswerTokens != total {
		return r, inconsistent
	}
	return r, nil
}
