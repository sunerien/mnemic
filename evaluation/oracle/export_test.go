package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/sunerien/mnemic/evaluation/internal/review"
	"github.com/sunerien/mnemic/internal/provider"
)

func TestPairExportValidatesRowsBeforeWriting(t *testing.T) {
	qs, err := decode([]byte(sample))
	if err != nil {
		t.Fatal(err)
	}
	a := answer{Prediction: provider.Prediction{Hypothesis: "approved", Input: 3, Output: 1, Finish: "stop"}, Turns: 2}
	p := pair{qs[0].id, a, a}
	data, _ := json.Marshal(p)
	var out bytes.Buffer
	if err = export(qs, bytes.NewReader(data), "mnemic", reviewFiles{}, &out); err != nil || out.String() != "{"+"\"question_id\":\"q1\",\"hypothesis\":\"approved\"}\n" {
		t.Fatal(out.String(), err)
	}
	for _, row := range []string{string(data) + "\n" + string(data), "", strings.Replace(string(data), qs[0].id, "missing", 1), strings.Replace(string(data), "\"stop\"", "\"error\"", 1), strings.Replace(string(data), "\"inputTokens\":3", "\"inputTokens\":0", 1), strings.Replace(string(data), "\"clipped\":0", "\"clipped\":4", 1), strings.Replace(string(data), "\"turns\":2", "\"turns\":10", 1), strings.Replace(string(data), "\"hypothesis\":\"approved\"", "\"hypothesis\":null", 1), strings.Replace(string(data), "{", "{\"unknown\":0,", 1)} {
		out.Reset()
		if err := export(qs, strings.NewReader(row), "mnemic", reviewFiles{}, &out); err == nil || out.Len() != 0 {
			t.Fatal("bad pair produced data", row)
		}
	}
	out.Reset()
	if err := export(qs, bytes.NewReader(data), "stats", reviewFiles{}, &out); err != nil || strings.Contains(out.String(), "approved") || !strings.Contains(out.String(), `"input_tokens":3`) {
		t.Fatal(out.String(), err)
	}
}

func TestAuditBindsEveryLabelToOriginalAnswer(t *testing.T) {
	var questions []question
	var pairs, left, right bytes.Buffer
	run := review.Run{Version: 1, Seed: 13, Size: 30, Subset: "oracle"}
	for i := range 31 {
		id := fmt.Sprintf("q%02d", i)
		ref := review.Reference{ID: id, Task: "multi-session", Question: "Example " + id, Answer: "yes"}
		questions = append(questions, question{id: id, ref: ref})
		run.References = append(run.References, ref)
		a, b := "A"+id, "B"+id
		answerFor := func(s string) answer {
			return answer{Prediction: provider.Prediction{Hypothesis: s, Input: 5, Output: 1, Finish: "stop"}, Turns: 1}
		}
		if err := json.NewEncoder(&pairs).Encode(pair{id, answerFor(a), answerFor(b)}); err != nil {
			t.Fatal(err)
		}
		yes, no := true, false
		l := review.Prediction{ID: id, Hypothesis: &a, Eval: &review.Judgment{Model: review.Judge, Label: &yes}}
		r := review.Prediction{ID: id, Hypothesis: &b, Eval: &review.Judgment{Model: review.Judge, Label: &no}}
		if err := json.NewEncoder(&left).Encode(l); err != nil {
			t.Fatal(err)
		}
		if err := json.NewEncoder(&right).Encode(r); err != nil {
			t.Fatal(err)
		}
		run.Mnemic = append(run.Mnemic, l)
		run.Baseline = append(run.Baseline, r)
	}
	sheet, err := run.Prepare()
	if err != nil {
		t.Fatal(err)
	}
	for i := range sheet.Rows {
		a, b := strings.HasPrefix(sheet.Rows[i].A, "A"), strings.HasPrefix(sheet.Rows[i].B, "A")
		sheet.Rows[i].ACorrect = &a
		sheet.Rows[i].BCorrect = &b
	}
	completed, err := json.Marshal(sheet)
	if err != nil {
		t.Fatal(err)
	}
	check := func(l, r string, withVotes, success bool) {
		t.Helper()
		input := reviewFiles{mnemic: strings.NewReader(l), baseline: strings.NewReader(r)}
		if withVotes {
			input.completed = bytes.NewReader(completed)
		}
		var out bytes.Buffer
		err := export(questions, bytes.NewReader(pairs.Bytes()), "audit", input, &out)
		if (err == nil) != success || !success && out.Len() != 0 {
			t.Fatalf("unexpected audit: %v %s", err, out.String())
		}
		if success {
			var report review.Report
			if json.Unmarshal(out.Bytes(), &report) != nil || report.Questions != 31 || (report.Review != nil) != withVotes || withVotes && !report.Review.Passed || strings.Contains(out.String(), "Aq00") {
				t.Fatal(out.String())
			}
		}
	}
	l, r := left.String(), right.String()
	check(l, r, false, true)
	top, rest, _ := strings.Cut(l, "\n")
	check(rest+top+"\n", r, true, true)
	for _, bad := range []string{r, "", rest, rest + strings.Split(rest, "\n")[0] + "\n", strings.Replace(l, "Aq30", "other", 1), strings.Replace(l, review.Judge, "other", 1), strings.Replace(l, `"label":true`, `"label":false,"label":true`, 1)} {
		check(bad, r, true, false)
	}
	check(l, l, true, false)
}
