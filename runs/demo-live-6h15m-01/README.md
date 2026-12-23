# Overnight run evidence: `demo-live-6h15m-01`

The timestamped [execution log](events.jsonl) is the submission artifact.
The [morning report](morning-report.md) and [JSON report](report.json) summarize
what the application recorded. All timestamps are UTC.

## Execution

- **Started:** `2026-12-22T19:48:31.040Z`
- **Planned end:** `2026-12-23T02:03:31.040Z`
- **Actual end:** `2026-12-23T02:03:31.045Z`
- **Elapsed:** 6 h 15 min 0.005 s (22,500,005 ms)

Night Shift ran in `live-repair` mode, scheduling scripted investigations of
`tally`, `stats`, and `workledger` every 15 minutes. The 438 ledger entries
(sequences 502–939) record a single start and a single scheduled end, with no
recorded pause, resume, missed slot, or manual intervention. Each of the 25
scheduled intervals produced diagnostics for all three targets. This is evidence
of one continuous autonomous session, including scheduled waits; the application
log cannot independently attest to anyone's physical presence at the machine.

## Results

- **Investigations:** 75 diagnostics (25 per target), 50 `RACE_DETECTED` and 25
  `CLEAN`. The ledger has 74 `investigation.completed` events and one
  `investigation.failed` event: `tally` produced a race diagnostic, but its
  repair stopped after a second rate limit.
- **Live repair:** Four OpenRouter requests were recorded against a budget of
  four. Both `tally` attempts and the first `stats` attempt were rate-limited.
  The automatic `stats` retry succeeded with
  `nvidia/nemotron-3.5-super-vl:free` (3,297 provider-reported tokens). Later
  repair skips are preserved in the ledger (37 duplicate findings and 11
  session-budget skips); scheduled diagnostics continued.
- **Verification:** The `stats` candidate was `VERIFIED` in local Podman.
  Integrity, isolation, build, tests, race checks, and vet passed; all ten
  `TestParallelObservations` race repetitions were clean. No checks were
  omitted. No `tally` candidate was available to verify. The verified patch
  was not applied to the monitored source tree.

## Provenance, redactions, and integrity

The log and both reports are byte-for-byte copies of the completed session's
original files. They were screened for credentials, personal paths, and
sensitive data; **no content redactions were needed**. Relative `runs/<UUID>/`
references are retained as recorded. The referenced child artifacts, raw model
traffic, patches, local configuration, and checkpoint state are not included in
this public directory. The original private evidence remains unchanged.

The runtime writes to `runs/<session UUID>/`, not to `runs/<session key>/`.
This label-named directory is a static publication copy, not a runtime output
location, even when the same session key is supplied to the application.

From this directory, verify the four published files with:

```sh
sha256sum --check SHA256SUMS
```
