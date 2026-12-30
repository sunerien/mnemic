package main

import (
	"strings"
	"testing"
)

func TestPairByQuestion(t *testing.T) {
	a := `{"question_id":"x","autoeval_label":{"model":"judge","label":true}}`
	b := `{"question_id":"y","autoeval_label":{"model":"judge","label":false}}`
	report, err := compare(strings.NewReader(a+"\n"+b), strings.NewReader(strings.Replace(b, "false", "true", 1)+"\n"+a))
	if err != nil || report.Questions != 2 || report.Losses != 1 || report.BothCorrect != 1 || report.Wins != 0 {
		t.Fatal(report, err)
	}
	for _, bad := range []string{"", a, a + "\n" + strings.Replace(b, `"label":false`, `"label":true,"label":false`, 1), a + "\n" + a, a + "\n" + strings.Replace(b, "false", "null", 1), a + "\n" + strings.Replace(b, "judge", "other", 1), a + "\n" + strings.Replace(b, "y", "z", 1)} {
		if _, err := compare(strings.NewReader(a+"\n"+b), strings.NewReader(bad)); err == nil {
			t.Error(bad)
		}
	}
}
