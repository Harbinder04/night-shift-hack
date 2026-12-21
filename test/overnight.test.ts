import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSessionConfig, type Target } from "../src/overnight/config.js";
import { runOvernight, type SessionClock } from "../src/overnight/run.js";
import { configureSonar } from "../src/sonar/client.js";
import { fixedSource, localExecutor, localOptions, offlineRepair, prepareRepo, projects, reply } from "./helpers/local-go.js";

const forbidden = () => assert.fail("Unexpected model, credentials, or executor access");
const image = `sha256:${"1".repeat(64)}`;
const project = projects[1];

async function setup(t: TestContext, both = false) {
  const dir = await mkdtemp("/tmp/night-shift-overnight-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await prepareRepo(dir, project);
  const options = localOptions(dir, project);
  const other = join(dir, "other");
  if (both) await prepareRepo(other, projects[2]);
  const targets = [{ name: "stats", repo: options.repo, package: project.packageDir },
    ...(both ? [{ name: "tracker", repo: join(other, "repo"), package: "." }] : [])];
  return { ...options, key: "overnight-test", targets, statePaths: [options.database, options.runsDir],
    verifyConfig: { ...options.verifyConfig, image } };
}

function fakeClock() {
  let now = Date.now();
  let onWait: (() => void | Promise<void>) | undefined;
  const clock: SessionClock = { now: () => now, async wait(ms, signal) {
    await onWait?.();
    signal.throwIfAborted();
    now += ms;
  } };
  return { clock, advance: (ms: number) => { now += ms; }, onWait: (fn?: typeof onWait) => { onWait = fn; } };
}

async function events(path: string) {
  return (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

void test("validates overnight settings without letting credentials or duplicate targets into config", () => {
  const target = { name: "module", repo: "/work/go", package: "." };
  const base = { targets: [target] };
  assert.equal(parseSessionConfig(base).durationMs, 6 * 60 * 60_000);
  assert.equal(parseSessionConfig(base).intervalMs, 15 * 60_000);
  assert.equal(parseSessionConfig(base).mode, "monitor");
  for (const invalid of [{ ...base, token: "secret" }, { ...base, mode: "live-repair" }, { ...base, requestBudget: 1 },
    { ...base, durationMinutes: 15 }, { ...base, targets: [target, { ...target, name: "second" }] },
    { ...base, targets: [{ ...target, sonar: { project: "team", pathPrefix: "../go" } }] }]) assert.throws(() => parseSessionConfig(invalid));
  assert.throws(() => parseSessionConfig(base, ["module"]), /Credentials/);
});

void test("overnight CLI explains startup errors without printing config paths, contents, or environment values", async (t) => {
  const dir = await mkdtemp("/tmp/night-shift-overnight-cli-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli-overnight.js", import.meta.url));
  const marker = "private-config-value-123";
  const missing = join(dir, marker);
  const invalid = join(dir, "invalid.json");
  const valid = join(dir, "valid.json");
  const link = join(dir, "linked.json");
  await writeFile(invalid, `{ broken: "${marker}"`);
  await writeFile(valid, JSON.stringify({ targets: [{ name: "demo", repo: "/unused", package: "." }] }));
  await symlink(valid, link);
  const cases: [string, RegExp, NodeJS.ProcessEnv?][] = [
    [missing, /config not found.*--config/],
    [join(valid, "child.json"), /config not found/],
    [link, /symlink.*regular JSON file/],
    [join(dir, marker.repeat(20)), /--config path is too long/],
    [dir, /regular overnight config file/],
    [invalid, /must be valid JSON/],
    [valid, /Set NIGHT_SHIFT_VERIFY_IMAGE.*shell environment/],
    [valid, /Set NIGHT_SHIFT_CONTAINER_RUNTIME=podman/, { NIGHT_SHIFT_CONTAINER_RUNTIME: "docker" }],
    [valid, /Set NIGHT_SHIFT_PROVIDER=scripted/, { NIGHT_SHIFT_PROVIDER: marker }],
    [valid, /NIGHT_SHIFT_VERIFY_IMAGE must be a full sha256 ID/, { NIGHT_SHIFT_VERIFY_IMAGE: marker }],
  ];
  for (const [path, message, env] of cases) {
    const result = spawnSync(process.execPath, [cli, "--session-key", "startup-errors-test", "--config", path], { encoding: "utf8", env: env ?? {} });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.ok(!result.stderr.includes(marker) && !result.stderr.includes(dir));
  }
});

void test("runs recurring fresh checks for multiple packages without inference, polls SonarQube, and records new versus recurring evidence", async (t) => {
  const options = await setup(t, true);
  const config = parseSessionConfig({ durationMinutes: 3, intervalMinutes: 1, targets: options.targets.map((target) => target.name === "stats"
    ? { ...target, sonar: { project: "team_go" } } : target) });
  const clock = fakeClock();
  const stats = localExecutor(project);
  const tracker = localExecutor(projects[2], { baseline: "pass" });
  let reads = 0;
  let metadataReads = 0;
  let checks = 0;
  const token = "squ_test_private_value";
  const integration = configureSonar({ NIGHT_SHIFT_SONAR_ENABLED: "1", NIGHT_SHIFT_SONAR_PROJECT_KEY: "team_go", NIGHT_SHIFT_SONAR_TOKEN: token }, async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/list")) return Response.json({ branches: [{ name: "main", isMain: true, type: "SHORT",
      analysisDate: ++metadataReads <= 4 ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z", status: { qualityGateStatus: "ERROR" } }] });
    const key = ++reads === 3 ? "next" : "first";
    return Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 1 }, issues: [{ key, message: token, line: 5,
      component: `team_go:${project.file}`, issueStatus: "OPEN" }] });
  })!;
  const report = await runOvernight({ ...options, config, clock: clock.clock, repairProvider: offlineRepair(forbidden), loadRepairEnvironment: forbidden,
    sonarFor: ({ sonar }: Target) => sonar && integration, executor: { id: "multi", execute(request) {
      if (request.stage === "diagnose") checks++;
      const args = request.command;
      // Inspect the pinned workspace to route the offline executor, never the live checkout.
      return readFile(join(request.workspace.cwd, "go.mod"), "utf8").then((contents) => contents.includes("/tracker") ? tracker.execute(request)
        : stats.execute({ ...request, command: args }));
    } } });
  assert.equal(report.status, "ended");
  assert.equal(report.elapsedMs, 180_000);
  assert.equal(checks, 6);
  assert.equal(reads, 3);
  assert.equal(report.investigations.length, 6);
  assert.equal(new Set(report.investigations.map((i) => i.investigationId)).size, 6);
  assert.deepEqual(report.packages.map((p) => [p.completed, p.missed]), [[3, 0], [3, 0]]);
  assert.deepEqual(report.findings.map((finding) => finding.kind), ["new", "recurring", "recurring"]);
  assert.equal(report.sonar[2]?.findings[0]?.kind, "new");
  assert.equal(report.modelUsage.reserved, 0);
  const dir = join(options.runsDir, report.sessionId);
  const log = await events(join(dir, "events.jsonl"));
  assert.equal(log.filter(({ event }) => event === "source.unchanged").length, 4);
  assert.ok(!JSON.stringify(log).includes(token));
  assert.ok(!(await readFile(join(dir, "report.json"))).includes(token));
  const morning = await readFile(join(dir, "morning-report.md"), "utf8");
  assert.match(morning, /New and recurring local findings/);
  assert.match(morning, /SonarQube observations/);
  assert.match(morning, /Session request reservations: 0\/0/);
});

