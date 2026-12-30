package legacy

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/sunerien/mnemic/internal/memory/admission"
)

type Projection struct {
	ExportID, ProjectID  string
	Records              []Record
	ExcludedObservations int
}

type Record struct {
	ID, Subject, Attribute, Current, Status string
	Profile                                 bool
	Created                                 time.Time
	Confirmed                               *time.Time
	Confidence, Salience, Importance        *float64
	Count                                   int
	Events                                  []Event
}

type Event struct {
	ObservationID, MessageID, ConversationID, VersionID, Previous string
	Intent, Source, Kind, Value                                   string
	JSON, Branch                                                  bool
	Entities                                                      []string
	Observed, ValidFrom, RecordedFrom                             time.Time
	ValidTo, RecordedTo                                           *time.Time
	Importance, Confidence                                        *float64
}

func (v fields) optionalTime(k string) (*time.Time, bool) {
	if string(v[k]) == "null" || v[k] == nil {
		return nil, true
	}
	t, ok := instant(v.str(k))
	return &t, ok
}
func (v fields) optionalID(k string) (string, bool) {
	if string(v[k]) == "null" {
		return "", true
	}
	id := v.str(k)
	return id, identifier(id)
}
func (v fields) score(k string) (*float64, bool) {
	if v[k] == nil || string(v[k]) == "null" {
		return nil, true
	}
	var n float64
	if json.Unmarshal(v[k], &n) != nil || !(n >= 0 && n <= 1) {
		return nil, false
	}
	return &n, true
}

func (a archive) selectProject(project, export string) (Projection, error) {
	var empty Projection
	if a["projects"][project] == nil {
		return empty, ErrArchive
	}
	out := Projection{ExportID: export, ProjectID: project}
	versions := map[string][]fields{}
	for _, v := range a["belief_versions"] {
		b := v.str("belief_id")
		if a["beliefs"][b] == nil {
			return empty, ErrArchive
		}
		versions[b] = append(versions[b], v)
	}
	used := map[string]bool{}
	for id, b := range a["beliefs"] {
		if b.str("project_id") != project {
			continue
		}
		r, ok := parseRecord(b)
		if !ok {
			return empty, ErrArchive
		}
		for _, v := range versions[id] {
			e, ok := a.version(project, r, v)
			if !ok || used[e.ObservationID] {
				return empty, ErrArchive
			}
			used[e.ObservationID] = true
			r.Events = append(r.Events, e)
		}
		if !r.order() {
			return empty, ErrArchive
		}
		out.Records = append(out.Records, r)
	}
	// Orphan observations include ignored, retracted and retired sources.
	// This archive omits the retirement ledger. Never relink them by topic.
	for id, o := range a["observations"] {
		if o.str("project_id") == project && !used[id] {
			out.ExcludedObservations++
		}
	}
	slices.SortFunc(out.Records, func(a, b Record) int { return strings.Compare(a.ID, b.ID) })
	return out, nil
}

func parseRecord(b fields) (Record, bool) {
	r := Record{ID: b.str("id"), Subject: b.str("subject"), Attribute: b.str("attribute"), Status: b.str("status"), Count: b.number("evidence_count")}
	if r.Subject == "" || r.Attribute == "" || r.Count < 1 || string(b["is_profile"]) == "null" || json.Unmarshal(b["is_profile"], &r.Profile) != nil {
		return r, false
	}
	var ok bool
	if r.Current, ok = b.optionalID("current_version_id"); !ok {
		return r, false
	}
	switch r.Status {
	case "active", "deleted":
		if r.Current == "" {
			return r, false
		}
	case "retracted":
		if r.Current != "" {
			return r, false
		}
	case "expired", "superseded":
	default:
		return r, false
	}
	if r.Created, ok = instant(b.str("created_at")); !ok {
		return r, false
	}
	if r.Confirmed, ok = b.optionalTime("last_confirmed_at"); !ok {
		return r, false
	}
	if r.Confidence, ok = b.score("confidence"); !ok {
		return r, false
	}
	if r.Salience, ok = b.score("salience"); !ok {
		return r, false
	}
	if r.Importance, ok = b.score("importance"); !ok {
		return r, false
	}
	return r, true
}

