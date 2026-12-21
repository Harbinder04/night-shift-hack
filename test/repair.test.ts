import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { functionModel, scriptedModel } from "@future-agi/omega-core/testing";
import { repairInputPrefix } from "../src/agents/repair.js";
import { loadConfig } from "../src/config.js";
import { prepareRepair, publishCandidate, sha256, unifiedPatch, validateCandidate } from "../src/repair/candidate.js";
import { readFixture } from "../src/tools/go-race.js";
import type { DiagnosticOutcome, RaceEvidence, RepairInput, RepairOutput } from "../src/types.js";
import { runInvestigation } from "../src/workflow/investigate.js";
import { runRepair } from "../src/workflow/repair.js";

const providerId = "scripted-repair";
const fixturePath = fileURLToPath(new URL("../../fixtures/racy-counter", import.meta.url));
const sample: RepairOutput = {
  rootCause: "Overlapping increments read and write the same field without synchronization.",
  repairStrategy: "Use an atomic increment.",
  explanation: "The increment needs one atomic read-modify-write on the shared counter.",
  candidateSource: `package counter

import "sync/atomic"

type Counter struct {
\tvalue atomic.Int64
}

func (c *Counter) Increment() {
\tc.value.Add(1)
}
`,
  potentialRisks: ["Check all accesses to the field during verification."],
};
const usage = { inputTokens: 120, outputTokens: 85, totalTokens: 205 };
const servedModel = "offline/counter-repair:free";
const failIfCalled = () => { throw new Error("The model should not be called."); };
const output = (value: RepairOutput = sample) => ({ content: JSON.stringify(value), metadata: { servedModel }, usage });

async function setup(t: TestContext, outcome: DiagnosticOutcome = "RACE_DETECTED") {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-repair-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtureDir = join(dir, "fixture");
  await cp(fixturePath, fixtureDir, { recursive: true });
  const fixture = await readFixture(fixtureDir);
  const read = { operation: "read" as const, goroutine: "goroutine 9", frames: [
    { function: "fixture.(*Counter).Increment()", file: "counter.go", line: 9 },
    { function: "fixture.TestConcurrentIncrement.func1()", file: "counter_test.go", line: 19 },
  ] };
  const write = { operation: "write" as const, goroutine: "goroutine 8", frames: read.frames.slice(0, 1) };
  const evidence: RaceEvidence = {
    issue: fixture.issue, outcome, failure: null, command: ["go", "test", "-race", "-count=1", "./..."],
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 5,
    exitCode: outcome === "CLEAN" ? 0 : 1, signal: null, artifact: "scripted-race.json",
    races: outcome === "CLEAN" ? [] : [
      { package: "fixture", test: "TestConcurrentIncrement", accesses: [read, write] },
      { package: "fixture", test: "TestConcurrentIncrement", accesses: [{ ...write, goroutine: "goroutine 13" }, read] },
    ],
  };
  const database = join(dir, "checkpoints.sqlite");
  const runsDir = join(dir, "runs");
  const report = await runInvestigation({
    fixture, config: loadConfig({}), database, runsDir, cacheDir: join(dir, "go-cache"), diagnostic: async () => evidence,
  });
  // Simulate a database produced before the repair tables existed.
  using db = new DatabaseSync(database);
  db.exec("DROP TABLE repair_attempts; DROP TABLE repair_checkpoints; DROP TABLE repairs;");
  return { dir, fixtureDir, database, runsDir, investigationRunId: report.runId, fixture, report };
}