void test("reuses completed checks across pause and resume, reports downtime, and rebuilds a torn JSONL mirror", async (t) => {
  const options = await setup(t);
  const config = parseSessionConfig({ durationMinutes: 5, intervalMinutes: 1, targets: options.targets });
  const fake = fakeClock();
  const stop = new AbortController();
  const seen: string[] = [];
  const executor = localExecutor(project, { seen, baseline: "pass" });
  fake.onWait(() => stop.abort());
  const first = await runOvernight({ ...options, config, clock: fake.clock, signal: stop.signal, executor });
  assert.equal(first.status, "paused");
  assert.equal(first.investigations.length, 1);
  const dir = join(options.runsDir, first.sessionId);
  await appendFile(join(dir, "events.jsonl"), '{"sequence":');
  await appendFile(join(options.repo, project.file), "\n// local edit while the session is down\n");
  fake.advance(3 * 60_000);
  fake.onWait();
  const resumed = await runOvernight({ ...options, config, clock: fake.clock, executor });
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(resumed.startedAt, first.startedAt);
  assert.equal(resumed.elapsedMs, 300_000);
  assert.equal(resumed.investigations[0]?.investigationId, first.investigations[0]?.investigationId);
  assert.equal(resumed.packages[0]?.completed, 3);
  assert.equal(resumed.packages[0]?.missed, 2);
  assert.equal(seen.filter((stage) => stage === "diagnose").length, 3);
  const log = await events(join(dir, "events.jsonl"));
  assert.equal(log.filter(({ event }) => event === "source.changed").length, 1);
  assert.equal(log.filter(({ event }) => event === "session.resumed").length, 1);
  assert.equal(log.length, new Set(log.map(({ sequence }) => sequence)).size);
  await assert.rejects(runOvernight({ ...options, config: { ...config, requestBudget: 3 }, clock: fake.clock, executor }), /original settings/);
  const replay = await runOvernight({ ...options, config, clock: fake.clock, executor: { ...executor, execute: forbidden } });
  assert.deepEqual(replay, resumed);
});

