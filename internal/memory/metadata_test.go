package memory

import (
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestObservationMetadata(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	ctx := t.Context()
	db := open(t, home, "p", true)
	c := sample(`{"pool":10,"tls":true}`)
	c.Subject = "  POSTGRES "
	c.Key = "  Connection   settings "
	c.Entities = []string{" ＡＴＬＡＳ ", "连结", "atlas"}
	c.JSON = true
	c.EventID = "11111111-1111-4111-8111-111111111111"
	first, err := db.Observe(ctx, c, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	id := first.Decisions[0].BeliefID
	db.Close()
	db = open(t, home, "p", false)
	c.Subject = "PgSQL"
	c.Key = "connection settings"
	c.Entities = []string{"atlas", "连结"}
	again, err := db.Observe(ctx, c, "PROJECT_FILE", true)
	if err != nil || !again.Decisions[0].Duplicate || again.EvidenceID != first.EvidenceID {
		t.Fatal(again, err)
	}
	c.Value = `{"tls":true,"pool":10,"timeout":20}`
	if _, err = db.Observe(ctx, c, "PROJECT_FILE", true); !errors.Is(err, ErrConflict) {
		t.Fatal("reused event", err)
	}
	c.EventID = ""
	ext, err := db.Observe(ctx, c, "PROJECT_FILE", true)
	if err != nil || ext.Decisions[0].Route != "extend" || ext.Decisions[0].BeliefID != id {
		t.Fatal(ext, err)
	}
	m, err := db.Get(ctx, id)
	if err != nil || m.Revision != 2 || m.EvidenceCount != 2 || !m.JSON || m.Key != "postgresql / connection settings" {
		t.Fatal(m, err)
	}
	replay, err := db.Replay(ctx, id, Window{})
	if err != nil || replay.Selected == nil || !replay.Selected.JSON || len(replay.Steps) != 2 || replay.Steps[1].Action != "extend" {
		t.Fatal(replay, err)
	}
	entries, err := db.Timeline(ctx, id, Filter{Limit: 5})
	if err != nil || len(entries) != 2 || !entries[0].JSON || len(entries[0].Entities) != 2 || entries[0].Subject != "postgresql" || entries[0].Attribute != "connection settings" {
		t.Fatal(entries, err)
	}
}

func TestEntityLookup(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	ctx := t.Context()
	a := sample("SQLite")
	a.Entities = []string{"ＡＴＬＡＳ", "infra"}
	id, err := s.Observe(ctx, a, "PROJECT_FILE", true)
	if err != nil {
		t.Fatal(err)
	}
	b := sample("Redis")
	b.Key = "cache"
	b.Entities = []string{"Atlas"}
	if _, err = s.Observe(ctx, b, "PROJECT_FILE", true); err != nil {
		t.Fatal(err)
	}
	keep(t, s, "Rust", "rustlang")
	opt := SearchOptions{Hybrid: true, Weights: map[string]float64{"entity": 1}}
	hits, err := s.Search(ctx, "Atlas INFRA", opt)
	if err != nil || len(hits.Ranking) != 2 || hits.Memories[0].ID != id.Decisions[0].BeliefID || hits.Ranking[0].Score != 1 || hits.Ranking[1].Score != .5 {
		t.Fatal(err, hits)
	}
	if r, err := s.Search(ctx, "rustlang", opt); err != nil || len(r.Memories) != 1 {
		t.Fatal("topic fallback", r, err)
	}
	a.Entities = []string{"cloud"}
	a.Value = "MySQL"
	if _, err = s.Observe(ctx, a, "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Search(ctx, "infra", opt); err != nil || !r.Abstained {
		t.Fatal("previous version tag", r, err)
	}
	if _, err = s.SetDeleted(ctx, id.Decisions[0].BeliefID, true, true); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Search(ctx, "cloud", opt); err != nil || !r.Abstained {
		t.Fatal("deleted tag", r, err)
	}
}
func TestConcurrentRedelivery(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	ctx := t.Context()
	a := open(t, home, "demo", true)
	b := open(t, home, "demo", false)
	c := sample("SQLite")
	c.EventID = "11111111-1111-4111-8111-111111111111"
	var wg sync.WaitGroup
	receipts := make(chan Receipt, 8)
	for i := range 8 {
		wg.Go(func() {
			r, err := []*Store{a, b}[i%2].Observe(ctx, c, "USER_EXPLICIT", true)
			if err != nil {
				t.Error(err)
				return
			}
			receipts <- r
		})
	}
	wg.Wait()
	close(receipts)
	first := 0
	for r := range receipts {
		if !r.Decisions[0].Duplicate {
			first++
		}
	}
	if first != 1 {
		t.Fatal(first)
	}
	entries, err := a.Recall(ctx, "stack")
	if err != nil || len(entries.Memories) != 1 || entries.Memories[0].EvidenceCount != 1 {
		t.Fatal(err, entries)
	}
}

func TestTypedInputRejection(t *testing.T) {
	db := open(t, filepath.Join(t.TempDir(), "db"), "demo", true)
	for _, fn := range []func(*Candidate){
		func(c *Candidate) { c.Entities = []string{"password=value"} },
		func(c *Candidate) { c.Entities = make([]string, 33) },
		func(c *Candidate) { c.Entities = []string{"bad\nlabel"} },
		func(c *Candidate) { c.Subject = "api_key=example" },
		func(c *Candidate) { c.EventID = "not-an-id" },
		func(c *Candidate) { c.Subject = "slash / fake" },
		func(c *Candidate) { c.JSON = true; c.Value = `{"api_\u006bey":"example"}` },
		func(c *Candidate) { c.JSON = true; c.Value = `{"key":"sk-\u0061abcdefghijklmnopq"}` },
		func(c *Candidate) { c.JSON = true; c.Value = strings.Repeat("[", 48) + "1" + strings.Repeat("]", 48) },
	} {
		c := sample("abc")
		fn(&c)
		if _, err := db.Observe(t.Context(), c, "PROJECT_FILE", true); err == nil {
			t.Fatal("invalid candidate", c)
		}
	}
	if rows, err := db.List(t.Context(), Filter{Limit: 1}); err != nil || len(rows) > 0 {
		t.Fatal(rows, err)
	}
}

func TestPendingAndTimelineKeepProposalProvenance(t *testing.T) {
	ctx := t.Context()
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	for _, value := range []string{`{"port":80}`, `{"port":81}`} {
		c := sample(value)
		c.Confidence = .5
		c.Subject = "PgSQL"
		c.Key = "settings"
		c.Entities = []string{"AX", "DB"}
		c.JSON = true
		r, err := s.Observe(ctx, c, "PROJECT_FILE", true)
		if err != nil || r.Decisions[0].Decision != "PENDING" {
			t.Fatalf("%+v %v", r, err)
		}
		rows, err := s.Pending(ctx, Filter{Limit: 3})
		if err != nil || len(rows) != 1 {
			t.Fatal(rows, err)
		}
		got := rows[0]
		if !got.JSON || got.Subject != "postgresql" || got.Attribute != "settings" || got.Proposal == nil || got.Proposal.Source != "PROJECT_FILE" || got.Proposal.Score.Confidence != .5 || got.Proposal.Intent != c.Intent || len(got.Entities) != 2 || got.Proposal.Valid.IsZero() {
			t.Fatal(got)
		}
		if err = s.Review(ctx, got.ID, true, true); err != nil {
			t.Fatal(err)
		}
		stored, err := s.List(ctx, Filter{Limit: 10})
		if err != nil || len(stored) != 1 {
			t.Fatal(stored, err)
		}
		facts, err := s.Timeline(ctx, stored[0].ID, Filter{Limit: 1})
		if err != nil || len(facts) != 1 {
			t.Fatal(facts, err)
		}
		f := facts[0]
		if !f.Reviewed || f.Source != "USER_CORRECTION" || f.Proposal == nil || f.Proposal.Source != "PROJECT_FILE" || f.Proposal.Score.Confidence != .5 || f.Proposal.Intent != c.Intent || !f.JSON {
			t.Fatal(f)
		}
	}
}
