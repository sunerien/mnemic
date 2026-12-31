// Command prlabels adds missing labels using only GitHub metadata.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const owner = "sunerien"

var conventional = regexp.MustCompile(`^([a-z]+)(\([^()\r\n]+\))?!?: [^\s]`)
var outcomes = map[string]string{
	"feat": "enhancement", "fix": "bug", "refactor": "type:refactor",
	"perf": "type:perf", "test": "type:test", "ci": "type:infra",
}

func classify(title string, files, existing []string) []string {
	add := map[string]bool{}
	docsOnly := len(files) > 0
	for _, f := range files {
		switch {
		case strings.HasSuffix(f, ".md"):
			add["area:docs"] = true
		case strings.HasPrefix(f, "cmd/mnemic/"), f == "start.sh", f == "scripts/test-start.sh":
			add["area:cli"] = true
		case strings.HasPrefix(f, "internal/tools/"):
			add["area:mcp"] = true
		case strings.HasPrefix(f, "internal/memory/"), strings.HasPrefix(f, "internal/profile/"):
			add["area:memory"] = true
		case strings.HasPrefix(f, "internal/retrieval/"):
			add["area:retrieval"] = true
		case strings.HasPrefix(f, "internal/legacy/"):
			add["area:data"] = true
		case strings.HasPrefix(f, "internal/console/"):
			add["area:ui"] = true
		case strings.HasPrefix(f, "internal/provider/"):
			add["area:provider"] = true
		case strings.HasPrefix(f, ".github/workflows/"), strings.HasPrefix(f, "scripts/prlabels/"), f == "go.mod", f == "go.sum":
			add["area:build"] = true
		}
		if !strings.HasSuffix(f, ".md") {
			docsOnly = false
		}
		if strings.HasPrefix(f, "evaluation/") || strings.HasSuffix(f, "_test.go") || f == "scripts/test-start.sh" {
			add["area:qa"] = true
		}
	}
	hasType := false
	for _, name := range existing {
		if strings.HasPrefix(name, "type:") || name == "bug" || name == "enhancement" || name == "documentation" {
			hasType = true
		}
		delete(add, name)
	}
	if !hasType {
		if docsOnly {
			add["documentation"] = true
		} else if match := conventional.FindStringSubmatch(title); match != nil {
			if label := outcomes[match[1]]; label != "" {
				add[label] = true
			}
		}
	}
	var labels []string
	for label := range add {
		labels = append(labels, label)
	}
	slices.Sort(labels)
	return labels
}

type label struct{ Name string }
type pull struct {
	User         struct{ Login, Type string }
	Title, State string
	Labels       []label
	ChangedFiles int `json:"changed_files"`
	Head         struct{ SHA string }
	Base         struct{ Ref, SHA string }
}

type api struct{ base, token string }

func (a api) request(method, path string, body []byte, result any) error {
	req, err := http.NewRequest(method, a.base+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("GitHub %s %s returned %d", method, path, res.StatusCode)
	}
	if result == nil {
		return nil
	}
	return json.NewDecoder(res.Body).Decode(result)
}

func list[T any](a api, path string) ([]T, error) {
	var all []T
	for page := 1; ; page++ {
		var batch []T
		if err := a.request("GET", fmt.Sprintf("%s?per_page=100&page=%d", path, page), nil, &batch); err != nil {
			return nil, err
		}
		all = append(all, batch...)
		if len(batch) < 100 {
			return all, nil
		}
	}
}

func run(base, token string, number int) error {
	a := api{base, token}
	path := fmt.Sprintf("/pulls/%d", number)
	var pr pull
	if err := a.request("GET", path, nil, &pr); err != nil {
		return err
	}
	if pr.State != "open" || pr.Base.Ref != "main" || pr.Head.SHA == "" {
		return nil
	}
	if pr.User.Type != "User" || pr.User.Login == "" || strings.EqualFold(pr.User.Login, owner) {
		return nil
	}
	// GitHub exposes at most 3,000 changed files. Never classify a partial diff.
	if pr.ChangedFiles < 1 || pr.ChangedFiles > 3000 {
		return nil
	}

	type change struct {
		Filename string
		Previous string `json:"previous_filename"`
	}
	files, err := list[change](a, path+"/files")
	if err != nil {
		return err
	}
	if len(files) != pr.ChangedFiles {
		return fmt.Errorf("incomplete PR diff")
	}
	var names []string
	for _, f := range files {
		names = append(names, f.Filename)
		if f.Previous != "" {
			names = append(names, f.Previous)
		}
	}

	catalog, err := list[label](a, "/labels")
	if err != nil {
		return err
	}
	// Recheck after pagination. A newer head gets its own synchronize event.
	var current pull
	if err := a.request("GET", path, nil, &current); err != nil {
		return err
	}
	if current.State != "open" || current.User != pr.User || current.Head != pr.Head ||
		current.Base != pr.Base || current.ChangedFiles != pr.ChangedFiles {
		return nil
	}
	var existing []string
	for _, l := range current.Labels {
		existing = append(existing, l.Name)
	}
	var additions []string
	for _, name := range classify(current.Title, names, existing) {
		if slices.Contains(catalog, label{name}) {
			additions = append(additions, name)
		}
	}
	if len(additions) == 0 {
		return nil
	}
	// POST is additive. Never replace a contributor's or maintainer's labels.
	body, err := json.Marshal(map[string][]string{"labels": additions})
	if err != nil {
		return err
	}
	return a.request("POST", fmt.Sprintf("/issues/%d/labels", number), body, nil)
}

func main() {
	number, err := strconv.Atoi(os.Getenv("PR_NUMBER"))
	token := os.Getenv("GH_TOKEN")
	if err != nil || number < 1 || token == "" {
		log.Fatal("missing token or invalid PR number")
	}
	if err := run("https://api.github.com/repos/"+owner+"/mnemic", token, number); err != nil {
		log.Fatal(err)
	}
}
