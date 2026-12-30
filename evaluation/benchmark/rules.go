package main

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// These deliberately narrow rules consume plain text only. They cannot see
// the corpus, expected answers, labels, project index or checkpoint.
var (
	number    = regexp.MustCompile(`^Session (\d+): `)
	approved  = regexp.MustCompile(`^(?:The team|We) approved (.+?) for (.+?)(?:, effective (.+)|, replacing .+)?\.$`)
	corrected = regexp.MustCompile(`^Correction: the approved choice for (.+?) is (.+?), replacing .+? effective (.+?)\. `)
	removed   = regexp.MustCompile(`^Delete the decision about (.+?) from project memory\.`)
	current   = regexp.MustCompile(`^What choice is currently approved for (.+)\?$`)
	dated     = regexp.MustCompile(`^What choice was approved for (.+?) on (.+)\?$`)
	exact     = regexp.MustCompile(`^What choice was approved in session (\d+) for (.+)\?$`)
	changed   = regexp.MustCompile(`^Is the current choice for (.+) different from what was approved in session (\d+)\?$`)
)

type decision struct {
	topic, choice, date, intent, text string
	session                           int
}

const layout = "January 2, 2006"

func (d decision) valid() time.Time {
	if d.session > 0 {
		return time.Date(2026, 1, d.session, 9, 0, 0, 0, time.UTC)
	}
	v, _ := time.Parse(layout, d.date)
	return v
}
func parse(text string) *decision {
	var d decision
	prefix := ""
	if m := number.FindStringSubmatch(text); m != nil {
		d.session, _ = strconv.Atoi(m[1])
		prefix = m[0]
	}
	line := strings.TrimPrefix(text, prefix)
	if m := removed.FindStringSubmatch(line); m != nil {
		return &decision{topic: m[1], intent: "RETRACT", text: text}
	}
	if m := corrected.FindStringSubmatch(line); m != nil {
		d.topic, d.choice, d.date, d.intent = m[1], m[2], m[3], "CORRECT"
	} else if m := approved.FindStringSubmatch(line); m != nil {
		d.topic, d.choice, d.date, d.intent = m[2], m[1], m[3], "ASSERT"
		if strings.HasPrefix(line, "We approved") {
			d.intent = "UPDATE"
		}
	} else {
		return nil
	}
	d.text = prefix + "The team approved " + d.choice + " for " + d.topic
	if d.date != "" {
		d.text += ", effective " + d.date
	}
	d.text += "."
	return &d
}

func answer(query string, visible []string) string {
	var topic string
	var date time.Time
	var session int
	compare := false
	if m := current.FindStringSubmatch(query); m != nil {
		topic = m[1]
	} else if m := dated.FindStringSubmatch(query); m != nil {
		topic = m[1]
		date, _ = time.Parse(layout, m[2])
	} else if m := exact.FindStringSubmatch(query); m != nil {
		session, _ = strconv.Atoi(m[1])
		topic = m[2]
	} else if m := changed.FindStringSubmatch(query); m != nil {
		topic = m[1]
		session, _ = strconv.Atoi(m[2])
		compare = true
	} else {
		return ""
	}
	var latest, requested *decision
	for _, text := range visible {
		d := parse(text)
		if d == nil || d.topic != topic {
			continue
		}
		if d.intent == "RETRACT" {
			return ""
		}
		if !date.IsZero() && (d.date == "" || d.valid().After(date)) {
			continue
		}
		if latest == nil || d.valid().After(latest.valid()) {
			latest = d
		}
		if d.session == session {
			requested = d
		}
	}
	if latest == nil {
		return ""
	}
	if session == 0 {
		return latest.choice
	}
	if requested == nil {
		return ""
	}
	if compare {
		return strconv.FormatBool(requested.choice != latest.choice)
	}
	return requested.choice
}
