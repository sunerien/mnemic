package evaluation_test

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/memory/admission"
)

// Controlled long-gap regression. Exact keys deliberately isolate policy
// correctness from open-domain answer quality.
func TestDurableDecisions(t *testing.T) {
	ctx := t.Context()
	home := filepath.Join(t.TempDir(), "private")
	db, err := memory.Open(home, "atlas", true)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)
	const n = 50
	key := func(i int) string { return fmt.Sprintf("module%03d", i) }
	write := func(i, day int, value, source string) {
		t.Helper()
		c := memory.Candidate{Key: key(i), Intent: "UPDATE", Valid: start.AddDate(0, 0, day), Input: admission.Input{Kind: "decision", Value: value, Confidence: .95, Importance: .8, Anchored: true}}
		if _, err := db.Observe(ctx, c, source, true); err != nil {
			t.Fatal(err)
		}
	}
	for i := range n {
		write(i, 0, "UTC", "PROJECT_FILE")
	}
	for i := range n {
		write(i, 60, "Europe/London", "USER_EXPLICIT")
		write(i, 20, "Europe/Berlin", "USER_EXPLICIT")
		write(i, 90, "Asia/Tokyo", "DOCUMENT")
	}
	for i := range 100 {
		if _, err := db.Retain(ctx, fmt.Sprintf("unrelated event %d", i), "", true); err != nil {
			t.Fatal(err)
		}
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = memory.Open(home, "atlas", false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, tt := range []struct {
		name string
		w    memory.Window
		want string
	}{
		{"full", memory.Window{}, "Europe/London"},
		{"without_authority", memory.Window{WithoutAuthority: true}, "Asia/Tokyo"},
		{"before_move", memory.Window{ValidAt: start.AddDate(0, 0, 10)}, "UTC"},
		{"late_evidence", memory.Window{ValidAt: start.AddDate(0, 0, 30)}, "Europe/Berlin"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			hits := 0
			for i := range n {
				r, err := db.Search(ctx, key(i), memory.SearchOptions{Hybrid: true, Replay: true, Window: tt.w})
				if err != nil || len(r.Memories) != 1 || r.Memories[0].CurrentValue != tt.want {
					t.Fatal(i, r, err)
				}
				if r.Memories[0].CurrentValue == "Europe/London" {
					hits++
				}
			}
			t.Logf("expected policy outcomes %d/%d, matches to current decision %d/%d", n, n, hits, n)
		})
	}
}
