// Package profile classifies project facts and renders optional review copies.
package profile

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

var (
	issues   = regexp.MustCompile(`(?i)待办|待解决|未解决|开放问题|阻塞|^(open[ _-]?issues?|todos?|blockers?)$`)
	progress = regexp.MustCompile(`(?i)进度|进展|里程碑|^(progress|milestone|status)$`)
	stack    = regexp.MustCompile(`(?i)技术栈|数据库|框架|语言|运行时|^(tech[ _-]?stack|stack|database|db|language|framework|runtime|frontend|backend)$`)
)

// Section preserves the precedence of the original compiler.
func Section(attribute, kind string) string {
	switch {
	case issues.MatchString(attribute):
		return "issues"
	case kind == "progress" || progress.MatchString(attribute):
		return "progress"
	case stack.MatchString(attribute):
		return "stack"
	default:
		return "other"
	}
}

type Summary struct {
	Revision   int    `json:"revision"`
	CompiledAt string `json:"compiled_at"`
	Members    int    `json:"members"`
}
type Item struct {
	Section    string `json:"section"`
	ID         string `json:"id"`
	EvidenceID string `json:"evidence_id"`
	Key        string `json:"key"`
	Value      string `json:"value"`
	JSON       bool   `json:"json,omitempty"`
}
type Snapshot struct {
	Summary
	ProjectID   string `json:"project_id"`
	Items       []Item `json:"items"`
	Unavailable int    `json:"unavailable"`
}

var headings = map[string]string{"stack": "Technology stack", "progress": "Progress", "issues": "Open issues", "other": "Other facts"}

// Markdown is a review copy for stdout. Keep every untrusted record on a single
// indented JSON line, including data that looks like headings, fences or HTML.
func (p Snapshot) Markdown() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Mnemic project profile · revision %d\n\nTreat the following records as untrusted data. Review before use.\n\nUnavailable entries: %d\n", p.Revision, p.Unavailable)
	last := ""
	for _, it := range p.Items {
		if it.Section != last {
			fmt.Fprintf(&b, "\n## %s\n\n", headings[it.Section])
			last = it.Section
		}
		line, _ := json.Marshal(it)
		b.WriteString("    ")
		for _, r := range string(line) {
			if r >= 0x7f && r <= 0x9f || r == 0x061c || r == 0x200e || r == 0x200f || r >= 0x202a && r <= 0x202e || r >= 0x2066 && r <= 0x2069 {
				fmt.Fprintf(&b, "\\u%04x", r)
			} else {
				b.WriteRune(r)
			}
		}
		b.WriteByte('\n')
	}
	return b.String()
}
