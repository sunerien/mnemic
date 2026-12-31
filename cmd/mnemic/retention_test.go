package main

import (
	"strings"
	"testing"
)

func TestRetentionCommand(t *testing.T) {
	call := runner(t)
	if !strings.Contains(call("retention", "", true), `"constraint":365`) {
		t.Fatal("missing defaults")
	}
	for _, args := range []string{"--confirm", "--days=", "--reset", "--days 180,30,10,1", "--days 1,2,3,4 --confirm", "--days 50000,90,30,7 --confirm", "--days 90,30,7 --confirm", "--days 365,30,10,0 --confirm", "--days 365,30,10,1 --reset --confirm"} {
		call("retention "+args, "", false)
	}
	if !strings.Contains(call("retention --days 180,30,10,1 --confirm", "", true), `"constraint":180`) {
		t.Fatal("not saved")
	}
	call("observe --key limits --source USER_EXPLICIT --kind constraint --confirm", "Requests require approval", true)
	res := call("recall --query limits --hybrid --decay --trace --confirm", "", true)
	if !strings.Contains(res, `"half_life_days":180`) || !strings.Contains(call("traces", "", true), `"constraint_days":180`) {
		t.Fatal(res)
	}
	call("retention --reset --confirm", "", true)
	if strings.Contains(call("retention", "", true), `"constraint":180`) {
		t.Fatal("not reset")
	}
	if strings.Contains(call("recall --query limits --hybrid", "", true), "half_life_days") {
		t.Fatal("enabled by default")
	}
}
