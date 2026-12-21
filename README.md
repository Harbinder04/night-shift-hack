# Night Shift

**You sleep. We reproduce, repair and verify.**

Night Shift turns a reproduced Go data race into a morning report: what ran, where the race appeared, and whether a proposed patch passed isolated checks. Start with the [keyless demo](#quick-start) or see the [recorded runs](#execution-evidence).

## Problem statement

A flaky concurrency test can send a developer through the same loop repeatedly: rerun it, find the relevant stack frames, trace the shared state, try a fix, then rerun tests under the race detector. Go’s race detector is valuable evidence of conflicting accesses, but it sees only the code paths and interleavings that run. Its report neither proves a root cause nor supplies a patch. A passing rerun does not prove that an intermittent race is gone.

## Solution

Night Shift uses Omega to run the diagnostic, persist its evidence, and summarize the conflicting accesses. For a race attributable to a test and one implementation file, an opt-in Repair Agent can ask a model for a candidate. The Verifier runs that candidate against the unchanged tests in a restricted container, without a model. A definitive code failure can feed one bounded correction back to Repair. In monitor mode, Night Shift repeats diagnostics without requesting repairs.

The morning report separates the baseline result, candidate, verification verdict, and missing or inconclusive checks. You decide whether to apply a patch; Night Shift never does.

## Architecture

```mermaid
flowchart LR
    Entry["CLI or overnight scheduler"] --> O["Omega orchestration"]
    O --> I["Investigator: reproduce and summarize"]
    I -->|"trusted fixture"| G["Host Go race detector"]
    I -->|"external package diagnostic"| P["Restricted Podman container"]
    I -.->|"optional read-only observations"| S["SonarQube Cloud"]
    I -->|"eligible race and live repair enabled"| R["Repair Agent"]
    R -.->|"free route only"| M["OpenRouter"]
    R -->|"saved single-file candidate"| V["Verifier"]
    V -->|"build, test, race x10, vet"| P
    V -.->|"bounded feedback on a code failure"| R
    O <-->|"checkpoints, snapshots, leases, budgets"| DB[("SQLite")]
    O --> E["Morning report, events, and artifacts"]
    DB --> D["Loopback dashboard"]
    E --> D
```

The bundled fixture runs `go test -race -count=1 ./...` in a temporary copy. A deterministic parser classifies the result before the Investigator summarizes it; the model cannot run commands or decide the outcome. Repair consumes saved evidence rather than rerunning the diagnostic. The Verifier checks the baseline and candidate fingerprints. Local Docker is an explicit alternative to Podman for one-shot external runs and verification, not for overnight sessions.

SQLite (`.omega/night-shift/checkpoints.sqlite`) records completed stages, source snapshots, and request reservations. Overnight scheduling uses Omega interval keys and a durable local queue. `runs/<id>/events.jsonl` provides a timeline; `go-race-*.json` contains bounded stdout and stderr, process exit status or signal, timestamps, and parsed evidence. Runtime state is ignored by Git.

## Features and supported repository limitations

| Feature | Scope |
| --- | --- |
| Reproduce and explain a race | Bundled counter on host Go, or one trusted local Go package per investigation in a restricted container. External summaries are scripted. |
| Propose and verify a repair | One implementation file, evidence tied to an executed Go test, unchanged tests, and at most two model requests per investigation. Only the bundled counter has an independent functional contract. |
| Monitor overnight | 1–16 trusted local targets, processed one at a time; monitor mode is keyless unless optional SonarQube observations are enabled. |
| Resume and review | Durable checkpoints, replay of unfinished work, versioned candidates, JSON/Markdown reports, and a loopback dashboard. |

External inputs must be self-contained pure Go packages with Go `Test` functions and a module root containing `go.mod`. Third-party dependencies require a complete preloaded module cache. Workspaces, vendor layouts, `replace` directives, sibling-package imports, native package sources, explicit build tags, `TestMain`, embeds, and `testdata` are not supported. Runtime files outside the package snapshot are not copied. Night Shift does not clone repositories, change the selected checkout, apply patches, or commit, push, or merge.

## Quick start

On Linux, install Node.js 24+ and npm, Go 1.22+ with race-detector support, and a working C compiler for cgo. Night Shift resolves host tools from fixed, root-owned locations such as `/usr/local/go/bin` and `/usr/bin`, not your shell’s `PATH`.

```sh
# One-time setup; npm may need network access to populate its cache.
npm ci
npm run build

# Offline after installation: no API key, model download, or container needed.
NIGHT_SHIFT_PROVIDER=scripted npm run --silent investigate -- --run-key quickstart
```

With a fully populated npm cache you can use `npm ci --offline` for setup. The demo should report `RACE_DETECTED` for `TestConcurrentIncrement` at `counter.go:9`. The underlying Go command exits 1 for the intentional race; the Investigation CLI exits 0 because it obtained a conclusive result. The JSON includes the run ID, exact command, Go status, timing, source frames, raw-output artifact, and summary. A repeated label with the same source and settings reuses the result; choose a new label to run Go again.

| Investigation result | CLI exit | Meaning |
| --- | --- | --- |
| `RACE_DETECTED` | 0 | Complete conflicting-access report captured. |
| `CLEAN` | 0 | Package passed; no race was observed in that run. |
| `TEST_FAILURE`, `BUILD_FAILURE`, `TIMEOUT`, `TOOL_ERROR` | 2 | No conclusive clean or race result; inspect the evidence. |
| Workflow error | 1 | The workflow did not finish. |

For a keyless self-correction demo after the build, run `node --test --test-name-pattern='autonomously corrects' dist/test/recovery.test.js`. It uses scripted candidates and an injected verifier, not live AI or real containers. After [preparing a pinned Podman image](#prepare-a-pinned-container-image), `node --test dist/test/verify-podman.smoke.js` runs real container checks against a handwritten mutex repair and a race-preserving candidate. It does not pull an image or call a model. To see the intentional bare Go failure, run `(cd fixtures/racy-counter && go test -race -count=1 ./...)`.

### Investigation settings

Investigation reads exported variables, not `.env`. The default `scripted` provider gives a deterministic summary through Omega. For the bundled fixture only, `local-chat` can use an already-running, unauthenticated Chat Completions endpoint on loopback.

| Setting | Default | Purpose |
| --- | --- | --- |
| `NIGHT_SHIFT_PROVIDER` | `scripted` | `scripted` or `local-chat`. |
| `NIGHT_SHIFT_MODEL_BASE_URL` | `http://127.0.0.1:11434/v1` | Loopback HTTP(S) endpoint for `local-chat`. |
| `NIGHT_SHIFT_MODEL` | none | Installed local model name; required only for `local-chat`. |
| `NIGHT_SHIFT_GO_TIMEOUT_MS` | `120000` | Timeout per Go attempt (1,000–600,000 ms). |
| `NIGHT_SHIFT_MAX_ATTEMPTS` | `3` | Persisted attempt cap per stage (1–5). |

## Live AI repair setup

Live repair sends source and evidence to OpenRouter. Use only material you are authorized to share. For the full bundled workflow, build Night Shift, [prepare the pinned image](#prepare-a-pinned-container-image), then configure the free route and enter a key in Bash without putting it in shell history:

```sh
npm run build
export NIGHT_SHIFT_REPAIR_PROVIDER=openrouter
export NIGHT_SHIFT_REPAIR_MODEL=openrouter:openrouter/free
read -rsp 'OpenRouter API key: ' OPENROUTER_API_KEY; echo
export OPENROUTER_API_KEY
NIGHT_SHIFT_PROVIDER=scripted npm run --silent night-shift -- --run-key live-demo
unset OPENROUTER_API_KEY
```

Alternatively, `repair` and the one-shot `night-shift` command can load the Night Shift repository’s `.env` when live repair is needed. Exported variables take precedence. Keep credentials out of version control; the configuration names are in [`.env.example`](.env.example). Overnight mode reads the shell environment, not `.env`.

For the bundled fixture, `npm run repair -- --run-id <investigation-run-id>` consumes a completed `RACE_DETECTED` investigation. It records the candidate source, diff, fingerprints, explanation, and attempt metadata after checking syntax with `gofmt`; it does not compile or execute the candidate. `npm run verify -- --repair-id <repair-id>` checks the original published candidate for that repair ID and does not load `.env`. The parent workflow explicitly selects any later candidate version. Repeating a completed step returns the stored result without another model request.

| One-shot result | CLI exit | Meaning |
| --- | --- | --- |
| `CLEAN` | 0 | No race observed in the baseline; no repair attempted. |
| `VERIFIED` | 0 | Candidate passed the restricted checks; review before applying. |
| `REJECTED` | 2 | Candidate failed a check; patch and evidence are retained. |
| `INCONCLUSIVE` | 3 | Investigation or verification could not establish a result. |
| `INCOMPLETE` | 4 | No saved candidate reached verification; see whether the report says it can resume. |

Invalid invocations, active-run conflicts, and interruptions before a report is committed exit 1. Under `runs/<orchestration-id>/` the parent publishes `report.json`, `morning-report.md`, and `events.jsonl`, plus versioned `candidate-<id>.patch` files and `candidate.patch` for the selected version when available. Resumable `INCOMPLETE` runs can publish `incomplete-<invocation>.json` and `.md` instead. Reports distinguish live from scripted inference and list candidate versions, decisions, and checks. The after result is the candidate’s restricted race check, not a second baseline. `NOT_RUN` and `INCONCLUSIVE` are not clean results.

### Prepare a pinned container image

Use a trusted Go image with cgo and a C compiler. Podman is the default: run it **rootless** on Linux (no `sudo`), with subordinate UID/GID mappings and cgroup v2 CPU, memory/swap, and PID controls delegated to your user session. The two setup options below are alternatives. Picking the image is explicit; Night Shift itself never pulls or switches runtimes.

**Podman** (required for overnight monitoring):

```sh
podman pull docker.io/library/golang:1.25-bookworm
export NIGHT_SHIFT_CONTAINER_RUNTIME=podman
id=$(podman image inspect --format '{{.Id}}' docker.io/library/golang:1.25-bookworm)
export NIGHT_SHIFT_VERIFY_IMAGE="sha256:${id#sha256:}"
```

**Or local Linux Docker** at `/var/run/docker.sock` (one-shot use only):

```sh
docker pull docker.io/library/golang:1.25-bookworm
export NIGHT_SHIFT_CONTAINER_RUNTIME=docker
export NIGHT_SHIFT_VERIFY_IMAGE=$(docker image inspect --format '{{.Id}}' docker.io/library/golang:1.25-bookworm)
```

You can skip the pull if your trusted image is already local. A fully qualified `@sha256:…` reference already in the selected local store also works; mutable tags and short names do not. If Podman cannot enforce resource limits, fix the cgroup delegation rather than disabling limits.

| Setting | Default | Purpose |
| --- | --- | --- |
| `NIGHT_SHIFT_CONTAINER_RUNTIME` | `podman` | Select local rootless Podman or opt-in Docker. |
| `NIGHT_SHIFT_VERIFY_IMAGE` | none | Trusted local image ID or fully qualified digest-pinned reference. |
| `NIGHT_SHIFT_VERIFY_TIMEOUT_MS` | `120000` | Timeout per ordinary check (1,000–600,000 ms). |
| `NIGHT_SHIFT_VERIFY_RACE_TIMEOUT_MS` | max of `180000` and ordinary timeout | Timeout for the repeated race check. |

Verification checks integrity and isolation, then runs `go build`, the existing tests, ten race-test repetitions with the required tests seen each time, and `go vet`. Standalone verification writes `runs/<verification-id>/verification.json` and exits 0 (`VERIFIED`), 2 (`REJECTED`), 3 (`INCONCLUSIVE`), or 1 for an invalid invocation or workflow error.

## External Go repository setup

Build Night Shift and [prepare a pinned image](#prepare-a-pinned-container-image), even if you only intend to run the baseline. Point `--repo` at the directory containing `go.mod` and `--package` at a package directory relative to that root (`.` for the root package, not an import path or `./...`). Supply both flags or neither; omitting both selects the bundled fixture. Standalone `investigate`, `repair`, and `verify` are fixture-only.

```sh
NIGHT_SHIFT_PROVIDER=scripted NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=0 \
  npm run --silent night-shift -- --repo /work/my-module --package internal/stats --run-key stats-demo
```

Discovery, builds, tests, race checks, and `go vet` for external packages run in the same restricted, network-disabled container policy; they never fall back to host Go. A trusted host `gofmt` can parse a candidate via stdin without executing it. For third-party dependencies, prepare a trusted image with the complete module cache at `/opt/night-shift/modcache` (including transitive test dependencies and matching checksums), readable by UID 65532, before pinning the image. Night Shift uses `-mod=readonly` and never downloads dependencies.

Night Shift snapshots `go.mod`, optional `go.sum`, and bounded package-local `.go` files without following symlinks. The same checkout, package, bytes, settings, and label reuse durable work. Changing the source or checkout starts a new baseline. Verification uses pinned bytes, not later edits. A successful baseline must actually execute a Go test.

If the diagnostic identifies a repairable race, the example stops before a model request and can report `INCOMPLETE`. To resume that label with live repair, review the selected source and relevant tests for sensitive material, configure the [free OpenRouter route](#live-ai-repair-setup), and rerun with `NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=1`. Ambiguous or multi-file races, and races not attributed to a test, are reported without a repair request.

With a pinned image configured, `node --test dist/test/local-go-podman.smoke.js` after building runs the real container smoke test on three bundled local-package fixtures with scripted repairs. Select `NIGHT_SHIFT_CONTAINER_RUNTIME=docker` to run it against local Docker instead. The smoke test neither pulls an image nor contacts a model service.

## Overnight monitoring configuration

Copy [`overnight.example.json`](overnight.example.json) to `overnight.json` outside the monitored checkouts. Replace the example paths with absolute local module roots and relative package paths. Give each target a unique `name`. Local `overnight*.json` files are Git-ignored; `overnight*.example.json` templates are kept.

| Config field | Default or requirement |
| --- | --- |
| `durationMinutes` | `360` (six hours). |
| `intervalMinutes` | `15`; must be shorter than the session. |
| `mode` | `monitor`, which reserves no model requests. |
| `requestBudget` | `0` in monitor mode; set 1–100 for `live-repair`. |
| `targets` | 1–16 packages and at most 10,000 total package slots. Each has `name`, `repo`, and `package`. |
| `targets[].sonar` | Optional object: `project` is required; `region` (defaults to `eu`), `branch`, and `pathPrefix` are optional. Omit `branch` for the analyzed main branch. |

Use a Linux host that will not suspend, with a [pinned image and rootless Podman](#prepare-a-pinned-container-image). Build and run in a persistent terminal or user-managed service:

```sh
npm run build
export NIGHT_SHIFT_CONTAINER_RUNTIME=podman
# NIGHT_SHIFT_VERIFY_IMAGE must already point to the pinned local image.
NIGHT_SHIFT_PROVIDER=scripted NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=0 \
  npm run --silent night-shift:overnight -- --session-key overnight-local-01 --config ./overnight.json
```

Without a `sonar` scope, the example needs no service credentials. To poll SonarQube for a target, set its scope and export `NIGHT_SHIFT_SONAR_TOKEN` securely in the shell; never put tokens in JSON. The target scope is independent of the one-shot SonarQube environment flags. For optional live overnight repair, start a new session with `"mode": "live-repair"` and a positive `requestBudget`. Export `NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=1` and `OPENROUTER_API_KEY` before every launch. The two-request-per-investigation cap still applies, and a recurring unchanged race links back to its original repair attempt instead of requesting another.

At the defaults, each package has 24 planned slots starting immediately. Each due check pins or resumes a snapshot and runs a fresh diagnostic even when source has not changed. Downtime and overruns can leave missed slots; Night Shift does not backdate or replay them against later source. The deadline stops admission of new work; bounded cleanup may continue. A finished session exits 0 with at least one conclusive Go result or 2 without one. Inspect the report to assess coverage; the exit code is not proof that all checks ran.

The final JSON names `runs/<session-id>/morning-report.md`, `report.json`, and `events.jsonl`, which link to individual diagnostics. Compare actual times and container-backed diagnostics with planned slots before treating a report as evidence of continuous monitoring. For a finished monitor-only session without SonarQube observations, `node scripts/archive-overnight.mjs <session-id>` exports a private `runs/<session-id>-submission.tar.gz` with reports, events, diagnostic artifacts, and `SHA256SUMS`. The script does not export SQLite or environment files, or rewrite the original evidence. It checks for known credentials; still review the archive before sharing. For accelerated testing, `npm run build && node --test dist/test/overnight.test.js` uses a fake clock and injected responses, and is not execution evidence for a real overnight session.

## Dashboard setup

From the Night Shift checkout on Linux with Node.js 24+:

```sh
npm ci
npm run dashboard:build
npm run dashboard
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173); stop it with `Ctrl+C`. The dashboard does not launch or resume monitoring, run Go or containers, or call a model or SonarQube. It reads local SQLite in read-only mode and displays linked evidence from `runs/`. A fresh checkout shows an empty state. Active sessions refresh every 10 seconds; historical ones can be refreshed manually. Use the session selector and timeline to inspect diagnostics, patches, retries, and verification. The Morning report panel downloads published Markdown and JSON when they pass local evidence checks. Not every standalone step publishes a morning report. Keep it on loopback: it has no authentication and artifacts can contain private source.

`npm test` includes dashboard API tests. Use `npm run dashboard:test` for frontend tests or `npm run dashboard:coverage` for frontend coverage.

## Crash recovery and pull-the-plug demonstration

Use a development copy, not a running monitoring checkout. For completed-run deduplication, run the same command twice and compare the returned run IDs:

```sh
NIGHT_SHIFT_PROVIDER=scripted npm run --silent investigate -- --run-key resume-demo
NIGHT_SHIFT_PROVIDER=scripted npm run --silent investigate -- --run-key resume-demo
```

For a controlled pull-the-plug demo that signals only its own test worker:

```sh
npm run build
node --test --test-name-pattern='recovers after SIGKILL' dist/test/investigate.test.js
```

The integration test waits for the Go result to be checkpointed, kills the worker, simulates expiry of its lease, and checks that a new worker resumes at the Investigator with the original run ID. A third invocation confirms there is no repeat diagnostic or model work. Committed stages are reused; an uncommitted check may run again. Go timeouts retry within the persisted per-stage budget.

- **One-shot:** `SIGINT`/`SIGTERM` releases leases and cancels pending waits. After a real `SIGKILL`, allow up to 15 seconds from the last renewal, then restart with the same command to reuse committed work and retry deadlines. Labels are 1–64 letters, digits, dots, underscores, or hyphens and start with a letter or digit. Use a new label for a new baseline; changing only verification settings can reuse investigation and repair under a new parent record.
- **Overnight:** `SIGINT`/`SIGTERM` pauses the session, writes an interim report, and exits 130. After a hard kill, wait up to 15 seconds for the lease. The same session key and settings resume the original window or reprint a finished report, never reset the clock. An interrupted pinned check can resume on the same bytes; a legacy start without a snapshot is failed rather than rerun against newer source.
- **Repair:** An unchanged, malformed, truncated or syntactically invalid candidate, or a definitive build, regression, race or vet rejection can trigger one correction. Identical rejected source is not verified again. Invalid credentials, bad configuration and infrastructure failures stop automatic recovery. A transient provider error uses exponential backoff with jitter. `NIGHT_SHIFT_RETRY_INITIAL_MS` defaults to `15000` (1–30,000 ms); local delay caps at 30 seconds. A longer valid `Retry-After` is followed only within the persisted four-minute retry window, which also bounds the remaining request time. Candidate corrections do not wait for provider backoff.

## SonarQube integration and quality gates

**For a monitored Go project:** SonarQube Cloud is optional, read-only runtime context. Use an already analyzed Cloud project and a personal access token with **Browse** permission. Night Shift reads [branch metadata](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiproject_branches/api_project_branches_list), [open and confirmed Go reliability issues](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search), and [analysis history](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiproject_analyses/api_project_analyses_search). It does not create projects, trigger scans, upload checkout contents to SonarQube, or change issue status. Pull request analysis is not supported; a named branch never silently falls back to the main branch.

With the pinned image configured, run from the Night Shift checkout in Bash:

```sh
npm run build
export NIGHT_SHIFT_SONAR_ENABLED=1
export NIGHT_SHIFT_SONAR_PROJECT_KEY=your-org_your-go-project
export NIGHT_SHIFT_SONAR_REGION=eu   # eu, us, or au; defaults to eu
# Optional: select an already analyzed branch, or omit for the main branch.
# export NIGHT_SHIFT_SONAR_BRANCH=main
# Optional: module path relative to the SonarQube analysis base directory.
# export NIGHT_SHIFT_SONAR_PATH_PREFIX=services/collector
read -rsp 'SonarQube Cloud token: ' NIGHT_SHIFT_SONAR_TOKEN; echo
export NIGHT_SHIFT_SONAR_TOKEN
NIGHT_SHIFT_PROVIDER=scripted NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=0 \
  npm run --silent night-shift -- --repo /work/your-go-module --package internal/stats --run-key sonar-demo
unset NIGHT_SHIFT_SONAR_TOKEN NIGHT_SHIFT_SONAR_ENABLED
```

The example makes no live model requests. It can exit 4 for a repairable race because external-source consent is off. SonarQube receives only the required query and bearer token at the official HTTPS endpoint for the selected region. Night Shift examines up to four issue pages and keeps up to 24 selected-package findings; incomplete reads can produce partial observations and do not block the local workflow. A new run key collects a fresh observation; a resumed run uses saved evidence. Set `NIGHT_SHIFT_SONAR_ENABLED=0` or unset it to disable one-shot polling.

The report separates local race and verification outcomes from static findings and the observed quality gate. Correlation matches full module-relative paths after removing any configured prefix; line overlap is not proof of causation. Revision comparison uses Git `HEAD`, not working-tree bytes. A known mismatch is disclosed and findings are withheld from Repair; unknown revision status is not a match. With separate source-upload consent, repair context can include up to four validated findings for the selected file, but not tokens, headers, raw responses, or upstream messages. Neither a passing gate nor `VERIFIED` closes a SonarQube issue; confirm that separately after analysis of the intended change.

**For Night Shift itself:** The [GitHub Actions workflow](.github/workflows/sonar.yml) runs offline tests and dashboard coverage, checks that LCOV points to the original TypeScript sources, and runs a SonarQube Cloud scan using the CI secret `SONAR_TOKEN`. The [scanner configuration](sonar-project.properties) waits for the project’s quality gate. This CI gate is distinct from both external project observations and local candidate verification.

## Execution evidence

These are distinct runs, not stages of one demonstration. The artifact paths below refer to local, Git-ignored run output; they are not files shipped with a fresh clone.

| Run | Status and observed result | Local evidence |
| --- | --- | --- |
| `rehearsal-30m-01`, 20 Dec 2026 | **Completed monitor-only rehearsal.** Twelve diagnostics in 30 minutes: six each for `tally` and `stats`, zero missed slots. All twelve reproduced a race. No repair requests or SonarQube observations. | `runs/9885edd7-6046-4cf7-b3f5-e26abda723f6/morning-report.md` and `report.json` in that directory. |
| `live-demo-01`, 19 Dec 2026 | **Historical live repair, verified.** The bundled counter reproduced a race. The first OpenRouter attempt was unchanged; the second proposed a mutex patch. Local Podman passed build, tests, ten race repetitions and vet. The patch was not applied automatically. | `runs/6d69dbab-a2c0-409f-b962-430b3f241b86/morning-report.md` and `candidate.patch`; `runs/9c266cb6-61e4-4a50-9a68-e7270901669d/verification.json`. |
| `m6-job-leases-cli`, 20 Dec 2026 | **Historical external live attempt, incomplete.** The race was reproduced, but the first repair attempt timed out and the second was interrupted. No candidate was verified. | `runs/31dafb9f-dcf9-4ebe-b9fc-65113cf3cbf5/morning-report.md`. |
| `demo-6h15m-01`, 21 Dec 2026 | **Completed 6 hours 15 minutes of monitoring.** All **75/75 investigations** completed across **25 intervals** and **3 packages**, with no recorded manual interventions or missed checks. | `runs/0e2e5a5f-aac6-4701-b595-13c0f9f41ab8/`: `morning-report.md`, `report.json`, and `events.jsonl`. |

The completed session ran from `2026-12-21T10:17:23.452Z` to `2026-12-21T16:32:23.456Z` (6 hours, 15 minutes, 0.004 seconds). Its **427 timestamped events** matched SQLite and were cross-checked against the consolidated reports, all 75 individual reports and their Go captures. There were **50 race-positive investigations** (`tally`: 25; `stats`: 25) and **25 clean investigations** (`workledger`: 25). Five distinct conflict signatures accounted for five first observations and **113 recurring observations**; a recurrence is another sighting of a known signature, not a separate defect.

The session was **monitoring only**: 75 scripted Investigator invocations interpreted genuine `go test -race` output, with **zero live inference**, repair attempts or candidate verification. The historical `live-demo-01` above is a separate OpenRouter repair demonstration for one pinned fixture candidate; neither the overnight run nor the rehearsal makes a live-repair claim. The checked public export (`public-evidence.tar.gz` and its SHA-256 checksum) is kept outside the checkout until publication. The private archive and SQLite recovery backup are not for publication.

## Privacy, isolation and model usage controls

- **Source handling:** External snapshots omit `.git`, `.env`, and the rest of the checkout. Snapshot bytes, local diagnostics, diffs, and SQLite state can still contain private source. Review them before sharing. The bundled fixture source, test, and structured evidence are sent only when you invoke live fixture repair. External repair requires explicit opt-in and sends the selected file, bounded excerpts of relevant tests, and structured evidence. External investigation and verification make no model requests.
- **Execution boundary:** Candidate code never executes on the host. Containers have no network, application credentials, or runtime socket. They run as non-root with no added capabilities, no-new-privileges and seccomp, a read-only root filesystem and source, and bounded executable tmpfs for temporary binaries and cache. CPU, memory/swap, PID, time, and output limits apply. Missing isolation controls return an inconclusive result rather than weakening the restrictions. Use trusted source and trusted images.
- **Model budget:** OpenRouter repair uses `openrouter/free` with zero maximum prices and no paid fallback or nested provider retries. Standalone Repair makes at most one request per invocation; only the parent automatically regenerates. The shared cap is two per investigation, including interrupted reservations. Overnight live repair also has a session budget. Each request has a 180-second limit, a 128 KiB response cap, and a 5,120-token generation cap. It requests 1,024 reasoning tokens, leaving room for 4,096 visible tokens if the upstream honors the budget. [OpenRouter can translate this to effort](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens); the free router does not guarantee a hard reasoning cap. A response ending with `finish_reason: length` is recorded as `OUTPUT_TRUNCATED`, not published as a candidate. Reports count reservations even when a response was lost and sum only usage the provider actually reported.

## Technology stack and development tools

| Tool | Role |
| --- | --- |
| Node.js, TypeScript, npm, SQLite | CLI, policies, reports, and durable local state. |
| FutureAGI Omega | Agent workflows and scheduling, informed by the [crash-safe workflow](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow/) and [nightly scheduled agent](https://docs.futureagi.com/docs/omega/cookbook/41-nightly-scheduled-agent/) cookbooks. |
| Go, `gofmt`, Podman | Race diagnostics, candidate syntax checks, and isolated verification; local Docker is optional for one-shot runs. |
| React, Vite, Tailwind CSS, Vitest, c8 | Dashboard, frontend tests, and coverage reporting. |
| OpenRouter, SonarQube Cloud | Opt-in live repair inference and read-only runtime static-analysis context, respectively. SonarQube also provides this repository’s CI analysis. |
| Tirion and ChatGPT | AI-assisted development and documentation; neither is a Night Shift runtime requirement. |

Run `npm test` for the offline suite or `npm run test:coverage` for the terminal summary and TypeScript-mapped `coverage/lcov.info`. These commands do not need model credentials or a container runtime; the real-container smoke tests are separate.

## Known limitations and future improvements

- Race detection is dynamic. A passing test run, even with ten repetitions or a passing SonarQube gate, does not establish concurrency correctness. Better targeted reproducers and broader independent functional checks would improve confidence.
- Analysis is limited to supported local Go packages, and repairs are limited to one file. Multi-package layouts, multi-file proposals, and more hermetic dependency preparation are possible future work, not current capabilities.
- The scheduler runs locally and checks one package at a time. Suspend, downtime, or long checks can create gaps. A durable service deployment and clearer coverage alerts would help operators account for them.
- The free model route can be unavailable, rate-limited, or return unusable output. Manual review and application remain required; the dashboard is intended for local use, not shared authenticated hosting.

## MIT licence

Released under the [MIT License](LICENSE). Copyright © 2026 Harbinder Singh.
