import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../src/persistence/checkpoints.js";
import { captureProcess } from "../src/tools/process.js";
import { loadVerifyConfig } from "../src/verify/config.js";
import { fixturePackage, originalTest } from "../src/verify/integrity.js";
import { functionalTest } from "../src/verify/harness.js";
import { runVerification } from "../src/workflow/verify.js";
import { fixtureExecutor, syntheticCapture, syntheticExecutor } from "./helpers/verify-executors.js";
import { fixtureProvider, seedVerification, trustedCandidates } from "./helpers/verify-fixtures.js";

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-verify-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

void test("runs real Go against pinned handwritten candidates: build, functional tests, race testing, and vet", { timeout: 240_000 }, async (t) => {
  const root = await temp(t);
  const execute = fixtureExecutor(join(root, "go-cache"));
  for (const [name, outcome, lastStage, reason] of [
    ["mutex", "VERIFIED", "vet", null],
    ["atomic", "VERIFIED", "vet", null],
    ["broken", "REJECTED", "build", /compilation failed/],
    ["wrong", "REJECTED", "test", /regression/],
    ["empty", "REJECTED", "test", /regression/],
    ["racy", "REJECTED", "race", /reproduced a data race/],
    ["vet", "REJECTED", "vet", /go vet/],
    ["guarded", "REJECTED", "isolation", /unsupported import/],
  ] as const) await t.test(name, async () => {
    const options = await seedVerification(join(root, name), trustedCandidates[name]);
    assert.equal(options.repair.provider, fixtureProvider);
    const report = await runVerification(options, execute);
    assert.equal(report.outcome, outcome, JSON.stringify(report.stages.at(-1)));
    assert.equal(report.stages.at(-1)?.stage, lastStage);
    assert.equal(report.repairId, options.repairId);
    assert.equal(report.investigationRunId, options.investigationRunId);
    assert.equal(report.originalDiagnosticOutcome, "RACE_DETECTED");
    assert.equal(report.candidateSourceFingerprint, options.repair.candidateSourceFingerprint);
    assert.equal(report.raceTestRepetitions, 10);
    if (reason) assert.match(report.failure!, reason);
    else {
      assert.deepEqual(report.stages.map(({ stage }) => stage), ["integrity", "isolation", "build", "test", "race", "vet"]);
      assert.deepEqual(report.stages.find(({ stage }) => stage === "race")?.testPasses, { [originalTest]: 10, [functionalTest]: 10 });
      assert.deepEqual(report.checksNotRun, []);
    }
    for (const stage of report.stages) assert.ok(Date.parse(stage.endedAt) >= Date.parse(stage.startedAt) && stage.durationMs >= 0);
    assert.equal(await readFile(join(options.fixtureDir, "counter.go"), "utf8"), await readFile(fileURLToPath(new URL("../../fixtures/racy-counter/counter.go", import.meta.url)), "utf8"));
  });
});

void test("rejects missing or inconsistent evidence without handing any source to the executor", async (t) => {
  for (const [label, expected, tamper] of [
    ["changed test", /counter_test.go was modified/, async (o) => writeFile(join(o.candidateDirectory, "counter_test.go"), "package counter\n")],
    ["changed module", /go.mod was modified/, async (o) => writeFile(join(o.candidateDirectory, "go.mod"), "module other\n")],
    ["changed baseline", /Original fixture fingerprint mismatch/, async (o) => writeFile(join(o.fixtureDir, "counter.go"), "package counter\n")],
    ["tampered candidate", /persisted candidate/, async (o) => writeFile(join(o.candidateDirectory, "counter.go"), trustedCandidates.wrong)],
    ["extra file", /exactly/, async (o) => writeFile(join(o.candidateDirectory, "unexpected.go"), "package counter\n")],
    ["missing file", /exactly/, async (o) => rm(join(o.candidateDirectory, "go.mod"))],
    ["symlink", /not a symlink/, async (o) => {
      await rm(join(o.candidateDirectory, "counter_test.go"));
      await symlink(join(o.fixtureDir, "counter_test.go"), join(o.candidateDirectory, "counter_test.go"));
    }],
    ["missing raw investigation", /missing, malformed/, async (o) => rm(join(o.runsDir, o.investigationRunId, o.investigation.evidence.artifact))],
    ["missing generation", /missing its candidate report or durable generation/, async (o) => {
      using db = new DatabaseSync(o.database);
      db.prepare("DELETE FROM repair_attempts WHERE repair_id = ?").run(o.repairId);
    }],
  ] satisfies [string, RegExp, (o: Awaited<ReturnType<typeof seedVerification>>) => Promise<void>][]) await t.test(label, async (sub) => {
    const options = await seedVerification(await temp(sub));
    await tamper(options);
    let called = false;
    const report = await runVerification(options, syntheticExecutor(async (request) => {
      called = true;
      return syntheticCapture(request);
    }));
    assert.equal(called, false);
    assert.equal(report.outcome, "REJECTED");
    assert.match(report.failure!, expected);
    assert.deepEqual(report.checksNotRun, ["build", "test", "race", "vet"]);
  });
});

