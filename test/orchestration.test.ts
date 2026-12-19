import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../src/persistence/checkpoints.js";
import { unavailable } from "../src/verify/checks.js";
import { runInvestigation } from "../src/workflow/investigate.js";
import { runNightShift } from "../src/workflow/night-shift.js";
import { exampleSecret, investigatorModel, observedUsage, pipelineOptions, repairModel } from "./helpers/orchestration-fixtures.js";
import { syntheticCapture, syntheticExecutor } from "./helpers/verify-executors.js";

const fixture = fileURLToPath(new URL("../../fixtures/racy-counter", import.meta.url));
const unexpected = () => { assert.fail("A completed or skipped stage should not execute"); };
async function setup(t: TestContext, outcome?: Parameters<typeof pipelineOptions>[1]) {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-parent-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(fixture, join(dir, "fixture"), { recursive: true });
  return { dir, ...await pipelineOptions(dir, outcome) };
}

const forbiddenWork = () => ({
  diagnostic: async () => unexpected(), investigatorProvider: investigatorModel(unexpected),
  repairProvider: repairModel(unexpected), executor: syntheticExecutor(async () => unexpected()),
});

void test("runs the real Omega parent and all three children, writes safe reports, and reuses a completed run", async (t) => {
  const options = await setup(t);
  const original = await readFile(join(options.fixtureDir, "counter.go"));
  const executed: string[] = [];
  const report = await runNightShift({ ...options, executor: syntheticExecutor(async (request) => {
    executed.push(request.stage);
    return { ...syntheticCapture(request), stderr: `raw container output ${exampleSecret}` };
  }) });
  assert.equal(report.outcome, "VERIFIED", JSON.stringify(report.failure));
  assert.deepEqual(executed, ["isolation", "build", "test", "race", "vet"]);
  assert.deepEqual(report.completedStages, ["investigate", "repair", "verify", "report"]);
  assert.equal(report.currentStage, "done");
  assert.equal(report.resumable, false);
  assert.equal(report.completedAt, report.reportedAt);
  assert.equal(report.durationMs, Date.parse(report.reportedAt) - Date.parse(report.startedAt));
  assert.deepEqual(report.diagnostic, { before: "RACE_DETECTED", after: "CLEAN" });
  assert.equal(report.investigation.locations[0]?.file, "counter.go");
  assert.equal(report.investigation.locations[0]?.line, 9);
  assert.match(report.investigation.summary!, /counter.go:9.*\[redacted\]/);
  assert.deepEqual(report.investigation.usage, observedUsage);
  assert.match(report.repair?.rootCause ?? "", /without synchronization/);
  assert.equal(report.repair?.strategy, "Use a mutex around increments.");
  assert.equal(report.repair?.attempts[0]?.actualModel, "offline/mutex:free");
  assert.deepEqual(report.repair?.attempts[0]?.usage, observedUsage);
  assert.equal(report.verification?.raceTestRepetitions, 10);
  assert.equal(report.verification?.stages.length, 6);
  assert.ok(report.investigationId && report.repairId && report.verificationId && report.repair?.patchArtifact && report.verification?.artifact);
  const absolute = (path: string) => join(options.dir, path);
  const json = await readFile(absolute(report.artifacts.json), "utf8");
  const markdown = await readFile(absolute(report.artifacts.markdown), "utf8");
  const events = await readFile(absolute(report.artifacts.events), "utf8");
  assert.deepEqual(JSON.parse(json), report);
  assert.match(markdown, /VERIFIED.*counter\.go:9.*mutex.*inputTokens: 80/s);
  assert.match(markdown, /Review the patch.*applying it manually/s);
  assert.ok(![json, markdown, events].some((text) => text.includes(exampleSecret) || text.includes("raw container output")));
  assert.match(await readFile(absolute(report.repair.patchArtifact), "utf8"), /^--- a\/counter.go\n\+\+\+ b\/counter.go/m);
  const parsedEvents = events.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(parsedEvents.every((event) => event.runId === report.orchestrationId && new Date(event.timestamp).toISOString() === event.timestamp));
  assert.deepEqual(parsedEvents.filter(({ event }) => event === "orchestration.stage.started").map(({ stage }) => stage), ["investigate", "repair", "verify"]);
  assert.deepEqual(await readFile(join(options.fixtureDir, "counter.go")), original);
  using db = new DatabaseSync(options.database);
  assert.equal(db.prepare("SELECT verification_status FROM repairs").get()?.verification_status, "VERIFIED");
  assert.equal(db.prepare("SELECT final_outcome FROM orchestrations").get()?.final_outcome, "VERIFIED");
  for (const path of [report.artifacts.json, report.artifacts.markdown, report.repair.patchArtifact, report.verification.artifact]) await rm(absolute(path));
  const cached = await runNightShift({ ...options, ...forbiddenWork(), loadRepairEnvironment: unexpected });
  assert.deepEqual(cached, report);
  assert.equal(await readFile(absolute(report.artifacts.json), "utf8"), json);
  assert.equal(await readFile(absolute(report.artifacts.markdown), "utf8"), markdown);
  assert.equal(await readFile(absolute(report.artifacts.events), "utf8"), events);
  assert.equal(JSON.parse(await readFile(absolute(report.verification.artifact), "utf8")).outcome, "VERIFIED");
  assert.equal(db.prepare("SELECT invocations FROM orchestrations").get()?.invocations, 1);
});

