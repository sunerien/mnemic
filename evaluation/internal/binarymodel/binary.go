// Package binarymodel serves a reproducible, untrained evaluation fixture.
package binarymodel

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"

	"github.com/sunerien/mnemic/internal/provider"
)

// Serve the deterministic feature model over the production loopback protocol.
// Score uses query coverage. Vector retrieval uses cosine over the same features.
type Server struct {
	server          *httptest.Server
	Vectors, Ranked *provider.Client
	scoreCalls      atomic.Int64
}

func New() (*Server, error) {
	f := &Server{}
	f.server = httptest.NewServer(f)
	var err error
	f.Vectors, err = provider.Parse(fmt.Sprintf(`{"base":%q,"embed":"binary-v1","min_cosine":0.001}`, f.server.URL))
	if err == nil {
		f.Ranked, err = provider.Parse(fmt.Sprintf(`{"base":%q,"embed":"binary-v1","min_cosine":0.001,"rerank":"coverage-v1"}`, f.server.URL))
	}
	if err != nil {
		f.server.Close()
		return nil, err
	}
	return f, nil
}

func (f *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Input     []string `json:"input"`
		Query     string   `json:"text_1"`
		Documents []string `json:"text_2"`
	}
	if r.Method != "POST" || json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&request) != nil {
		w.WriteHeader(400)
		return
	}
	var data []map[string]any
	switch r.URL.Path {
	case "/v1/embeddings":
		for i, text := range request.Input {
			data = append(data, map[string]any{"index": i, "embedding": Embed(text)})
		}
	case "/score":
		f.scoreCalls.Add(1)
		q := Embed(request.Query)
		for i, text := range request.Documents {
			both, n, _ := Overlap(q, Embed(text))
			data = append(data, map[string]any{"index": i, "score": both / max(n, 1)})
		}
	default:
		w.WriteHeader(404)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
}

func Overlap(a, b []float64) (both, n, m float64) {
	for i, x := range a {
		both += x * b[i]
		n += x
		m += b[i]
	}
	return
}

func (f *Server) Close()            { f.server.Close() }
func (f *Server) ScoreCalls() int64 { return f.scoreCalls.Load() }

var tokens = regexp.MustCompile(`[a-z0-9]+`)

func Embed(text string) []float64 {
	out := make([]float64, 1024)
	words := tokens.FindAllString(strings.ToLower(text), -1)
	if len(words) == 0 {
		out[0] = 1
	}
	for _, word := range words {
		var h uint32
		for _, c := range word {
			h = 31*h + uint32(c)
		}
		out[h%1024] = 1
	}
	return out
}
