# Contributing to Mnemic

Mnemic is a local MCP server for project memory. Start with the [quickstart](README.md#quickstart) and [code of conduct](CODE_OF_CONDUCT.md). Report suspected vulnerabilities [privately](SECURITY.md).

## Start a change

Search [existing issues](https://github.com/sunerien/mnemic/issues) before [reporting a bug](https://github.com/sunerien/mnemic/issues/new?template=bug_report.yml) or [suggesting a feature](https://github.com/sunerien/mnemic/issues/new?template=feature_request.yml). Discuss schema changes, new MCP tools and changes to the approval rules before implementation.

Fork the repository, clone your fork and branch from the latest `main`. Use a short English name such as `fix/42-empty-recall`. Run `go mod download` from the repository root. For a quick check, run `go test ./cmd/mnemic -run '^TestStdioRestart

Use Go 1.25 or newer. The race detector requires a supported native toolchain. The shipped executable builds with CGO disabled.

```sh
go mod verify
go mod tidy -diff
gofmt -l cmd internal evaluation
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
 -count=1`. The test starts two MCP processes against a temporary project and checks that a saved decision survives a restart.

## Run the checks

Use Go 1.25 or newer. The race detector requires a supported native toolchain. The shipped executable builds with CGO disabled.

```sh
go mod verify
go mod tidy -diff
gofmt -l cmd internal evaluation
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
5. Open a pull request in English with the [template](.github/PULL_REQUEST_TEMPLATE.md). Include evidence, known limitations, compatibility and a link to the issue. Keep real project records, private URLs and local databases out of patches, logs and screenshots.
