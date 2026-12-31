package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sunerien/mnemic/internal/console"
	"github.com/sunerien/mnemic/internal/legacy"
	"github.com/sunerien/mnemic/internal/memory"
	"github.com/sunerien/mnemic/internal/provider"
	"github.com/sunerien/mnemic/internal/tools"
	ws "github.com/sunerien/mnemic/internal/workspace"
)

const help = `Mnemic | local project memory
Usage: mnemic <command> (--project <name> | --workspace) [options]

  --workspace uses a trusted project directory. Run init --workspace --confirm first.
  init --workspace [--name DISPLAY] --confirm   Create a local .mnemic store
  projects   List registered workspaces and their paths
  register --workspace --id UUID --confirm   Trust or relocate a verified store
  forget --id UUID --confirm   Remove registration only
  migrate --workspace [--id UUID --confirm]   Preview or copy legacy memory

  init       Create or reopen a project
  serve      Run an MCP server on stdio. Optional --task-hints requires --workspace
  codex-hook --workspace   Check a Codex SessionStart or UserPromptSubmit event on stdin
  web --manage --root /absolute/workspace [--root ...] --confirm [--open]
             Manage only these folders for 15 minutes. Keep the URL private.
             [--backup-to NEW_DIR] [--import-from FILE --source-project UUID]
             Use absolute paths outside the workspaces. Confirm each transfer in the console.
  web --all [--open]    Browse all locally registered workspaces
  web        [--open]   Print a private viewer URL and optionally open it in a browser
  preferences --personal   Inspect all personal preferences locally
  preference-set --key topic [--id OLD_ID] --confirm   Read one preference from stdin
  preference-delete --id UUID --confirm   Delete one personal preference
  preferences --workspace [--enable|--disable --confirm]   Inspect or change personal recall
  capture    Show this project's effective capture mode. Change with --mode MODE --confirm
             manual: direct requests only. confirm (default): preview before approval.
             drafts: allow queueing for local review only. Reconnect after changing modes.
  retain     [--key topic] --confirm   Read a single fact from stdin
  observe    --key topic --source SOURCE [--kind fact] [--intent ASSERT]
             [--subject name] [--entities JSON] [--event-id UUID] [--json]
             [--valid-at RFC3339] [--confidence 1] [--importance 0.5] --confirm
  extract    --confirm   Extract one fact from stdin using a configured local model
  import-legacy --source-project UUID [--confirm]  Preview or apply one JSONL export from stdin
  backup     --to NEW_ABSOLUTE_DIRECTORY --confirm   Snapshot the current SQLite project
  audit      [--limit 20] [--offset 0]  Inspect local operation metadata
  index      --confirm   Embed missing active memories with the configured local model
  index-status           Count indexed and missing memories without calling the model
  replay     --id memory-id [--valid-at RFC3339] [--known-at RFC3339] [--without-authority]
  recall     --query words [--hybrid] [--reinforce --confirm]

  Hybrid options for serve and recall: --current-time --decay --replay --models [--token-budget N]
  retention  Show saved and default half-lives. Set --days 365,90,30,7 or --reset with --confirm
             Order: engineering constraint, decision, preference, progress. Requires --hybrid --decay for ranking.
  Offline: --hybrid --context-policy task|prefix --token-budget N (estimated, no models)
  With --decay: --half-lives 90,30,7 (days) and --min-salience 0..1
  Optional --weights JSON for hybrid ranking (keyword, entity and vector).
  For hybrid recall: --eligible-at RFC3339 or --current-time. Write scores with --trace --confirm.
  traces     [--limit 20] [--offset 0]  Read saved retrieval metadata
  For replayed recall: --valid-at RFC3339 --known-at RFC3339 --without-authority
  Optional serve tools: --extract and --history. Model operations require MNEMIC_LOCAL_MODELS.
  list       [--q substring] [--deleted] [--limit 20] [--offset 0]
  get        --id memory-id
  history    --id memory-id
  link       --id source --evidence-id source-version --target target --target-evidence target-version
             --relation depends_on|causes|supersedes --confirm
  unlink     --id link-id --confirm
  links      --id memory-id [--depth 1..3] [--limit 1..50] [--known-at RFC3339]
             Use recall --hybrid --links for direct links to current matches
  lineage    --id memory-id --evidence-id current-evidence [--depth 1|2]
  timeline   --id memory-id [--limit 20] [--offset 0]   Inspect decisions and confidence
  profile-set --id memory-id (--include | --exclude) --confirm
  consolidate [--confirm]  Review pending evidence and compile the profile (preview by default)
  profile    [--revision N] [--markdown]
  profile-history [--limit 20] [--offset 0]
  pending    [--limit 20] [--offset 0]
  review     --id proposal-id (--accept | --reject) --confirm
  delete     --id memory-id --confirm
  restore    --id memory-id --confirm
  purge      --id memory-id --confirm   Permanently remove a soft-deleted record

The project name starts with a lowercase letter or digit, followed by
up to 63 lowercase letters, digits, dots, underscores or hyphens.
MNEMIC_HOME overrides the private mnemic directory in your user config folder.
`

