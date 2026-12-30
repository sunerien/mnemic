package profile

import (
	"strings"
	"testing"
)

func TestProfileOutput(t *testing.T) {
	for key, w := range map[string]string{"里程碑": "progress", "open Issues": "issues", "未解决": "issues", "数据库": "stack", "tech-stack": "stack", "color": "other"} {
		if got := Section(key, "fact"); got != w {
			t.Fatal(key, got)
		}
	}
	if Section("todo", "progress") != "issues" || Section("custom", "progress") != "progress" {
		t.Fatal("precedence")
	}
	p := Snapshot{Summary: Summary{Revision: 2}, Items: []Item{{Section: "issues", Key: "# fix", Value: "unsafe\n# new\n\x60\x60\x60\x60\n<img src=abc>\u202e", EvidenceID: "test"}}}
	md := p.Markdown()
	if !strings.Contains(md, "test") || !strings.Contains(md, "unsafe") || strings.Contains(md, "\n# new") || strings.Contains(md, "\u202e") || strings.Contains(md, "<img") || strings.Contains(md, "\n\x60\x60\x60\x60") {
		t.Fatal(md)
	}
}
