package main

import (
	"context"
	"errors"
	"github.com/sunerien/mnemic/internal/provider"
	"strings"
	"testing"
)

type fakeReader struct {
	answers, probes int
	mismatch        bool
}

func (f *fakeReader) Complete(ctx context.Context, prompt string, maxTokens int) (provider.Prediction, error) {
	if !strings.HasPrefix(prompt, "<|im_start|>system\n") || !strings.HasSuffix(prompt, "<|im_start|>assistant\n") {
		return provider.Prediction{}, errors.New("prompt")
	}
	n := len(prompt)
	switch maxTokens {
	case 1:
		f.probes++
	case 32:
		f.answers++
		if f.mismatch {
			n++
		}
	default:
		return provider.Prediction{}, errors.New("bad output limit")
	}
	return provider.Prediction{Hypothesis: "insufficient evidence", Input: n, Output: 1, Finish: "stop"}, nil
}
func TestScaleUsesMeasuredOverflowOnly(t *testing.T) {
	f := &fakeReader{}
	out, err := scale(t.Context(), 1, f)
	if err != nil {
		t.Fatal(err)
	}
	if f.answers != 30+5*out.Overflow.Questions || out.Fit.Methods["full-context"].Correct != 2 || out.Fit.Questions != 5 || out.Overflow.Questions == 0 || len(out.Overflow.Methods) != 5 || out.Overflow.Methods["full-context"] != nil || out.Probes != f.probes || out.Answers != f.answers || out.Probes >= out.Answers {
		t.Fatal(out)
	}
	for _, c := range []cohort{out.Fit, out.Overflow} {
		if c.Methods["mnemic"].Writes != 3 || c.Methods["mem0-style"].Writes != 3 || c.Methods["mnemic"].Measures["write_precision"].Value == nil || c.Methods["vector"].Writes != 0 {
			t.Fatal("incorrect accounting of offline writes")
		}
	}
	if _, err = scale(t.Context(), 1, &fakeReader{mismatch: true}); err == nil {
		t.Fatal("mismatched input token receipt")
	}
}
