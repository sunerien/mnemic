// Command compare recomputes paired counts from two already judged LongMemEval
// JSONL files. It never submits a prediction, calls a judge or prints answers.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/sunerien/mnemic/evaluation/internal/review"
)

var invalid = errors.New("invalid or unpaired judgments")

type report struct {
	Judge       string `json:"judge"`
	Questions   int    `json:"questions"`
	Wins        int    `json:"wins"`
	Losses      int    `json:"losses"`
	BothCorrect int    `json:"both_correct"`
	BothWrong   int    `json:"both_wrong"`
}

func labels(rd io.Reader) (map[string]bool, string, error) {
	scanner := bufio.NewScanner(rd)
	scanner.Buffer(nil, 1024*1024)
	out := map[string]bool{}
	judge := ""
	for scanner.Scan() {
		var row review.Prediction
		if review.Decode(bytes.NewReader(scanner.Bytes()), &row) != nil || row.Eval == nil || strings.TrimSpace(row.ID) == "" || len(row.ID) > 512 || row.Eval.Label == nil || strings.TrimSpace(row.Eval.Model) == "" || len(row.Eval.Model) > 128 || len(out) >= 100000 {
			return nil, "", invalid
		}
		if _, exists := out[row.ID]; exists || judge != "" && row.Eval.Model != judge {
			return nil, "", invalid
		}
		judge = row.Eval.Model
		out[row.ID] = *row.Eval.Label
	}
	if scanner.Err() != nil || len(out) == 0 {
		return nil, "", invalid
	}
	return out, judge, nil
}

func compare(first, second io.Reader) (report, error) {
	a, judge, err := labels(first)
	if err != nil {
		return report{}, err
	}
	b, j, err := labels(second)
	if err != nil || j != judge || len(a) != len(b) {
		return report{}, invalid
	}
	r := report{Judge: j, Questions: len(a)}
	for id, correct := range a {
		other, ok := b[id]
		if !ok {
			return report{}, invalid
		}
		switch {
		case correct && other:
			r.BothCorrect++
		case correct:
			r.Wins++
		case other:
			r.Losses++
		default:
			r.BothWrong++
		}
	}
	return r, nil
}

func run() error {
	if len(os.Args) >= 2 && (os.Args[1] == "--audit" || os.Args[1] == "--blind") {
		var r review.Run
		if len(os.Args) > 3 || review.Decode(os.Stdin, &r) != nil {
			return invalid
		}
		if os.Args[1] == "--blind" {
			if len(os.Args) != 2 {
				return invalid
			}
			sheet, err := r.Prepare()
			if err != nil {
				return err
			}
			return json.NewEncoder(os.Stdout).Encode(sheet)
		}
		if len(os.Args) == 3 {
			if r.Review != nil {
				return invalid
			}
			file, err := os.Open(os.Args[2])
			if err != nil {
				return err
			}
			defer file.Close()
			r.Review = new(review.Sheet)
			if review.Decode(file, r.Review) != nil {
				return invalid
			}
		}
		report, err := r.Audit()
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(report)
	}
	if len(os.Args) != 3 {
		return invalid
	}
	a, err := os.Open(os.Args[1])
	if err != nil {
		return err
	}
	defer a.Close()
	b, err := os.Open(os.Args[2])
	if err != nil {
		return err
	}
	defer b.Close()
	result, err := compare(a, b)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	if run() != nil {
		fmt.Fprintln(os.Stderr, "Expected paired judged JSONL files, or --audit [completed.json] / --blind with a version-one run on stdin.")
		os.Exit(1)
	}
}