void test("hands grouped evidence and read-only source to Omega, publishes one candidate, and reuses it", async (t) => {
  const options = await setup(t);
  const model = scriptedModel({ id: providerId, turns: [output()] });
  const report = await runRepair({ ...options, provider: model });
  assert.equal(model.calls, 1);
  const request = model.requests[0]!;
  const message = request.messages.findLast((entry) => entry.role === "user")?.content;
  assert.equal(typeof message, "string");
  assert.ok((message as string).startsWith(repairInputPrefix));
  const input = JSON.parse((message as string).slice(repairInputPrefix.length)) as RepairInput;
  assert.equal(input.outcome, "RACE_DETECTED");
  assert.equal(input.investigationRunId, options.investigationRunId);
  assert.equal(input.groups.length, 1);
  assert.equal(input.groups[0]?.occurrences, 2);
  assert.deepEqual(input.groups[0]?.accesses.map(({ operation }) => operation), ["read", "write"]);
  assert.ok(input.affectedLocations.some(({ file, line }) => file === "counter.go" && line === 9));
  assert.equal(input.target.source, await readFile(join(options.fixtureDir, "counter.go"), "utf8"));
  assert.equal(input.readOnlyTest.source, await readFile(join(options.fixtureDir, "counter_test.go"), "utf8"));
  assert.equal(request.tools?.length ?? 0, 0);
  assert.equal(request.maxOutputTokens, 5120);
  assert.equal(report.verificationStatus, "PENDING");
  assert.equal(report.actualModel, servedModel);
  assert.equal(report.requestedModel, "openrouter:openrouter/free");
  assert.equal(report.provider, providerId);
  assert.equal(report.originalFixtureDigest, options.fixture.issue.sourceDigest);
  assert.equal(report.originalSourceFingerprint, sha256(input.target.source));
  assert.equal(report.candidateSourceFingerprint, sha256(report.candidateSource));
  assert.deepEqual(report.usage, usage);
  assert.equal(new Date(report.generatedAt).toISOString(), report.generatedAt);
  assert.deepEqual((await readdir(report.candidateDirectory)).sort(), ["counter.go", "counter_test.go", "go.mod"]);
  assert.equal(await readFile(join(report.candidateDirectory, "counter.go"), "utf8"), sample.candidateSource);
  assert.match(report.unifiedPatch, /^--- a\/counter\.go\n\+\+\+ b\/counter\.go\n@@/);
  assert.match(report.unifiedPatch, /^-\tc\.value\+\+$/m);
  assert.match(report.unifiedPatch, /^\+\tc\.value\.Add\(1\)$/m);
  for (const { name, contents } of options.fixture.files) {
    assert.deepEqual(await readFile(join(options.fixtureDir, name)), contents);
    if (name !== "counter.go") assert.deepEqual(await readFile(join(report.candidateDirectory, name)), contents);
  }
  assert.deepEqual(await runRepair({ ...options, loadEnvironment: failIfCalled }), report);
  using db = new DatabaseSync(options.database, { readOnly: true });
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT report_json FROM runs").get()?.report_json)), options.report);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repairs").get()?.count, 1);
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT report_json FROM repairs").get()?.report_json)), report);
});

void test("groups reversed accesses even when function names collate as equal", async (t) => {
  const { fixtureDir, fixture, report } = await setup(t);
  const finding = report.evidence.races[0]!;
  const [read, write] = finding.accesses;
  const accentedRead = (name: string) => ({ ...read!, frames: [{ ...read!.frames[0]!, function: name }] });
  const accesses = [accentedRead("fixture.é"), accentedRead("fixture.e\u0301"), write!];
  report.evidence.races = [{ ...finding, accesses }, { ...finding, accesses: [...accesses].reverse() }];
  const { input } = await prepareRepair(fixtureDir, report, fixture.issue.sourceDigest);
  assert.equal(input.groups.length, 1);
  assert.equal(input.groups[0]?.occurrences, 2);
  assert.deepEqual(input.groups[0]?.accesses, accesses);
});

void test("reuses an exact published workspace but refuses extra files or changed contents", async (t) => {
  const { fixture, investigationRunId, runsDir } = await setup(t);
  const options = { fixture, investigationRunId, runsDir, repairId: "00000000-0000-0000-0000-000000000001",
    source: sample.candidateSource, renew: () => {} };
  const directory = await publishCandidate(options);
  const replay = { ...options, renew: () => assert.fail("An existing candidate must not be republished.") };
  assert.equal(await publishCandidate(replay), directory);
  const unexpected = join(directory, "extra.go");
  await writeFile(unexpected, "package counter\n");
  await assert.rejects(publishCandidate(replay), /does not match the checkpointed candidate/);
  await rm(unexpected);
  await assert.rejects(publishCandidate({ ...replay, source: sample.candidateSource.replace("Add(1)", "Add(2)") }),
    /does not match the checkpointed candidate/);
});

