package memory

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTemporalCandidateEligibility(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	ctx := t.Context()
	at := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	put := func(key string, valid time.Time) string {
		c := sample("shared-value")
		c.Entities = []string{"sameentity"}
		c.Key = key
		c.Valid = valid
		r, err := s.Observe(ctx, c, "PROJECT_FILE", true)
		if err != nil {
			t.Fatal(err)
		}
		return r.Decisions[0].BeliefID
	}
	id := put("first", at)
	put("second", at.Add(time.Nanosecond))
	for route, q := range map[string]string{"keyword": "shared", "entity": "sameentity"} {
		opt := SearchOptions{Hybrid: true, EligibleAt: at.In(time.FixedZone("fixed", 7200)), Weights: map[string]float64{route: 1}}
		r, err := s.Search(ctx, q, opt)
		if err != nil || len(r.Memories) != 1 || r.Memories[0].ID != id {
			t.Fatal(route, r, err)
		}
		opt.EligibleAt = at.Add(-time.Nanosecond)
		r, err = s.Search(ctx, q, opt)
		if err != nil || !r.Abstained {
			t.Fatal(r, err)
		}
		opt.CurrentTime = true
		if _, err = s.Search(ctx, q, opt); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
}
func TestTracePrivacyAndRollback(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "p", true)
	ctx := t.Context()
	saved := keep(t, s, "privateValue", "privateKey")
	q := "privateKey privateRequest"
	opt := SearchOptions{Hybrid: true, Trace: true}
	if _, err := s.Search(ctx, q, opt); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	opt.Trace = false
	if _, err := s.Search(ctx, q, opt); err != nil {
		t.Fatal(err)
	}
	if v, err := s.Traces(ctx, Filter{Limit: 5}); err != nil || len(v) != 0 {
		t.Fatal(v, err)
	}
	opt.Trace = true
	opt.Confirm = true
	opt.Replay = true
	res, err := s.Search(ctx, q, opt)
	if err != nil || res.Abstained || !ValidID(res.TraceID) {
		t.Fatal(res, err)
	}
	if v, err := s.Search(ctx, "nonmatching", opt); err != nil || !v.Abstained || !ValidID(v.TraceID) {
		t.Fatal(err, v)
	}
	rows, err := s.Traces(ctx, Filter{Limit: 5})
	if err != nil || len(rows) != 2 || !rows[0].Abstained || rows[1].ID != res.TraceID || rows[1].Hits[0].EvidenceID != saved.EvidenceID || !rows[1].Settings.Replay || rows[1].Hits[0].Anchor != saved.EvidenceID {
		t.Fatal(rows, err)
	}
	data, _ := json.Marshal(rows)
	if strings.Contains(string(data), "private") {
		t.Fatal("private data in trace")
	}
	if _, err = s.db.Exec("CREATE TRIGGER deny_trace BEFORE INSERT ON recall_trace BEGIN SELECT RAISE(ABORT,'test'); END"); err != nil {
		t.Fatal(err)
	}
	opt.Replay = false
	opt.Reinforce = true
	if r, err := s.Search(ctx, q, opt); err == nil || len(r.Memories) != 0 {
		t.Fatal(r, err)
	}
	var count int
	if err := s.db.QueryRow("SELECT count(*) FROM reinforcement").Scan(&count); err != nil || count != 0 {
		t.Fatal(err, count)
	}
}
