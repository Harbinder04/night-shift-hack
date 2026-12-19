# Night Shift

**You sleep. We reproduce, repair and verify.**

Night Shift investigates Go data races in a bundled, deliberately racy counter fixture. It can propose a repair in a separate directory and verify it in a restricted Linux container. It does not monitor arbitrary repositories, alter fixtures or tests, schedule runs, push, or merge.

## Run locally

Prerequisites: Node.js 24+ and npm, Go 1.22+ on Linux with race-detector support, and a working C compiler for cgo. Night Shift resolves host tools from fixed, root-owned system paths (for example `/usr/local/go/bin` or `/usr/bin`), not from your shell's `PATH`. The default provider needs no API key, model download, or paid service.

```sh
npm ci
npm run build
npm run --silent investigate
```

The CLI prints a JSON report with the run ID, outcome, exact command, Go exit status, UTC start and end timestamps, duration, conflicting accesses and source frames, raw-output artifact name, and Investigator summary. The fixture should yield `RACE_DETECTED` for `TestConcurrentIncrement` at `counter.go:9`. Go itself exits 1 when it detects the intentional race.

| Outcome | Meaning |
| --- | --- |
| `RACE_DETECTED` | The detector emitted a complete conflicting-access report |
| `CLEAN` | A package passed and the detector did not report a race in this run |
| `TEST_FAILURE` | Tests failed without a complete race report |
| `BUILD_FAILURE` | Go reported a package build or setup failure |
| `TIMEOUT` | The diagnostic reached its configured wall-clock limit |
| `TOOL_ERROR` | The tool could not start, was interrupted or output-limited, or produced inconclusive output |

The CLI exits 0 for `RACE_DETECTED` and `CLEAN`, 2 for the other diagnostic outcomes, and 1 if the workflow itself cannot finish. A clean result does not prove the code is race-free.

## Run the full Night Shift

With the repair credentials and pinned local verification image configured as described below, run:

```sh
npm run build
npm run night-shift -- --run-key demo
```

One parent Omega workflow calls Investigation, Repair, and Verification directly. A clean investigation skips Repair and Verification and requires neither a repair API key nor a container runtime. A detected race starts Repair; only a saved candidate proceeds to Verification. The parent can give the Repair Agent bounded corrective feedback and ask for one replacement without confirmation. The individual `investigate`, `repair`, and `verify` commands still work on their own.