void test("rejects malformed model output and records usage before a later explicit attempt", async (t) => {
  const options = await setup(t);
  const invalid = { ...output(), content: JSON.stringify({ ...sample, path: "counter_test.go" }) };
  const model = scriptedModel({ id: providerId, turns: [invalid, output()] });
  await assert.rejects(runRepair({ ...options, provider: model }), /invalid repair response/);
  assert.equal(model.calls, 1);
  using db = new DatabaseSync(options.database, { readOnly: true });
  const failure = db.prepare("SELECT attempt, status, actual_model, usage_json, output_json FROM repair_attempts").get();
  assert.equal(failure?.attempt, 1);
  assert.equal(failure.status, "malformed");
  assert.equal(failure.actual_model, servedModel);
  assert.deepEqual(JSON.parse(String(failure.usage_json)), usage);
  assert.equal(failure.output_json, null);
  assert.equal((await runRepair({ ...options, provider: model })).verificationStatus, "PENDING");
  assert.equal(model.calls, 2);
});

void test("rejects invalid Go, identical source, and formatting-only replacements", async (t) => {
  for (const [label, change, message] of [
    ["invalid Go", () => "package counter\nfunc bad( {", /not a valid counter.go/],
    ["no implementation", () => "package counter\n\n// no code\n", /not a valid counter.go/],
    ["unchanged", (source: string) => source, /source is unchanged/],
    ["formatting only", (source: string) => source.replaceAll("\t", "    "), /source is unchanged/],
    ["blank", () => "\n   ", /invalid repair response/],
  ] as const) {
    await t.test(label, async (sub) => {
      const options = await setup(sub);
      const source = await readFile(join(options.fixtureDir, "counter.go"), "utf8");
      const model = scriptedModel({ id: providerId, turns: [output({ ...sample, candidateSource: change(source) })] });
      await assert.rejects(runRepair({ ...options, provider: model }), message);
      assert.equal(model.calls, 1);
      await assert.rejects(readdir(join(options.runsDir, options.investigationRunId, "repairs")), { code: "ENOENT" });
    });
  }
});

void test("uses persisted unchanged rejections to give corrective feedback without extending the attempt budget", async (t) => {
  for (const [label, corrected] of [["accepts a substantive repair", true], ["exhausts the budget after another rejection", false]] as const) {
    await t.test(label, async (sub) => {
      const options = await setup(sub);
      const original = await readFile(join(options.fixtureDir, "counter.go"), "utf8");
      const formattingOnly = original.replaceAll("\t", "    ");
      assert.notEqual(formattingOnly, original);
      const loadEnvironment = () => ({ OPENROUTER_API_KEY: "offline-unchanged-feedback-key" });
      const feedback = /previous candidate was identical to the original after Go formatting.*substantive concurrency repair/i;
      let firstCalls = 0;
      await assert.rejects(runRepair({ ...options, loadEnvironment, transport: async (_url, init) => {
        firstCalls++;
        const { messages } = JSON.parse(String(init?.body));
        assert.doesNotMatch(JSON.stringify(messages), feedback);
        const instructions = messages.find((message: { role: string }) => message.role === "system")?.content;
        for (const requirement of ["confirmed concurrency bug", "correct the defective synchronization", "intended functional behavior",
          "public APIs", "concurrent increment semantics", "diagnostic context, not requirements", "unchanged source is unacceptable",
          "actual implementation change", "Formatting-only and comment-only changes are insufficient"]) {
          assert.ok(instructions?.includes(requirement), `Missing repair instruction: ${requirement}`);
        }
        return Response.json({ choices: [{ message: { content: output({ ...sample, candidateSource: original }).content }, finish_reason: "stop" }] });
      } }), { code: "unchanged" });
      assert.equal(firstCalls, 1);
      await assert.rejects(readdir(join(options.runsDir, options.investigationRunId, "repairs")), { code: "ENOENT" });

      using db = new DatabaseSync(options.database, { readOnly: true });
      const attempts = db.prepare("SELECT repair_id, attempt, status, finish_reason, output_json FROM repair_attempts ORDER BY attempt");
      const [first] = attempts.all();
      assert.equal(first?.attempt, 1);
      assert.equal(first.status, "unchanged");
      assert.equal(first.finish_reason, "stop");
      assert.equal(first.output_json, null);

      let secondCalls = 0;
      const resume = () => runRepair({ ...options, loadEnvironment, transport: async (_url, init) => {
        secondCalls++;
        const { messages } = JSON.parse(String(init?.body));
        assert.match(JSON.stringify(messages), feedback);
        return Response.json({ choices: [{ message: { content: output(corrected ? sample : { ...sample, candidateSource: formattingOnly }).content },
          finish_reason: "stop" }] });
      } });
      if (corrected) {
        const report = await resume();
        assert.equal(report.repairId, first.repair_id);
        assert.equal(report.candidateSource, sample.candidateSource);
        assert.equal(await readFile(join(report.candidateDirectory, "counter.go"), "utf8"), sample.candidateSource);
        assert.deepEqual(await runRepair({ ...options, loadEnvironment: failIfCalled }), report);
      } else {
        await assert.rejects(resume(), { code: "unchanged" });
        await assert.rejects(resume(), /attempt budget exhausted/);
        await assert.rejects(readdir(join(options.runsDir, options.investigationRunId, "repairs")), { code: "ENOENT" });
      }
      assert.equal(secondCalls, 1);
      const [retained, second, ...extra] = attempts.all();
      assert.deepEqual(retained, first);
      assert.ok(second);
      assert.equal(second.repair_id, first.repair_id);
      assert.equal(second.attempt, 2);
      assert.equal(second.status, corrected ? "succeeded" : "unchanged");
      assert.equal(extra.length, 0);
    });
  }
});

