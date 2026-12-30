package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sunerien/mnemic/internal/memory"
)

func runner(t *testing.T) func(string, string, bool) string {
	t.Helper()
	t.Setenv("MNEMIC_HOME", filepath.Join(t.TempDir(), "db"))
	call := func(args, input string, ok bool) string {
		t.Helper()
		var out bytes.Buffer
		err := run(t.Context(), strings.Fields(args+" --project demo"), strings.NewReader(input), &out)
		if (err == nil) != ok || ok && !json.Valid(out.Bytes()) || !ok && out.Len() != 0 {
			t.Fatal(args, err, out.String())
		}
		return out.String()
	}
	call("init", "", true)
	return call
}

func TestDecisions(t *testing.T) {
	call := runner(t)
	const args = "observe --key language --source PROJECT_FILE --kind decision --confidence 0.9 --importance 0.8 --intent UPDATE --valid-at 2024-02-01T00:00:00Z"
	call(args, "Go", false)
	call(args+" --confirm --source USER_CORRECTION", "Go", false)
	var r memory.Receipt
	if err := json.Unmarshal([]byte(call(args+" --confirm", "Go", true)), &r); err != nil {
		t.Fatal(err)
	}
	id := r.Decisions[0].BeliefID
	call(strings.Replace(args, "PROJECT_FILE", "AGENT_INFERENCE", 1)+" --confirm", "Rust", true)
	if !strings.Contains(call("replay --id "+id, "", true), `"value":"Go"`) {
		t.Fatal("protected")
	}
	if !strings.Contains(call("replay --id "+id+" --without-authority", "", true), `"value":"Rust"`) {
		t.Fatal("ablation")
	}
	if !strings.Contains(call("replay --id "+id+" --valid-at 2020-01-01T00:00:00Z", "", true), `"selected":null`) {
		t.Fatal("cutoff")
	}
	call("replay --id "+id+" --known-at yesterday", "", false)
	call("recall --query Go --decay", "", false)
	call("recall --query Go --hybrid --reinforce", "", false)
	if !strings.Contains(call("recall --query Go --hybrid --decay --replay", "", true), "components") {
		t.Fatal("ranking")
	}
}

func TestModelCalls(t *testing.T) {
	call := runner(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/v1/chat/completions":
			fmt.Fprint(w, `{"choices":[{"message":{"content":"{\"key\":\"language\",\"kind\":\"decision\",\"value\":\"Rust\",\"importance\":0.9,\"confidence\":0.9}"}}]}`)
		case "/v1/embeddings":
			fmt.Fprint(w, `{"data":[{"index":0,"embedding":[0,1]},{"index":1,"embedding":[0,1]}]}`)
		case "/score":
			fmt.Fprint(w, `{"data":[{"index":0,"score":0.84}]}`)
		case "/tokenize":
			fmt.Fprint(w, `{"tokens":[1,2,3]}`)
		default:
			t.Error(r.URL.Path)
		}
	}))
	defer srv.Close()
	t.Setenv("MNEMIC_LOCAL_MODELS", `{"base":"`+srv.URL+`","extract":"local","embed":"vec","rerank":"rank","tokenizer":"tok"}`)
	call("extract", "synthetic", false)
	call("extract --confirm", "api_key=private", false)
	call("recall --query programming --hybrid --models", "", true)
	if calls.Load() != 0 {
		t.Fatal("unexpected model call")
	}
	call("extract --confirm", "Use Rust", true)
	if !strings.Contains(call("recall --query programming --hybrid", "", true), `"abstained":true`) || calls.Load() != 1 {
		t.Fatal("implicit model call")
	}
	got := call("recall --query programming --hybrid --models --token-budget 4", "", true)
	if !strings.Contains(got, "Rust") || !strings.Contains(got, `"rerank":0.84`) || !strings.Contains(got, `"token_count":3`) || calls.Load() != 5 {
		t.Fatal(got, calls.Load())
	}
}

func TestModelSelection(t *testing.T) {
	call := runner(t)
	call("retain --confirm --key timezone", "UTC", true)
	call("recall --hybrid --query UTC --weights {\"vector\":1}", "", false)
	call("recall --hybrid --query UTC --weights {\"time\":1}", "", false)
	call("recall --hybrid --query UTC --weights {\"keyword\":1}", "", true)
	call("recall --hybrid --query UTC --token-budget -1", "", false)
	call("recall --hybrid --query UTC --valid-at=", "", false)
}