void test("rejects invalid IDs, unknown repairs and incomplete generations before creating a run", async (t) => {
  const options = await seedVerification(await temp(t));
  await assert.rejects(runVerification({ ...options, repairId: "../unsafe" }), /Invalid repair ID/);
  await assert.rejects(runVerification({ ...options, repairId: randomUUID() }), /not found/);
  using db = new DatabaseSync(options.database);
  db.prepare("UPDATE repairs SET status = 'running' WHERE repair_id = ?").run(options.repairId);
  await assert.rejects(runVerification(options), /not completed/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_runs").get()?.count, 0);
});

void test("does not accept skipped, absent, truncated, or under-repeated test evidence", async (t) => {
  for (const [mode, stop, outcome] of [["skip", "test", "REJECTED"], ["absent", "test", "REJECTED"],
    ["incomplete", "test", "INCONCLUSIVE"], ["short", "race", "REJECTED"]] as const) await t.test(mode, async (sub) => {
    const options = await seedVerification(await temp(sub));
    const report = await runVerification(options, syntheticExecutor(async (request) => syntheticCapture(request, request.stage === stop ? mode : undefined)));
    assert.equal(report.outcome, outcome);
    assert.equal(report.stages.at(-1)?.stage, stop);
  });
});

void test("treats real timeouts, missing executables, output limits, and resource exhaustion as inconclusive", async (t) => {
  for (const [mode, pattern] of [["timeout", /timeout/], ["missing", /could not start/], ["output", /output capture limit/], ["memory", /exhausted a resource/]] as const) {
    await t.test(mode, async (sub) => {
      const options = await seedVerification(await temp(sub));
      const report = await runVerification(options, syntheticExecutor(async (request) => {
        if (request.stage !== "build") return syntheticCapture(request);
        if (mode === "memory") return { ...syntheticCapture(request), stderr: "compile: cannot allocate memory", exitCode: 1 };
        const binary = mode === "missing" ? join(options.dir, "missing-go-executable") : process.execPath;
        const args = mode === "timeout" ? ["-e", "setTimeout(() => {}, 30000)"]
          : mode === "output" ? ["-e", "process.stdout.write('x'.repeat(4096))"] : [];
        return captureProcess(binary, args, { env: {}, timeoutMs: 300, outputLimit: 128 });
      }));
      assert.equal(report.outcome, "INCONCLUSIVE");
      assert.match(report.failure!, pattern);
      assert.equal(report.stages.at(-1)?.stage, "build");
      if (mode === "output") assert.equal(report.stages.at(-1)?.stdout.length, 128);
    });
  }
});

void test("neither runtime falls back to host Go without a pinned image", async (t) => {
  for (const runtime of ["podman", "docker"] as const) await t.test(runtime, async (sub) => {
    const options = await seedVerification(await temp(sub));
    const report = await runVerification({ ...options, config: { ...options.config, runtime } });
    assert.equal(report.execution, `local-${runtime}`);
    assert.equal(report.outcome, "INCONCLUSIVE");
    assert.match(report.failure!, /pinned local Go image/);
    assert.deepEqual(report.checksNotRun, ["build", "test", "race", "vet"]);
  });
});

void test("reuses durable verification, rejects tampering after a pass, and leaves generation evidence unchanged", async (t) => {
  const options = await seedVerification(await temp(t));
  using db = new DatabaseSync(options.database);
  const before = db.prepare("SELECT report_json FROM repairs").get();
  const generation = db.prepare("SELECT * FROM repair_attempts").all();
  const investigation = db.prepare("SELECT * FROM runs").all();
  // Open a pre-verifier database: the migration must restore only verifier schema and default status.
  db.exec("DROP TABLE verification_stages; DROP TABLE verification_checkpoints; DROP TABLE verification_runs; ALTER TABLE repairs DROP COLUMN verification_status;");
  const executor = syntheticExecutor();
  const first = await runVerification(options, executor);
  assert.equal(first.outcome, "VERIFIED");
  const runDir = join(options.runsDir, first.verificationId);
  const logPath = join(runDir, "events.jsonl");
  const reportPath = join(runDir, "verification.json");
  const events = await readFile(logPath, "utf8");
  const artifact = await readFile(reportPath, "utf8");
  assert.deepEqual(JSON.parse(artifact), first);
  assert.ok(events.trim().split("\n").map((line) => JSON.parse(line)).every(({ timestamp, runId }) =>
    new Date(timestamp).toISOString() === timestamp && runId === first.verificationId));
  await rm(reportPath);
  const failIfExecuted = syntheticExecutor(async () => { assert.fail("an already verified candidate was executed"); });
  assert.deepEqual(await runVerification(options, failIfExecuted), first);
  assert.equal(await readFile(logPath, "utf8"), events);
  assert.equal(await readFile(reportPath, "utf8"), artifact);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_runs").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_stages").get()?.count, 6);
  await writeFile(join(options.candidateDirectory, "counter.go"), trustedCandidates.wrong);
  const rejection = await runVerification(options, failIfExecuted);
  assert.equal(rejection.outcome, "REJECTED");
  assert.notEqual(rejection.verificationId, first.verificationId);
  assert.equal(db.prepare("SELECT verification_status FROM repairs").get()?.verification_status, "REJECTED");
  await writeFile(join(options.candidateDirectory, "counter.go"), trustedCandidates.mutex);
  assert.deepEqual(await runVerification(options, failIfExecuted), first);
  const store = new CheckpointStore(options.database);
  try { assert.equal(store.completedRepair(options.investigationRunId)?.verificationStatus, "VERIFIED"); }
  finally { store.close(); }
  assert.deepEqual(db.prepare("SELECT report_json FROM repairs").get(), before);
  assert.deepEqual(db.prepare("SELECT * FROM repair_attempts").all(), generation);
  assert.deepEqual(db.prepare("SELECT * FROM runs").all(), investigation);
  assert.deepEqual(db.prepare("SELECT outcome FROM verification_runs ORDER BY created_at").all().map((row) => row.outcome), ["VERIFIED", "REJECTED"]);
});