void test("validates trivia and rejects directives while allowing ordinary comments", async (t) => {
  const original = "package counter\n\nvar original int\n";
  const signal = new AbortController().signal;
  const valid = "/* Package documentation. */\n\n// Leading comment.\npackage counter\n\n" +
    "/* Implementation notes. */\n// +builder is an ordinary comment.\nvar candidate int\n";
  assert.equal(await validateCandidate(original, valid, signal), valid);
  for (const [label, source] of [
    ["wrong package", "/* Package documentation. */\npackage other\n\nvar candidate int\n"],
    ["only trivia", "package counter\n\n/* No declarations. */\n// End of file."],
    ["indented go directive", "package counter\n\nfunc candidate() {\n\t//go:noinline\n}\n"],
    ["build directive with whitespace", "//\t+build linux\n\npackage counter\n\nvar candidate int\n"],
  ] as const) await t.test(label, async () => {
    await assert.rejects(validateCandidate(original, source, signal), /not a valid counter.go/);
  });
});

void test("preserves local candidate restrictions after formatting", async (t) => {
  const original = "package sample\n\nvar original int\n";
  const signal = new AbortController().signal;
  const valid = "package sample\n\n// lineage is an ordinary comment.\nvar candidate = 1\n";
  assert.equal(await validateCandidate(original, valid, signal, "sample", "sample.go"), valid);
  for (const [label, source] of [
    ["line comment remapping", "//line original.go:10\nvar candidate = 1\n"],
    ["inline block remapping", "var candidate = /*line original.go:10*/ 1\n"],
    ["TestMain", "func TestMain(m *testing.M) {}\n"],
    ["init hook", "func init() {}\n"],
    ["cgo import", 'import "C"\n'],
    ["aliased cgo import in a block", 'import (\n\talias "C"\n)\n'],
  ] as const) await t.test(label, async () => {
    await assert.rejects(validateCandidate(original, "package sample\n\n" + source, signal, "sample", "sample.go"), /not a valid sample.go/);
  });
});

void test("rejects non-race or unknown runs and a mismatched fixture fingerprint before inference", async (t) => {
  const provider = functionModel({ id: providerId, respond: failIfCalled });
  const clean = await setup(t, "CLEAN");
  await assert.rejects(runRepair({ ...clean, provider }), /requires a RACE_DETECTED investigation/);
  await assert.rejects(runRepair({ ...clean, investigationRunId: "00000000-0000-0000-0000-000000000000", provider }), /run not found/);
  const race = await setup(t);
  await writeFile(join(race.fixtureDir, "counter_test.go"), "package counter\n");
  await assert.rejects(runRepair({ ...race, provider }), /fingerprint mismatch/);
  assert.equal(provider.calls, 0);
});

