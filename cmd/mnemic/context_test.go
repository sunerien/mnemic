package main

import (
	"strings"
	"testing"
)

func TestLocalContextBudget(t *testing.T) {
	call := runner(t)
	call("retain --key constraint --confirm", "Offline only", true)
	base := "recall --hybrid --query constraint "
	for _, flags := range []string{"--context-policy task", "--context-policy= --token-budget 10", "--context-policy guess --token-budget 10", "--context-policy task --token-budget -1", "--context-policy task --token-budget 1 --reinforce --confirm", "--token-budget 90"} {
		call(base+flags, "", false)
	}
	for _, p := range []string{"prefix", "task"} {
		cmd := base + "--context-policy " + p + " --token-budget "
		got := call(cmd+"90", "", true)
		if !strings.Contains(got, `"policy":"`+p+`"`) || !strings.Contains(got, `"context":"[1]`) || !strings.Contains(got, `"estimated"`) {
			t.Fatal(got)
		}
		got = call(cmd+"0", "", true)
		if !strings.Contains(got, `"abstained":true`) || !strings.Contains(got, `"token_count":0`) || strings.Contains(got, "Offline only") {
			t.Fatal(got)
		}
	}
	call("recall --query constraint --context-policy task --token-budget 20", "", false)
	if strings.Contains(call(base, "", true), "selection") {
		t.Fatal("policy enabled implicitly")
	}
}
