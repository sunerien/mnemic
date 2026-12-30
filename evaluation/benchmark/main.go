// Command benchmark replays the frozen synthetic and long-horizon studies on
// disposable SQLite projects. Its stdout contains aggregate JSON only.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"

	"github.com/sunerien/mnemic/evaluation/internal/binarymodel"
	"github.com/sunerien/mnemic/internal/provider"
)

type checkpoint struct {
	Sessions    int     `json:"sessions"`
	Questions   int     `json:"questions"`
	Correct     [3]int  `json:"correct_by_depth"`
	Gains       [3]int  `json:"gains"`
	Losses      [3]int  `json:"losses"`
	Bytes       [3]int  `json:"input_bytes"`
	Vector      int     `json:"vector_correct"`
	VectorBytes int     `json:"vector_input_bytes"`
	Target      int     `json:"target_percent"`
	Lead        bool    `json:"strict_lead_at_depth_two"`
	Passed      [3]bool `json:"meets_target_and_leads"`
}

func (c *checkpoint) score(q probe, values delivery, vector []string) {
	c.Questions++
	if answer(q.text, vector) == q.expected {
		c.Vector++
	}
	c.VectorBytes += inputBytes(q.text, vector)
	var baseline bool
	for depth, v := range values {
		ok := answer(q.text, v) == q.expected
		if depth == 0 {
			baseline = ok
		}
		if ok {
			c.Correct[depth]++
		}
		if ok && !baseline {
			c.Gains[depth]++
		}
		if !ok && baseline {
			c.Losses[depth]++
		}
		c.Bytes[depth] += inputBytes(q.text, v)
	}
}

type report struct {
	Protocol   string                `json:"protocol"`
	Projects   int                   `json:"projects"`
	Methods    map[string]*metrics   `json:"methods"`
	History    [3]metrics            `json:"history_by_depth"`
	Survival   []checkpoint          `json:"survival"`
	RRF        metrics               `json:"rrf_control"`
	Ablations  map[string]comparison `json:"ablations"`
	ScoreCalls int64                 `json:"score_calls"`
}

func baselineViews(p workload, top int, mem0 *metrics, emit func(string, probe, []string)) {
	var vectors vectorIndex
	var active []string
	for i, text := range p.messages {
		if d := parse(text); d != nil {
			action := "create"
			if d.intent == "RETRACT" {
				action = "retract"
				active = nil
			} else {
				if len(active) > 0 {
					action = "supersede"
				}
				active = []string{d.text}
			}
			if mem0 != nil {
				mem0.write(p, i+1, *d, action)
			}
		}
		for _, q := range p.probes {
			if q.checkpoint != i+1 {
				continue
			}
			prefix := p.messages[:q.checkpoint]
			emit("no-memory", q, nil)
			emit("sliding-window", q, prefix[len(prefix)-1:])
			emit("full-context", q, prefix)
			emit("vector", q, vectors.selectK(q.text, prefix, top))
			emit("mem0-style", q, active)
		}
	}
}

func survival(ctx context.Context, f *binarymodel.Server, n int, base arm) ([]checkpoint, error) {
	checkpoints := []checkpoint{{Sessions: 50, Target: 80}, {Sessions: 100, Target: 70}, {Sessions: 500, Target: 60}}
	bySession := map[int]*checkpoint{}
	for i := range checkpoints {
		bySession[checkpoints[i].Sessions] = &checkpoints[i]
	}
	for _, p := range corpus(true)[:n] {
		var vectors vectorIndex
		err := base.replay(ctx, f, p, true, func(q probe, vals delivery) {
			bySession[q.checkpoint].score(q, vals, vectors.top(q.text, p.messages[:q.checkpoint]))
		}, nil)
		if err != nil {
			return nil, err
		}
	}
	for i := range checkpoints {
		c := &checkpoints[i]
		if c.Questions != 3*n {
			return nil, errors.New("missing survival probes")
		}
		c.Lead = c.Correct[2] > c.Vector
		for depth, correct := range c.Correct {
			c.Passed[depth] = n == 20 && correct*100 >= c.Target*c.Questions && correct > c.Vector
		}
	}
	return checkpoints, nil
}

func study(ctx context.Context, n int) (report, error) {
	r := report{Protocol: "go/offline-binary-v1", Projects: n, Methods: map[string]*metrics{}, Ablations: map[string]comparison{}}
	if n < 1 || n > 20 {
		return r, errors.New("invalid project count")
	}
	f, err := binarymodel.New()
	if err != nil {
		return r, err
	}
	defer f.Close()
	for _, k := range []string{"mem0-style", "no-memory", "sliding-window", "full-context", "vector"} {
		r.Methods[k] = &metrics{}
	}
	base := arm{control: "weighted"}
	projects := corpus(false)[:n]
	for _, p := range projects {
		baselineViews(p, 3, r.Methods["mem0-style"], func(name string, q probe, visible []string) { r.Methods[name].score(q, visible) })
		if err = base.replay(ctx, f, p, true, func(q probe, v delivery) {
			for i := range r.History {
				r.History[i].score(q, v[i])
			}
		}, &r.History[0]); err != nil {
			return r, err
		}
	}
	for i := range r.History {
		m := &r.History[i]
		m.Writes = r.History[0].Writes
		m.good = r.History[0].good
		m.finish()
	}
	for _, v := range r.Methods {
		v.finish()
	}
	r.Methods["mnemic"] = &r.History[0]
	for _, a := range append([]arm{{control: "rrf"}}, variants...) {
		var variant metrics
		for _, p := range projects {
			if err = a.replay(ctx, f, p, false, func(q probe, v delivery) { variant.score(q, v[0]) }, &variant); err != nil {
				return r, fmt.Errorf("arm %s: %w", a.name, err)
			}
		}
		variant.finish()
		if a.name == "" {
			r.RRF = variant
			continue
		}
		control := r.History[0]
		if a.control == "rrf" {
			control = r.RRF
		}
		r.Ablations[a.name] = compare(a.control, control, variant, a.enabled)
	}
	r.ScoreCalls = f.ScoreCalls()
	r.Survival, err = survival(ctx, f, n, base)
	return r, err
}
func main() {
	measure := flag.Bool("scale", false, "replay two input budgets with the configured MNEMIC_EVAL_READER")
	smoke := flag.Bool("smoke", false, "use the first two projects in each corpus")
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	n := 20
	if *smoke {
		n = 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	var r any
	var err error
	if *measure {
		var reader *provider.Reader
		reader, err = provider.ParseReader(os.Getenv("MNEMIC_EVAL_READER"))
		if err == nil {
			r, err = scale(ctx, n, reader)
		}
	} else {
		r, err = study(ctx, n)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Benchmark failed. Check the local fixture or reader and input limits.")
		os.Exit(1)
	}
	if err = json.NewEncoder(os.Stdout).Encode(r); err != nil {
		os.Exit(1)
	}
}
