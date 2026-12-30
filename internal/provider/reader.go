package provider

import (
	"context"
	"encoding/json"
	"strings"
)

// Reader is evaluation-only. The MCP server has no text generation capability.
type Reader struct {
	client *Client
	model  string
}
type Prediction struct {
	Hypothesis string `json:"hypothesis"`
	Input      int    `json:"inputTokens"`
	Output     int    `json:"outputTokens"`
	Finish     string `json:"finish"`
}

func ParseReader(raw string) (*Reader, error) {
	var cfg struct {
		Base  string `json:"base"`
		Model string `json:"model"`
	}
	if len(raw) > 2048 || strict(raw, &cfg) != nil || cfg.Model == "" {
		return nil, ErrModel
	}
	// Apply exactly the same address, model and transport checks as extraction.
	data, _ := json.Marshal(object{"base": cfg.Base, "extract": cfg.Model})
	c, err := Parse(string(data))
	if err != nil {
		return nil, err
	}
	return &Reader{c, cfg.Model}, nil
}
func (r *Reader) Generate(ctx context.Context, prompt string) (Prediction, error) {
	return r.Complete(ctx, prompt, 48)
}

// Complete supports the one-token counting probe and two frozen reader limits.
func (r *Reader) Complete(ctx context.Context, prompt string, limit int) (Prediction, error) {
	var out Prediction
	var res struct {
		Choices []struct {
			Text   string `json:"text"`
			Finish string `json:"finish_reason"`
		}
		Usage struct {
			Input  int `json:"prompt_tokens"`
			Output int `json:"completion_tokens"`
		}
	}
	if prompt == "" || len(prompt) > 64<<10 || r == nil || limit != 1 && limit != 32 && limit != 48 {
		return out, ErrModel
	}
	body := object{"prompt": prompt, "temperature": 0, "seed": 12, "max_tokens": limit, "stop": []string{"<|im_end|>"}}
	if r.client.post(ctx, "/v1/completions", r.model, body, &res) != nil || len(res.Choices) != 1 || res.Usage.Input < 1 || res.Usage.Output < 1 || res.Usage.Output > limit || res.Usage.Input > 1_000_000 {
		return out, ErrModel
	}
	c := res.Choices[0]
	if c.Finish != "stop" && c.Finish != "length" || len(c.Text) > 16384 {
		return out, ErrModel
	}
	return Prediction{Hypothesis: strings.TrimSpace(c.Text), Input: res.Usage.Input, Output: res.Usage.Output, Finish: c.Finish}, nil
}
