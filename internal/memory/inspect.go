package memory

import (
	"context"
	"errors"
	"time"
)

// Inspection projects a live ranking without storing a query or returning
// provider settings, past results, or records from the pending queue.
type Inspection struct {
	Active     int           `json:"active"`
	Deleted    int           `json:"deleted"`
	Pending    int           `json:"pending"`
	Conflicts  int           `json:"conflicts"`
	Bytes      int64         `json:"bytes"`
	Candidates int           `json:"candidates"`
	Reason     string        `json:"reason,omitempty"`
	Result     *SearchResult `json:"result,omitempty"`
	Sample     *RecallSample `json:"sample"`
}

// RecallSample counts requests. Hits is limited to evidence still visible
// in this query. A missing sample means that frequency is unavailable.
type RecallSample struct {
	Requests int            `json:"requests"`
	Matched  int            `json:"matched"`
	First    string         `json:"first"`
	Last     string         `json:"last"`
	Hits     map[string]int `json:"hits"`
}

func (s *Store) Inspect(ctx context.Context, q string) (Inspection, error) {
	return s.inspect(ctx, q, false)
}

func (s *Store) InspectDecay(ctx context.Context, q string) (Inspection, error) {
	return s.inspect(ctx, q, true)
}

func (s *Store) inspect(ctx context.Context, q string, decay bool) (Inspection, error) {
	var v Inspection
	if q != "" {
		res, err := s.search(ctx, q, SearchOptions{Hybrid: true, Decay: decay}, &v.Candidates, time.Now().UTC())
		if err != nil {
			return Inspection{}, err
		}
		v.Result = &res
	}
	// First proposals do not conflict with an existing record.
	var first int
	err := s.db.QueryRowContext(ctx, `SELECT
  count(*) FILTER (WHERE status='active'),
  count(*) FILTER (WHERE status='deleted'),
  (SELECT count(*) FROM proposals),
  (SELECT count(*) FROM pending p JOIN current_memory m ON m.id=p.record_id
   JOIN evidence e ON e.id=p.id AND e.record_id=m.id
   WHERE p.state='pending' AND m.status='active'),
  (SELECT page_count FROM pragma_page_count)*(SELECT page_size FROM pragma_page_size)
  FROM current_memory`).Scan(&v.Active, &v.Deleted, &first, &v.Conflicts, &v.Bytes)
	if err != nil {
		return Inspection{}, err
	}
	v.Pending = first + v.Conflicts
	if v.Result != nil {
		switch {
		case v.Candidates > len(v.Result.Memories):
			v.Reason = "top_five"
		case v.Result.Abstained && v.Active == 0:
			v.Reason = "empty_project"
		case v.Result.Abstained && len(tokens(q, false)) == 0:
			v.Reason = "no_terms"
		case v.Result.Abstained:
			v.Reason = "no_match"
		}
	}
	traces, err := s.Traces(ctx, Filter{Limit: 100})
	if err != nil && !errors.Is(err, ErrUnsafe) {
		return Inspection{}, err
	}
	v.Sample = sampleTraces(traces, v.Result)
	return v, nil
}

func sampleTraces(traces []Trace, current *SearchResult) *RecallSample {
	if len(traces) == 0 {
		return nil
	}
	sample := &RecallSample{Requests: len(traces), First: traces[len(traces)-1].At, Last: traces[0].At, Hits: map[string]int{}}
	visible := map[string]string{}
	if current != nil {
		for _, m := range current.Memories {
			visible[m.ID] = m.EvidenceID
			sample.Hits[m.EvidenceID] = 0
		}
	}
	for _, trace := range traces {
		if _, err := time.Parse(time.RFC3339Nano, trace.At); err != nil || trace.Hits == nil || trace.Candidates < len(trace.Hits) {
			return nil
		}
		if !trace.Abstained {
			sample.Matched++
		}
		seen := map[string]bool{}
		for _, h := range trace.Hits {
			if !ValidID(h.ID) || !ValidID(h.EvidenceID) || seen[h.ID] {
				return nil
			}
			seen[h.ID] = true
			if visible[h.ID] == h.EvidenceID {
				sample.Hits[h.EvidenceID]++
			}
		}
	}
	return sample
}
