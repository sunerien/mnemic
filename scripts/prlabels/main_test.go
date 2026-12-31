package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestClassification(t *testing.T) {
	for _, tc := range []struct {
		name, title           string
		files, existing, want []string
	}{
		{"feature", "feat(mcp)!: add lookup", []string{"internal/tools/tool.go", "internal/retrieval/search.go", "internal/tools/args.go"}, nil, []string{"area:mcp", "area:retrieval", "enhancement"}},
		{"human type wins", "fix: new name", []string{"cmd/mnemic/main.go", "internal/provider/model.go"}, []string{"enhancement", "area:cli", "risk:high", "priority:p0"}, []string{"area:provider"}},
		{"manual prefixed type", "feat: new", []string{"internal/console/index.html"}, []string{"type:research"}, []string{"area:ui"}},
		{"plain title", "fix something", []string{"internal/memory/db_test.go", "internal/legacy/source.go", "evaluation/README.md"}, nil, []string{"area:data", "area:docs", "area:memory", "area:qa"}},
		{"docs only", "Update the guide", []string{"README.zh-CN.md", "CONTRIBUTING.md"}, nil, []string{"area:docs", "documentation"}},
		{"mixed", "docs: guide", []string{"README.md", "internal/memory/a.go"}, nil, []string{"area:docs", "area:memory"}},
		{"tests", "test: coverage", []string{"evaluation/benchmark/main.go"}, nil, []string{"area:qa", "type:test"}},
		{"build", "ci: verification", []string{".github/workflows/ci.yml"}, nil, []string{"area:build", "type:infra"}},
		{"fix", "fix(cli): preserve shell input", []string{"start.sh"}, nil, []string{"area:cli", "bug"}},
		{"structure", "refactor: cleanup", []string{"internal/profile/profile.go"}, nil, []string{"area:memory", "type:refactor"}},
		{"unknown input", "$(echo feat: hello)", []string{"other/internal/memory/README.md.bak"}, nil, nil},
		{"rerun", "fix: preserve", []string{"internal/tools/main.go"}, []string{"area:mcp", "bug", "help wanted"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := classify(tc.title, tc.files, tc.existing)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("got %v want %v", got, tc.want)
			}
		})
	}
}

func TestWorkflow(t *testing.T) {
	for _, tc := range []struct {
		name, login, kind, state string
		count                    int
		write                    bool
	}{
		{"owner", "Sunerien", "User", "open", 101, false},
		{"bot", "dependabot[bot]", "Bot", "open", 101, false},
		{"unknown author", "", "User", "open", 101, false},
		{"closed", "guest", "User", "closed", 101, false},
		{"empty", "guest", "User", "open", 0, false},
		{"too large", "guest", "User", "open", 3001, false},
		{"contributor", "guest", "User", "open", 101, true},
		{"incomplete files", "guest", "User", "open", 102, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var writes int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer test-token" {
					t.Error("missing authentication")
				}
				if r.Method == "GET" && r.URL.Path == "/pulls/42" {
					fmt.Fprintf(w, `{"user":{"login":%q,"type":%q},"state":%q,"title":"feat: example","head":{"sha":"test"},"base":{"ref":"main"},"changed_files":%d,"labels":[{"name":"risk:low"},{"name":"bug"}]}`, tc.login, tc.kind, tc.state, tc.count)
					return
				}
				if !tc.write && tc.count != 102 {
					t.Errorf("ineligible PR accessed %s", r.URL.Path)
				}
				switch r.Method + " " + r.URL.Path {
				case "GET /pulls/42/files":
					if r.URL.Query().Get("per_page") != "100" {
						t.Error("missing page size")
					}
					switch r.URL.Query().Get("page") {
					case "1":
						fmt.Fprint(w, "["+strings.Repeat(`{"filename":"internal/memory/a.go"},`, 99)+`{"filename":"internal/provider/b.go"}]`)
					case "2":
						fmt.Fprint(w, `[{"filename":"internal/tools/$(echo bad).go","previous_filename":"cmd/mnemic/main.go"}]`)
					default:
						t.Error("unexpected page")
						fmt.Fprint(w, "[]")
					}
				case "GET /labels":
					// The repository no longer has area:provider. Never recreate it.
					fmt.Fprint(w, `[{"name":"area:cli"},{"name":"area:mcp"},{"name":"area:memory"},{"name":"enhancement"}]`)
				case "POST /issues/42/labels":
					writes++
					var body struct{ Labels []string }
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil || !slices.Equal(body.Labels, []string{"area:cli", "area:mcp", "area:memory"}) {
						t.Errorf("unexpected additions %v, %v", body, err)
					}
					fmt.Fprint(w, "[]")
				default:
					t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
					http.Error(w, "unexpected", 400)
				}
			}))
			defer server.Close()
			err := run(server.URL, "test-token", 42)
			if (err != nil) != (tc.count == 102) || (tc.write && writes != 1) || (!tc.write && writes != 0) {
				t.Fatalf("writes=%d err=%v", writes, err)
			}
		})
	}
}

func TestSnapshotChanged(t *testing.T) {
	for _, tc := range []struct{ name, head, base string }{
		{"missing head", "", "main"}, {"new commit", "updated", "main"}, {"retargeted", "initial", "other"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/pulls/42":
					reads++
					head, base := "initial", "main"
					if reads > 1 {
						head, base = tc.head, tc.base
					}
					fmt.Fprintf(w, `{"state":"open","user":{"login":"guest","type":"User"},"head":{"sha":%q},"base":{"ref":%q},"changed_files":1}`, head, base)
				case "/pulls/42/files":
					fmt.Fprint(w, `[{"filename":"README.md"}]`)
				case "/labels":
					fmt.Fprint(w, `[{"name":"documentation"}]`)
				default:
					t.Error("stale write")
					http.Error(w, "unexpected", 400)
				}
			}))
			defer server.Close()
			if err := run(server.URL, "test-token", 42); err != nil || reads != 2 {
				t.Fatalf("reads=%d err=%v", reads, err)
			}
		})
	}
}