void test("missing API key and paid selection fail before making or reserving a request", async (t) => {
  const options = await setup(t);
  const transport = function () { assert.fail("The request must be rejected before transport."); };
  await assert.rejects(runRepair({ ...options, transport, loadEnvironment: () => ({}) }), /OPENROUTER_API_KEY is required/);
  for (const env of [{ NIGHT_SHIFT_REPAIR_PROVIDER: "futureagi" }, { NIGHT_SHIFT_REPAIR_MODEL: "openrouter:openrouter/auto" },
    { NIGHT_SHIFT_REPAIR_MODEL: "openrouter:openai/gpt-4o-mini" }, { NIGHT_SHIFT_REPAIR_MODEL: "openrouter/free" }]) {
    await assert.rejects(runRepair({ ...options, transport, loadEnvironment: () => env }), /only permits/);
  }
  using db = new DatabaseSync(options.database, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, 0);
});

void test("provider failures are sanitized, not retried, and exhaust a persistent budget", async (t) => {
  const options = await setup(t);
  const model = scriptedModel({ id: providerId, turns: [new Error("private upstream details"), new Error("more private details")] });
  for (const expectedCalls of [1, 2]) {
    await assert.rejects(runRepair({ ...options, provider: model }), { message: /free route is unavailable.*No fallback/ });
    assert.equal(model.calls, expectedCalls);
  }
  await assert.rejects(runRepair({ ...options, provider: model }), /attempt budget exhausted/);
  assert.equal(model.calls, 2);
});

void test("the direct Omega provider sends one bounded free-route request and records wire metadata", async (t) => {
  const options = await setup(t);
  let calls = 0;
  const key = "dummy-key-for-offline-wire-test";
  const transport: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization") === `Bearer ${key}`, true);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "openrouter/free");
    assert.deepEqual(body.provider, { allow_fallbacks: false, require_parameters: true, max_price: { prompt: 0, completion: 0, request: 0, image: 0 } });
    assert.ok(body.plugins.some((plugin: { id: string; enabled: boolean }) => plugin.id === "web" && plugin.enabled === false));
    assert.equal(body.max_tokens, 5120);
    assert.deepEqual(body.reasoning, { max_tokens: 1024 });
    for (const name of ["models", "tools", "response_format", "preset", "stream", "reasoning_effort"]) assert.equal(body[name], undefined);
    assert.equal(String(init?.body).includes(key), false);
    // Exercise a valid response beyond the previous 64 KiB limit; only the validated result is retained.
    return Response.json({ model: servedModel, choices: [{ message: { content: JSON.stringify(sample) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 85, total_tokens: 205, completion_tokens_details: { reasoning_tokens: 0 }, cost: 0 },
      padding: "x".repeat(96 * 1024) });
  };
  const loadEnvironment = () => ({ OPENROUTER_API_KEY: key, AGENTCC_API_KEY: "unused-gateway-test-value" });
  const report = await runRepair({ ...options, transport, loadEnvironment });
  assert.equal(calls, 1);
  assert.equal(report.provider, "openrouter");
  assert.equal(report.actualModel, servedModel);
  assert.equal(report.finishReason, "stop");
  assert.deepEqual(report.usage, { ...usage, reasoningTokens: 0 });
  assert.equal((await readFile(options.database)).includes(key), false);
});

void test("records OpenRouter length truncation and usage before parsing JSON, without retrying or publishing", async (t) => {
  const options = await setup(t);
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls++;
    // Even complete JSON cannot be published if the provider says it was truncated.
    const content = calls === 1 ? '{"rootCause":"cut off' : JSON.stringify(sample);
    return Response.json({ model: servedModel, choices: [{ message: { content }, finish_reason: "length" }],
      usage: { prompt_tokens: 129, completion_tokens: 4096, total_tokens: 4225, completion_tokens_details: { reasoning_tokens: 3800 } } });
  };
  const run = () => runRepair({ ...options, transport, loadEnvironment: () => ({ OPENROUTER_API_KEY: "offline-truncation-key" }) });
  for (const expectedCalls of [1, 2]) {
    await assert.rejects(run(), { code: "OUTPUT_TRUNCATED", message: /^OUTPUT_TRUNCATED:/ });
    assert.equal(calls, expectedCalls);
  }
  await assert.rejects(run(), /attempt budget exhausted/);
  assert.equal(calls, 2);
  await assert.rejects(readdir(join(options.runsDir, options.investigationRunId, "repairs")), { code: "ENOENT" });
  using db = new DatabaseSync(options.database, { readOnly: true });
  const attempts = db.prepare("SELECT status, actual_model, finish_reason, usage_json, output_json FROM repair_attempts ORDER BY attempt").all();
  assert.equal(attempts.length, 2);
  for (const attempt of attempts) {
    assert.equal(attempt.status, "OUTPUT_TRUNCATED");
    assert.equal(attempt.actual_model, servedModel);
    assert.equal(attempt.finish_reason, "length");
    assert.equal(attempt.output_json, null);
    assert.deepEqual(JSON.parse(String(attempt.usage_json)), { inputTokens: 129, outputTokens: 296, reasoningTokens: 3800, totalTokens: 4225 });
  }
});

