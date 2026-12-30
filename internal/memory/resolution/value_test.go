package resolution

import (
	"testing"
	"time"
)

func TestStructuredValues(t *testing.T) {
	now := time.Now()
	for _, tt := range []struct{ a, b, want string }{
		{`{"Build":{"target":["X",1]}}`, `{" build ":{"Target":[" x ",1.0]}}`, "strengthen"},
		{`{"runtime":"Go"}`, `{"Runtime":"go","os":"Linux"}`, "extend"},
		{`{"Runtime":"go","os":"Linux"}`, `{"runtime":"go"}`, "strengthen"},
		{`[1,true,null,{"x":false}]`, `[1,true,null,{"X":false},2]`, "extend"},
		{`{"x":[1]}`, `{"x":[1,2]}`, "supersede"},
		{`[9007199254740992]`, `[9007199254740993]`, "supersede"},
		{`false`, `"false"`, "supersede"},
		{`null`, `null`, "strengthen"},
		{`"SQL"`, `"SQL server"`, "extend"},
	} {
		a := Event{Source: "DOCUMENT", Valid: now, Intent: "UPDATE", Value: tt.a, JSON: true}
		b := a
		b.Value = tt.b
		d, err := Decide(&a, b, true)
		if err != nil || d.Action != tt.want {
			t.Fatal(tt, d, err)
		}
	}
	for _, v := range []string{`{"a":1," A ":2}`, `{"a":1,"a":1}`, `[]{}`, `[`, `{"bad":1e200000000}`, `"\ud800"`} {
		if _, err := Decide(nil, Event{Source: "DOCUMENT", Valid: now, Intent: "UPDATE", Value: v, JSON: true}, true); err == nil {
			t.Fatal("accepted", v)
		}
	}
}
