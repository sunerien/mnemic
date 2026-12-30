// Command oracle runs local evidence retrieval. Optional paired generations
// are deliberately separate from any answer judge.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/sunerien/mnemic/evaluation/internal/binarymodel"
	"io"
	"os"
	"os/signal"

	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/provider"
)

const frozen = "821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c"

type report struct {
	Dataset  string              `json:"sha256"`
	Strategy string              `json:"retrieval"`
	Offset   int                 `json:"offset"`
	Totals   summary             `json:"all"`
	Groups   map[string]*summary `json:"by_type"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "Oracle evaluation failed. Check the frozen input, range and requested local capabilities.")
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, rd io.Reader, out, stats io.Writer) error {
	fs := flag.NewFlagSet("oracle", flag.ContinueOnError)
	predictions := fs.String("pairs", "", "post-process this complete prediction JSONL file without inference")
	format := fs.String("export", "", "use with --pairs: stats, mnemic, baseline, blind, html, votes or audit")
	reviewed := fs.String("review", "", "completed worksheet for votes or audit")
	left := fs.String("judged-mnemic", "", "judged Mnemic predictions in JSONL for audit")
	right := fs.String("judged-baseline", "", "judged baseline predictions in JSONL for audit")
	binary := fs.Bool("binary", false, "add the original offline 1024-feature vector route")
	local := fs.Bool("local", false, "enable the configured local embedding model")
	pairs := fs.Bool("predict", false, "write paired JSONL predictions with MNEMIC_EVAL_READER and send retrieval totals to stderr")
	ids := fs.Bool("ids", false, "print only input fingerprints")
	limit := fs.Int("limit", 500, "maximum number of questions")
	offset := fs.Int("offset", 0, "skip this many questions")
	if err := fs.Parse(args); err != nil || fs.NArg() != 0 || *offset < 0 || *offset >= 500 || *limit < 1 || *limit > 500 || *ids && (*pairs || *local || *binary) || *binary && *local {
		return invalid
	}
	audit := *format == "audit"
	if (*left != "") != audit || (*right != "") != audit || !audit && ((*reviewed != "") != (*format == "votes")) {
		return invalid
	}
	raw, err := io.ReadAll(io.LimitReader(rd, (32<<20)+1))
	if err != nil || hash(raw) != frozen {
		return invalid
	}
	data, err := decode(raw)
	if err != nil || len(data) != 500 {
		return invalid
	}
	if *predictions != "" {
		if *binary || *local || *pairs || *ids || *offset != 0 || *limit != 500 || *format == "" {
			return invalid
		}
		rows, err := os.Open(*predictions)
		if err != nil {
			return err
		}
		defer rows.Close()
		var files reviewFiles
		for _, v := range []struct {
			name string
			dest *io.Reader
		}{
			{*reviewed, &files.completed}, {*left, &files.mnemic}, {*right, &files.baseline},
		} {
			if v.name == "" {
				continue
			}
			file, err := os.Open(v.name)
			if err != nil {
				return err
			}
			defer file.Close()
			*v.dest = file
		}
		return export(data, rows, *format, files, out)
	}
	if *format != "" || *reviewed != "" {
		return invalid
	}
	data = data[*offset:min(500, *offset+*limit)]
	if *ids {
		for _, q := range data {
			if _, err = fmt.Fprintln(out, q.id); err != nil {
				return err
			}
		}
		return nil
	}
	opts := memory.SearchOptions{Hybrid: true}
	report := report{Dataset: frozen, Strategy: "keyword+topic", Offset: *offset, Groups: map[string]*summary{}}
	if *binary {
		f, err := binarymodel.New()
		if err != nil {
			return err
		}
		defer f.Close()
		opts.Models = f.Vectors
		report.Strategy = "keyword+topic+binary-v1"
	}
	if *local {
		opts.Models, err = provider.Parse(os.Getenv("MNEMIC_LOCAL_MODELS"))
		if err != nil || !opts.Models.HasEmbedding() || opts.Models.HasRanking() {
			return invalid
		}
		report.Strategy = "keyword+topic+vector"
	}
	var reader *provider.Reader
	if *pairs {
		reader, err = provider.ParseReader(os.Getenv("MNEMIC_EVAL_READER"))
		if err != nil {
			return err
		}
	} else {
		stats = out
	}
	enc := json.NewEncoder(out)
	for i, q := range data {
		r, err := retrieve(ctx, q.input, opts)
		if err != nil {
			fmt.Fprintf(stats, "case %d: retrieval failed\n", i+1+*offset)
			return err
		}
		report.Totals.record(q, r)
		if report.Groups[q.group] == nil {
			report.Groups[q.group] = &summary{}
		}
		report.Groups[q.group].record(q, r)
		if reader != nil {
			p, err := generate(ctx, reader, q.input, r)
			if err != nil {
				fmt.Fprintf(stats, "case %d: generation failed\n", i+1+*offset)
				return err
			}
			p.ID = q.id
			if err := enc.Encode(p); err != nil {
				return err
			}
		}
	}
	return json.NewEncoder(stats).Encode(report)
}
