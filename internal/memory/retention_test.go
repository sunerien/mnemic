package memory

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/sunerien/mnemic/internal/retrieval"
)

func TestRetentionMixedClockAndPin(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "retention", true)
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	ctx := t.Context()
	ids := map[string]string{}
	for _, kind := range []string{"preference", "decision", "progress", "constraint", "fact"} {
		c := sample("common target " + kind)
		c.Key, c.Kind = kind, kind
		r, err := s.Observe(ctx, c, "PROJECT_FILE", true)
		if err != nil || r.Decisions[0].Decision != "WRITE" {
			t.Fatal(kind, r, err)
		}
		ids[kind] = r.Decisions[0].BeliefID
	}
	if _, err := s.db.Exec("UPDATE records SET created_at=?", stamp(now.Add(-7*24*time.Hour))); err != nil {
		t.Fatal(err)
	}
	search := func(when time.Time, min float64, trace bool) SearchResult {
		r, err := s.search(ctx, "common", SearchOptions{Hybrid: true, Decay: true, MinSalience: min, Trace: trace, Confirm: trace}, nil, when)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	raw, err := s.Search(ctx, "common", SearchOptions{Hybrid: true})
	if err != nil {
		t.Fatal(err)
	}
	first := search(now, .4, true)
	if len(first.Ranking) != 5 {
		t.Fatal("exact floor should pass")
	}
	for i, v := range first.Ranking {
		kind := first.Memories[i].Key
		days := map[string]int{"preference": 30, "decision": 90, "progress": 7, "constraint": 365}[kind]
		want := .8
		if days > 0 {
			want *= math.Exp2(-7 / float64(days))
		}
		if v.Retention == nil || v.Retention.Kind != kind || v.Retention.HalfLife != days || v.Retention.Age != 7 || math.Abs(*v.Projected-want) > 1e-8 {
			t.Fatal(kind, v.Retention, v.Projected)
		}
	}
	if len(search(now.Add(time.Second), .4, true).Memories) != 4 {
		t.Fatal("floor did not exclude progress")
	}
	steps, err := s.Traces(ctx, Filter{Limit: 10})
	if err != nil || steps[0].Settings.BelowFloor != 1 || steps[0].Settings.ConstraintDays != 365 || steps[1].Hits[0].Retention == nil {
		t.Fatal("missing trace metadata", err)
	}
	b, _ := json.Marshal(steps)
	if strings.Contains(string(b), "common") {
		t.Fatal("trace leaked text")
	}
	id := ids["progress"]
	if err := s.SetProfile(ctx, id, true, true); err != nil {
		t.Fatal(err)
	}
	pin := search(now, 1, false)
	if len(pin.Memories) != 1 || pin.Memories[0].ID != id || !pin.Ranking[0].Retention.Pinned || *pin.Ranking[0].Projected != 1 {
		t.Fatal(pin)
	}
	if _, err := s.SetRetention(ctx, 0, retrieval.Policy{Constraint: 60, Decision: 30, Preference: 10, Progress: 1}, true); err != nil {
		t.Fatal(err)
	}
	predicted := search(now, .4, false)
	if len(predicted.Memories) != 5 {
		t.Fatal(predicted)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open(t, home, "retention", false)
	if got := search(now, .4, false); !reflect.DeepEqual(got, predicted) {
		t.Fatal("changed after restart")
	}
	if got, err := s.Search(ctx, "common", SearchOptions{Hybrid: true}); err != nil || !reflect.DeepEqual(raw, got) {
		t.Fatal("disabled policy affected results")
	}
	if _, err = s.SetDeleted(ctx, id, true, true); err != nil || !search(now, 1, false).Abstained {
		t.Fatal("pin revived deleted evidence", err)
	}
	if _, err = s.SetDeleted(ctx, id, false, true); err != nil {
		t.Fatal(err)
	}
	c := sample("common target progress")
	c.Key, c.Kind, c.Intent = "progress", "progress", "RETRACT"
	c.Valid = c.Valid.Add(24 * time.Hour)
	if _, err = s.Observe(ctx, c, "USER_EXPLICIT", true); err != nil || !search(now, 1, false).Abstained {
		t.Fatal("pin revived retraction", err)
	}
}

func TestRetentionAfterHumanCorrection(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "progress", true)
	c := sample("First requirement")
	c.Kind = "constraint"
	ctx := t.Context()
	if _, err := s.Observe(ctx, c, "USER_EXPLICIT", true); err != nil {
		t.Fatal(err)
	}
	next := keep(t, s, "Revised requirement", c.Key)
	if err := s.Review(ctx, next.EvidenceID, true, true); err != nil {
		t.Fatal(err)
	}
	res, err := s.Search(ctx, c.Key, SearchOptions{Hybrid: true, Decay: true})
	if err != nil || len(res.Ranking) != 1 || res.Ranking[0].Retention.Kind != "constraint" {
		t.Fatal("manual correction lost engineering constraint type", err)
	}
}

