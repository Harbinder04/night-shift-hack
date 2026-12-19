import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { loadConfig } from "../../src/config.js";
import { readFixture } from "../../src/tools/go-race.js";
import type { DiagnosticOutcome, RaceEvidence, RepairOutput, RepairUsage } from "../../src/types.js";
import { loadVerifyConfig } from "../../src/verify/config.js";
import { fixturePackage, originalTest } from "../../src/verify/integrity.js";
import { syntheticExecutor } from "./verify-executors.js";
import { trustedCandidates } from "./verify-fixtures.js";

export const observedUsage: RepairUsage = { inputTokens: 80, outputTokens: 25, totalTokens: 105 };
export const exampleSecret = `sk-or-v1-${"a".repeat(64)}`;
const normalOutput: RepairOutput = {
  rootCause: "The counter increment reads and writes shared state without synchronization.",
  repairStrategy: "Use a mutex around increments.",
  explanation: "Serialize accesses that mutate the counter.",
  potentialRisks: [],
  candidateSource: trustedCandidates.mutex,
};

export const investigatorModel = (respond = () => ({ content: `Go reproduced a race at counter.go:9. ${exampleSecret}`, usage: observedUsage })) =>
  functionModel({ id: "test-orchestration-investigator", billing: "free", respond });
export const repairModel = (respond = () => ({ content: JSON.stringify(normalOutput), metadata: { servedModel: "offline/mutex:free" }, usage: observedUsage })) =>
  functionModel({ id: "test-orchestration-repair", billing: "free", respond });

export async function pipelineOptions(dir: string, outcome: DiagnosticOutcome = "RACE_DETECTED") {
  const fixtureDir = join(dir, "fixture");
  const fixture = await readFixture(fixtureDir);
  return {
    fixtureDir, fixture, database: join(dir, "checkpoints.sqlite"), runsDir: join(dir, "runs"), cacheDir: join(dir, "cache"), runKey: "overnight-01",
    investigationConfig: loadConfig({ NIGHT_SHIFT_MAX_ATTEMPTS: "1" }), verifyConfig: loadVerifyConfig({}),
    investigatorProvider: investigatorModel(), repairProvider: repairModel(), executor: syntheticExecutor(),
    async diagnostic(_fixture: typeof fixture, { runDir }: { runDir: string }) {
      await mkdir(runDir, { recursive: true });
      const timestamp = new Date().toISOString();
      const frames = [{ file: "counter.go", line: 9, function: `${fixturePackage}.(*Counter).Increment()` }];
      const race = outcome === "RACE_DETECTED";
      const evidence: RaceEvidence = {
        issue: fixture.issue, outcome, races: race ? [{ package: fixturePackage, test: originalTest, accesses: [
          { operation: "read", goroutine: "goroutine 1", frames }, { operation: "write", goroutine: "goroutine 2", frames },
        ] }] : [], artifact: `go-race-${randomUUID()}.json`, command: ["go", "test", "-race", "-count=1", "./..."],
        startedAt: timestamp, endedAt: timestamp, durationMs: 2, exitCode: outcome === "CLEAN" ? 0 : 1, signal: null,
        failure: outcome === "BUILD_FAILURE" ? "build-failed" : outcome === "TOOL_ERROR" ? "unexpected-output" : null,
      };
      await writeFile(join(runDir, evidence.artifact), JSON.stringify({ evidence, exitCode: evidence.exitCode, stderr: "", stdout: race ? "WARNING: DATA RACE\n" : "" }));
      return evidence;
    },
  };
}
