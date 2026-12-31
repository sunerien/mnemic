package tools

import (
	"context"
	"time"

	"github.com/sunerien/mnemic/internal/memory"
)

func historyOperations(id, limit, offset object) []operation {
	at := object{"type": "string", "format": "date-time", "maxLength": 40}
	return []operation{
		{"get_profile", "Read the current project profile, or one explicitly requested historical revision. Missing references stay unavailable.", nil, map[string]object{"revision": {"type": "integer", "minimum": 1, "maximum": 9007199254740991}}},
		{"memory_links", "Follow explicit dependencies, causes and replacements in both directions. Active records only. known_at selects earlier publications. Returns IDs, not bodies.", []string{"id"}, map[string]object{"id": id, "known_at": at, "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 20}, "depth": {"type": "integer", "minimum": 1, "maximum": 3, "default": 1}}},
		{"memory_lineage", "Read the current decision and one or two predecessors. Supply the current evidence_id returned by recall without replay, or get_memory.", []string{"id", "evidence_id", "depth"}, map[string]object{"id": id, "evidence_id": id, "depth": {"type": "integer", "minimum": 1, "maximum": 2}}},
		{"memory_timeline", "Inspect decisions for an active memory. Challenges and ignored evidence are historical data, not accepted facts.", []string{"id"}, map[string]object{"id": id, "limit": limit, "offset": offset}},
		{"replay_memory", "Replay one active memory. valid_at filters when a fact applied, known_at filters when it was recorded. Use RFC3339 timestamps.", []string{"id"}, map[string]object{"id": id, "valid_at": at, "known_at": at}},
		{"recall_at", "Rank current anchors and replay their evidence. Supply valid_at or known_at in RFC3339. Check abstained before using results.", []string{"query"}, map[string]object{"query": {"type": "string", "minLength": 1, "maxLength": 1000}, "valid_at": at, "known_at": at}},
	}
}

func memoryLinks(ctx context.Context, db *memory.Store, args object, limit int) (any, error) {
	depth := 1
	if n, ok := args["depth"].(int); ok {
		depth = n
	}
	var at time.Time
	if raw, ok := args["known_at"].(string); ok {
		v, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil || v.IsZero() || len(raw) > 40 {
			return nil, memory.ErrInvalid
		}
		at = v
	}
	return db.Links(ctx, args["id"].(string), depth, limit, at)
}

func replay(ctx context.Context, db *memory.Store, args object, o memory.SearchOptions) (any, error) {
	var w memory.Window
	for key, dst := range map[string]*time.Time{"valid_at": &w.ValidAt, "known_at": &w.KnownAt} {
		if raw, ok := args[key].(string); ok {
			v, err := time.Parse(time.RFC3339Nano, raw)
			if err != nil || v.IsZero() || len(raw) > 40 || v.UTC().Year() < 1 || v.UTC().Year() > 9999 {
				return nil, memory.ErrInvalid
			}
			*dst = v
		}
	}
	if id, ok := args["id"].(string); ok {
		return db.ReplayActive(ctx, id, w)
	}
	if w == (memory.Window{}) {
		return nil, memory.ErrInvalid
	}
	o.Hybrid, o.Replay, o.Window = true, true, w
	return db.Search(ctx, args["query"].(string), o)
}