void test("clean and failed investigations report without invoking Repair or Verifier", async (t) => {
  for (const [baseline, expected] of [["CLEAN", "CLEAN"], ["BUILD_FAILURE", "INCONCLUSIVE"], ["TOOL_ERROR", "INCONCLUSIVE"]] as const) {
    await t.test(baseline, async (sub) => {
      const options = await setup(sub, baseline);
      const report = await runNightShift({ ...options, repairProvider: repairModel(unexpected), executor: syntheticExecutor(async () => unexpected()),
        loadRepairEnvironment: unexpected,
      });
      assert.equal(report.outcome, expected);
      assert.deepEqual(report.diagnostic, { before: baseline, after: "NOT_RUN" });
      assert.equal(report.failure?.code ?? null, baseline === "CLEAN" ? null : baseline);
      assert.deepEqual(report.completedStages, ["investigate", "report"]);
      assert.deepEqual([report.repair, report.verification, report.repairId, report.verificationId], [null, null, null, null]);
      using db = new DatabaseSync(options.database);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repairs").get()?.count, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_runs").get()?.count, 0);
    });
  }
});

void test("preserves the diagnostic checkpoint if the Investigator model fails", async (t) => {
  const options = await setup(t);
  const report = await runNightShift({ ...options,
    investigatorProvider: investigatorModel(() => { throw new Error(exampleSecret); }), repairProvider: repairModel(unexpected),
  });
  assert.equal(report.outcome, "INCONCLUSIVE");
  assert.equal(report.failure?.code, "investigation_failed");
  assert.equal(report.diagnostic.before, "RACE_DETECTED");
  assert.equal(report.investigation.summary, null);
  assert.ok(report.investigation.artifact);
  assert.ok(!JSON.stringify(report).includes(exampleSecret));
});

void test("records a provider failure and resumes the same repair only on the next invocation", async (t) => {
  const options = await setup(t);
  let calls = 0;
  const failed = await runNightShift({ ...options, repairProvider: repairModel(() => {
    calls++;
    throw new Error(`Untrusted upstream message ${exampleSecret}`);
  }), executor: syntheticExecutor(async () => unexpected()) });
  assert.equal(calls, 1);
  assert.equal(failed.outcome, "INCOMPLETE");
  assert.equal(failed.failure?.code, "unavailable");
  assert.equal(failed.currentStage, "repair");
  assert.equal(failed.resumable, true);
  assert.equal(failed.completedAt, null);
  assert.equal(failed.verificationId, null);
  assert.deepEqual(failed.completedStages, ["investigate"]);
  assert.equal(failed.repair?.attempts[0]?.status, "unavailable");
  assert.match(await readFile(join(options.dir, failed.artifacts.markdown), "utf8"), /same run key and settings to resume/);
  assert.ok(!JSON.stringify(failed).includes(exampleSecret));
  using db = new DatabaseSync(options.database);
  const row = db.prepare("SELECT status, final_outcome, current_stage, completed_at FROM orchestrations").get()!;
  assert.deepEqual({ ...row }, { status: "interrupted", final_outcome: null, current_stage: "repair", completed_at: null });
  const checkpointRow = db.prepare("SELECT checkpoint_json FROM orchestration_checkpoints ORDER BY seq DESC LIMIT 1").get()!;
  assert.deepEqual(JSON.parse(String(checkpointRow.checkpoint_json)).nextNodeIds, ["repair"]);
  const resumed = await runNightShift({ ...options, diagnostic: async () => unexpected(), investigatorProvider: investigatorModel(unexpected) });
  assert.equal(resumed.outcome, "VERIFIED");
  assert.equal(resumed.invocation, 2);
  assert.equal(resumed.orchestrationId, failed.orchestrationId);
  assert.equal(resumed.investigationId, failed.investigationId);
  assert.equal(resumed.repairId, failed.repairId);
  assert.deepEqual(resumed.repair?.attempts.map(({ status }) => status), ["unavailable", "succeeded"]);
});

