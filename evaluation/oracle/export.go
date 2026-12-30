package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"

	"github.com/sunerien/mnemic/evaluation/internal/review"
)

type usage struct {
	Input   int64 `json:"input_tokens"`
	Output  int64 `json:"output_tokens"`
	Length  int   `json:"length_stops"`
	Clipped int   `json:"clipped_turns"`
	Empty   int   `json:"empty_answers"`
}
type response struct {
	Text    *string `json:"hypothesis"`
	Input   int     `json:"inputTokens"`
	Output  int     `json:"outputTokens"`
	Finish  string  `json:"finish"`
	Turns   *int    `json:"turns"`
	Clipped *int    `json:"clipped"`
}

func (u *usage) add(a response) error {
	if a.Text == nil || len(*a.Text) > 16384 || a.Input < 1 || a.Input > 1_000_000 || a.Output < 1 || a.Output > 48 ||
		a.Turns == nil || *a.Turns < 0 || *a.Turns > 5 || a.Clipped == nil || *a.Clipped < 0 || *a.Clipped > *a.Turns || a.Finish != "stop" && a.Finish != "length" {
		return invalid
	}
	u.Input += int64(a.Input)
	u.Output += int64(a.Output)
	u.Clipped += *a.Clipped
	if a.Finish == "length" {
		u.Length++
	}
	if *a.Text == "" {
		u.Empty++
	}
	return nil
}

type reviewFiles struct {
	completed, mnemic, baseline io.Reader
}

// The public question ID survives across implementations. Only reuse a
// judgment if this arm also produced the exact answer that was judged.
func attach(rows []review.Prediction, in io.Reader) error {
	if in == nil {
		return invalid
	}
	byID := make(map[string]*review.Prediction, len(rows))
	for i := range rows {
		byID[rows[i].ID] = &rows[i]
	}
	scan := bufio.NewScanner(in)
	scan.Buffer(nil, 256<<10)
	for scan.Scan() {
		var label review.Prediction
		if review.Decode(bytes.NewReader(scan.Bytes()), &label) != nil || label.Eval == nil || label.Hypothesis == nil {
			return invalid
		}
		row, ok := byID[label.ID]
		if !ok || *row.Hypothesis != *label.Hypothesis {
			return invalid
		}
		row.Eval = label.Eval
		delete(byID, label.ID)
	}
	if scan.Err() != nil || len(byID) != 0 {
		return invalid
	}
	return nil
}

func export(questions []question, predictions io.Reader, format string, files reviewFiles, out io.Writer) error {
	var stats struct {
		Questions int   `json:"questions"`
		Left      usage `json:"mnemic"`
		Right     usage `json:"baseline"`
	}
	source := bufio.NewScanner(predictions)
	source.Buffer(nil, 256<<10)
	run := review.Run{Version: 1, Seed: 13, Size: 30, Subset: "oracle"}
	// Generation emits one row per reference in input order. Refuse partial
	// concatenations, duplicate IDs, stale inputs and invalid accounting.
	for _, q := range questions {
		var row struct {
			ID    string   `json:"case_id"`
			Left  response `json:"mnemic"`
			Right response `json:"baseline"`
		}
		if !source.Scan() || review.Decode(bytes.NewReader(source.Bytes()), &row) != nil || row.ID != q.id || stats.Left.add(row.Left) != nil || stats.Right.add(row.Right) != nil {
			return invalid
		}
		stats.Questions++
		run.References = append(run.References, q.ref)
		run.Mnemic = append(run.Mnemic, review.Prediction{ID: q.ref.ID, Hypothesis: row.Left.Text})
		run.Baseline = append(run.Baseline, review.Prediction{ID: q.ref.ID, Hypothesis: row.Right.Text})
	}
	if source.Scan() || source.Err() != nil {
		return invalid
	}
	enc := json.NewEncoder(out)
	if files.completed != nil {
		var sheet review.Sheet
		if format != "votes" && format != "audit" || review.Decode(files.completed, &sheet) != nil {
			return invalid
		}
		run.Review = &sheet
	}
	switch format {
	case "audit":
		if attach(run.Mnemic, files.mnemic) != nil || attach(run.Baseline, files.baseline) != nil {
			return invalid
		}
		report, err := run.Audit()
		if err != nil {
			return err
		}
		return enc.Encode(report)
	case "votes":
		if run.Review == nil {
			return invalid
		}
		counts, err := run.Check(*run.Review)
		if err != nil {
			return err
		}
		return enc.Encode(counts)
	case "stats":
		return enc.Encode(stats)
	case "mnemic", "baseline":
		rows := run.Mnemic
		if format == "baseline" {
			rows = run.Baseline
		}
		for _, v := range rows {
			if err := enc.Encode(v); err != nil {
				return err
			}
		}
		return nil
	case "blind", "html":
		s, err := run.Prepare()
		if err != nil {
			return err
		}
		if format == "html" {
			return s.HTML(out)
		}
		return enc.Encode(s)
	}
	return invalid
}
