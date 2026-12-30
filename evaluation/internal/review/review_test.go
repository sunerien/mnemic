package review

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
)

func sample() Run {
	r := Run{Version: 1, Subset: "oracle", Seed: 13, Size: 30}
	for i := range 31 {
		id := fmt.Sprint(i)
		var answer any = "gold"
		if i%2 == 0 {
			answer = float64(2)
		}
		r.References = append(r.References, Reference{id, "multi-session", "Q" + id, answer})
		left, right := "l", "r"
		yes, no := true, false
		r.Mnemic = append(r.Mnemic, Prediction{id, &left, &Judgment{Judge, &yes}})
		r.Baseline = append([]Prediction{{id, &right, &Judgment{Judge, &no}}}, r.Baseline...)
	}
	return r
}
func TestSheetMatchesV1(t *testing.T) {
	r := sample()
	sheet, err := r.Prepare()
	if err != nil || sheet.Batch != "089ded24d8626397767d16bb0287aafb90100a6194490cbcb0e0012e8ea642f7" || len(sheet.Rows) != 30 || sheet.Rows[0].Question != "Q24" || sheet.Rows[0].A != "r" {
		t.Fatal(err, sheet.Batch)
	}
	for i := range r.Mnemic {
		r.Mnemic[i].Eval = nil
		r.Baseline[i].Eval = nil
	}
	s, err := r.Prepare()
	if err != nil || s.Batch != sheet.Batch {
		t.Fatal("labels affected blind order")
	}
	if _, err := r.Audit(); err == nil {
		t.Fatal("invented judge")
	}
	if _, err := r.Check(sheet); err == nil {
		t.Fatal("missing votes")
	}
	for i := range sheet.Rows {
		row := &sheet.Rows[i]
		a, b := row.A == "l", row.B == "l"
		row.ACorrect, row.BCorrect = &a, &b
	}
	c, err := r.Check(sheet)
	if err != nil || c.Wins != 30 || c.Losses != 0 {
		t.Fatal(err, c)
	}
	r = sample()
	r.Review = &sheet
	report, err := r.Audit()
	if err != nil || report.Paired.Wins != 31 || !report.Review.Passed || report.Mnemic.TaskMean != nil || report.Mnemic.Overall.Correct != 31 || report.Baseline.Overall.Correct != 0 {
		t.Fatal(err, report)
	}
	for i := range 5 {
		row := &sheet.Rows[i]
		if row.A == "l" {
			*row.ACorrect = false
		} else {
			*row.BCorrect = false
		}
		report, err = r.Audit()
		if err != nil || report.Review.Passed != (i < 4) {
			t.Fatal("85% per method", err, report)
		}
	}
	sheet.Rows[0].Question = "different"
	if _, err := r.Audit(); err == nil {
		t.Fatal("tampered sheet")
	}
	sheet.Rows[0].Question = "Q24"
	for i := range r.Mnemic {
		s := *r.Mnemic[i].Hypothesis
		*r.Mnemic[i].Hypothesis = "changed"
		if _, err := r.Check(sheet); err == nil {
			t.Fatal("not bound to unsampled output", i)
		}
		*r.Mnemic[i].Hypothesis = s
	}
	sheet.Rows[0] = sheet.Rows[1]
	if _, err := r.Audit(); err == nil {
		t.Fatal("duplicate vote")
	}
}
func TestRejectMalformedRuns(t *testing.T) {
	for _, mutate := range []func(*Run){
		func(r *Run) { r.Size = 29 },
		func(r *Run) { r.References[1].ID = r.References[0].ID },
		func(r *Run) { r.Baseline = r.Baseline[1:] },
		func(r *Run) { r.Mnemic[0].ID = "unknown" },
		func(r *Run) { r.Mnemic[0].Hypothesis = nil },
		func(r *Run) { r.Mnemic[0].Eval.Model = "wrong" },
		func(r *Run) { r.Mnemic[0].Eval.Label = nil },
		func(r *Run) { r.References[0].Answer = nil },
		func(r *Run) { r.Mnemic[0].Eval = nil },
	} {
		r := sample()
		mutate(&r)
		if _, err := r.Audit(); err == nil {
			t.Fatal("invalid audit accepted")
		}
	}
}
func TestBlindHTMLContainsNoOrderingKey(t *testing.T) {
	r := sample()
	for i := range r.Mnemic {
		*r.Mnemic[i].Hypothesis = "</script><script>bad()</script>"
	}
	s, err := r.Prepare()
	if err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	if err := s.HTML(&b); err != nil {
		t.Fatal(err)
	}
	for _, private := range []string{"<script>bad()", "question_id", "autoeval_label", "fetch(", "localStorage", "<script src=", "\"mnemic\":"} {
		if strings.Contains(b.String(), private) {
			t.Fatal(private)
		}
	}
	if !strings.Contains(b.String(), s.Batch) || !strings.Contains(b.String(), "completed.json") {
		t.Fatal("missing worksheet")
	}
}

func TestRejectAmbiguousReviewInput(t *testing.T) {
	for _, payload := range []string{
		`{"model":"judge","label":false,"label":true}`,
		`{"model":"judge","Label":false,"label":true}`,
		`{"model":"judge","label":false,"\u006cabel":true}`,
	} {
		var out Judgment
		if Decode(strings.NewReader(payload), &out) == nil {
			t.Errorf("overwrote previous label in %s", payload)
		}
	}
}