void test("guards concurrent verification across configurations and resumes after a hard kill without repeating build", { timeout: 20_000 }, async (t) => {
  const options = await seedVerification(await temp(t));
  const optionsFile = join(options.dir, "options.json");
  await writeFile(optionsFile, JSON.stringify(options));
  const child = fork(fileURLToPath(new URL("./helpers/verify-worker.js", import.meta.url)), [optionsFile], { silent: true });
  const exit = once(child, "exit");
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  const message = await Promise.race([
    once(child, "message").then(([message]) => message as { event: string; workspace: string }),
    exit.then(([code, signal]) => { throw new Error(`Worker exited before build was durably checkpointed (${code ?? signal}): ${stderr}`); }),
  ]);
  assert.equal(message.event, "build-checkpointed");
  t.after(() => rm(message.workspace, { recursive: true, force: true }));
  await assert.rejects(runVerification(options, syntheticExecutor()), /active verification/);
  const differentConfig = { ...options, config: { ...options.config, timeoutMs: options.config.timeoutMs + 1 } };
  await assert.rejects(runVerification(differentConfig, syntheticExecutor()), /active verification/);
  using db = new DatabaseSync(options.database);
  const id = db.prepare("SELECT verification_id FROM verification_runs").get()?.verification_id;
  assert.deepEqual(db.prepare("SELECT stage FROM verification_stages ORDER BY seq").all().map((row) => row.stage), ["integrity", "isolation", "build"]);
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  db.exec("UPDATE verification_runs SET lease_expires_ms = 0");
  const executed: string[] = [];
  const report = await runVerification(options, syntheticExecutor(async (request) => {
    executed.push(request.stage);
    return syntheticCapture(request);
  }));
  assert.equal(report.verificationId, id);
  assert.deepEqual(executed, ["test", "race", "vet"]);
  assert.equal(report.outcome, "VERIFIED");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_runs").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM verification_stages WHERE stage = 'build'").get()?.count, 1);
});

void test("validates image ID and per-check timeout settings without reading credentials", () => {
  const image = "sha256:" + "f".repeat(64);
  assert.deepEqual(loadVerifyConfig({ NIGHT_SHIFT_VERIFY_IMAGE: image, NIGHT_SHIFT_VERIFY_TIMEOUT_MS: "3000", NIGHT_SHIFT_VERIFY_RACE_TIMEOUT_MS: "4000" }),
    { runtime: "podman", image, timeoutMs: 3_000, raceTimeoutMs: 4_000 });
  const qualified = `docker.io/library/golang@${image}`;
  assert.deepEqual(loadVerifyConfig({ NIGHT_SHIFT_CONTAINER_RUNTIME: "docker", NIGHT_SHIFT_VERIFY_IMAGE: qualified }),
    { runtime: "docker", image: qualified, timeoutMs: 120_000, raceTimeoutMs: 180_000 });
  assert.equal(loadVerifyConfig({ NIGHT_SHIFT_CONTAINER_RUNTIME: "podman" }).runtime, "podman");
  for (const invalid of ["golang:latest", "docker.io/library/golang:1.25-bookworm", `golang@${image}`, `--image=${image}`]) {
    assert.throws(() => loadVerifyConfig({ NIGHT_SHIFT_VERIFY_IMAGE: invalid }), /fully qualified image name pinned by digest/);
  }
  for (const invalid of ["", "auto", "/tmp/podman", "Docker"]) {
    assert.throws(() => loadVerifyConfig({ NIGHT_SHIFT_CONTAINER_RUNTIME: invalid }), /must be podman or docker/);
  }
  for (const timeout of ["999", "600001", "1e4", "invalid"]) {
    assert.throws(() => loadVerifyConfig({ NIGHT_SHIFT_VERIFY_TIMEOUT_MS: timeout }), /between 1000 and 600000/);
  }
  assert.equal(fixturePackage, "nightshift.example/racy-counter");
});
