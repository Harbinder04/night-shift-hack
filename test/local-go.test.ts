import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../src/persistence/checkpoints.js";
import { readLocalSnapshot } from "../src/tools/local-snapshot.js";
import { classifyCheck } from "../src/verify/checks.js";
import { runNightShift } from "../src/workflow/night-shift.js";
import { runRepair } from "../src/workflow/repair.js";
import { runVerification } from "../src/workflow/verify.js";
import { fixedSource, localExecutor, localOptions, offlineRepair, prepareRepo, projects, reply, testEvents, type Project } from "./helpers/local-go.js";

const forbidden = () => assert.fail("Unexpected execution or model request");
async function setup(t: TestContext, project: Project) {
  const dir = await mkdtemp("/tmp/night-shift-local-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await prepareRepo(dir, project);
  return { dir, ...localOptions(dir, project) };
}

void test("external workflow selects implementation and tests from three distinct package inventories", async (t) => {
  for (const project of projects) await t.test(project.module, async (sub) => {
    const options = await setup(sub, project);
    const { repo } = options;
    const originals = Object.fromEntries(await Promise.all(["go.mod", project.file, project.tests].map(async (file) => [file, await readFile(join(repo, file), "utf8")])));
    const correct = await fixedSource(project);
    const calls: string[] = [];
    const executor = localExecutor(project, { seen: calls });
    let requests = 0;
    const report = await runNightShift({ ...options, executor, repairProvider: offlineRepair((request) => {
      requests++;
      const input = JSON.stringify(request.messages);
      assert.ok(input.includes(project.file));
      assert.ok(input.includes(project.test));
      assert.ok(!input.includes("counter.go") && !input.includes(repo));
      return reply(correct);
    }) });
    assert.equal(report.outcome, "VERIFIED", JSON.stringify(report.failure));
    assert.equal(report.schemaVersion, 3);
    assert.equal(report.package?.importPath, project.importPath);
    assert.deepEqual(report.package?.requiredTests, [project.test]);
    assert.equal(report.repair?.targetFile, project.file);
    assert.equal(report.verification?.stages.find(({ stage }) => stage === "race")?.testPasses?.[project.test], 10);
    assert.deepEqual(calls, ["discovery", "discovery", "isolation", "diagnose", "isolation", "build", "test", "race", "vet"]);
    assert.equal(requests, 1);
    const patch = await readFile(join(options.runsDir, report.orchestrationId, "candidate.patch"), "utf8");
    assert.ok(patch.startsWith(`--- a/${project.file}\n+++ b/${project.file}\n`));
    for (const [file, source] of Object.entries(originals)) assert.equal(await readFile(join(repo, file), "utf8"), source);
    const storedCandidate = join(options.runsDir, report.investigationId!, "repairs", report.repair!.candidateId!);
    assert.equal(await readFile(join(storedCandidate, project.tests), "utf8"), originals[project.tests]);
    const repeated = await runNightShift({ ...options, executor: { ...executor, execute: forbidden }, repairProvider: offlineRepair(forbidden) });
    assert.deepEqual(repeated, report);
    await assert.rejects(runRepair({ ...options, investigationRunId: report.investigationId! }), /through night-shift/);
    await assert.rejects(runVerification({ ...options, repairId: report.repairId!, config: options.verifyConfig }, executor), /through night-shift/);
    // Use the pinned baseline even after the checkout is changed; reject candidate tampering before execution.
    await writeFile(join(repo, project.file), "changed after diagnosis\n");
    const verification = { ...options, repairId: report.repairId!, config: options.verifyConfig, allowLocal: true };
    assert.equal((await runVerification(verification, { ...executor, execute: forbidden })).outcome, "VERIFIED");
    await rm(join(storedCandidate, project.tests));
    await writeFile(join(storedCandidate, project.tests), "mutated test\n");
    const tampered = await runVerification(verification, { ...executor, execute: forbidden });
    assert.equal(tampered.outcome, "REJECTED");
    assert.equal(tampered.stages[0]?.stage, "integrity");
  });
});

void test("snapshots exclude unrelated records and reject unsafe paths, source links, and nested modules", async (t) => {
  const project = projects[1];
  const { dir, repo, local } = await setup(t, project);
  await writeFile(join(repo, ".env"), "SECRET=do-not-copy\n");
  await writeFile(join(repo, "unrelated.go"), "package other\n");
  await writeFile(join(repo, project.packageDir, ".secret.go"), "package stats\n");
  assert.deepEqual(readLocalSnapshot(repo, project.packageDir), local);
  assert.deepEqual(local.files.map(({ name }) => name), ["go.mod", project.file, project.tests]);
  for (const path of ["../stats", "/tmp", "internal/../stats", "./internal/stats", "internal\\stats", "internal//stats", "internal/stats/"]) {
    assert.throws(() => readLocalSnapshot(repo, path), /module-relative directory/);
  }
  await symlink(join(repo, project.packageDir), join(repo, "linked"));
  assert.throws(() => readLocalSnapshot(repo, "linked"), /linked directories/);
  assert.throws(() => readLocalSnapshot(repo, project.packageDir, [join(repo, "state.sqlite")]), /state or staging/);
  await symlink(join(repo, "not-created.sqlite"), join(dir, "state.sqlite"));
  assert.throws(() => readLocalSnapshot(repo, project.packageDir, [join(dir, "state.sqlite")]), /dangling symlink/);
  await symlink(repo, join(dir, "alias"));
  assert.throws(() => readLocalSnapshot(join(dir, "alias"), project.packageDir), /linked directories/);
  await writeFile(join(repo, project.packageDir, "go.mod"), "module example.org/nested\n");
  assert.throws(() => readLocalSnapshot(repo, project.packageDir), /nested module/);
  await rm(join(repo, project.packageDir, "go.mod"));
  const entry = join(repo, project.packageDir, "leak.go");
  await symlink(join(repo, ".env"), entry);
  assert.throws(() => readLocalSnapshot(repo, project.packageDir), /not a symlink/);
  await rm(entry);
  await link(join(repo, ".env"), entry);
  assert.throws(() => readLocalSnapshot(repo, project.packageDir), /not a stable, bounded/);
  await rm(entry);
  await mkdir(join(repo, project.packageDir, "testdata"));
  assert.throws(() => readLocalSnapshot(repo, project.packageDir), /testdata is not supported/);
});

void test("changed sources or checkout begin a fresh run; prepared dependencies work without a host cache", async (t) => {
  const project = projects[1];
  const options = await setup(t, project);
  const executor = localExecutor(project, { baseline: "pass", preparedDependency: true });
  const first = await runNightShift({ ...options, executor, repairProvider: offlineRepair(forbidden) });
  assert.equal(first.outcome, "CLEAN", JSON.stringify(first.failure));
  await writeFile(join(options.repo, project.file), await fixedSource(project));
  const second = await runNightShift({ ...options, local: readLocalSnapshot(options.repo, project.packageDir), executor, repairProvider: offlineRepair(forbidden) });
  assert.equal(second.outcome, "CLEAN");
  assert.notEqual(second.orchestrationId, first.orchestrationId);
  assert.notEqual(second.sourceFingerprint, first.sourceFingerprint);
  const elsewhere = await setup(t, project);
  const other = await runNightShift({ ...options, local: elsewhere.local, executor, repairProvider: offlineRepair(forbidden) });
  assert.notEqual(other.sourceFingerprint, first.sourceFingerprint);
  using db = new DatabaseSync(options.database);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM source_snapshots").get()?.count, 3);
  const store = new CheckpointStore(options.database);
  try { assert.deepEqual(store.investigationSnapshot(first.investigationId!), options.local); }
  finally { store.close(); }
  assert.deepEqual((await readdir(options.repo)).sort(), ["go.mod", "internal"]);
});

void test("rejects unsupported Go directives and TestMain before starting package discovery", async (t) => {
  const project = projects[0];
  for (const [label, source] of [
    ["build tag", "//go:build linux\n"],
    ["legacy build tag", "//\t+build linux\n"],
    ["embed directive", "\t//go:embed data\r\n"],
    ["linkname directive", "//go:linkname alias example.alias\n"],
    ["line comment remapping", "\t//line original.go:10\n"],
    ["inline block remapping", "var value = /*line original.go:10*/ 1\n"],
    ["indented TestMain", "\tfunc\tTestMain (m *testing.M) {}\n"],
  ] as const) await t.test(label, async (sub) => {
    const options = await setup(sub, project);
    const path = join(options.repo, project.file);
    await writeFile(path, await readFile(path, "utf8") + "\n" + source);
    const report = await runNightShift({ ...options, local: readLocalSnapshot(options.repo, project.packageDir),
      executor: { id: "no-execution", execute: forbidden }, repairProvider: offlineRepair(forbidden) });
    assert.equal(report.failure?.code, "unsupported-package", JSON.stringify(report.failure));
  });

  const options = await setup(t, project);
  const path = join(options.repo, project.file);
  await writeFile(path, await readFile(path, "utf8") + "\n//go:builder\n// +builder\n//lineage\nfunc TestMainHelper() {}\n");
  const report = await runNightShift({ ...options, local: readLocalSnapshot(options.repo, project.packageDir),
    executor: localExecutor(project, { baseline: "pass" }), repairProvider: offlineRepair(forbidden) });
  assert.equal(report.outcome, "CLEAN");
});

void test("missing tests, unresolved dependencies, multiple targets, and no isolation stop before generation", async (t) => {
  const project = projects[1];
  const cases = [
    ["no Go files with tests", { missing: "tests" }, "no-tests"],
    ["no Test function executes", { baseline: "no-tests" }, "no-tests"],
    ["incomplete offline dependency", { missing: "dependency" }, "unsupported-dependencies"],
    ["multi-file race", { baseline: "multi" }, "multiple_targets"],
    ["no pinned runtime image", null, "isolation-unavailable"],
  ] as const;
  for (const [scenario, config, code] of cases) await t.test(scenario, async (sub) => {
    const options = await setup(sub, project);
    if (code === "multiple_targets") await writeFile(join(options.repo, project.packageDir, "other.go"), "package stats\n");
    const report = await runNightShift({ ...options, local: readLocalSnapshot(options.repo, project.packageDir),
      ...(config ? { executor: localExecutor(project, config) } : {}), repairProvider: offlineRepair(forbidden) });
    assert.equal(report.failure?.code, code, JSON.stringify(report.failure));
    assert.equal(report.recovery?.metrics.totalModelRequests, 1); // scripted Investigator only
    assert.equal(report.repairId, null);
    assert.equal(report.verificationId, null);
  });
});

void test("does not upload external context without opt-in; corrective feedback uses the selected Go files", async (t) => {
  const project = projects[1];
  const options = await setup(t, project);
  const executor = localExecutor(project);
  const blocked = await runNightShift({ ...options, executor, loadRepairEnvironment: forbidden, repairTransport: forbidden });
  assert.equal(blocked.outcome, "INCOMPLETE");
  assert.equal(blocked.failure?.code, "source_consent");
  assert.equal(blocked.resumable, true);
  assert.equal(blocked.repair?.attempts.length, 0);

  const good = await fixedSource(project);
  const bad = await readFile(join(options.repo, project.file), "utf8") + "\nfunc stillUnsynchronized() {}\n";
  let calls = 0;
  const corrected = await runNightShift({ ...options, executor, repairProvider: offlineRepair((request) => {
    if (++calls === 1) return reply(bad);
    const text = JSON.stringify(request.messages);
    assert.ok(text.includes("race_detected"));
    assert.ok(text.includes(project.file));
    assert.ok(!text.includes("counter.go") && !text.includes("WARNING: DATA RACE"));
    return reply(good);
  }, "openrouter") });
  assert.equal(corrected.outcome, "VERIFIED", JSON.stringify(corrected.failure));
  assert.equal(corrected.investigationId, blocked.investigationId);
  assert.equal(calls, 2);
  assert.equal(corrected.recovery?.metrics.selfCorrectionSucceeded, true);
  assert.equal(corrected.recovery?.metrics.distinctCandidates, 2);
});

void test("generic checks require complete test evidence and every reproducer repetition", () => {
  const project = projects[2];
  const checks = { packageDir: project.packageDir, required: [project.test], pkg: { modulePath: project.importPath,
    importPath: project.importPath, name: project.pkg, implementation: [project.file], tests: [project.tests] } };
  assert.equal(classifyCheck("race", testEvents(project, "pass", 10), checks).outcome, "PASSED");
  assert.equal(classifyCheck("race", testEvents(project, "pass", 9), checks).outcome, "REJECTED");
  assert.equal(classifyCheck("test", testEvents(project, "skip", 1), checks).outcome, "REJECTED");
  assert.equal(classifyCheck("test", testEvents(project, "no-tests", 1), checks).outcome, "REJECTED");
  const capture = testEvents(project, "pass", 1);
  assert.equal(classifyCheck("test", { ...capture, stdout: capture.stdout.slice(0, -5) }, checks).outcome, "INCONCLUSIVE");
  assert.equal(classifyCheck("race", { ...capture, failure: "output-limit" }, checks).outcome, "INCONCLUSIVE");
  const race = testEvents(project, "race", 10);
  const mismatch = { ...race, exitCode: 0, stdout: race.stdout.replaceAll('"Action":"fail"', '"Action":"pass"') };
  assert.equal(classifyCheck("race", mismatch, checks).outcome, "INCONCLUSIVE");
});

void test("external runs recover checkpoints and never duplicate reserved requests or published candidates", { timeout: 30_000 }, async (t) => {
  const project = projects[1];
  for (const point of ["investigation", "reservation", "publication"] as const) await t.test(point, async (sub) => {
    const options = await setup(sub, project);
    const worker = fork(fileURLToPath(new URL("./helpers/local-go-worker.js", import.meta.url)), [options.dir, point], { silent: true });
    const exit = once(worker, "exit");
    let stderr = "";
    worker.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    sub.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL"); await exit; });
    const boundary = await Promise.race([once(worker, "message"), exit.then(() => assert.fail(stderr || "worker exited before crash boundary"))]);
    assert.equal(boundary[0], point);
    const executor = localExecutor(project);
    await assert.rejects(runNightShift({ ...options, executor: { ...executor, execute: forbidden }, repairProvider: offlineRepair(forbidden) }), /already active/);
    assert.equal(worker.kill("SIGKILL"), true);
    assert.deepEqual(await exit, [null, "SIGKILL"]);
    using db = new DatabaseSync(options.database);
    // Simulate the dead worker's 15-second lease expiring, without a wall-clock sleep.
    db.exec("UPDATE orchestrations SET lease_expires_ms = 0; UPDATE repairs SET lease_expires_ms = 0 WHERE lease_token IS NOT NULL");
    const originalId = db.prepare("SELECT orchestration_id FROM orchestrations").get()?.orchestration_id;
    const fixed = await fixedSource(project);
    let calls = 0;
    const provider = offlineRepair(() => { calls++; return reply(fixed); });
    const stages: string[] = [];
    const report = await runNightShift({ ...options, executor: localExecutor(project, { seen: stages }), repairProvider: provider });
    assert.equal(report.outcome, "VERIFIED", JSON.stringify(report.failure));
    assert.equal(report.orchestrationId, originalId);
    assert.ok(!stages.includes("diagnose") && !stages.includes("discovery"));
    assert.equal(calls, point === "publication" ? 0 : 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, point === "reservation" ? 2 : 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_candidates").get()?.count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM source_snapshots").get()?.count, 1);
    assert.deepEqual(await runNightShift({ ...options, executor: { ...executor, execute: forbidden }, repairProvider: offlineRepair(forbidden) }), report);
  });
});

void test("migrates a v5 fixture database without rewriting reports or associating fixture runs with local snapshots", async (t) => {
  const project = projects[0];
  const options = await setup(t, project);
  const current = new CheckpointStore(options.database);
  const legacy = current.claim({ key: "legacy", workflowVersion: "fixture", fixtureDigest: "fixture-source", configFingerprint: "fixture-config" });
  assert.ok("lease" in legacy);
  current.close();
  using db = new DatabaseSync(options.database);
  db.exec("ALTER TABLE runs DROP COLUMN snapshot_id; DROP TABLE source_snapshots; PRAGMA user_version = 5");
  const expected = '{"runId":"legacy","evidence":{"fixture":"racy-counter"}}';
  db.prepare("UPDATE runs SET status = 'succeeded', report_json = ?").run(expected);
  const migrated = new CheckpointStore(options.database);
  try {
    assert.equal(migrated.investigationSnapshot(legacy.lease.runId), undefined);
    assert.equal(db.prepare("SELECT report_json FROM runs").get()?.report_json, expected);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 6);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { migrated.close(); }
});