func main() { os.Exit(mainCode(os.Args[1:])) }

func mainCode(args []string) int {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	return exitCode(args, run(ctx, args, os.Stdin, os.Stdout), os.Stderr)
}

func exitCode(args []string, err error, stderr io.Writer) int {
	if err != nil {
		if errors.Is(err, context.Canceled) {
			if len(args) > 0 && (args[0] == "serve" || args[0] == "web") {
				return 0
			}
			fmt.Fprintln(stderr, "mnemic: interrupted, check the project before retrying")
			return 130
		}
		msg := "operation failed"
		for _, known := range []error{ws.ErrLegacy, ws.ErrTrust, ws.ErrTracked, memory.ErrInvalid, memory.ErrConfirm, memory.ErrConflict, memory.ErrDeleted, memory.ErrNotFound, memory.ErrSecret, memory.ErrUnsafe, memory.ErrUninitialized, memory.ErrReplayLimit, memory.ErrPoolLimit, legacy.ErrArchive, provider.ErrModel} {
			if errors.Is(err, known) {
				msg = known.Error()
				break
			}
		}
		if errors.Is(err, memory.ErrUninitialized) && len(args) > 0 && args[0] == "serve" {
			msg += "; for a trusted workspace run mnemic init --workspace --confirm"
		}
		fmt.Fprintln(stderr, "mnemic:", msg, "(see mnemic --help)")
		return 1
	}
	return 0
}

func home() (string, error) {
	if path, set := os.LookupEnv("MNEMIC_HOME"); set {
		return path, nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "mnemic"), nil
}

