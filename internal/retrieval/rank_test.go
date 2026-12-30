package retrieval

import (
	"math"
	"strings"
	"testing"
)

func TestFusion(t *testing.T) {
	items := []Signal{{"b", "keyword", .8}, {"a", "keyword", .9}, {"b", "keyword", .7}, {"b", "vector", .4}, {"x", "vector", math.NaN()}}
	r, err := Fuse(items, nil)
	if err != nil || len(r) != 2 || r[0].ID != "b" || math.Abs(r[0].Score-(1.0/62+1.0/61)) > 1e-12 || len(r[0].Components) != 2 {
		t.Fatal(r, err)
	}
	r, err = Fuse(items, map[string]float64{"keyword": 1})
	if err != nil || r[0].ID != "a" || r[1].Score != .8 {
		t.Fatal(r, err)
	}
	for _, w := range []map[string]float64{{"other": 1}, {"keyword": -1, "vector": 2}, {"entity": .1}, {"time": math.NaN()}} {
		if _, err = Fuse(items, w); err == nil {
			t.Error(w)
		}
	}
}

func TestProjection(t *testing.T) {
	if Decay("progress", .8, 7) != .4 || Decay("fact", .7, 100) != .7 || Decay("decision", 1, 90) != .5 || Adjust(-.5, .2, .5) != -.7 {
		t.Error("salience")
	}
}

func TestBudget(t *testing.T) {
	a := []string{"a", "123456789", "b"}
	count := func(s string) (int, error) { return len([]rune(s)), nil }
	n, text, tokens, err := Pack(a, 10, count)
	if err != nil || n != 1 || text != "[1] a" || tokens != 5 {
		t.Fatal(n, text, tokens, err)
	}
	if _, _, _, err = Pack(a, 1, count); err == nil {
		t.Fatal("marker exceeded limit")
	}
	if _, _, _, err = Pack([]string{strings.Repeat("字", 6000)}, 1, count); err == nil {
		t.Fatal("byte limit")
	}
}

func TestHalfLifePolicy(t *testing.T) {
	p := HalfLives{Decision: 28, Preference: 14, Progress: 7}
	if !p.Valid() || p.Project("decision", .6, 28) != .3 || p.Project("preference", .8, 14) != .4 || p.Project("experience", .8, 28) != .4 || p.Project("fact", .5, 1000) != .5 || p.Project("progress", .8, -10) != .8 {
		t.Fatal(p)
	}
	for _, invalid := range []HalfLives{{1, 2, 3}, {100, 10, 0}, {20, 10, 10}, {29, 29, 1}} {
		if invalid.Valid() {
			t.Fatal(invalid)
		}
	}
}