void test("records a reasoning-only OpenRouter length stop as OUTPUT_TRUNCATED with zero visible tokens", async (t) => {
  const options = await setup(t);
  const model = "recursive/flint-v1.1:free";
  let calls = 0;
  const transport: typeof fetch = async () => {
    if (++calls === 1) {
      return Response.json({ model, choices: [{ message: { content: "", reasoning: "Offline reasoning text." }, finish_reason: "length" }],
        usage: { prompt_tokens: 878, completion_tokens: 2048, total_tokens: 2926, completion_tokens_details: { reasoning_tokens: 2048 } } });
    }
    return Response.json({ model, choices: [{ message: { content: JSON.stringify(sample) }, finish_reason: "stop" }] });
  };
  const run = () => runRepair({ ...options, transport, loadEnvironment: () => ({ OPENROUTER_API_KEY: "offline-reasoning-key" }) });
  await assert.rejects(run(), { code: "OUTPUT_TRUNCATED" });
  assert.equal(calls, 1);
  await assert.rejects(readdir(join(options.runsDir, options.investigationRunId, "repairs")), { code: "ENOENT" });
  using db = new DatabaseSync(options.database, { readOnly: true });
  const attempts = db.prepare("SELECT attempt, status, actual_model, finish_reason, usage_json, output_json FROM repair_attempts ORDER BY attempt");
  const [failure] = attempts.all();
  assert.equal(failure?.attempt, 1);
  assert.equal(failure.status, "OUTPUT_TRUNCATED");
  assert.equal(failure.actual_model, model);
  assert.equal(failure.finish_reason, "length");
  assert.equal(failure.output_json, null);
  assert.deepEqual(JSON.parse(String(failure.usage_json)), { inputTokens: 878, outputTokens: 0, reasoningTokens: 2048, totalTokens: 2926 });

  assert.equal((await run()).verificationStatus, "PENDING");
  assert.equal(calls, 2);
  const [retained, success] = attempts.all();
  assert.deepEqual(retained, failure);
  assert.equal(success?.attempt, 2);
  assert.equal(success.status, "succeeded");
});

void test("classifies SDK-normalized output truncation without the raw response", async (t) => {
  const options = await setup(t);
  const model = scriptedModel({ id: providerId, turns: [{ ...output(), truncation: { kind: "max_tokens", providerReason: "max_tokens" } }] });
  await assert.rejects(runRepair({ ...options, provider: model }), { code: "OUTPUT_TRUNCATED" });
  assert.equal(model.calls, 1);
  using db = new DatabaseSync(options.database, { readOnly: true });
  assert.equal(db.prepare("SELECT finish_reason FROM repair_attempts").get()?.finish_reason, "max_tokens");
});