func TestRetentionPolicyAtomicityAndValidation(t *testing.T) {
	s := open(t, filepath.Join(t.TempDir(), "db"), "limits", true)
	ctx := t.Context()
	p := retrieval.Policy{Constraint: 200, Decision: 80, Preference: 10, Progress: 2}
	first, err := s.Retention(ctx)
	if err != nil || first.Revision != 0 || first.Effective != first.Defaults {
		t.Fatal(first, err)
	}
	if _, err = s.SetRetention(ctx, 0, p, false); !errors.Is(err, ErrConfirm) {
		t.Fatal(err)
	}
	if _, err = s.SetRetention(ctx, 0, retrieval.Policy{}, true); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err = s.db.Exec("UPDATE retention_policy SET progress_days=0"); err == nil {
		t.Fatal("invalid direct write")
	}
	if _, err = s.db.Exec("CREATE TRIGGER block BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'test'); END;"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.SetRetention(ctx, 0, p, true); err == nil {
		t.Fatal("no audit")
	}
	if v, err := s.Retention(ctx); err != nil || v != first {
		t.Fatal("rollback failed")
	}
	if _, err = s.db.Exec("DROP TRIGGER block"); err != nil {
		t.Fatal(err)
	}
	saved, err := s.SetRetention(ctx, 0, p, true)
	if err != nil || saved.Effective != p || saved.Revision != 1 {
		t.Fatal(saved, err)
	}
	if _, err = s.SetRetention(ctx, 0, first.Defaults, true); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if v, err := s.SetRetention(ctx, 1, first.Defaults, true); err != nil || v.Effective != first.Defaults || v.Revision != 2 {
		t.Fatal(err)
	}
	if _, err = s.SetRetention(ctx, 0, p, true); !errors.Is(err, ErrConflict) {
		t.Fatal("ABA allowed")
	}
	if a, err := s.Audit(ctx, Filter{Limit: 10}); err != nil || len(a) != 2 || a[0].Action != "retention" {
		t.Fatal(a, err)
	}
}

func TestUpgradeV4WorkspaceOnVerifiedWritableOpen(t *testing.T) {
	home := filepath.Join(t.TempDir(), "db")
	s := open(t, home, "old", true)
	r := keep(t, s, "retained", "decision")
	if _, err := s.db.Exec("DROP TABLE decision_links; DROP INDEX link_visibility; DROP TABLE retention_policy; PRAGMA user_version=4"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "project-old.db")
	if broken, err := OpenWorkspaceFile(path, "00000000-0000-4000-8000-000000000001", false); err == nil {
		broken.Close()
		t.Fatal("mismatched identity")
	}
	reader, err := OpenWorkspaceFile(path, s.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if v, err := reader.Retention(t.Context()); err != nil || v.Revision != 0 {
		t.Fatal(err)
	}
	defer reader.Close()
	var ver int
	if err = s.db.QueryRow("PRAGMA user_version").Scan(&ver); err != nil || ver != 4 {
		t.Fatal("unexpected upgrade")
	}
	writer, err := OpenWorkspaceFile(path, s.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if err = writer.db.QueryRow("PRAGMA user_version").Scan(&ver); err != nil || ver != schemaVersion {
		t.Fatal("missing upgrade")
	}
	if _, err = writer.SetRetention(t.Context(), 0, retrieval.Policy{Constraint: 100, Decision: 30, Preference: 12, Progress: 2}, true); err != nil {
		t.Fatal(err)
	}
	if v, err := reader.Retention(t.Context()); err != nil || v.Revision != 1 {
		t.Fatal("existing reader missed upgraded settings", err)
	}
	if m, err := writer.Get(t.Context(), r.Decisions[0].BeliefID); err != nil || m.EvidenceID != r.EvidenceID {
		t.Fatal(err)
	}
}