void test("stops at the existing repair budget and caches exhausted INCOMPLETE", async (t) => {
  const options = await setup(t);
  let calls = 0;
  const failing = { ...options, repairProvider: repairModel(() => { calls++; throw new Error("fake provider outage"); }) };
  const first = await runNightShift(failing);
  const second = await runNightShift(failing);
  const third = await runNightShift({ ...options, ...forbiddenWork() });
  assert.equal(calls, 2);
  assert.equal(first.resumable, true);
  assert.equal(second.resumable, false);
  assert.equal(second.outcome, "INCOMPLETE");
  assert.match(second.failure?.reason ?? "", /attempt budget is exhausted/);
  assert.equal(second.verificationId, null);
  assert.deepEqual(third, second);
});

void test("preserves rejected repairs and distinguishes verification infrastructure failures", async (t) => {
  for (const outcome of ["REJECTED", "INCONCLUSIVE"] as const) await t.test(outcome, async (sub) => {
    const options = await setup(sub);
    const executed: string[] = [];
    const result = await runNightShift({ ...options, executor: syntheticExecutor(async (request) => {
      executed.push(request.stage);
      if (request.stage !== "build") return syntheticCapture(request);
      return outcome === "REJECTED" ? { ...syntheticCapture(request), exitCode: 1, stderr: "mock build failure" }
        : unavailable("The pinned runtime is unavailable.");
    }) });
    assert.equal(result.outcome, outcome);
    assert.deepEqual(executed, ["isolation", "build"]);
    assert.equal(result.failure?.code, "build");
    assert.match(result.failure?.reason ?? "", outcome === "REJECTED" ? /compilation failed/ : /runtime is unavailable/);
    assert.equal(result.diagnostic.after, "NOT_RUN");
    assert.deepEqual(result.verification?.checksNotRun, ["test", "race", "vet"]);
    assert.ok(result.repair?.candidateDirectory && result.repair.patchArtifact);
    assert.match(await readFile(join(options.dir, result.repair.candidateDirectory, "counter.go"), "utf8"), /sync.Mutex/);
    assert.deepEqual(await runNightShift({ ...options, ...forbiddenWork() }), result);
  });
});

void test("reports a missing repair key without reserving a model call", async (t) => {
  const options = await setup(t);
  const { repairProvider: _offline, ...withoutProvider } = options;
  const report = await runNightShift({ ...withoutProvider, loadRepairEnvironment: () => ({}), executor: syntheticExecutor(async () => unexpected()) });
  assert.equal(report.outcome, "INCOMPLETE");
  assert.equal(report.failure?.code, "key");
  assert.equal(report.resumable, true);
  assert.deepEqual(report.repair?.attempts, []);
  assert.equal(report.verificationId, null);
});

void test("does not resume a blocked non-free repair", async (t) => {
  const options = await setup(t);
  let calls = 0;
  const report = await runNightShift({ ...options, repairProvider: {
    ...options.repairProvider,
    async generate() { calls++; return { content: "must not be accepted", usage: { costUsd: 0.01 } }; },
  } });
  assert.equal(calls, 1);
  assert.equal(report.outcome, "INCOMPLETE");
  assert.equal(report.failure?.code, "price");
  assert.equal(report.resumable, false);
  assert.equal(report.verificationId, null);
  assert.equal(report.repair?.attempts[0]?.status, "price");
  assert.deepEqual(await runNightShift({ ...options, ...forbiddenWork() }), report);
});

