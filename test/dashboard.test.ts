import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { readDatabase } from "../src/dashboard/database.js";
import { containsCredential } from "../src/dashboard/evidence.js";
import { createDashboardServer } from "../src/dashboard/http.js";
import { DashboardStore } from "../src/dashboard/store.js";
import { OvernightStore } from "../src/overnight/store.js";
import { CheckpointStore } from "../src/persistence/checkpoints.js";

const now = Date.parse("2026-01-02T00:09:00.000Z");
const iso = (time: number) => new Date(time).toISOString();
const earlier = iso(now - 60_000);
const end = iso(now);
const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const sessionId = uuid(1), orchestrationId = uuid(2), investigationId = uuid(3), repairId = uuid(4), verificationId = uuid(5), secondSession = uuid(6);
const slotA = "a".repeat(64), slotB = "b".repeat(64), slotC = "c".repeat(64);
const hash = "f".repeat(64);
const patch = "--- a/counter.go\n+++ b/counter.go\n@@ -1 +1 @@\n-x++\n+atomic.AddInt64(&x, 1)\n";
const knownSecret = `sk-or-v1-${"a".repeat(64)}`;

async function fixture(t: TestContext) {
  const root = await mkdtemp("/tmp/night-shift-dashboard-");
  t.after(() => rm(root, { force: true, recursive: true }));
  const path = join(root, "checkpoints.sqlite");
  new CheckpointStore(path).close();
  new OvernightStore(path).close();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const runs = join(root, "runs");
  await mkdir(runs);
  let clock = now;
  const store = new DashboardStore(path, runs, () => clock);
  return { root, path, db, store, clock: (time: number) => { clock = time; }, artifact: async (id: string, filename: string, data: string) => {
    const dir = join(runs, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, filename), data);
    return join(dir, filename);
  } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function overnightSeed({ db }: Fixture) {
  const insertSession = db.prepare("INSERT INTO overnight_sessions (id, key, fingerprint, start, deadline, cursor, budget, ended, lease_until) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?)");
  insertSession.run(sessionId, "monitor-demo", now - 120_000, now + 60_000, now + 20_000, 0, null, now + 10_000);
  insertSession.run(secondSession, "private-session", now - 200_000, now - 100_000, now - 100_000, 0, now - 100_000, null);
  const insertSlot = db.prepare(`INSERT INTO overnight_slots (id, session_id, target, due, state, started, ended, report, failure) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertSlot.run(slotA, sessionId, "stats", now - 120_000, "completed", now - 120_000, now - 110_000, JSON.stringify({ schemaVersion: 3, diagnostic: { before: "RACE_DETECTED" } }), null);
  insertSlot.run(slotB, sessionId, "stats", now - 60_000, "completed", now - 60_000, now - 55_000, null, null);
  insertSlot.run(slotC, sessionId, "tally", now - 30_000, "failed", now - 30_000, now - 20_000, null, "snapshot_unavailable");
  const event = db.prepare(`INSERT INTO overnight_events (session_id, timestamp, event, slot_id, data) VALUES (?, ?, ?, ?, ?)`);
  event.run(sessionId, earlier, "diagnostic.observed", slotA, JSON.stringify({ target: "stats", outcome: "RACE_DETECTED", finding: hash }));
  event.run(sessionId, end, "diagnostic.observed", slotB, JSON.stringify({ target: "stats", outcome: "RACE_DETECTED", findings: [hash, hash] }));
  event.run(sessionId, end, "slot.missed", null, JSON.stringify({ target: "tally", from: earlier, count: 3 }));
  event.run(sessionId, end, "investigation.failed", slotC, "{}");
}

async function standaloneSeed({ db, artifact }: Fixture) {
  const evidence = { outcome: "RACE_DETECTED", issue: { fixture: "racy-counter" }, startedAt: earlier, endedAt: end, command: [knownSecret] };
  db.prepare(`INSERT INTO runs (run_id, run_key, workflow_version, fixture_digest, config_fingerprint, status, investigate_attempts, report_json, created_at, updated_at)
    VALUES (?, 'opaque-native-run-key', '', '', '', 'succeeded', 1, ?, ?, ?)`).run(investigationId, JSON.stringify({ evidence }), earlier, end);
  const candidate = { targetFile: "counter.go", candidateSourceFingerprint: hash, rootCause: "Concurrent writes", repairStrategy: "Synchronize the counter", unifiedPatch: patch };
  db.prepare(`INSERT INTO repairs (repair_id, investigation_run_id, workflow_version, provider, requested_model, status, report_json, created_at, updated_at)
    VALUES (?, ?, '', 'openrouter', 'openrouter/free', 'succeeded', ?, ?, ?)`).run(repairId, investigationId, JSON.stringify(candidate), earlier, end);
  const attempt = db.prepare(`INSERT INTO repair_attempts (repair_id, attempt, status, actual_model, usage_json, started_at, ended_at, inference_mode, candidate_id)
    VALUES (?, ?, ?, 'free/model', ?, ?, ?, 'live', ?)`);
  attempt.run(repairId, 1, "unchanged", null, earlier, earlier, null);
  attempt.run(repairId, 2, "succeeded", '{"totalTokens":11}', earlier, end, null);
  const verification = { verificationId, repairId, outcome: "VERIFIED", raceTestRepetitions: 10, stages: [
    { stage: "race", outcome: "PASSED", startedAt: earlier, endedAt: end, testPasses: { TestCounter: 10 }, stdout: knownSecret },
  ] };
  db.prepare(`INSERT INTO verification_runs (verification_id, repair_id, identity_key, input_seal, candidate_fingerprint, config_json, workflow_version, status, outcome, report_json, created_at, updated_at)
    VALUES (?, ?, '', '', ?, '{}', '', 'completed', 'VERIFIED', ?, ?, ?)`).run(verificationId, repairId, hash, JSON.stringify(verification), earlier, end);
  const saved = { schemaVersion: 1, orchestrationId, investigationId, repairId, verificationId, runKey: "live-demo", invocation: 2, outcome: "VERIFIED",
    completedAt: end, diagnostic: { before: "RACE_DETECTED", after: "CLEAN" }, repair: { candidateFingerprint: hash },
    investigation: { model: "scripted", locations: [{ file: "counter.go", line: 9, test: "TestCounter" }] } };
  db.prepare(`INSERT INTO orchestrations (orchestration_id, identity_key, run_key, workflow_version, source_fingerprint, config_fingerprint, investigation_id, repair_id, verification_id,
    status, current_stage, final_outcome, report_json, started_at, updated_at, completed_at)
    VALUES (?, 'identity', 'live-demo', '', '', '', ?, ?, ?, 'completed', 'done', 'VERIFIED', ?, ?, ?, ?)`).run(orchestrationId, investigationId, repairId, verificationId, JSON.stringify(saved), earlier, end, end);
  await artifact(orchestrationId, "report.json", JSON.stringify(saved));
  await artifact(orchestrationId, "morning-report.md", "# Night Shift morning report: VERIFIED\n");
  await artifact(orchestrationId, "candidate.patch", patch);
  await artifact(verificationId, "verification.json", JSON.stringify(verification));
  await artifact(investigationId, "events.jsonl", [
    JSON.stringify({ runId: investigationId, event: "investigator.started", timestamp: earlier }),
    JSON.stringify({ runId: investigationId, event: "run.finished", timestamp: end }),
    '{"event":',
  ].join("\n"));
  await artifact(orchestrationId, "events.jsonl", JSON.stringify({ runId: orchestrationId, event: "orchestration.resumed", timestamp: earlier }) + "\n");
}

void test("dashboard evidence rejects environment assignments, including across blank lines", () => {
  for (const text of ["ABC=", "  export   NAME_2 = value", "Heading\r\n\texport\r\nNAME_2\r\n\r\n= value", "ABC\n\n= value"]) {
    assert.equal(containsCredential(text), true, text);
  }
  for (const text of ["AB= value", "lowercase= value", "Heading ABC= value", "ABC\nheading\n= value", "ABC lower", " ABC ".repeat(1024)]) {
    assert.equal(containsCredential(text), false, text.slice(0, 40));
  }
});

void test("reads overnight metrics and scoped details from real read-only SQLite semantics", async (t) => {
  const state = await fixture(t);
  overnightSeed(state);
  assert.deepEqual(state.store.detail("overnight", sessionId)?.metrics, { packages: 2, investigations: 2, signatures: 1, recurring: 1, verified: 0, failed: 1, missed: 3 });
  const detail = state.store.detail("overnight", sessionId)!;
  assert.equal(detail.state, "running");
  assert.equal(detail.nextAt, iso(now + 20_000));
  assert.equal(detail.mode, "monitor");
  assert.equal(detail.sonar[0]?.state, "disabled");
  assert.equal(detail.agents.some((agent) => agent.state === "running"), false);
  assert.equal(state.store.check("overnight", sessionId, slotB)?.signatures[0]?.recurring, true);
  assert.equal(state.store.check("overnight", secondSession, slotB), null);
  assert.equal(state.store.checks("overnight", sessionId, { target: "tally", state: "missed", offset: 0, limit: 1 })?.rows[0]?.count, 3);
  state.db.exec("BEGIN IMMEDIATE");
  state.db.prepare(`UPDATE overnight_sessions SET budget = 5 WHERE id = ?`).run(sessionId);
  assert.equal(state.store.detail("overnight", sessionId)?.mode, "monitor");
  state.db.exec("COMMIT");
  assert.equal(state.store.detail("overnight", sessionId)?.mode, "live-repair");
  state.clock(now + 11_000);
  assert.equal(state.store.detail("overnight", sessionId)?.state, "interrupted");
  assert.equal(state.store.detail("overnight", sessionId)?.nextAt, null);
  assert.equal(readDatabase(join(state.root, "missing.sqlite"), (db) => db), null);
});

void test("links legacy live attempts and candidate verification without returning raw evidence", async (t) => {
  const state = await fixture(t);
  await standaloneSeed(state);
  assert.deepEqual(state.store.sessions().map(({ id }) => id), [orchestrationId]);
  const entry = state.store.detail("standalone", orchestrationId)!;
  assert.equal(entry.metrics.verified, 1);
  assert.equal(entry.mode, "live-repair");
  assert.equal(entry.usage.tokens, 11);
  assert.equal(entry.sonar[0]?.state, "not-recorded");
  assert.equal(entry.agents[0]?.startedAt, earlier);
  assert.equal(entry.agents[1]?.mode, "live inference");
  assert.equal(entry.agents[2]?.state, "completed");
  const check = state.store.check("standalone", orchestrationId, orchestrationId)!;
  assert.deepEqual(check.attempts.map(({ status, mode }) => [status, mode]), [["unchanged", "live"], ["succeeded", "live"]]);
  assert.equal(check.candidates[0]?.patch, patch);
  assert.equal(check.candidates[0]?.verification[0]?.outcome, "VERIFIED");
  assert.equal(check.verification[0]?.stages[0]?.tests[0]?.passes, 10);
  assert.equal(check.retries[0]?.decision, "resumed");
  assert.equal(JSON.stringify(check).includes(knownSecret), false);
  assert.equal(state.store.download("standalone", orchestrationId, "markdown"), "# Night Shift morning report: VERIFIED\n");
  await state.artifact(orchestrationId, "morning-report.md", `# Night Shift morning report: VERIFIED\nexport INTERNAL_PASSWORD=${knownSecret}\n`);
  assert.equal(state.store.download("standalone", orchestrationId, "markdown"), null);
  const path = await state.artifact(orchestrationId, "report.json", JSON.stringify({ orchestrationId, token: knownSecret }));
  assert.equal(state.store.download("standalone", orchestrationId, "json"), null);
  await rm(path);
  await symlink(join(state.root, "checkpoints.sqlite"), path);
  assert.equal(state.store.download("standalone", orchestrationId, "json"), null);
});

void test("serves a same-origin read-only API and rejects untrusted routes before disk access", async (t) => {
  const state = await fixture(t);
  overnightSeed(state);
  await standaloneSeed(state);
  const server = createDashboardServer(state.store, state.root);
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const call = (path: string, method = "GET", headers?: Record<string, string>) => new Promise<{ status: number | undefined; body: string; disposition: string | undefined }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: address.port, path, method, headers }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body, disposition: res.headers["content-disposition"] }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
  const prefix = `/api/sessions/overnight/${sessionId}`;
  assert.equal((await call("/api/sessions")).status, 200);
  assert.equal((await call(prefix, "HEAD")).body, "");
  assert.equal((await call(`${prefix}/checks?target=tally&state=missed`)).status, 200);
  for (const path of ["/api/../.env", "/api/%2e%2e/.env", "/api/sessions//night", `${prefix}/checks?limit=101`, `${prefix}/checks?state=race&state=clean`]) {
    assert.equal((await call(path)).status, 400, path);
  }
  assert.equal((await call("/.env")).status, 404);
  assert.equal((await call(`/runs/${orchestrationId}/report.json`)).status, 404);
  assert.equal((await call(prefix, "POST")).status, 405);
  assert.equal((await call(prefix, "GET", { Host: "remote.example" })).status, 403);
  assert.equal((await call(prefix, "GET", { Origin: "https://remote.example" })).status, 403);
  const downloaded = await call(`/api/sessions/standalone/${orchestrationId}/reports/json`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.disposition ?? "", /^attachment;/);
  assert.equal(downloaded.body.includes(knownSecret), false);
});
