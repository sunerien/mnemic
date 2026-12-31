# Contributing to Mnemic

Mnemic is a local MCP server for project memory. Start with the [quickstart](README.md#quickstart) and [code of conduct](CODE_OF_CONDUCT.md). Report suspected vulnerabilities [privately](SECURITY.md).

## Start a change

Search [existing issues](https://github.com/sunerien/mnemic/issues) before [reporting a bug](https://github.com/sunerien/mnemic/issues/new?template=bug_report.yml) or [suggesting a feature](https://github.com/sunerien/mnemic/issues/new?template=feature_request.yml). Discuss schema changes, new MCP tools and changes to the approval rules before implementation.

Fork the repository, clone your fork and branch from the latest `main`. Use a short English name such as `fix/42-empty-recall`. Run `go mod download` from the repository root. For a quick check, run `go test ./cmd/mnemic -run '^TestStdioRestart$' -count=1`. The test starts two MCP processes against a temporary project and checks that a saved decision survives a restart.

## Run the checks

Use Go 1.25 or newer. The race detector requires a supported native toolchain. The shipped executable builds with CGO disabled.

```sh
go mod verify
go mod tidy -diff
gofmt -l cmd internal evaluation scripts/prlabels
go vet ./...
go run ./evaluation/benchmark --smoke
go test -race ./...
CGO_ENABLED=0 go test ./...
CGO_ENABLED=0 go build -trimpath -o bin/mnemic ./cmd/mnemic
```

Expect no formatting or module diff. Tests create private temporary stores. For manual checks use an isolated directory in a subshell.

```sh
(
  export MNEMIC_HOME="$(mktemp -d)/mnemic"
  bin/mnemic init --project demo
  printf '%s' 'Use UTC' | bin/mnemic retain --project demo --key timezone --confirm
  bin/mnemic recall --project demo --query UTC
)
```

For changes to arbitration, search or evaluation, follow the [evaluation guide](evaluation/README.md). Use the synthetic inputs in the repository for CI. Public dataset runs and optional model checks require separate, private inputs. Never submit external requests with another contributor's credentials.

## Submit a change

1. Identify the user-visible problem and its acceptance criteria. Keep the change scoped to one issue.
2. Reproduce a defect with a failing test. For new behavior, test inputs, boundaries, persistence across processes and failure paths where relevant.
3. Keep the MCP surface project-bound. Local reads must work offline. Keep stdout protocol-only during `serve`. Use the memory package for all mutations.
4. Document changes to CLI usage, MCP tools or storage in both READMEs. A database upgrade needs a version check, a rollback plan and tests against an older fixture.
5. Use an English Conventional Commit title. Open a pull request against `main` in English with the [template](.github/PULL_REQUEST_TEMPLATE.md). Include evidence, known limitations, compatibility and a link to the issue. Keep real project records, private URLs and local databases out of patches, logs and screenshots.

## Pull request labels

The repository owner (`sunerien`) labels their own PRs manually. GitHub bot accounts are also excluded. For other authors targeting `main`, the [label workflow](.github/workflows/pr-labels.yml) runs when a PR opens, reopens, is edited or receives new commits. The original author determines eligibility, even when a maintainer pushes a fix to a fork.

### Work type

An existing `bug`, `enhancement`, `documentation` or `type:*` label takes precedence. Otherwise, a Markdown-only diff gets `documentation`. For other changes the bot recognizes these title prefixes, including scoped forms such as `fix(cli):` and breaking markers such as `feat(mcp)!:`.

| Prefix | Label |
| --- | --- |
| `feat:` | `enhancement` |
| `fix:` | `bug` |
| `refactor:`, `perf:`, `test:` | `type:refactor`, `type:perf`, `type:test` respectively |
| `ci:` | `type:infra` |

Other titles leave the type open for triage. For example, a mixed code and documentation change titled `docs: update examples` gets area labels only.

### Areas

Both paths of a rename count. Markdown files match documentation in place of their component. Test and evaluation paths can also add QA.

| Path | Label |
| --- | --- |
| `*.md` anywhere | `area:docs` |
| `cmd/mnemic/`, `start.sh`, `scripts/test-start.sh` | `area:cli` |
| `internal/tools/` | `area:mcp` |
| `internal/memory/`, `internal/profile/` | `area:memory` |
| `internal/retrieval/` | `area:retrieval` |
| `internal/legacy/` | `area:data` |
| `internal/provider/` | `area:provider` |
| `internal/console/` | `area:ui` |
| `evaluation/`, `*_test.go`, `scripts/test-start.sh` | `area:qa` |
| `.github/workflows/`, `scripts/prlabels/`, `go.mod`, `go.sum` | `area:build` |

### Maintainer review

- The bot only adds missing labels from the repository catalog. It never replaces or removes labels. If the scope changes, replace a stale type and remove obsolete areas manually. A removed label can return on the next update if the same rule still matches.
- Review risk, severity, priority, compatibility and proposal decisions independently. Labels do not approve, merge or publish anything. Issue forms keep their own defaults.
- Review changes over 3,000 files manually. An incomplete file list stops the write. If the head or base changes during classification, the run skips the write.
- Keep the privileged job on trusted base code. Treat titles and filenames as data. Test [rule changes](scripts/prlabels/main.go) with `go test ./scripts/prlabels`. Disable **Label contributor pull requests** in Actions to pause automation without affecting CI or existing labels.
