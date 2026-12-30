package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
)

var corpus = [][2]string{
	{"commute", "Alice rides a bicycle to work."},
	{"storage", "Use SQLite for the embedded database."},
	{"backup", "Nightly snapshots go to a separate disk."},
	{"timezone", "Service timestamps use UTC."},
	{"frontend", "The dashboard uses Vue."},
	{"language", "Build the server with Go."},
	{"meeting", "Team standup starts at noon."},
	{"cache", "Redis holds temporary values."},
	{"shipping", "Publish releases on Fridays."},
	{"owner", "Priya reviews patches."},
	{"ticket", "Car parking requires a permit."},
	{"audit", "Keep access logs for thirty days."},
}

var probes = [][2]string{
	{"bicycle", "commute"}, {"SQLite", "storage"}, {"snapshots", "backup"},
	{"UTC", "timezone"}, {"Vue", "frontend"}, {"Go", "language"},
	{"standup", "meeting"}, {"Redis", "cache"}, {"Fridays", "shipping"},
	{"bike", "commute"}, {"数据备份", "backup"}, {"时区", "timezone"},
	{"web interface", "frontend"}, {"编程语言", "language"}, {"daily sync", "meeting"},
	{"in-memory store", "cache"}, {"发版日期", "shipping"}, {"code reviewer", "owner"},
	{"日志保留", "audit"}, {"automobile permit", "ticket"},
	{"bike commute and parking at work", "commute"}, {"nightly database snapshots", "backup"},
	{"Zeppelin", ""}, {"天气预报", ""}, {"vacation", ""}, {"server salary", ""},
}

// A controlled vocabulary for testing the retrieval pipeline. Neither the
// embedding nor scoring endpoint receives the expected key or a label.
var concepts = [][]string{
	{"bicycle", "bike"}, {"database", "sqlite"}, {"snapshot", "备份"},
	{"utc", "时区"}, {"vue", "web interface"}, {"language", "编程语言"},
	{"standup", "daily sync"}, {"redis", "in-memory store"}, {"releases", "发版"},
	{"reviews", "reviewer"}, {"car ", "automobile", "parking"}, {"logs", "日志"},
	{"work", "commute"}, {"nightly"}, {"weather", "天气"}, {"vacation"}, {"zeppelin"}, {"salary"},
}

func features(text string) []float64 {
	v := make([]float64, len(concepts)+1)
	for i, terms := range concepts {
		for _, term := range terms {
			if strings.Contains(strings.ToLower(text), term) {
				v[i] = 1
				break
			}
		}
	}
	// Keep unknown terms encodable without giving them a strong match.
	v[len(concepts)] = .05
	return v
}

type fixture struct{ inputs atomic.Int64 }

func (f *fixture) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Input []string `json:"input"`
		Query string   `json:"text_1"`
		Docs  []string `json:"text_2"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		w.WriteHeader(400)
		return
	}
	var rows []map[string]any
	switch r.URL.Path {
	case "/v1/embeddings":
		f.inputs.Add(int64(len(req.Input)))
		for i, text := range req.Input {
			rows = append(rows, map[string]any{"index": i, "embedding": features(text)})
		}
	case "/score":
		q := features(req.Query)
		for i, text := range req.Docs {
			// Respect the original position on an exact overlap tie.
			score := -float64(i) * 1e-6
			for j, x := range features(text) {
				score += q[j] * x
			}
			for _, term := range strings.Fields(strings.ToLower(req.Query)) {
				if strings.Contains(strings.ToLower(text), term) {
					score += .1
				}
			}
			rows = append(rows, map[string]any{"index": i, "score": score})
		}
	default:
		w.WriteHeader(404)
		return
	}
	json.NewEncoder(w).Encode(map[string]any{"data": rows})
}