void test("the finish-reason migration preserves legacy repair history, checkpoints, and exhausted attempts", async (t) => {
  const options = await setup(t);
  const model = scriptedModel({ id: providerId, turns: ["invalid", "invalid"] });
  for (const expectedCalls of [1, 2]) {
    await assert.rejects(runRepair({ ...options, provider: model }), /invalid repair response/);
    assert.equal(model.calls, expectedCalls);
  }
  using db = new DatabaseSync(options.database);
  db.exec("ALTER TABLE repair_attempts DROP COLUMN finish_reason");
  const attempts = db.prepare("SELECT * FROM repair_attempts ORDER BY attempt").all();
  const checkpoints = db.prepare("SELECT * FROM repair_checkpoints ORDER BY seq").all();
  const investigation = db.prepare("SELECT * FROM runs").get();
  await assert.rejects(runRepair({ ...options, provider: model }), /attempt budget exhausted/);
  assert.equal(model.calls, 2);
  assert.equal(db.prepare("SELECT attempts FROM repairs").get()?.attempts, 2);
  assert.deepEqual(db.prepare("SELECT * FROM repair_attempts ORDER BY attempt").all().map(({ finish_reason, ...attempt }) => {
    assert.equal(finish_reason, null);
    return attempt;
  }), attempts.map((attempt) => ({ ...attempt })));
  assert.deepEqual(db.prepare("SELECT * FROM repair_checkpoints ORDER BY seq").all(), checkpoints);
  assert.deepEqual(db.prepare("SELECT * FROM runs").get(), investigation);
});

void test("the direct provider does not retry rate limits or format refusals", async (t) => {
  const options = await setup(t);
  let calls = 0;
  let status = 429;
  const transport: typeof fetch = async () => {
    calls++;
    return Response.json({ error: { message: "private details mentioning response_format" } }, { status });
  };
  const run = () => runRepair({ ...options, transport, loadEnvironment: () => ({ OPENROUTER_API_KEY: "offline-refusal-key" }) });
  await assert.rejects(run(), /rate limited/);
  assert.equal(calls, 1);
  status = 400;
  await assert.rejects(run(), /free route is unavailable.*No fallback/);
  assert.equal(calls, 2);
});

void test("handles a provider timeout and rejects a positive reported charge without fallback", async (t) => {
  const options = await setup(t);
  const loadEnvironment = () => ({ OPENROUTER_API_KEY: "offline-timeout-price-key" });
  let calls = 0;
  await assert.rejects(runRepair({ ...options, loadEnvironment, transport: async () => {
    calls++;
    throw new DOMException("upstream timed out", "TimeoutError");
  } }), /model request timed out/);
  assert.equal(calls, 1);
  await assert.rejects(runRepair({ ...options, loadEnvironment, transport: async () => {
    calls++;
    return Response.json({ model: servedModel, choices: [{ message: { content: JSON.stringify(sample) } }], usage: { cost: 0.01 } });
  } }), /reported a positive cost/);
  assert.equal(calls, 2);
});

void test("rejects oversize or credential-bearing upstream responses without persisting them", async (t) => {
  const options = await setup(t);
  const key = "dummy-key-for-offline-response-test";
  const optionsWithKey = { ...options, loadEnvironment: () => ({ OPENROUTER_API_KEY: key }) };
  await assert.rejects(runRepair({ ...optionsWithKey, transport: async () => new Response("x".repeat(129 * 1024)) }),
    /invalid repair response|unavailable/);
  const transport: typeof fetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify({ ...sample, explanation: key }) } }] });
  await assert.rejects(runRepair({ ...optionsWithKey, transport }), /credential and was rejected|invalid repair response/);
  using db = new DatabaseSync(options.database, { readOnly: true });
  for (const table of ["repairs", "repair_checkpoints", "repair_attempts"]) {
    assert.equal(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()).includes(key), false);
  }
});

