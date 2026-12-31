package workspace

import (
	"context"
	"encoding/json"
	"strconv"

	"github.com/sunerien/mnemic/internal/memory"
)

// Keep project ranking, evidence, abstention and traces independent. Personal
// fallback IDs have no meaning in project tools and never enter the project DB.
type ScopedRecall struct {
	memory.SearchResult
	Preferences *PreferenceView `json:"preferences,omitempty"`
}

type PreferenceView struct {
	State   string                    `json:"state"`
	Items   []memory.PreferenceChoice `json:"items"`
	Context string                    `json:"context,omitempty"`
	Tokens  *int                      `json:"token_count,omitempty"`
}

func (a Access) HasPreferences() bool {
	return a.root != "" && a.store != nil && a.grants.Personal.valid()
}

// Preferences is an explicit operator inspection. MCP can only request matches.
func (a Access) Preferences(ctx context.Context) (PreferenceView, error) {
	return a.preferences(ctx, "")
}

func (a Access) preferences(ctx context.Context, query string) (PreferenceView, error) {
	view := PreferenceView{State: "disabled", Items: []memory.PreferenceChoice{}}
	if !a.HasPreferences() {
		return view, nil
	}
	var items []memory.PreferenceChoice
	err := a.withSettings(false, func(live permissions) (permissions, error) {
		if live.Personal != a.grants.Personal {
			return live, memory.ErrConflict
		}
		return live, withPersonal(ctx, a.home, false, false, live.Personal, func(p *memory.PersonalDB, _ string) error {
			prefs, err := p.List(ctx)
			if err != nil {
				return err
			}
			items, err = a.store.PreferenceChoices(ctx, prefs, query)
			return err
		})
	})
	if err != nil {
		view.State = "unavailable"
		return view, ctx.Err()
	}
	view.State = "enabled"
	view.Items = items
	return view, nil
}

// Search completes project work before taking the local permission lock. A
// missing, replaced, revoked or unreadable personal store has no effect on it.
func (a Access) Search(ctx context.Context, db *memory.Store, query string, opt memory.SearchOptions) (ScopedRecall, error) {
	r, err := db.Search(ctx, query, opt)
	if err != nil {
		return ScopedRecall{}, err
	}
	result := ScopedRecall{SearchResult: r}
	if query == "" || !a.ForStore(db).HasPreferences() || opt.Replay || opt.Models != nil || !opt.EligibleAt.IsZero() {
		return result, nil
	}
	view, err := a.preferences(ctx, query)
	if err != nil {
		return ScopedRecall{}, err
	}
	if view.State == "enabled" {
		// An active project choice still suppresses its personal fallback when
		// filtered out. Only cite evidence actually returned by this search.
		for i, p := range view.Items {
			matched := false
			for _, record := range r.Memories {
				if record.Key != p.Key {
					continue
				}
				if p.Origin != "project" || p.ID != record.ID || p.EvidenceID != record.EvidenceID {
					// The project changed between the two snapshots. Never combine them.
					return result, nil
				}
				matched = true
			}
			if p.Origin == "project" && !matched {
				view.Items[i].ID = ""
				view.Items[i].EvidenceID = ""
			}
		}
		if opt.Budget == nil {
			view.Items = view.Items[:min(len(view.Items), 5)]
		} else if r.Tokens != nil {
			view.fit(*opt.Budget-*r.Tokens, 65536-len(r.Context))
		} else {
			return result, nil
		}
	}
	result.Preferences = &view
	return result, nil
}

// Keep the project block unchanged and charge whole, escaped lines to the
// remaining offline estimate. Metadata for project overrides contains no value.
func (v *PreferenceView) fit(tokens, bytes int) {
	used := 0
	v.Tokens = &used
	all := v.Items
	v.Items = []memory.PreferenceChoice{}
	for _, item := range all {
		if len(v.Items) == 5 {
			break
		}
		if item.Origin == "personal" {
			data, _ := json.Marshal(item.Key + " = " + item.Value)
			line := "[P" + strconv.Itoa(len(v.Items)+1) + "] " + string(data)
			if v.Context != "" {
				line = "\n" + line
			}
			size := len(v.Context) + len(line)
			if size > bytes || (size+2)/3 > tokens {
				continue
			}
			v.Context += line
			used = (size + 2) / 3
		}
		v.Items = append(v.Items, item)
	}
}
