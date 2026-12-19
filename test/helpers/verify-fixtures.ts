import { randomUUID } from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../../src/persistence/checkpoints.js";
import { sha256, unifiedPatch } from "../../src/repair/candidate.js";
import { readFixture } from "../../src/tools/go-race.js";
import type { InvestigationReport, RepairOutput, RepairReport } from "../../src/types.js";
import { loadVerifyConfig } from "../../src/verify/config.js";
import { fixturePackage, originalTest } from "../../src/verify/integrity.js";

export const fixtureProvider = "test-fixture-handwritten";
const lockingCounter = `package counter
import "sync"
type Counter struct { mu sync.Mutex; value int }
func (c *Counter) Increment() { c.mu.Lock(); defer c.mu.Unlock(); c.value++ }
`;

// Handwritten contract fixtures, not responses from the Repair Agent or any model.
export const trustedCandidates = {
  mutex: lockingCounter,
  broken: lockingCounter.replace("c.value++", "c.value = undefinedValue"),
  wrong: lockingCounter.replace("c.value++", "c.value += 2"),
  empty: lockingCounter.replace("c.value++", ""),
  vet: lockingCounter + "\nfunc copyCounter(c Counter) Counter { return c }\n",
  atomic: `package counter
import "sync/atomic"
type Counter struct { value atomic.Int64 }
func (c *Counter) Increment() { c.value.Add(1) }
`,
  racy: `package counter
import "sync/atomic"
type Counter struct { value atomic.Int64; racy int }
func (c *Counter) Increment() { c.value.Add(1); c.racy++ }
`,
  guarded: `package counter
import "os"
type Counter struct { value int }
func (c *Counter) Increment() { os.Exit(0) }
`,
};

export async function seedVerification(dir: string, candidate = trustedCandidates.mutex) {
  const ids = { investigationRunId: randomUUID(), repairId: randomUUID() };
  const { investigationRunId, repairId } = ids;
  const fixtureDir = join(dir, "fixture");
  const runsDir = join(dir, "runs");
  const database = join(dir, "checkpoints.sqlite");
  await cp(fileURLToPath(new URL("../../../fixtures/racy-counter", import.meta.url)), fixtureDir, { recursive: true });
  const fixture = await readFixture(fixtureDir);
  const source = fixture.files.find(({ name }) => name === "counter.go")!.contents.toString();
  const runDir = join(runsDir, investigationRunId);
  const candidateDirectory = join(runDir, "repairs", repairId);
  await mkdir(candidateDirectory, { recursive: true });
  for (const { name, contents } of fixture.files) await writeFile(join(candidateDirectory, name), name === "counter.go" ? candidate : contents);
  const time = new Date().toISOString();
  const artifact = `go-race-${randomUUID()}.json`;
  const frames = [{ file: "counter.go", line: 9, function: `${fixturePackage}.(*Counter).Increment()` }];
  const investigation: InvestigationReport = {
    runId: investigationRunId, summary: "Controlled fixture: baseline race evidence.",
    evidence: {
      issue: fixture.issue, outcome: "RACE_DETECTED", failure: null, artifact, command: ["go", "test", "-race", "-count=1", "./..."],
      startedAt: time, endedAt: time, durationMs: 1, exitCode: 1, signal: null,
      races: [{ package: fixturePackage, test: originalTest, accesses: [
        { operation: "read", goroutine: "goroutine 1", frames }, { operation: "write", goroutine: "goroutine 2", frames },
      ] }],
    },
  };
  await writeFile(join(runDir, artifact), JSON.stringify({ evidence: investigation.evidence, stdout: "WARNING: DATA RACE\n", stderr: "", exitCode: 1 }));
  const output: RepairOutput = { candidateSource: candidate, rootCause: "Test fixture", repairStrategy: "Test fixture", explanation: "Handwritten test fixture.", potentialRisks: [] };
  const repair: RepairReport = {
    ...ids, ...output, candidateDirectory, originalFixtureDigest: fixture.issue.sourceDigest, originalSourceFingerprint: sha256(source),
    candidateSourceFingerprint: sha256(candidate), unifiedPatch: unifiedPatch(source, candidate), generatedAt: time,
    provider: fixtureProvider, requestedModel: "none:test-fixture", actualModel: null, usage: null, verificationStatus: "PENDING",
  };
  new CheckpointStore(database).close();
  using db = new DatabaseSync(database);
  db.prepare(`INSERT INTO runs (run_id, run_key, workflow_version, fixture_digest, config_fingerprint, status, report_json, created_at, updated_at)
    VALUES (?, ?, 'test-fixture', ?, 'test-fixture', 'succeeded', ?, ?, ?)`)
    .run(investigationRunId, investigationRunId, fixture.issue.sourceDigest, JSON.stringify(investigation), time, time);
  db.prepare(`INSERT INTO repairs (repair_id, investigation_run_id, workflow_version, provider, requested_model, status, attempts, report_json, created_at, updated_at)
    VALUES (?, ?, 'test-fixture', ?, ?, 'succeeded', 1, ?, ?, ?)`)
    .run(repairId, investigationRunId, repair.provider, repair.requestedModel, JSON.stringify(repair), time, time);
  db.prepare(`INSERT INTO repair_attempts (repair_id, attempt, status, output_json, started_at, ended_at)
    VALUES (?, 1, 'succeeded', ?, ?, ?)`).run(repairId, JSON.stringify(output), time, time);
  db.prepare(`INSERT INTO repair_checkpoints (repair_id, seq, omega_run_id, checkpoint_json, created_at)
    VALUES (?, 1, ?, ?, ?)`).run(repairId, randomUUID(), JSON.stringify({ completedNodeIds: ["repair-result"] }), time);
  return { dir, ...ids, fixtureDir, database, runsDir, candidateDirectory, repair, investigation, config: loadVerifyConfig({}) };
}
