package memory

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestHintReferences(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "private"), "atlas", true)
	for i := range 7 {
		keep(t, db, fmt.Sprintf("We choose SQLite for 数据库 %d", i), fmt.Sprintf("storage-%d", i))
	}
	for _, prompt := range []string{"What did we choose for the toolbar?", "这个项目如何配色？", strings.Repeat("a", 1000) + " SQLite"} {
		refs, err := db.HintReferences(t.Context(), prompt)
		if err != nil || len(refs) != 0 {
			t.Errorf("unrelated prompt yielded %d references, err %v", len(refs), err)
		}
	}
	for _, prompt := range []string{"Which database uses SQLite?", "这个项目用什么数据库？"} {
		refs, err := db.HintReferences(t.Context(), prompt)
		if err != nil || len(refs) != 3 {
			t.Fatal(refs, err)
		}
		for _, ref := range refs {
			current, err := db.Get(t.Context(), ref.ID)
			if err != nil || current.EvidenceID != ref.EvidenceID {
				t.Fatal("mismatched current evidence", err)
			}
		}
	}
}
