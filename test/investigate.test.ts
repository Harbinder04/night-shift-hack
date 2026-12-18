import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { readFixture } from "../src/tools/go-race.js";
import type { InvestigationReport, RaceEvidence } from "../src/types.js";
import { runInvestigation } from "../src/workflow/investigate.js";

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-investigation-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtureDir = fileURLToPath(new URL("../../fixtures/racy-counter", import.meta.url));
  return {
    dir, fixtureDir,
    fixture: await readFixture(fixtureDir),
    config: loadConfig({}),
    database: join(dir, "checkpoints.sqlite"),
    cacheDir: join(dir, "go-cache"),
    runsDir: join(dir, "runs"),
  };
}

function worker(t: TestContext, dir: string, mode: "crash" | "resume" | "cached") {
  const child = fork(fileURLToPath(new URL("./helpers/worker.js", import.meta.url)), [dir, mode], { silent: true });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const message = Promise.race([
    once(child, "message").then(([value]) => value as { type: string; report?: InvestigationReport }),
    exit.then(([code, signal]) => { throw new Error(`Worker ${mode} exited before sending a message (${code ?? signal}): ${stderr}`); }),
  ]);
  return { child, exit, message };
}

void test("recovers after SIGKILL and skips a completed run in a new process", { timeout: 150_000 }, async (t) => {
  const options = await setup(t);
  const first = worker(t, options.dir, "crash");
  assert.equal((await first.message).type, "investigator-started");
  await assert.rejects(runInvestigation(options), /already running/);
  assert.ok(first.child.kill("SIGKILL"));
  assert.deepEqual(await first.exit, [null, "SIGKILL"]);

  const db = new DatabaseSync(options.database);
  let originalRunId: string;
  try {
    const row = db.prepare("SELECT run_id, diagnose_attempts FROM runs").get();
    assert.equal(typeof row?.run_id, "string");
    originalRunId = String(row?.run_id);
    assert.equal(row?.diagnose_attempts, 1);
    assert.equal(db.prepare("SELECT next_json FROM checkpoints ORDER BY seq DESC LIMIT 1").get()?.next_json, '["investigate"]');
    db.exec("UPDATE runs SET lease_expires_ms = 0"); // Simulate elapsed lease time after confirming the kill.
  } finally { db.close(); }

  const resumed = worker(t, options.dir, "resume");
  const { report } = await resumed.message;
  assert.ok(report);
  assert.deepEqual(await resumed.exit, [0, null]);
  assert.equal(report.runId, originalRunId);
  assert.equal(report.evidence.outcome, "RACE_DETECTED");
  assert.deepEqual(report.evidence.command, ["go", "test", "-race", "-count=1", "./..."]);
  assert.equal(report.evidence.exitCode, 1);
  assert.equal(report.evidence.races[0]?.test, "TestConcurrentIncrement");
  assert.ok(report.evidence.races.flatMap((race) => race.accesses).some((access) => access.frames.some((frame) => frame.file === "counter.go")));
  assert.match(report.summary, /Go reproduced a data race in TestConcurrentIncrement/);
  assert.equal((await readFixture(options.fixtureDir)).issue.sourceDigest, options.fixture.issue.sourceDigest);

  const runDir = join(options.runsDir, report.runId);
  const log = join(runDir, "events.jsonl");
  const before = await readFile(log, "utf8");
  const restarted = worker(t, options.dir, "cached");
  assert.deepEqual((await restarted.message).report, report);
  assert.deepEqual(await restarted.exit, [0, null]);
  assert.equal(await readFile(log, "utf8"), before);
  assert.deepEqual((await readdir(runDir)).sort(), ["events.jsonl", report.evidence.artifact]);
  const artifact = JSON.parse(await readFile(join(runDir, report.evidence.artifact), "utf8"));
  assert.match(artifact.stdout, /WARNING: DATA RACE/);
  assert.equal(typeof artifact.stderr, "string");
  const events = before.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter(({ event }) => event === "diagnostic.started").length, 1);
  assert.equal(events.filter(({ event }) => event === "run.resumed").length, 1);
  assert.ok(events.every(({ timestamp, runId }) => runId === report.runId && new Date(timestamp).toISOString() === timestamp));
});

void test("persists bounded timeout attempts and assigns a unique ID to a new run key", async (t) => {
  const options = await setup(t);
  let calls = 0;
  const timedOut = async (): Promise<RaceEvidence> => ({
    issue: options.fixture.issue, outcome: "TIMEOUT", failure: "timeout", races: [],
    artifact: `timeout-${++calls}.json`, command: ["go", "test", "-race", "-count=1", "./..."],
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 1000, exitCode: null, signal: "SIGKILL",
  });
  const config = { ...options.config, maxStageAttempts: 2 };
  const report = await runInvestigation({ ...options, config, diagnostic: timedOut });
  assert.equal(report.evidence.outcome, "TIMEOUT");
  assert.equal(calls, 2);
  const db = new DatabaseSync(options.database, { readOnly: true });
  try { assert.equal(db.prepare("SELECT diagnose_attempts FROM runs").get()?.diagnose_attempts, 2); }
  finally { db.close(); }
  const another = await runInvestigation({ ...options, config, diagnostic: timedOut, runKey: "new-run" });
  assert.notEqual(another.runId, report.runId);
  assert.equal(calls, 4);
});
