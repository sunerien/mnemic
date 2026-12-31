package memory

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func linkInput(a, b Receipt, kind string) Relation {
	return Relation{SourceID: a.Decisions[0].BeliefID, SourceEvidence: a.EvidenceID, TargetID: b.Decisions[0].BeliefID, TargetEvidence: b.EvidenceID, Kind: kind}
}

func mustLink(t *testing.T, s *Store, input Relation) Link {
	t.Helper()
	link, err := s.Link(t.Context(), input, true)
	if err != nil || !ValidID(link.ID) || link.Relation != input || link.Origin != "USER_EXPLICIT" || link.CreatedAt.IsZero() {
		t.Fatal(link, err)
	}
	return link
}

func TestLinksPreserveProvenanceAndVisibility(t *testing.T) {
	ctx := t.Context()
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "chain", true)
	prior := keep(t, s, "first choice", "engine")
	cause := keep(t, s, "external network unavailable", "reason")
	constraint := keep(t, s, "no outbound traffic", "policy")
	replacement := keep(t, s, "replacement design", "revision")
	dependency := mustLink(t, s, linkInput(prior, constraint, "depends_on"))
	why := mustLink(t, s, linkInput(cause, constraint, "causes"))
	newer := mustLink(t, s, linkInput(replacement, prior, "supersedes"))
	id := dependency.SourceID
	graph := func(depth int, at time.Time) LinkGraph {
		t.Helper()
		g, err := s.Links(ctx, id, depth, 20, at)
		if err != nil || g.Truncated {
			t.Fatal(g, err)
		}
		raw, _ := json.Marshal(g)
		for _, secret := range []string{"first choice", "no outbound", "replacement design", "external network", "without network"} {
			if strings.Contains(string(raw), secret) {
				t.Fatal("content duplicated")
			}
		}
		return g
	}
	if len(graph(1, time.Time{}).Links) != 2 || len(graph(2, time.Time{}).Links) != 3 {
		t.Fatal("one and two-hop explanations differ")
	}
	if g, err := s.Links(ctx, id, 3, 1, time.Time{}); err != nil || !g.Truncated || len(g.Links) != 1 || g.Links[0].Depth != 1 {
		t.Fatal(g, err)
	}
	if len(graph(2, dependency.CreatedAt.Add(-1)).Links) != 0 || len(graph(2, dependency.CreatedAt).Links) != 1 {
		t.Fatal("wrong start boundary")
	}
	pending := keep(t, s, "without network by default", "policy")
	if err := s.Review(ctx, pending.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open(t, home, "chain", false)
	for _, when := range []time.Time{newer.CreatedAt, {}} {
		seen := map[string]bool{}
		for _, r := range graph(3, when).Links {
			if seen[r.ID] {
				t.Fatal("duplicate path")
			}
			seen[r.ID] = true
			if r.ID == why.ID && r.Depth != 2 {
				t.Fatal("wrong depth", r)
			}
			if r.ID == dependency.ID && (r.TargetEvidence != constraint.EvidenceID || when.IsZero() && r.ResolvedTarget != pending.EvidenceID || !when.IsZero() && r.ResolvedTarget != constraint.EvidenceID) {
				t.Fatal("wrong anchor", r)
			}
		}
		if len(seen) != 3 {
			t.Fatal(seen)
		}
	}
	if _, err := s.SetDeleted(ctx, dependency.TargetID, true, true); err != nil {
		t.Fatal(err)
	}
	during := time.Now().UTC()
	for _, when := range []time.Time{newer.CreatedAt, {}} {
		if got := graph(3, when); len(got.Links) != 1 || got.Links[0].ID != newer.ID {
			t.Fatal("hidden intermediate", got)
		}
	}
	if _, err := s.Unlink(ctx, dependency.ID, true); !errors.Is(err, ErrNotFound) {
		t.Fatal("inactive target", err)
	}
	if _, err := s.SetDeleted(ctx, dependency.TargetID, false, true); err != nil {
		t.Fatal(err)
	}
	if len(graph(2, time.Time{}).Links) != 3 || len(graph(2, during).Links) != 1 {
		t.Fatal("restore rewrote history")
	}
	if _, err := s.Unlink(ctx, why.ID, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	end, err := s.Unlink(ctx, why.ID, true)
	if err != nil || len(graph(2, end).Links) != 2 || len(graph(2, end.Add(-1)).Links) != 3 {
		t.Fatal("end boundary", err)
	}
	if _, err := s.SetDeleted(ctx, dependency.TargetID, true, true); err != nil {
		t.Fatal(err)
	}
	if err = s.Purge(ctx, dependency.TargetID, true); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = s.db.QueryRow("SELECT count(*) FROM decision_links").Scan(&n); err != nil || n != 1 || len(graph(2, newer.CreatedAt).Links) != 1 {
		t.Fatal(n, err)
	}
	if a, err := s.Audit(ctx, Filter{Limit: 100}); err != nil || len(a) == 0 {
		t.Fatal(err)
	}
}

func TestLinksRejectInvalidOrUnverifiedEdges(t *testing.T) {
	ctx := t.Context()
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "a", true)
	foreign := open(t, home, "b", true)
	a := keep(t, s, "one", "first")
	b := keep(t, s, "two", "second")
	c := keep(t, s, "three", "third")
	d := keep(t, foreign, "other project", "first")
	ab := linkInput(a, b, "depends_on")
	guessed := ab
	guessed.TargetID = uuid.NewString()
	wrong := ab
	wrong.SourceEvidence = b.EvidenceID
	if _, err := s.Link(ctx, ab, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	for _, invalid := range []Relation{linkInput(a, a, "causes"), linkInput(a, b, "other"), linkInput(a, d, "depends_on"), linkInput(d, a, "supersedes"), guessed, wrong} {
		if _, err := s.Link(ctx, invalid, true); err == nil {
			t.Fatal(invalid)
		}
	}
	if _, err := s.db.Exec("CREATE TRIGGER deny_links BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'rollback'); END;"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Link(ctx, ab, true); err == nil {
		t.Fatal("missing audit")
	}
	if _, err := s.db.Exec("DROP TRIGGER deny_links"); err != nil {
		t.Fatal(err)
	}
	edge := mustLink(t, s, ab)
	mustLink(t, s, linkInput(b, c, "supersedes"))
	for _, cycle := range []Relation{ab, linkInput(b, a, "depends_on"), linkInput(c, a, "supersedes"), linkInput(a, c, "causes")} {
		if _, err := s.Link(ctx, cycle, true); !errors.Is(err, ErrConflict) {
			t.Fatal(cycle, err)
		}
	}
	if _, err := s.SetDeleted(ctx, ab.TargetID, true, true); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Link(ctx, linkInput(c, a, "depends_on"), true); !errors.Is(err, ErrConflict) {
		t.Fatal("dormant cycle", err)
	}
	if _, err := s.SetDeleted(ctx, ab.TargetID, false, true); err != nil {
		t.Fatal(err)
	}
	if _, err := foreign.Unlink(ctx, edge.ID, true); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := foreign.Links(ctx, ab.SourceID, 1, 10, time.Time{}); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("PRAGMA foreign_keys=OFF"); err != nil {
		t.Fatal(err)
	}
	for _, keys := range [][]any{
		{ab.TargetID, ab.SourceEvidence, s.ID},
		{uuid.NewString(), ab.TargetEvidence, s.ID},
		{ab.TargetID, ab.TargetEvidence, foreign.ID},
	} {
		if _, err := s.db.Exec("UPDATE decision_links SET target_id=?,target_evidence_id=?,project_id=? WHERE id=?", keys[0], keys[1], keys[2], edge.ID); err != nil {
			t.Fatal(err)
		}
		if g, err := s.Links(ctx, ab.SourceID, 2, 5, time.Time{}); err != nil || len(g.Links) != 0 {
			t.Fatal("unverified link", g, err)
		}
	}
}

func TestLinksConcurrentCycle(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "db")
	s := open(t, dir, "concurrent", true)
	other := open(t, dir, "concurrent", false)
	a := keep(t, s, "first", "one")
	b := keep(t, s, "second", "two")
	start := make(chan struct{})
	errs := make(chan error, 2)
	for db, r := range map[*Store]Relation{s: linkInput(a, b, "causes"), other: linkInput(b, a, "causes")} {
		go func() { <-start; _, err := db.Link(t.Context(), r, true); errs <- err }()
	}
	close(start)
	x, y := <-errs, <-errs
	if !(x == nil && errors.Is(y, ErrConflict) || y == nil && errors.Is(x, ErrConflict)) {
		t.Fatal(x, y)
	}
}

func TestLinkedRecallRespectsAnchorTimeAndRetraction(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "known", true)
	ctx := t.Context()
	a := keep(t, s, "local setup", "anchored")
	sampleAt := sample("limit on external access")
	sampleAt.Key = "offline"
	sampleAt.Valid = time.Now().UTC().Add(48 * time.Hour)
	b, err := s.Observe(ctx, sampleAt, "USER_EXPLICIT", true)
	if err != nil {
		t.Fatal(err)
	}
	link := mustLink(t, s, linkInput(a, b, "depends_on"))
	recall := func(o SearchOptions, want int) {
		t.Helper()
		o.Hybrid, o.Links = true, true
		res, err := s.Search(ctx, "anchored", o)
		if err != nil || res.Related == nil || len(res.Related.Links) != want {
			t.Fatalf("links %v, want %d, err %v", res.Related, want, err)
		}
	}
	recall(SearchOptions{}, 1)
	recall(SearchOptions{CurrentTime: true}, 0)
	recall(SearchOptions{EligibleAt: sampleAt.Valid.Add(-1)}, 0)
	recall(SearchOptions{EligibleAt: sampleAt.Valid}, 1)
	sampleAt.Intent = "RETRACT"
	sampleAt.Valid = sampleAt.Valid.Add(24 * time.Hour)
	if _, err = s.Observe(ctx, sampleAt, "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	recall(SearchOptions{}, 0)
	if g, err := s.Links(ctx, link.SourceID, 1, 10, link.CreatedAt); err != nil || len(g.Links) != 0 {
		t.Fatal("retraction visible", err)
	}
}