void test("resumes Omega after SIGKILL, retaining the repair ID and counting the interrupted attempt", { timeout: 20_000 }, async (t) => {
  const options = await setup(t);
  const child = fork(fileURLToPath(new URL("./helpers/repair-worker.js", import.meta.url)), [options.dir, options.investigationRunId], { silent: true });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const [message] = await Promise.race([
    once(child, "message"), exit.then(([code]) => { throw new Error(`Repair worker exited ${code}: ${stderr}`); }),
  ]);
  assert.equal(message, "inference reserved");
  const model = scriptedModel({ id: providerId, turns: [output()] });
  await assert.rejects(runRepair({ ...options, provider: model }), /repair is already running/);
  assert.equal(model.calls, 0);
  child.kill("SIGKILL");
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  using db = new DatabaseSync(options.database);
  const repairId = db.prepare("SELECT repair_id FROM repairs").get()?.repair_id;
  const saved = db.prepare("SELECT omega_run_id, checkpoint_json FROM repair_checkpoints ORDER BY seq DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(String(saved?.checkpoint_json)).nextNodeIds, ["generate"]);
  db.exec("UPDATE repairs SET lease_expires_ms = 0");
  const report = await runRepair({ ...options, provider: model });
  assert.equal(report.repairId, repairId);
  assert.equal(model.calls, 1);
  const checkpoints = db.prepare("SELECT omega_run_id, checkpoint_json FROM repair_checkpoints ORDER BY seq").all();
  // Omega gives resumed executions a fresh ID, but keeps the prior input checkpoint and starts at generate.
  assert.equal(checkpoints[0]?.omega_run_id, saved?.omega_run_id);
  assert.notEqual(checkpoints[1]?.omega_run_id, saved?.omega_run_id);
  assert.deepEqual(checkpoints.map((row) => JSON.parse(String(row.checkpoint_json)).nextNodeIds), [["generate"], ["repair-result"], []]);
  assert.deepEqual(db.prepare("SELECT status FROM repair_attempts ORDER BY attempt").all().map((row) => row.status), ["interrupted", "succeeded"]);
});

void test("recovers a durable generation after the candidate workspace could not be published", async (t) => {
  const options = await setup(t);
  const blockedPath = join(options.dir, "blocked-runs");
  await writeFile(blockedPath, "This is not a directory");
  const model = scriptedModel({ id: providerId, turns: [output()] });
  await assert.rejects(runRepair({ ...options, runsDir: blockedPath, provider: model }), /real directories/);
  assert.equal(model.calls, 1);
  using db = new DatabaseSync(options.database, { readOnly: true });
  const checkpoint = db.prepare("SELECT checkpoint_json FROM repair_checkpoints ORDER BY seq DESC LIMIT 1").get();
  assert.ok(JSON.parse(String(checkpoint?.checkpoint_json)).completedNodeIds.includes("repair-result"));
  const report = await runRepair({ ...options, provider: model });
  assert.equal(report.verificationStatus, "PENDING");
  assert.equal(model.calls, 1);
});

void test("retains a validated generation even if its Omega checkpoint was interrupted", async (t) => {
  const options = await setup(t);
  // Have an initial failed invocation migrate the old schema and create its input checkpoint.
  await assert.rejects(runRepair({ ...options, loadEnvironment: () => ({}) }), /OPENROUTER_API_KEY is required/);
  using db = new DatabaseSync(options.database);
  db.exec(`CREATE TRIGGER interrupt_generation BEFORE INSERT ON repair_checkpoints WHEN NEW.seq = 2
    BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;`);
  let calls = 0;
  await assert.rejects(runRepair({
    ...options,
    loadEnvironment: () => ({ OPENROUTER_API_KEY: "offline-checkpoint-key" }),
    transport: async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: JSON.stringify(sample) } }] });
    },
  }), /simulated interruption|workflow did not complete|did not produce a durable generation/);
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT status FROM repair_attempts").get()?.status, "succeeded");
  db.exec("DROP TRIGGER interrupt_generation");
  const report = await runRepair({ ...options, loadEnvironment: failIfCalled });
  assert.equal(report.verificationStatus, "PENDING");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM repair_attempts").get()?.count, 1);
});

void test("unified patch preserves line endings and marks a missing final newline", () => {
  assert.equal(unifiedPatch("package counter\nvar n int", "package counter\nvar n int\n"),
    "--- a/counter.go\n+++ b/counter.go\n@@ -1,2 +1,2 @@\n package counter\n-var n int\n\\ No newline at end of file\n+var n int\n");
  assert.equal(unifiedPatch("package counter\r\n\r\nvar n int\r\n", "package counter\r\n\r\nvar n int32\r\n"),
    "--- a/counter.go\n+++ b/counter.go\n@@ -1,3 +1,3 @@\n package counter\r\n \r\n-var n int\r\n+var n int32\r\n");
  const line = `// ${"x".repeat(32 * 1024)}`;
  assert.equal(unifiedPatch("", line),
    `--- a/counter.go\n+++ b/counter.go\n@@ -0,0 +1,1 @@\n+${line}\n\\ No newline at end of file\n`);
});