func (a archive) version(project string, r Record, v fields) (Event, bool) {
	e := Event{ObservationID: v.str("source_observation_id"), VersionID: v.str("id")}
	o := a["observations"][e.ObservationID]
	if o.str("project_id") != project || o.str("subject") != r.Subject || o.str("attribute") != r.Attribute {
		return e, false
	}
	e.MessageID = o.str("evidence_id")
	e.ConversationID = a["messages"][e.MessageID].str("conversation_id")
	if a["conversations"][e.ConversationID].str("project_id") != project {
		return e, false
	}
	e.Source, e.Intent, e.Kind = o.str("source_type"), o.str("assertion_intent"), o.str("type")
	trust, ok := admission.Source(e.Source)
	if !ok || trust.Authority != o.number("authority") {
		return e, false
	}
	if rel, valid := o.score("reliability"); !valid || rel != nil && *rel != trust.Reliability {
		return e, false
	}
	switch e.Kind {
	case "fact", "decision", "preference", "progress", "experience":
	default:
		return e, false
	}
	switch e.Intent {
	case "ASSERT", "UPDATE", "CORRECT":
	default:
		return e, false
	}
	if e.Observed, ok = instant(o.str("recorded_at")); !ok {
		return e, false
	}
	if e.ValidFrom, ok = instant(v.str("valid_from")); !ok {
		return e, false
	}
	if e.RecordedFrom, ok = instant(v.str("recorded_from")); !ok {
		return e, false
	}
	if e.ValidTo, ok = v.optionalTime("valid_to"); !ok || e.ValidTo != nil && e.ValidTo.Before(e.ValidFrom) {
		return e, false
	}
	if e.RecordedTo, ok = v.optionalTime("recorded_to"); !ok || e.RecordedTo != nil && e.RecordedTo.Before(e.RecordedFrom) {
		return e, false
	}
	if e.Previous, ok = v.optionalID("supersedes_version_id"); !ok {
		return e, false
	}
	if e.Importance, ok = o.score("importance"); !ok {
		return e, false
	}
	if e.Confidence, ok = v.score("confidence"); !ok {
		return e, false
	}
	if o["entities"] != nil && json.Unmarshal(o["entities"], &e.Entities) != nil {
		return e, false
	}
	var obs, version bytes.Buffer
	if json.Compact(&obs, o["value"]) != nil || json.Compact(&version, v["value"]) != nil || !bytes.Equal(obs.Bytes(), version.Bytes()) {
		return e, false
	}
	if version.Bytes()[0] == '"' {
		e.Value = v.str("value")
	} else {
		e.JSON = true
		e.Value = version.String()
	}
	return e, e.Value != ""
}

// A late version closes only its valid interval. It never superseded a
// published record. Its observation must not become the current version.
func (r *Record) order() bool {
	slices.SortFunc(r.Events, func(a, b Event) int {
		if cmp := a.RecordedFrom.Compare(b.RecordedFrom); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.VersionID, b.VersionID)
	})
	var last *Event
	for i := range r.Events {
		e := &r.Events[i]
		if e.ValidTo != nil && e.RecordedTo == nil {
			if last == nil || e.Previous != "" || !last.ValidFrom.Equal(*e.ValidTo) || e.VersionID == r.Current {
				return false
			}
			e.Branch = true
			continue
		}
		if e.Previous != "" {
			if last == nil || e.Previous != last.VersionID || last.RecordedTo == nil || !last.RecordedTo.Equal(e.RecordedFrom) || last.ValidTo == nil || !last.ValidTo.Equal(e.ValidFrom) {
				return false
			}
		} else if last != nil && (last.RecordedTo == nil || last.RecordedTo.After(e.RecordedFrom)) {
			return false
		}
		last = e
	}
	if last == nil {
		return false
	}
	if r.Current == "" {
		return last.RecordedTo != nil
	}
	return last.VersionID == r.Current && last.RecordedTo == nil
}