void test("interruption after capture but before pin/start cannot replay an earlier slot against changed source", async (t) => {
  for (const legacy of [false, true]) await t.test(legacy ? "legacy running slot without a pin" : "no start committed", async (sub) => {
    const options = await setup(sub);
    const config = parseSessionConfig({ durationMinutes: 2, intervalMinutes: 1, targets: options.targets });
    const fake = fakeClock();
    const firstDue = fake.clock.now();
    const source = join(options.repo, project.file);
    const changed = `${await readFile(source, "utf8")}\n// changed during the interruption\n`;
    const baseline = localExecutor(project, { baseline: "pass" });
    let diagnoses = 0;
    const executor: typeof baseline = { ...baseline, async execute(request) {
      if (request.stage === "diagnose") {
        diagnoses++;
        assert.equal(await readFile(join(request.workspace.cwd, project.file), "utf8"), changed);
      }
      return baseline.execute(request);
    } };
    const input = { ...options, config, clock: fake.clock, executor };
    await assert.rejects(runOvernight({ ...input, beforeSlotStart() { throw new Error("interrupted before pin/start commit"); } }), /interrupted before pin\/start commit/);
    assert.equal(diagnoses, 0);
    using db = new DatabaseSync(options.database);
    const first = db.prepare("SELECT id, session_id, state, started, snapshot_id FROM overnight_slots WHERE due = ?").get(firstDue)!;
    assert.equal(first.state, "queued");
    assert.equal(first.started, null);
    assert.equal(first.snapshot_id, null);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM source_snapshots").get()?.count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM overnight_events WHERE event = 'investigation.started'").get()?.count, 0);
    if (legacy) {
      // Recreate the exact durable state the old implementation left between start and pin.
      db.prepare("UPDATE overnight_slots SET state = 'running', started = ? WHERE id = ?").run(firstDue, first.id!);
      db.prepare("INSERT INTO overnight_events (session_id, timestamp, event, slot_id, data) VALUES (?, ?, 'investigation.started', ?, ?)")
        .run(first.session_id!, new Date(firstDue).toISOString(), first.id!, JSON.stringify({ target: "stats" }));
    }
    await writeFile(source, changed);
    fake.advance(config.intervalMs);
    const resumed = await runOvernight(input);
    assert.equal(resumed.sessionId, first.session_id);
    assert.equal(resumed.investigations.length, 1);
    assert.deepEqual(resumed.investigations.map(({ dueAt, startedAt, outcome }) => [dueAt, startedAt, outcome]), [
      [new Date(firstDue + config.intervalMs).toISOString(), new Date(firstDue + config.intervalMs).toISOString(), "CLEAN"],
    ]);
    assert.equal(diagnoses, 1);
    assert.equal(resumed.packages[0]?.attempted, 1);
    assert.equal(resumed.packages[0]?.missed, legacy ? 0 : 1);
    assert.deepEqual(resumed.failures.map(({ data }) => data.failure), legacy ? ["interrupted_before_source_pin"] : []);
    assert.equal(resumed.modelUsage.reserved, 0);
    const log = await events(join(options.runsDir, resumed.sessionId, "events.jsonl"));
    const starts = log.filter(({ event }) => event === "investigation.started");
    assert.equal(starts.length, legacy ? 2 : 1);
    const latest = starts.at(-1);
    assert.ok(log.some(({ event, slot, sequence }) => event === "source.baseline" && slot === latest.slot && sequence < latest.sequence));
    assert.ok(!log.some(({ event }) => event === "investigation.resumed"));
    if (legacy) {
      const old = db.prepare("SELECT started, state, snapshot_id FROM overnight_slots WHERE id = ?").get(first.id!);
      assert.equal(old?.started, firstDue);
      assert.equal(old?.state, "failed");
      assert.equal(old?.snapshot_id, null);
      assert.match(await readFile(join(options.runsDir, resumed.sessionId, "morning-report.md"), "utf8"), /interrupted before its source was pinned/);
    }
  });
});