func run(ctx context.Context, args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		_, err := io.WriteString(out, help)
		return err
	}
	cmd := args[0]
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var opts researchFlags
	opts.register(fs, cmd)
	var project, id, key, query, sourceProject, destination, display, mode string
	var confirm, accept, reject, markdown, openBrowser, workspace, all, taskHints bool
	var roots []string
	var personal, enable, disable bool
	var manage, hasTransfer, resetRetention bool
	var days string
	var transfer ws.TransferOptions
	var revision, depth int
	var evidence string
	var relation memory.Relation
	f := memory.Filter{Limit: 20}
	fs.BoolVar(&workspace, "workspace", false, "use the current workspace")
	fs.StringVar(&project, "project", "", "project name")
	withID := func() { fs.StringVar(&id, "id", "", "record or proposal ID") }
	write := func() { fs.BoolVar(&confirm, "confirm", false, "approve this change") }
	switch cmd {
	case "preferences":
		write()
		fs.BoolVar(&personal, "personal", false, "inspect the private store")
		fs.BoolVar(&enable, "enable", false, "allow matching preferences in this workspace")
		fs.BoolVar(&disable, "disable", false, "revoke this workspace's access")
	case "preference-set", "preference-delete":
		write()
		withID()
		if cmd == "preference-set" {
			fs.StringVar(&key, "key", "", "preference topic")
		}
	case "retention":
		write()
		fs.StringVar(&days, "days", "", "half-lives in days")
		fs.BoolVar(&resetRetention, "reset", false, "restore default half-lives")
	case "capture":
		write()
		fs.StringVar(&mode, "mode", "", "manual, confirm, or drafts")
	case "serve":
		fs.BoolVar(&taskHints, "task-hints", false, "enable the read-only Codex task hint tool")
	case "index-status", "codex-hook", "projects":
	case "init":
		write()
		fs.StringVar(&display, "name", "", "workspace display name")
	case "register", "migrate", "forget":
		withID()
		write()
	case "web":
		write()
		fs.StringVar(&transfer.BackupTo, "backup-to", "", "new backup directory")
		fs.StringVar(&transfer.ImportFrom, "import-from", "", "private v1 JSONL file")
		fs.StringVar(&transfer.SourceID, "source-project", "", "project UUID within the export")
		fs.BoolVar(&manage, "manage", false, "authorize local management")
		fs.Func("root", "approved absolute workspace directory", func(s string) error { roots = append(roots, s); return nil })
		fs.BoolVar(&all, "all", false, "show registered projects")
		fs.BoolVar(&openBrowser, "open", false, "open the viewer in a browser")
	case "backup":
		write()
		fs.StringVar(&destination, "to", "", "new private directory")
	case "import-legacy":
		write()
		fs.StringVar(&sourceProject, "source-project", "", "project UUID in the export")
	case "profile-set":
		withID()
		write()
		fs.BoolVar(&accept, "include", false, "include in the profile")
		fs.BoolVar(&reject, "exclude", false, "remove from profile")
	case "profile":
		fs.BoolVar(&markdown, "markdown", false, "write Markdown to stdout")
		fs.IntVar(&revision, "revision", 0, "specific revision (0 for live view)")
	case "observe", "extract", "index", "consolidate":
		write()
	case "retain":
		write()
		fs.StringVar(&key, "key", "", "topic")
	case "link":
		write()
		fs.StringVar(&relation.SourceID, "id", "", "source memory")
		fs.StringVar(&relation.TargetID, "target", "", "target memory")
		fs.StringVar(&relation.Kind, "relation", "", "directed relationship")
		fs.StringVar(&relation.SourceEvidence, "evidence-id", "", "current source evidence")
		fs.StringVar(&relation.TargetEvidence, "target-evidence", "", "current target evidence")
	case "links":
		withID()
		fs.IntVar(&depth, "depth", 1, "maximum link depth")
		fs.IntVar(&f.Limit, "limit", 20, "maximum links")
		fs.StringVar(&opts.knownAt, "known-at", "", "recording time cutoff")
	case "lineage":
		withID()
		fs.StringVar(&evidence, "evidence-id", "", "pinned current evidence")
		fs.IntVar(&depth, "depth", 1, "predecessor depth")
	case "get", "history", "replay":
		withID()
	case "delete", "restore", "purge", "unlink":
		withID()
		write()
	case "review":
		withID()
		write()
		fs.BoolVar(&accept, "accept", false, "accept")
		fs.BoolVar(&reject, "reject", false, "reject")
	case "recall":
		write()
		fs.StringVar(&query, "query", "", "search keywords")
	case "list", "pending", "timeline", "profile-history", "traces", "audit":
		if cmd == "timeline" {
			withID()
		}
		fs.IntVar(&f.Limit, "limit", 20, "page size")
		fs.IntVar(&f.Offset, "offset", 0, "records to skip")
		if cmd == "list" {
			fs.StringVar(&f.Q, "q", "", "literal substring")
			fs.BoolVar(&f.Deleted, "deleted", false, "show deleted")
		}
	default:
		return memory.ErrInvalid
	}
	// Reject repeated flags, especially competing project names or confirmations.
	fs.VisitAll(func(f *flag.Flag) {
		if f.Name != "root" {
			f.Value = &single{Value: f.Value}
		}
	})
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() != 0 || (cmd == "review" || cmd == "profile-set") && accept == reject {
		return memory.ErrInvalid
	}
	selectors := 0
	emptyOption := false
	fs.Visit(func(f *flag.Flag) {
		if cmd == "web" && (f.Name == "import-from" || f.Name == "backup-to" || f.Name == "source-project") {
			hasTransfer = true
			if f.Value.String() == "" {
				emptyOption = true
			}
		}
		if f.Name == "personal" && !personal || f.Name == "enable" && !enable || f.Name == "disable" && !disable || cmd == "preference-set" && f.Name == "id" && id == "" {
			emptyOption = true
		}
		if (f.Name == "mode" && mode == "") || (f.Name == "days" && days == "") || (f.Name == "reset" && !resetRetention) {
			emptyOption = true
		}
		if f.Name == "workspace" || f.Name == "project" {
			selectors++
		}
	})
	if emptyOption {
		return memory.ErrInvalid
	}
	path, err := home()
	if err != nil {
		return err
	}
	if personal || cmd == "preference-set" || cmd == "preference-delete" {
		if selectors != 0 || enable || disable {
			return memory.ErrInvalid
		}
		return personalCommand(ctx, in, out, cmd, path, key, id, confirm)
	}
	if cmd == "preferences" && (!workspace || enable && disable || !enable && !disable && confirm) {
		return memory.ErrInvalid
	}
	if cmd == "web" && (manage || len(roots) > 0 || confirm || hasTransfer) {
		if !manage || len(roots) == 0 || selectors != 0 || all {
			return memory.ErrInvalid
		}
		if !confirm {
			return memory.ErrConfirm
		}
		return console.ServeManagement(ctx, path, roots, transfer, out, openBrowser)
	}
	if all {
		if selectors != 0 {
			return memory.ErrInvalid
		}
		return console.ServeProjects(ctx, path, out, openBrowser)
	}
	if cmd == "projects" || cmd == "forget" {
		if selectors != 0 {
			return memory.ErrInvalid
		}
		return manageWorkspace(ctx, out, cmd, path, "", id, "", confirm)
	}
	workspaceOnly := taskHints || cmd == "codex-hook" || cmd == "register" || cmd == "migrate" || (cmd == "init" && fs.NFlag() != 1)
	if selectors != 1 || (!workspace && (project == "" || workspaceOnly)) {
		return memory.ErrInvalid
	}
	if workspace {
		project, err = ws.Root()
		if err != nil {
			return err
		}
	}
	if err := opts.bind(fs, cmd, confirm); err != nil {
		return err
	}
	if workspace && (cmd == "register" || cmd == "init" || cmd == "migrate") {
		return manageWorkspace(ctx, out, cmd, path, project, id, display, confirm)
	}
	if cmd == "codex-hook" {
		return codexHook(ctx, path, project, in, out)
	}
	var db *memory.Store
	if workspace {
		db, err = ws.Open(path, project, cmd == "web")
	} else {
		db, err = memory.Open(path, project, cmd == "init")
	}
	if err != nil {
		return err
	}
	defer db.Close()
	var access ws.Access
	if cmd == "capture" || cmd == "serve" || cmd == "preferences" || cmd == "recall" && workspace {
		root := ""
		if workspace {
			root = project
		}
		access, err = ws.LocalAccess(path, root, db)
		if err != nil {
			return err
		}
	}
	var result any
	if in != nil && ctx.Done() != nil {
		input := &commandInput{ctx: ctx, source: in}
		defer input.close()
		in = input
	}
	switch cmd {
	case "init":
		result = map[string]string{"project": db.Name, "project_id": db.ID, "directory": path}
	case "retention":
		result, err = retention(ctx, db, days, resetRetention, confirm)
	case "preferences":
		if enable || disable {
			_, err = access.SetPreferences(ctx, enable, confirm)
			result = map[string]any{"project_id": db.ID, "enabled": enable}
		} else {
			result, err = access.Preferences(ctx)
		}
	case "capture":
		if mode != "" {
			access, err = access.SetCapture(mode, confirm)
		} else if confirm {
			return memory.ErrInvalid
		}
		result = map[string]string{"project_id": db.ID, "mode": access.Mode()}
	case "serve":
		var extractor *provider.Client
		if opts.extract {
			extractor = opts.client
		}
		options := tools.Options{Access: access, Search: opts.search, Extractor: extractor, History: opts.history}
		if taskHints {
			options.HintCWD, err = os.Getwd()
			if err != nil {
				return err
			}
		}
		return tools.WithOptions(db, options).Run(ctx, &mcp.StdioTransport{})
	case "backup":
		result, err = db.Backup(ctx, destination, confirm)
	case "audit":
		result, err = db.Audit(ctx, f)
	case "import-legacy":
		if in == nil {
			return memory.ErrInvalid
		}
		result, err = db.Import(ctx, in, sourceProject, confirm)
		if err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
	case "index":
		result, err = db.Index(ctx, opts.client, confirm)
	case "index-status":
		result, err = db.IndexStatus(ctx, opts.client)
	case "web":
		return console.Serve(ctx, db, out, openBrowser)
	case "observe", "extract", "retain":
		if !confirm {
			if cmd == "extract" {
				return db.Deny(ctx, "extract")
			}
			return db.Deny(ctx, "retain")
		}
		if in == nil {
			return memory.ErrInvalid
		}
		data, readErr := io.ReadAll(io.LimitReader(in, 32769))
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if readErr != nil || len(data) > 32768 {
			return memory.ErrInvalid
		}
		switch cmd {
		case "observe":
			opts.candidate.Value = string(data)
			result, err = db.Observe(ctx, opts.candidate, opts.source, true)
		case "extract":
			result, err = db.Extract(ctx, opts.client, string(data), true)
		default:
			result, err = db.Retain(ctx, string(data), key, true)
		}
	case "recall":
		result, err = access.Search(ctx, db, query, opts.search)
	case "replay":
		result, err = db.Replay(ctx, id, opts.window)
	case "list":
		result, err = db.List(ctx, f)
	case "profile-set":
		err = db.SetProfile(ctx, id, accept, confirm)
		result = map[string]any{"id": id, "included": accept}
	case "profile":
		p, err := db.Profile(ctx, revision)
		if err != nil {
			return err
		}
		if markdown {
			_, err = io.WriteString(out, p.Markdown())
			return err
		}
		result = p
	case "traces":
		result, err = db.Traces(ctx, f)
	case "profile-history":
		result, err = db.ProfileHistory(ctx, f)
	case "consolidate":
		result, err = db.Consolidate(ctx, confirm)
	case "pending":
		result, err = db.Pending(ctx, f)
	case "get":
		result, err = db.Get(ctx, id)
	case "timeline":
		result, err = db.Timeline(ctx, id, f)
	case "link":
		result, err = db.Link(ctx, relation, confirm)
	case "unlink":
		at, e := db.Unlink(ctx, id, confirm)
		err = e
		result = map[string]any{"id": id, "ended_at": at}
	case "links":
		result, err = db.Links(ctx, id, depth, f.Limit, opts.window.KnownAt)
	case "lineage":
		result, err = db.Lineage(ctx, id, evidence, depth)
	case "history":
		result, err = db.History(ctx, id)
	case "review":
		err = db.Review(ctx, id, accept, confirm)
		result = map[string]any{"pending_id": id, "accepted": accept}
	case "purge":
		err = db.Purge(ctx, id, confirm)
		result = map[string]string{"id": id, "status": "purged"}
	case "delete", "restore":
		result, err = db.SetDeleted(ctx, id, cmd == "delete", confirm)
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(result)
}

type single struct {
	flag.Value
	seen bool
}

func (v *single) IsBoolFlag() bool {
	b, ok := v.Value.(interface{ IsBoolFlag() bool })
	return ok && b.IsBoolFlag()
}

func (v *single) Set(value string) error {
	if v.seen {
		return memory.ErrInvalid
	}
	v.seen = true
	return v.Value.Set(value)
}