The CLI prints the unified report as JSON (use `npm run --silent night-shift -- --run-key demo` for JSON without npm's banner). Under `runs/<orchestration-id>/`, it writes `report.json`, `morning-report.md`, `events.jsonl`, `candidate-<id>.patch` for each published version, and `candidate.patch` for the selected version. An `INCOMPLETE` run that can resume writes `incomplete-<invocation>.json` and `.md` instead. Reports include each attempt, candidate, verdict, retry decision and timing; they distinguish live from offline repair inference and automatic recovery from manual continuation. Request counts include reservations whose responses were not recorded; token totals include only usage the providers reported. The after diagnostic is the selected candidate's restricted race check, not a second baseline investigation; `NOT_RUN` and `INCONCLUSIVE` are not clean results.

| Result | Exit | Meaning |
| --- | --- | --- |
| `CLEAN` | 0 | No race observed in the baseline diagnostic; no repair was attempted. |
| `VERIFIED` | 0 | The pinned candidate passed the existing restricted checks. Review it before applying it. |
| `REJECTED` | 2 | The candidate did not pass a check. The candidate and evidence remain available for review. |
| `INCONCLUSIVE` | 3 | Investigation or verification did not establish a result. Review the diagnostics and check setup. |
| `INCOMPLETE` | 4 | Repair did not produce a saved candidate. The report says whether it can resume. |

Invalid invocations, active-run conflicts, and interruptions before a report is committed exit 1. Run labels are 1–64 letters, digits, dots, underscores, or hyphens and must start with a letter or digit. The same label, fixture, and settings reuse the same orchestration. Controlled shutdown (`SIGINT`/`SIGTERM`) cancels pending waits and releases leases. After `SIGKILL`, allow up to 15 seconds from the last lease renewal before restarting. Restart with the same command to reuse committed work and any outstanding retry deadline. A request whose response was lost still counts against the budget; an uncommitted verification check can run again. Completed reports describe recorded evidence, not a recheck of later workspace edits. For a new baseline, choose a new label. Changing only verification settings can reuse the investigation and repair under a new parent record.

### Automatic recovery

- An unchanged, malformed, truncated, or syntactically invalid candidate can trigger a fresh attempt. So can a definitive build, regression, race-detector, or vet rejection. Feedback uses failure codes and a bounded projection of diagnostic locations or recognized test results, not raw logs or provider error bodies.
- The limit is **two Repair model requests per investigation**, including standalone requests, restarts and reserved requests interrupted before a response. No nested provider retries or paid fallback. Repeated source already rejected for a code defect is not verified again. Invalid credentials, bad configuration, and verification infrastructure failures stop automatic recovery.
- A temporary provider failure uses exponential backoff with jitter. Export `NIGHT_SHIFT_RETRY_INITIAL_MS` to set the initial delay (default `15000`, allowed `1`–`30000` ms). Local delays cap at 30 seconds; a longer valid `Retry-After` is honored if the request can still start before the four-minute retry deadline. The retry request uses at most the remaining time. Candidate corrections do not wait for provider congestion backoff.
- Candidate source, fingerprints and verification attempts are retained separately. Unpublished source that passed safe extraction is stored as SQLite evidence, not executed. `verify --repair-id` still selects the original published candidate for that repair ID. The parent selects later versions explicitly.

Night Shift does not apply patches, schedule runs, push, or merge. Candidate execution remains restricted to the configured verifier. Historical successful reports keep their original schema and artifacts after the additive database migration.

## Architecture and evidence

Omega runs `go test -race -count=1 ./...` in a temporary copy of the trusted fixture. The Go process uses no shell, disables module/toolchain downloads, and captures at most 1 MiB combined stdout and stderr. The deterministic parser classifies the result and extracts race findings before Omega calls the Investigator. The model summarizes those findings; it does not decide the outcome or have access to the command runner. The Repair Agent consumes the completed report and the pinned source and test context without rerunning the diagnostic. The Verifier checks the stored baseline evidence and candidate fingerprints, then builds and tests the candidate in isolation using the unchanged tests. It does not call a model.

SQLite at `.omega/night-shift/checkpoints.sqlite` records the workflow's successful stage boundaries synchronously, using the pattern from Omega's [crash-safe workflow cookbook](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow/). Like the [nightly scheduled agent cookbook](https://docs.futureagi.com/docs/omega/cookbook/41-nightly-scheduled-agent/), Night Shift uses a stable key to avoid scheduling the same work twice, but does not add a scheduler. Each new workflow gets a UUID; the same UUID identifies the report, log, and evidence after resume. JSONL events go to `runs/<run-id>/events.jsonl`. The `go-race-*.json` artifacts alongside it contain stdout, stderr, subprocess exit code/signal, timestamps, duration, and parsed evidence. Runtime files are ignored by Git.

## Demonstrate resume and crash recovery

Run this pair to demonstrate completed-run deduplication. Both invocations return the same run ID and report; the second adds no diagnostic or model work. Use a different `--run-key` label to deliberately start a new workflow with the same fixture and settings.

```sh
npm run --silent investigate -- --run-key demo
npm run --silent investigate -- --run-key demo
```

For a reproducible crash while the Investigator is running, use the integration test:

```sh
npm run build
node --test --test-name-pattern='recovers after SIGKILL' dist/test/investigate.test.js
```

The test waits for the Go result to be checkpointed, sends `SIGKILL`, then simulates the dead worker's lease expiring. It starts a new process, checks that it resumes at the Investigator with the original run ID, and restarts once more with guards that fail if either Go or the model is called. On a real hard kill, allow up to 15 seconds from the last lease refresh before rerunning the same command. Only work that did not reach a durable checkpoint can be replayed. Go timeouts retry within the persisted per-stage attempt budget; a workflow error can be retried manually within that budget.

Run the complete offline suite with `npm test`, or use `npm run test:coverage` for a terminal summary and `coverage/lcov.info` mapped to the TypeScript source. The coverage command runs the same tests without model credentials or a container runtime. To see the expected bare Go failure, run `(cd fixtures/racy-counter && go test -race -count=1 ./...)`.

## Generate a repair candidate

After `npm run build`, use a completed `RACE_DETECTED` investigation's `runId`:

```sh
npm run repair -- --run-id <investigation-run-id>
```

Repair loads the investigation from SQLite, checks the pinned fixture fingerprint, and groups conflicting accesses into one request. Both `repair` and `night-shift` load the repository's `.env` via Node only when live repair generation is needed; exported variables take precedence. Set `NIGHT_SHIFT_REPAIR_PROVIDER=openrouter`, `NIGHT_SHIFT_REPAIR_MODEL=openrouter:openrouter/free`, and `OPENROUTER_API_KEY` locally. A live generation sends the fixture source, test, and structured evidence to OpenRouter directly. There is no paid fallback. Standalone `repair` makes at most one request per invocation; only the parent can automatically regenerate. Both share the two-request limit. Each request has a 180-second deadline, a 5,120-token generation cap, and a 128 KiB HTTP response cap. It requests a 1,024-token reasoning budget, leaving room for 4,096 visible tokens when the upstream honors it. [OpenRouter can translate the budget to effort](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) for models that only support effort; the free router does not guarantee a hard reasoning cap. The request never sends both settings.

A candidate contains only a replacement `counter.go` plus unchanged copies of `counter_test.go` and `go.mod` under `runs/<investigation-run-id>/repairs/<repair-id>/`. Night Shift checks syntax with `gofmt` but does not compile or execute the candidate. The report and SQLite record include the candidate source, unified diff, source fingerprints, explanation, and model details. SQLite records the finish reason and input, output, and reasoning tokens when reported, even for rejected attempts. A reply ending with `finish_reason: length` is recorded as `OUTPUT_TRUNCATED` and never published as a candidate, even if reasoning consumed the entire generation and there is no visible text. Verification remains `PENDING`. Repeating the command returns the stored candidate without an API key or another request once complete; interrupted runs reuse a generation that reached SQLite. The repair tests use scripted responses or a fake HTTP transport, never a live provider.

## Verify a repair candidate

Run `npm run verify -- --repair-id <repair-id>` after building. Export the settings below in your shell; `verify` does not load `.env`. Podman is the default and must run **rootless** on Linux, with subordinate UID/GID mappings and cgroup v2 CPU, memory/swap, and PID controls delegated to the user session. Do not use `sudo` for Podman. Docker is opt-in and uses the local Linux daemon at `/var/run/docker.sock`; Docker is not required for Podman.

Prepare a trusted Go image with cgo and a C compiler. The examples allow the pull as an explicit setup step, then pin the local image ID (the commands for the two runtimes are alternatives):

```sh
# Podman (default)
podman pull docker.io/library/golang:1.25-bookworm
export NIGHT_SHIFT_CONTAINER_RUNTIME=podman
id=$(podman image inspect --format '{{.Id}}' docker.io/library/golang:1.25-bookworm)
export NIGHT_SHIFT_VERIFY_IMAGE="sha256:${id#sha256:}"

# Docker (only if you use Docker instead)
docker pull docker.io/library/golang:1.25-bookworm
export NIGHT_SHIFT_CONTAINER_RUNTIME=docker
export NIGHT_SHIFT_VERIFY_IMAGE=$(docker image inspect --format '{{.Id}}' docker.io/library/golang:1.25-bookworm)
```

You can also use a fully qualified name with a `@sha256:…` digest, already present in the selected runtime's local store. Mutable tags and short names are not accepted. Verification never pulls an image or switches runtimes. If Podman cannot enforce resource limits, check your user session's cgroup delegation; the verifier does not disable the limits to get a result.

| Setting | Default | Purpose |
| --- | --- | --- |
| `NIGHT_SHIFT_CONTAINER_RUNTIME` | `podman` | Select local rootless Podman or local Docker (`docker`) |
| `NIGHT_SHIFT_VERIFY_IMAGE` | none | Trusted local image ID or fully qualified digest-pinned name |
| `NIGHT_SHIFT_VERIFY_TIMEOUT_MS` | `120000` | Timeout per ordinary check (1,000–600,000 ms) |
| `NIGHT_SHIFT_VERIFY_RACE_TIMEOUT_MS` | `180000` or the ordinary timeout, whichever is larger | Timeout for the repeated race check |

Stages check integrity and isolation, then run `go build`, regression and functional tests, ten race-test repetitions, and `go vet`. The container has no network, application credentials, or runtime socket. It runs as a non-root UID with no added capabilities, no-new-privileges, and seccomp. Source and the container root filesystem are read-only; a bounded executable tmpfs holds the compiler cache and temporary race-test binaries. Each stage has CPU, memory/swap, PID, time, and output limits. An unavailable runtime, image, or isolation control yields `INCONCLUSIVE`; generated code never runs on the host. Results are saved as `runs/<verification-id>/verification.json`. Exit codes are 0 (`VERIFIED`), 2 (`REJECTED`), 3 (`INCONCLUSIVE`), and 1 for an invalid invocation or a workflow error. A verified result is evidence from these checks, not proof that no race is possible.

Run `npm test` for the offline suite and `npm run test:coverage` for coverage. For an offline self-correction demonstration, run `npm run build` followed by `node --test --test-name-pattern='autonomously corrects' dist/test/recovery.test.js`. It exercises two candidate versions, including a race-preserving rejection, through Omega with trusted test fixtures and an injected verifier. After preparing the image with Podman, run `node --test dist/test/verify-podman.smoke.js` to exercise real rootless containers with the handwritten mutex repair and race-preserving candidate. The smoke test makes no model requests and never pulls images.

## Investigation configuration

Export investigation settings from [`.env.example`](.env.example) as needed; the investigation command does not load `.env` automatically. The default `scripted` provider gives a deterministic summary through the real Omega runtime. Optional `local-chat` uses an already-running, unauthenticated Chat Completions endpoint on a loopback address.

| Setting | Default | Purpose |
| --- | --- | --- |
| `NIGHT_SHIFT_PROVIDER` | `scripted` | `scripted` or `local-chat` |
| `NIGHT_SHIFT_MODEL_BASE_URL` | `http://127.0.0.1:11434/v1` | Loopback HTTP(S) URL for `local-chat` |
| `NIGHT_SHIFT_MODEL` | none | Installed local model name; required only for `local-chat` |
| `NIGHT_SHIFT_GO_TIMEOUT_MS` | `120000` | Timeout per Go attempt (1,000–600,000 ms) |
| `NIGHT_SHIFT_MAX_ATTEMPTS` | `3` | Persisted cap per stage (1–5) |