void test("reports source capture failure without claiming an investigation started", async (t) => {
  const options = await setup(t);
  const config = parseSessionConfig({ durationMinutes: 2, intervalMinutes: 1,
    targets: options.targets.map((target) => ({ ...target, repo: join(target.repo, "missing") })) });
  const fake = fakeClock();
  const report = await runOvernight({ ...options, config, clock: fake.clock, executor: { ...localExecutor(project), execute: forbidden } });
  assert.equal(report.packages[0]?.attempted, 0);
  assert.deepEqual(report.failures.map(({ data }) => data.failure), ["snapshot_unavailable", "snapshot_unavailable"]);
  assert.equal(report.investigations.length, 0);
});

void test("deduplicates live repair across fresh slots and sessions and still checks the original checkout", async (t) => {
  const options = await setup(t);
  const config = parseSessionConfig({ durationMinutes: 3, intervalMinutes: 1, targets: options.targets, mode: "live-repair", requestBudget: 2 });
  const fake = fakeClock();
  const fixed = await fixedSource(project);
  const original = await readFile(join(options.repo, project.file), "utf8");
  let calls = 0;
  const executor = localExecutor(project);
  const model = offlineRepair(() => { calls++; return reply(fixed); });
  await assert.rejects(runOvernight({ ...options, config, clock: fake.clock, executor, repairProvider: model }), /ALLOW_EXTERNAL_SOURCE_UPLOAD/);
  const input = { ...options, config, clock: fake.clock, executor, repairProvider: model, allowExternalSourceUpload: true };
  const first = await runOvernight(input);
  assert.equal(calls, 1);
  assert.equal(first.modelUsage.reserved, 1);
  assert.equal(first.repairs[0]?.verification?.outcome, "VERIFIED");
  assert.deepEqual(first.investigations.map((i) => i.disposition), [null, "duplicate_problem", "duplicate_problem"]);
  const second = await runOvernight({ ...input, key: "second-session" });
  assert.equal(second.modelUsage.reserved, 0);
  assert.ok(second.investigations.every((i) => i.disposition === "duplicate_problem"));
  assert.equal(calls, 1);
  assert.equal(await readFile(join(options.repo, project.file), "utf8"), original);
});

