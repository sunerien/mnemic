package provider

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestOfflineReader(t *testing.T) {
	for _, s := range []string{`{"base":"https://example.invalid","model":"x"}`, `{"base":"http://127.0.0.1:2222","model":"x","token":"test"}`, "{}"} {
		if _, err := ParseReader(s); err == nil {
			t.Fatal(s)
		}
	}
	var invalid bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.URL.Path != "/v1/completions" || json.NewDecoder(r.Body).Decode(&body) != nil || body["model"] != "reader" || body["prompt"] != "data" || body["max_tokens"] != float64(48) || body["temperature"] != float64(0) {
			t.Error("request")
		}
		if invalid {
			fmt.Fprint(w, `{"choices":[{"text":"incomplete"}]}`)
			return
		}
		fmt.Fprint(w, `{"choices":[{"text":"A","finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}`)
	}))
	defer srv.Close()
	r, err := ParseReader(fmt.Sprintf(`{"base":%q,"model":"reader"}`, srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	v, err := r.Generate(t.Context(), "data")
	if err != nil || v.Hypothesis != "A" || v.Input != 3 || v.Output != 1 {
		t.Fatal(err, v)
	}
	invalid = true
	if _, err = r.Generate(t.Context(), "data"); err == nil {
		t.Fatal("invalid response accepted")
	}
}
