import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { classifyGoRace } from "../src/tools/go-race-output.js";
import { diagnoseRace, readFixture } from "../src/tools/go-race.js";

const root = "/fixture";
const pkg = "nightshift.example/racy-counter";
const race = [
  "==================",
  "WARNING: DATA RACE",
  "Read at 0x1234 by goroutine 9:",
  `  ${pkg}.(*Counter).Increment()`,
  "      /fixture/counter.go:9 +0x2b",
  `  ${pkg}.TestConcurrentIncrement.func1()`,
  "      /fixture/counter_test.go:19 +0x4d",
  "",
  "Previous write at 0x1234 by goroutine 8:",
  `  ${pkg}.(*Counter).Increment()`,
  "      /fixture/counter.go:9 +0x4d",
  "==================",
].join("\n");

void test("extracts conflicting accesses, source frames, and test context from plain Go output", () => {
  const result = classifyGoRace({
    stdout: `${race}\n--- FAIL: TestConcurrentIncrement (0.00s)\nFAIL\t${pkg}\t0.012s\nFAIL\n`,
    stderr: "",
    exitCode: 1,
    failure: null,
  }, root);
  assert.equal(result.outcome, "RACE_DETECTED");
  assert.equal(result.failure, null);
  assert.deepEqual(result.races, [{
    package: pkg,
    test: "TestConcurrentIncrement",
    accesses: [
      { operation: "read", goroutine: "goroutine 9", frames: [
        { function: `${pkg}.(*Counter).Increment()`, file: "counter.go", line: 9 },
        { function: `${pkg}.TestConcurrentIncrement.func1()`, file: "counter_test.go", line: 19 },
      ] },
      { operation: "write", goroutine: "goroutine 8", frames: [{ function: `${pkg}.(*Counter).Increment()`, file: "counter.go", line: 9 }] },
    ],
  }]);
});

void test("distinguishes successful tests, failed tests, build/setup failures, timeouts, and tool errors", () => {
  const capture = { stdout: "", stderr: "", exitCode: 1, failure: null };
  const cases = [
    { stdout: `ok\t${pkg}\t1.022s\n`, exitCode: 0, expected: "CLEAN" },
    { stdout: `--- FAIL: TestOther (0.00s)\nFAIL\t${pkg}\t0.012s\n`, expected: "TEST_FAILURE" },
    { stdout: `FAIL\t${pkg}\t0.012s\n`, stderr: "panic: failed assertion", expected: "TEST_FAILURE" },
    { stdout: `FAIL\t${pkg}\t[build failed]\n`, stderr: "undefined: Missing", expected: "BUILD_FAILURE" },
    { stdout: `FAIL\t${pkg}\t[setup failed]\n`, expected: "BUILD_FAILURE" },
    { stdout: `?\t${pkg}\t[no test files]\n`, exitCode: 0, expected: "TOOL_ERROR" },
    { stdout: "WARNING: DATA RACE\n", expected: "TOOL_ERROR" },
    { stderr: "go: -race requires cgo", expected: "TOOL_ERROR" },
    { failure: "spawn-error" as const, exitCode: null, expected: "TOOL_ERROR" },
    { failure: "output-limit" as const, stderr: race, expected: "TOOL_ERROR" },
    { failure: "timeout" as const, stdout: race, expected: "TIMEOUT" },
  ];
  for (const { expected, ...override } of cases) {
    assert.equal(classifyGoRace({ ...capture, ...override }, root).outcome, expected);
  }
});

void test("validates configurable timeout and retry bounds", () => {
  assert.equal(loadConfig({ NIGHT_SHIFT_GO_TIMEOUT_MS: "2500" }).goTimeoutMs, 2500);
  for (const timeout of ["0", "999", "600001", "1e4", "invalid"]) {
    assert.throws(() => loadConfig({ NIGHT_SHIFT_GO_TIMEOUT_MS: timeout }), /NIGHT_SHIFT_GO_TIMEOUT_MS/);
  }
  assert.throws(() => loadConfig({ NIGHT_SHIFT_MAX_ATTEMPTS: "0" }), /NIGHT_SHIFT_MAX_ATTEMPTS/);
});

void test("captures real Go build/test failures and enforces a subprocess wall-clock timeout", { timeout: 150_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-diagnostic-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await readFixture(fileURLToPath(new URL("../../fixtures/racy-counter", import.meta.url)));
  const runDir = join(dir, "runs");
  const cacheDir = join(dir, "cache");
  const check = async (testBody: string, timeoutMs: number) => {
    // Exercise the runner on an in-memory fixture variant; don't edit the real Go files.
    const files = fixture.files.map((file) => file.name === "counter_test.go"
      ? { ...file, contents: Buffer.from(testBody) } : file);
    return diagnoseRace({ ...fixture, files }, { runDir, cacheDir, timeoutMs });
  };
  const build = await check('package counter\nvar _ = missingIdentifier\n', 120_000);
  assert.equal(build.outcome, "BUILD_FAILURE");
  const artifact: { stdout: string; stderr: string; exitCode: number } = JSON.parse(await readFile(join(runDir, build.artifact), "utf8"));
  assert.match(artifact.stdout, /\[build failed\]/);
  assert.match(artifact.stderr, /undefined: missingIdentifier/);
  assert.equal(artifact.exitCode, 1);
  const fail = await check('package counter\nimport "testing"\nfunc TestCounter(t *testing.T) { t.Fatal("ordinary failure") }\n', 120_000);
  assert.equal(fail.outcome, "TEST_FAILURE");
  const clean = await check('package counter\nimport "testing"\nfunc TestCounter(t *testing.T) {}\n', 120_000);
  assert.equal(clean.outcome, "CLEAN");
  const timeout = await check('package counter\nimport ("testing"; "time")\nfunc TestCounter(t *testing.T) { time.Sleep(30 * time.Second) }\n', 1500);
  assert.equal(timeout.outcome, "TIMEOUT");
  assert.equal(timeout.signal, "SIGKILL");
  assert.ok(timeout.durationMs >= 1400 && timeout.durationMs < 15_000);
  assert.ok(Date.parse(timeout.endedAt) >= Date.parse(timeout.startedAt));
});