void test("keeps a lost request charged after interruption and honors the budget on corrective retry and changed source", async (t) => {
  const options = await setup(t);
  const config = parseSessionConfig({ durationMinutes: 3, intervalMinutes: 1, targets: options.targets, mode: "live-repair", requestBudget: 1 });
  const fake = fakeClock();
  const stop = new AbortController();
  const stages: string[] = [];
  const executor = localExecutor(project, { seen: stages });
  const fixed = await fixedSource(project);
  let requests = 0;
  const provider = (fn: () => void) => offlineRepair(() => { requests++; fn(); return reply(fixed); });
  const input = { ...options, config, clock: fake.clock, executor, allowExternalSourceUpload: true };
  const stopped = await runOvernight({ ...input, signal: stop.signal, repairProvider: provider(() => stop.abort()) });
  assert.equal(stopped.status, "paused");
  assert.equal(stopped.modelUsage.reserved, 1);
  assert.equal(stopped.modelUsage.reservations[0]?.recorded, false);
  assert.equal(stopped.investigations[0]?.outcome, "RACE_DETECTED");
  assert.equal(stopped.findings.length, 1);
  assert.equal(requests, 1);
  await writeFile(join(options.repo, project.file), `${fixed}\n// source changed outside Night Shift\n`);
  const resumed = await runOvernight({ ...input, repairProvider: provider(forbidden) });
  assert.equal(resumed.status, "ended");
  assert.equal(resumed.modelUsage.reserved, 1);
  assert.equal(requests, 1);
  assert.equal(stages.filter((stage) => stage === "diagnose").length, 3);
  assert.ok(resumed.investigations.some((i) => i.disposition === "session_budget"));
  using db = new DatabaseSync(options.database);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM overnight_requests").get()?.count, 1);
  const log = await events(join(options.runsDir, resumed.sessionId, "events.jsonl"));
  assert.equal(log.filter(({ event }) => event === "repair.request_reserved").length, 1);
  assert.equal(log.filter(({ event }) => event === "investigation.resumed").length, 1);
});

void test("reconciles an already-committed child after a crash and deadline without running more checks", async (t) => {
  const options = await setup(t);
  const config = parseSessionConfig({ durationMinutes: 2, intervalMinutes: 1, targets: options.targets });
  const fake = fakeClock();
  const executor = localExecutor(project, { baseline: "pass" });
  let crashed = false;
  await assert.rejects(runOvernight({ ...options, config, clock: fake.clock, executor, onBoundary(boundary) {
    if (boundary.kind === "parent.checkpointed" && boundary.stage === "report") {
      crashed = true;
      throw new Error("crash after durable child report");
    }
  } }));
  assert.equal(crashed, true);
  fake.advance(config.durationMs + 1000);
  const report = await runOvernight({ ...options, config, clock: fake.clock, executor: { ...executor, execute: forbidden } });
  assert.equal(report.status, "ended");
  assert.equal(report.packages[0]?.completed, 1);
  assert.equal(report.packages[0]?.missed, 1);
  assert.ok(report.recovery.some(({ event }) => event === "investigation.reconciled"));
});

void test("runs all 24 default six-hour slots on the fake clock without external activity", async (t) => {
  const options = await setup(t);
  const config = parseSessionConfig({ targets: options.targets });
  const fake = fakeClock();
  const stages: string[] = [];
  const report = await runOvernight({ ...options, config, clock: fake.clock, executor: localExecutor(project, { baseline: "pass", seen: stages }) });
  assert.equal(report.elapsedMs, 6 * 60 * 60_000);
  assert.equal(report.packages[0]?.planned, 24);
  assert.equal(report.packages[0]?.completed, 24);
  assert.equal(report.packages[0]?.missed, 0);
  assert.equal(stages.filter((stage) => stage === "diagnose").length, 24);
  assert.equal(report.modelUsage.reserved, 0);
});
