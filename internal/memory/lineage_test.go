package memory

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestDecisionLineage(t *testing.T) {
	ctx := t.Context()
	db := open(t, filepath.Join(t.TempDir(), "m"), "p", true)
	update := func(day int, v, intent string) Receipt {
		c := sample(v)
		c.Intent = intent
		c.Valid = c.Valid.Add(time.Duration(day) * 24 * time.Hour)
		r, err := db.Observe(ctx, c, "USER_EXPLICIT", true)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	a := update(7, "one", "ASSERT")
	id := a.Decisions[0].BeliefID
	b := update(20, "two", "UPDATE")
	update(18, "detached", "UPDATE")
	d := update(25, "three", "UPDATE")
	update(26, "three", "ASSERT")
	for depth := 1; depth <= 2; depth++ {
		chain, err := db.Lineage(ctx, id, d.EvidenceID, depth)
		if err != nil || len(chain) != depth+1 || chain[0].Value != "three" || chain[1].EvidenceID != b.EvidenceID || chain[1].ValidUntil == nil || !chain[1].ValidUntil.Equal(chain[0].Valid) || chain[1].Revision != 2 {
			t.Fatal(chain, err)
		}
		if depth == 2 && chain[2].EvidenceID != a.EvidenceID {
			t.Fatal(chain)
		}
	}
	for _, start := range []string{a.EvidenceID, keep(t, db, "unrelated", "topic").EvidenceID} {
		if _, err := db.Lineage(ctx, id, start, 2); !errors.Is(err, ErrConflict) {
			t.Fatal(err)
		}
	}
	if _, err := db.Lineage(ctx, id, d.EvidenceID, 3); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	update(27, "removed", "RETRACT")
	if _, err := db.Lineage(ctx, id, d.EvidenceID, 1); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	revived := update(28, "new value", "UPDATE")
	if chain, err := db.Lineage(ctx, id, revived.EvidenceID, 2); err != nil || len(chain) != 1 {
		t.Fatal(err, chain)
	}
	if _, err := db.SetDeleted(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Lineage(ctx, id, revived.EvidenceID, 1); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}
func TestExperimentIsolation(t *testing.T) {
	ctx := t.Context()
	err := Experiment(ctx, Controls{DisableAuthority: true, DisableGate: true}, func(s *Store) error {
		a := sample("current")
		a.Confidence = .1
		r, err := s.Observe(ctx, a, "USER_EXPLICIT", true)
		if err != nil || r.Decisions[0].Decision != "WRITE" || r.Decisions[0].Gate != nil {
			t.Fatal(err, r)
		}
		a.Value = "alternative"
		rr, err := s.Observe(ctx, a, "DOCUMENT", true)
		if err != nil || rr.Decisions[0].Route != "supersede" {
			t.Fatal(err, rr)
		}
		a.Value = "api_key=demo"
		if _, err = s.Observe(ctx, a, "DOCUMENT", true); !errors.Is(err, ErrSecret) {
			t.Fatal(err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestBackdatedCorrectionHasNoNegativeValidityInterval(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	old := sample("PostgreSQL")
	first, err := s.Observe(ctx, old, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	id := first.Decisions[0].BeliefID
	update := sample("SQLite")
	update.Intent = "CORRECT"
	update.Valid = old.Valid.Add(-time.Hour)
	next, err := s.Observe(ctx, update, "USER_CORRECTION", true)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := s.Timeline(ctx, id, Filter{Limit: 2})
	if err != nil || len(rows) != 2 {
		t.Fatal(err, rows)
	}
	chain, err := s.Lineage(ctx, id, next.EvidenceID, 1)
	if err != nil || len(chain) != 2 {
		t.Fatal(err, chain)
	}
	for view, until := range map[string]*time.Time{"timeline": rows[1].ValidUntil, "lineage": chain[1].ValidUntil} {
		if until == nil || !until.Equal(old.Valid) {
			t.Errorf("%s: corrected-out interval [%v,%v)", view, old.Valid, until)
		}
	}
	if !rows[0].Valid.Equal(update.Valid) || !chain[0].Valid.Equal(update.Valid) || !rows[1].RecordedUntil.Equal(rows[0].Recorded) {
		t.Fatal("correction or recording times were rewritten")
	}
	view, err := s.Replay(ctx, id, Window{ValidAt: old.Valid, KnownAt: rows[1].Recorded})
	if err != nil || view.Selected == nil || view.Selected.EvidenceID != first.EvidenceID {
		t.Fatal(err, view)
	}
	view, err = s.Replay(ctx, id, Window{ValidAt: old.Valid})
	if err != nil || view.Selected == nil || view.Selected.EvidenceID != next.EvidenceID {
		t.Fatal(err, view)
	}
}