func TestIndexMaintenance(t *testing.T) {
	call := runner(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var req struct{ Input []string }
		if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Input) != 1 || req.Input[0] != "topic = bicycle" {
			t.Error("unexpected input")
		}
		fmt.Fprint(w, `{"data":[{"index":0,"embedding":[2,1]}]}`)
	}))
	defer srv.Close()
	call("retain --confirm --key topic", "bicycle", true)
	t.Setenv("MNEMIC_LOCAL_MODELS", fmt.Sprintf(`{"base":%q,"extract":"one"}`, srv.URL))
	call("index-status", "", false)
	for i := range 2 {
		t.Setenv("MNEMIC_LOCAL_MODELS", fmt.Sprintf(`{"base":%q,"embed":"one","embed_revision":"r%d"}`, srv.URL, i))
		call("index", "", false)
		if status := call("index-status", "", true); !strings.Contains(status, `"missing":1`) || calls.Load() != int32(i) {
			t.Fatal(status, calls.Load())
		}
		for _, cmd := range []string{"index --confirm", "index --confirm", "index-status"} {
			if status := call(cmd, "", true); !strings.Contains(status, `"indexed":1`) || !strings.Contains(status, `"dimension":2`) || calls.Load() != int32(i+1) {
				t.Fatal(status, calls.Load())
			}
		}
	}
}

func TestOperatorHistory(t *testing.T) {
	call := runner(t)
	args := "observe --key build --kind progress --source PROJECT_FILE --importance 0.45 --confidence 0.73 --confirm"
	var r memory.Receipt
	if err := json.Unmarshal([]byte(call(args, "compiling", true)), &r); err != nil {
		t.Fatal(err)
	}
	call(args, "compiling", true)
	answer := call("timeline --id "+r.Decisions[0].BeliefID+" --limit 1", "", true)
	for _, field := range []string{`"confidence_before":0.73`, `"confidence_after":0.83`, `"last_confirmed_at":`, `"action":"strengthen"`} {
		if !strings.Contains(answer, field) {
			t.Fatal(answer, field)
		}
	}
	for _, bad := range []string{"--min-salience 0.8", "--decay --min-salience NaN", "--decay --half-lives 3,3,1", "--half-lives 28,14,7", "--decay --half-lives 28,14", "--decay --half-lives 0,0,0"} {
		call("recall --query build --hybrid "+bad, "", false)
	}
	if !strings.Contains(call("recall --query build --hybrid --decay --min-salience 0.5 --half-lives 28,14,7", "", true), `"abstained":true`) {
		t.Fatal("cutoff")
	}
}
func TestStructuredObservation(t *testing.T) {
	call := runner(t)
	const flags = `observe --subject js --key setup --json --entities ["atlas"] --event-id 11111111-1111-4111-8111-111111111111 --source PROJECT_FILE --confirm`
	const v = `{"runtime":"Node"}`
	var saved memory.Receipt
	if err := json.Unmarshal([]byte(call(flags, v, true)), &saved); err != nil {
		t.Fatal(err)
	}
	if a := call(flags, v, true); !strings.Contains(a, `"duplicate":true`) {
		t.Fatal(a)
	}
	id := saved.Decisions[0].BeliefID
	for _, a := range []string{call("timeline --id "+id, "", true), call("recall --hybrid --query atlas --replay", "", true)} {
		if !strings.Contains(a, `"json":true`) || !strings.Contains(a, "javascript") {
			t.Fatal(a)
		}
	}
	call(flags, "[]", false)
	for _, option := range []string{"--entities=null", "--entities=[null]", "--subject=", "--event-id=", "--entities=[]x"} {
		call("observe --key setup --source PROJECT_FILE --confirm "+option, "value", false)
	}
	call("observe --source TOOL_OBSERVATION --kind experience --key repair --confirm", "corrected the build", true)
	call("observe --source AGENT_INFERENCE --kind experience --key repair --confirm", "corrected the build", false)
}
func TestTemporalTraceCLI(t *testing.T) {
	call := runner(t)
	call("retain --key prefs --confirm", "value", true)
	call("recall --query prefs --hybrid --trace", "", false)
	call("recall --query prefs --hybrid --current-time --eligible-at 2026-01-01T00:00:00Z", "", false)
	call("recall --query prefs --hybrid --eligible-at yesterday", "", false)
	if v := call("recall --query prefs --hybrid --eligible-at 2000-01-01T00:00:00Z --trace --confirm", "", true); !strings.Contains(v, `"abstained":true`) {
		t.Fatal(v)
	}
	if v := call("traces --limit 1", "", true); !strings.Contains(v, "2000-01-01") || strings.Contains(v, "prefs") {
		t.Fatal(v)
	}
}
func TestImportCLI(t *testing.T) {
	call := runner(t)
	raw, err := os.ReadFile("../../internal/legacy/testdata/example.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	const args = "import-legacy --source-project 01910000-1000-7000-8000-000000000001"
	call("import-legacy --confirm", string(raw), false)
	for _, flag := range []string{"", " --confirm"} {
		if v := call(args+flag, string(raw), true); !strings.Contains(v, `"versions":4`) || strings.Contains(v, "SQLite") {
			t.Fatal(v)
		}
	}
	call(args+" --confirm", string(raw), false)
}
