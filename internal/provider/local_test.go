package provider

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLocalModels(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method != "POST" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected transport")
		}
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		switch r.URL.Path {
		case "/v1/chat/completions":
			if req["model"] != "assistant" || len(req["messages"].([]any)) != 2 {
				t.Error(req)
			}
			json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": `{"key":"timezone","value":"UTC","kind":"fact","confidence":0.8,"importance":0.6}`}}}})
		case "/v1/embeddings":
			if len(req["input"].([]any)) != 2 {
				t.Error(req)
			}
			w.Write([]byte(`{"data":[{"index":1,"embedding":[0,1]},{"index":0,"embedding":[1,0]}]}`))
		case "/score":
			if req["text_1"] != "question" || len(req["text_2"].([]any)) != 2 {
				t.Error(req)
			}
			w.Write([]byte(`{"data":[{"index":1,"score":0.3},{"index":0,"score":0.8}]}`))
		case "/tokenize":
			w.Write([]byte(`{"tokens":[1,2]}`))
		default:
			t.Error(r.URL.Path)
		}
	}))
	defer srv.Close()
	c, err := Parse(`{"base":"` + srv.URL + `","extract":"assistant","embed":"vector","rerank":"ranker","tokenizer":"chat"}`)
	if err != nil {
		t.Fatal(err)
	}
	fact, err := c.Extract(t.Context(), "Use UTC")
	if err != nil || fact.Value != "UTC" || fact.Key != "timezone" {
		t.Fatal(fact, err)
	}
	texts := []string{"x", "y"}
	vec, err := c.Embed(t.Context(), texts)
	if err != nil || vec[0][0] != 1 || vec[1][1] != 1 {
		t.Fatal(vec, err)
	}
	scores, err := c.Rank(t.Context(), "question", texts)
	if err != nil || scores[0] != .8 || scores[1] != .3 {
		t.Fatal(scores, err)
	}
	count, err := c.Count(t.Context(), "full text")
	if err != nil || count != 2 || calls != 4 {
		t.Fatal(count, err, calls)
	}
}

func TestNoImplicitNetwork(t *testing.T) {
	for _, raw := range []string{`{}`, `{"base":"https://example.org","embed":"x"}`, `{"base":"http://localhost:2200","embed":"x"}`, `{"base":"http://u@127.0.0.1:1","embed":"x"}`, `{"base":"http://127.0.0.1:1","key":"bad"}`} {
		if _, err := Parse(raw); err == nil {
			t.Error(raw)
		}
	}
}

func TestBadResponses(t *testing.T) {
	for _, response := range []string{`{"data":[{"index":0,"embedding":[1]},{"index":0,"embedding":[2]}]}`, `{"data":[{"index":0,"embedding":[1]},{"index":1,"embedding":[1,2]}]}`, `{"data":[{"index":0},{"index":1}]}`, "redirect", "private data"} {
		t.Run(response[:3], func(t *testing.T) {
			calls := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if response == "redirect" {
					http.Redirect(w, r, "/elsewhere", 307)
					return
				}
				w.Write([]byte(response))
			}))
			defer srv.Close()
			c, err := Parse(`{"base":"` + srv.URL + `","embed":"vector"}`)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = c.Embed(t.Context(), []string{"query", "item"}); err == nil || strings.Contains(err.Error(), "private") || calls != 1 {
				t.Fatal(err, calls)
			}
		})
	}
}
