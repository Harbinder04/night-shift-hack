# Night Shift

**You sleep. We reproduce, repair and verify.**

Milestone 1 investigates Go data races in a bundled, deliberately racy counter fixture. It does not monitor arbitrary repositories, repair code, change tests, schedule runs, push, or merge.

## Run locally

Prerequisites: Node.js 24+ and npm, Go 1.22+ on a race-detector-supported platform, and a working C compiler for cgo. The default provider needs no API key, model download, or paid service. The workflow and process-group timeout handling are tested on Linux.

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

## Architecture and evidence

Omega runs `go test -race -count=1 ./...` in a temporary copy of the trusted fixture. The Go process uses no shell, disables module/toolchain downloads, and captures at most 1 MiB combined stdout and stderr. The deterministic parser classifies the result and extracts race findings before Omega calls the Investigator. The model summarizes those findings; it does not decide the outcome or have access to the command runner. A future Repair Agent would consume the evidence and return a candidate diff without touching the original repository. A future Verifier Agent would compare baseline and patched results independently in isolated workspaces, using unchanged tests.

SQLite at `.omega/night-shift/checkpoints.sqlite` records the workflow's successful stage boundaries synchronously, using the pattern from Omega's [crash-safe workflow cookbook](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow/). Like the [nightly scheduled agent cookbook](https://docs.futureagi.com/docs/omega/cookbook/41-nightly-scheduled-agent/), Night Shift uses a stable key to avoid scheduling the same work twice, but does not add a scheduler. Each new workflow gets a UUID; the same UUID identifies the report, log, and evidence after resume. JSONL events go to `runs/<run-id>/events.jsonl`. The `go-race-*.json` artifacts alongside it contain stdout, stderr, subprocess exit code/signal, timestamps, duration, and parsed evidence. Runtime files are ignored by Git. The SonarQube configuration and GitHub Actions workflow are unchanged.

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

Run the complete suite with `npm test`. To see the expected bare Go failure, run `(cd fixtures/racy-counter && go test -race -count=1 ./...)`.

## Configuration

Export settings from [`.env.example`](.env.example) as needed; the application does not load the existing `.env` automatically. The default `scripted` provider gives a deterministic summary through the real Omega runtime. Optional `local-chat` uses an already-running, unauthenticated Chat Completions endpoint on a loopback address.

| Setting | Default | Purpose |
| --- | --- | --- |
| `NIGHT_SHIFT_PROVIDER` | `scripted` | `scripted` or `local-chat` |
| `NIGHT_SHIFT_MODEL_BASE_URL` | `http://127.0.0.1:11434/v1` | Loopback HTTP(S) URL for `local-chat` |
| `NIGHT_SHIFT_MODEL` | none | Installed local model name; required only for `local-chat` |
| `NIGHT_SHIFT_GO_TIMEOUT_MS` | `120000` | Timeout per Go attempt (1,000–600,000 ms) |
| `NIGHT_SHIFT_MAX_ATTEMPTS` | `3` | Persisted cap per stage (1–5) |
