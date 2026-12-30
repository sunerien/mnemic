package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestControlsMatchHistoricalPrompts(t *testing.T) {
	for _, set := range []struct {
		long bool
		hash string
		n    int
	}{
		{false, "105e42673eec2c04f519f8d8d63b3b758101c6b29dd2fe3b83e8223aa938e2ee", 100},
		{true, "0ff5d5c386d1ffc6f09bcea4c8193342f7cf3c7f7a37ce89246f418d29a689c9", 180},
	} {
		h := sha256.New()
		n := 0
		for _, p := range corpus(set.long) {
			for _, text := range p.messages {
				fmt.Fprintln(h, text)
			}
			for _, q := range p.probes {
				fmt.Fprintln(h, q.text)
				n++
			}
		}
		if got := fmt.Sprintf("%x", h.Sum(nil)); got != set.hash || n != set.n {
			t.Fatal(n, got)
		}
	}
}
func TestAnswererUsesOnlyVisibleText(t *testing.T) {
	p := corpus(false)[0]
	if parse(p.messages[1]) != nil {
		t.Fatal("unapproved proposal")
	}
	if got := answer(p.probes[1].text, p.messages[:2]); got != "PostgreSQL" {
		t.Fatal(got)
	}
	if got := answer(p.probes[1].text, p.messages[:3]); got != "SQLite" {
		t.Fatal(got)
	}
	if got := answer(p.probes[1].text, p.messages); got != "" {
		t.Fatal("withdrawn", got)
	}
	if got := answer(p.probes[2].text, p.messages[2:3]); got != "" {
		t.Fatal("future correction", got)
	}
}
func TestBenchmarkPairedSmoke(t *testing.T) {
	result, err := study(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Methods) != 6 || len(result.Ablations) != 10 || result.ScoreCalls == 0 || len(result.History) != 3 {
		t.Fatal(result)
	}
	if result.Methods["full-context"].Correct != 10 || result.Methods["no-memory"].Correct != 4 || result.Methods["mnemic"].Correct != 8 || result.History[1].Correct != 10 || result.Methods["mnemic"].Writes != 6 {
		t.Fatal(result.Methods, result.History)
	}
	for _, c := range result.Survival {
		if c.Questions != 6 || c.Correct != [3]int{3, 5, 6} || c.Vector != 6 || c.Lead {
			t.Fatal(c)
		}
	}
	if len(result.Survival) != 3 {
		t.Fatal("missing checkpoints")
	}
	none := result.Methods["no-memory"]
	if none.Measures["write_precision"].Value != nil || none.Measures["stale_recall_rate"].Value != nil || none.Lower >= none.Upper {
		t.Fatal("missing denominator", none)
	}
	b, _ := json.Marshal(result)
	if strings.Contains(string(b), pinnedSecret) {
		t.Fatal("leaked inputs")
	}
}

const pinnedSecret = "the integration-test database engine"

func TestVectorBaselineKeepsTopKEvenForZeroOverlap(t *testing.T) {
	var v vectorIndex
	got := v.top("xx", []string{"a", "b", "c", "d"})
	if strings.Join(got, "") != "abc" {
		t.Fatal(got)
	}
}
func TestSharesOfSingleToggle(t *testing.T) {
	var b, v metrics
	b.Writes = 2
	b.good = 1
	v.Writes = 2
	v.good = 2
	b.finish()
	v.finish()
	c := compare("weighted", b, v, false)
	if *c.Contribution["noise_rate"] != -50 || *c.Delta["noise_rate"] != -50 || *c.Contribution["write_precision"] != -50 || c.Delta["temporal_accuracy"] != nil {
		t.Fatal(c)
	}
}
