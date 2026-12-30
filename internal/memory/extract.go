package memory

import (
	"context"

	"github.com/sunerien/mnemic/internal/memory/admission"
	"github.com/sunerien/mnemic/internal/provider"
)

// Extract is intentionally limited to a single, explicitly approved passage.
// A model can neither choose the source nor issue corrections or retractions.
func (s *Store) Extract(ctx context.Context, p *provider.Client, text string, confirm bool) (Receipt, error) {
	if !confirm {
		return Receipt{}, s.Deny(ctx, "extract")
	}
	if p == nil || !validText(text, 8192) {
		return Receipt{}, ErrInvalid
	}
	if secret.MatchString(text) {
		return Receipt{}, ErrSecret
	}
	f, err := p.Extract(ctx, text)
	if err != nil {
		return Receipt{}, err
	}
	if f.Key == "" {
		return Receipt{ProjectID: s.ID, Decisions: []Decision{{Decision: "SKIP"}}}, nil
	}
	return s.Observe(ctx, Candidate{Key: f.Key, Intent: "ASSERT", Input: admission.Input{Kind: f.Kind, Value: f.Value, Anchored: true, Confidence: *f.Confidence, Importance: *f.Importance}}, "AGENT_INFERENCE", true)
}