void test("does not switch verification identity if the sealed candidate changes during an interruption", async (t) => {
  const options = await setup(t);
  new CheckpointStore(options.database).close();
  using db = new DatabaseSync(options.database);
  db.exec(`CREATE TRIGGER interrupt_candidate_check BEFORE INSERT ON verification_checkpoints WHEN NEW.seq = 2
    BEGIN SELECT RAISE(ABORT, 'test interruption during verification'); END;`);
  await assert.rejects(runNightShift(options), /interrupted during verify/);
  const parent = db.prepare("SELECT investigation_id, repair_id, verification_id, current_stage FROM orchestrations").get()!;
  assert.equal(parent.current_stage, "verify");
  assert.ok(parent.verification_id);
  await writeFile(join(options.runsDir, String(parent.investigation_id), "repairs", String(parent.repair_id), "counter.go"), "package counter\n");
  db.exec("DROP TRIGGER interrupt_candidate_check");
  const outcome = await runNightShift({ ...options, ...forbiddenWork() });
  assert.equal(outcome.outcome, "INCONCLUSIVE");
  assert.equal(outcome.failure?.code, "verification_inputs_changed");
  assert.equal(outcome.verificationId, parent.verification_id);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_runs").get()?.count, 1);
});

void test("uses additive parent tables on a pre-orchestration database and preserves existing child identities", async (t) => {
  const options = await setup(t);
  const prior = await runInvestigation({ ...options, config: options.investigationConfig, provider: options.investigatorProvider });
  using db = new DatabaseSync(options.database);
  const baseline = db.prepare("SELECT * FROM runs").all();
  db.exec("DROP TABLE orchestration_checkpoints; DROP TABLE orchestrations;");
  const first = await runNightShift({ ...options, diagnostic: async () => unexpected(), investigatorProvider: investigatorModel(unexpected) });
  assert.equal(first.investigationId, prior.runId);
  assert.equal(first.outcome, "VERIFIED");
  assert.deepEqual(db.prepare("SELECT * FROM runs").all(), baseline);
  const second = await runNightShift({ ...options, diagnostic: async () => unexpected(), investigatorProvider: investigatorModel(unexpected),
    repairProvider: repairModel(unexpected), verifyConfig: { ...options.verifyConfig, timeoutMs: options.verifyConfig.timeoutMs + 1 },
  });
  assert.equal(second.outcome, "VERIFIED");
  assert.notEqual(second.orchestrationId, first.orchestrationId);
  assert.notEqual(second.configurationFingerprint, first.configurationFingerprint);
  assert.equal(second.investigationId, first.investigationId);
  assert.equal(second.repairId, first.repairId);
  assert.notEqual(second.verificationId, first.verificationId);
});

function worker(t: TestContext, dir: string, kind: string, stage: string) {
  const child = fork(fileURLToPath(new URL("./helpers/orchestration-worker.js", import.meta.url)), [dir, kind, stage], { silent: true });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const boundary = Promise.race([
    once(child, "message").then(([message]) => message),
    exit.then(([code, signal]) => { throw new Error(`Worker exited before the crash boundary (${code ?? signal}): ${stderr}`); }),
  ]);
  return { child, exit, boundary };
}

void test("prevents cross-process duplicates and recovers after SIGKILL between parent stages", { timeout: 20_000 }, async (t) => {
  const options = await setup(t);
  const crashed = worker(t, options.dir, "parent.checkpointed", "investigate");
  assert.deepEqual(await crashed.boundary, { kind: "parent.checkpointed", stage: "investigate" });
  await assert.rejects(runNightShift({ ...options, ...forbiddenWork() }), /already active/);
  await assert.rejects(runNightShift({ ...options, ...forbiddenWork(), verifyConfig: { ...options.verifyConfig, timeoutMs: options.verifyConfig.timeoutMs + 1 } }), /already active/);
  assert.equal(crashed.child.kill("SIGKILL"), true);
  assert.deepEqual(await crashed.exit, [null, "SIGKILL"]);
  using db = new DatabaseSync(options.database);
  const { orchestration_id, investigation_id } = db.prepare("SELECT orchestration_id, investigation_id FROM orchestrations").get()!;
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repairs").get()?.count, 0);
  db.exec("UPDATE orchestrations SET lease_expires_ms = 0");
  const report = await runNightShift({ ...options, diagnostic: async () => unexpected(), investigatorProvider: investigatorModel(unexpected) });
  assert.equal(report.outcome, "VERIFIED");
  assert.equal(report.orchestrationId, orchestration_id);
  assert.equal(report.investigationId, investigation_id);
  assert.equal(report.invocation, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM orchestrations").get()?.count, 1);
});

void test("reconciles a committed child after SIGKILL before the parent checkpoint", { timeout: 30_000 }, async (t) => {
  for (const stage of ["investigate", "repair", "verify"] as const) await t.test(stage, async (sub) => {
    const options = await setup(sub);
    const crashed = worker(sub, options.dir, "child.finished", stage);
    assert.deepEqual(await crashed.boundary, { kind: "child.finished", stage });
    assert.equal(crashed.child.kill("SIGKILL"), true);
    assert.deepEqual(await crashed.exit, [null, "SIGKILL"]);
    using db = new DatabaseSync(options.database);
    const row = db.prepare("SELECT * FROM orchestrations").get()!;
    assert.equal(row.current_stage, stage);
    const checkpoint = db.prepare("SELECT checkpoint_json FROM orchestration_checkpoints ORDER BY seq DESC LIMIT 1").get()!;
    assert.deepEqual(JSON.parse(String(checkpoint.checkpoint_json)).nextNodeIds, [stage]);
    assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "succeeded");
    if (stage !== "investigate") assert.equal(db.prepare("SELECT status FROM repairs").get()?.status, "succeeded");
    if (stage === "verify") assert.equal(db.prepare("SELECT status FROM verification_runs").get()?.status, "completed");
    db.exec("UPDATE orchestrations SET lease_expires_ms = 0");
    const recovered = await runNightShift({ ...options, ...forbiddenWork(),
      ...(stage === "investigate" ? { repairProvider: options.repairProvider } : {}),
      ...(stage !== "verify" ? { executor: options.executor } : {}),
    });
    assert.equal(recovered.outcome, "VERIFIED");
    assert.equal(recovered.orchestrationId, row.orchestration_id);
    assert.equal(recovered.investigationId, row.investigation_id);
    if (stage !== "investigate") assert.equal(recovered.repairId, row.repair_id);
    if (stage === "verify") assert.equal(recovered.verificationId, row.verification_id);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_runs").get()?.count, 1);
  });
});

void test("does not repeat a model call after generation is durable but the child checkpoint fails", async (t) => {
  const options = await setup(t);
  new CheckpointStore(options.database).close();
  using db = new DatabaseSync(options.database);
  db.exec(`CREATE TRIGGER interrupt_parent_generation BEFORE INSERT ON repair_checkpoints WHEN NEW.seq = 2
    BEGIN SELECT RAISE(ABORT, 'test interruption after generation'); END;`);
  const report = await runNightShift(options);
  assert.equal(report.outcome, "INCOMPLETE");
  assert.equal(report.resumable, true);
  assert.ok(report.repairId);
  assert.equal(db.prepare("SELECT status FROM repair_attempts").get()?.status, "succeeded");
  assert.equal(db.prepare("SELECT status FROM repairs").get()?.status, "failed");
  db.exec("DROP TRIGGER interrupt_parent_generation");
  const resumed = await runNightShift({ ...options, diagnostic: async () => unexpected(), investigatorProvider: investigatorModel(unexpected),
    repairProvider: repairModel(unexpected), loadRepairEnvironment: unexpected,
  });
  assert.equal(resumed.outcome, "VERIFIED");
  assert.equal(resumed.repairId, report.repairId);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, 1);
});

void test("publishes from SQLite after an interruption at the report checkpoint", async (t) => {
  const options = await setup(t);
  const interrupted = runNightShift({ ...options, onBoundary({ kind, stage }) {
    if (kind === "parent.checkpointed" && stage === "report") throw new Error("test interruption before publication");
  } });
  await assert.rejects(interrupted, /interruption before publication/);
  using db = new DatabaseSync(options.database);
  const row = db.prepare("SELECT status, report_json FROM orchestrations").get()!;
  assert.equal(row.status, "completed");
  const report = await runNightShift({ ...options, ...forbiddenWork() });
  assert.deepEqual(report, JSON.parse(String(row.report_json)));
  assert.deepEqual(JSON.parse(await readFile(join(options.dir, report.artifacts.json), "utf8")), report);
});

void test("rejects an unsafe CLI run key before starting work", () => {
  const path = fileURLToPath(new URL("../src/cli-night-shift.js", import.meta.url));
  const result = spawnSync(process.execPath, [path, "--run-key", "../label"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /npm run night-shift -- --run-key <label>/);
});
