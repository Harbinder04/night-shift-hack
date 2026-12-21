import { performance } from "node:perf_hooks";
import { classifyGoRace } from "../tools/go-race-output.js";
import type { ProcessCapture } from "../tools/process.js";
import type { VerificationCheck, VerificationStage, VerificationStageResult } from "../types.js";
import { verificationLimits, type VerifyConfig } from "./config.js";
import { functionalTest, preflightCommand, raceSmokeCommand, type VerificationWorkspace } from "./harness.js";
import { localTest, packageArg } from "../tools/local-diagnostic.js";
import { localRace, testTelemetry } from "../tools/package-telemetry.js";
import type { LocalPackage } from "../types.js";
import { fixturePackage, originalTest } from "./integrity.js";

export const checkCommands = {
  build: ["go", "build", "./..."],
  test: ["go", "test", "-count=1", "-json", "-vet=off", "-overlay=../control/overlay.json", "./..."],
  race: ["go", "test", `-count=${verificationLimits.raceRepetitions}`, "-race", "-json", "-vet=off", "-overlay=../control/overlay.json", "./..."],
  vet: ["go", "vet", "./..."],
} as const satisfies Record<VerificationCheck, readonly string[]>;
export const checkOrder = ["build", "test", "race", "vet"] as const;

export type ExecutionResult = ProcessCapture & { infrastructureFailure?: string };
export type ExecutionRequest = {
  stage: "isolation" | VerificationCheck | "discovery" | "diagnose";
  workspace: VerificationWorkspace;
  repairId: string;
  command: readonly string[];
  timeoutMs: number;
  signal: AbortSignal;
  renew: () => void;
};
export type VerificationExecutor = {
  id: string;
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
};

export function unavailable(reason: string, capture?: ProcessCapture): ExecutionResult {
  return {
    ...(capture ?? { stdout: "", stderr: "", exitCode: null, signal: null, failure: null, spawnError: null }),
    infrastructureFailure: reason,
  };
}

export type LocalChecks = { packageDir: string; pkg: LocalPackage; required: string[] };
type Decision = Pick<VerificationStageResult, "outcome" | "failure" | "testPasses" | "failedTests" | "diagnosticOutcome">;
const inconclusive = (failure: string): Decision => ({ outcome: "INCONCLUSIVE", failure });
const rejected = (failure: string): Decision => ({ outcome: "REJECTED", failure });
const passed: Decision = { outcome: "PASSED", failure: null };

export function classifyCheck(stage: Exclude<VerificationStage, "integrity">, capture: ExecutionResult, local?: LocalChecks): Decision {
  if (capture.infrastructureFailure) return inconclusive(capture.infrastructureFailure);
  if (capture.failure === "timeout") return inconclusive("Execution reached its wall-clock timeout.");
  if (capture.failure === "output-limit") return inconclusive("Execution exceeded the output capture limit.");
  if (capture.failure || capture.exitCode === null || capture.signal) return inconclusive("The diagnostic process could not start or complete normally.");
  if (/no space left on device|resource temporarily unavailable|cannot allocate memory|out of memory|pthread_create failed|signal: killed|\bENOSPC\b|\bEAGAIN\b/i.test(`${capture.stderr}\n${capture.stdout}`)) {
    return inconclusive("The execution environment appears to have exhausted a resource.");
  }
  if (stage === "isolation") {
    if (local) return capture.exitCode === 0 && /^ok\s+command-line-arguments\s+/m.test(capture.stdout) ? passed
      : inconclusive("Restricted execution or the CGO/race toolchain preflight failed.");
    if (capture.exitCode === 3 && /^NIGHT_SHIFT_SOURCE_REJECTED: [^\r\n]+/m.test(capture.stdout)) {
      return rejected(/^NIGHT_SHIFT_SOURCE_REJECTED: ([^\r\n]+)/m.exec(capture.stdout)![1]!);
    }
    if (capture.exitCode === 0 && /^NIGHT_SHIFT_SOURCE_ALLOWED\r?$/m.test(capture.stdout) && /^ok\s+command-line-arguments\s+/m.test(capture.stdout)) return passed;
    return inconclusive("Restricted execution or the CGO/race toolchain preflight failed.");
  }
  if (capture.exitCode !== 0 && capture.exitCode !== 1) return inconclusive("The Go command exited abnormally.");
  if (stage === "build" || stage === "vet") {
    return capture.exitCode === 0 ? passed : rejected(stage === "build" ? "Candidate compilation failed." : "go vet reported a failure.");
  }
  return local ? classifyLocalTests(stage, capture, local) : classifyTests(stage, capture);
}

function classifyLocalTests(stage: "race" | "test", capture: ExecutionResult, { pkg, required }: LocalChecks): Decision {
  const events = testTelemetry(capture.stdout, pkg.importPath);
  const testPasses = Object.fromEntries(required.map((test) => [test, events.passes.get(test) ?? 0]));
  const failedTests = [...events.failed].slice(0, 8);
  let raceClean = stage !== "race";
  if (stage === "race") {
    const result = localRace(capture, pkg);
    if (result.outcome === "RACE_DETECTED") return { ...rejected("The Go race detector reproduced a data race."), testPasses, failedTests, diagnosticOutcome: "RACE_DETECTED" };
    if (result.failure === "incomplete-report") return { ...inconclusive("The Go race detector emitted an incomplete race report."), testPasses };
    raceClean = result.outcome === "CLEAN";
  }
  if (events.buildFailed && capture.exitCode === 1) return rejected("Go could not compile the candidate with its pinned tests.");
  if (events.malformed) return { ...inconclusive("Go test telemetry was malformed or incomplete."), testPasses };
  if (capture.exitCode === 1 && events.terminal === "fail") return { ...rejected("Go regression tests failed."), testPasses, failedTests };
  if (capture.exitCode !== 0 || events.terminal === "fail" || failedTests.length) return inconclusive("Go test exit status disagrees with the package telemetry.");
  const expected = stage === "race" ? verificationLimits.raceRepetitions : 1;
  if (!required.length || events.terminal !== "pass" || required.some((test) => events.skipped.has(test) || testPasses[test] !== expected)) {
    return { ...rejected(`Required tests did not all run and pass ${expected} time(s).`), testPasses };
  }
  return { ...(raceClean ? passed : inconclusive("The Go race detector output disagrees with the test telemetry.")), testPasses };
}

function classifyTests(stage: "race" | "test", capture: ExecutionResult): Decision {
  const expectedCount = stage === "race" ? verificationLimits.raceRepetitions : 1;
  const expectedTests = [originalTest, functionalTest];
  const testPasses: Record<string, number> = Object.fromEntries(expectedTests.map((name) => [name, 0]));
  const active = new Set<string>();
  const output: string[] = [];
  let packageStarted = false;
  let packageResult: "pass" | "fail" | "skip" | undefined;
  let testFailed = false;
  let testSkipped = false;
  let malformed = false;
  for (const line of capture.stdout.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event?.Action !== "string") { malformed = true; continue; }
      if (event.Package !== fixturePackage) continue;
      if (event.Action === "output" && typeof event.Output === "string") output.push(event.Output);
      const { Action: action, Test: name } = event;
      if (!name) {
        if (action === "start") {
          if (packageStarted) malformed = true;
          packageStarted = true;
        } else if (action === "pass" || action === "fail" || action === "skip") {
          if (!packageStarted || packageResult) malformed = true;
          packageResult = action;
        }
      } else if (expectedTests.includes(name)) {
        if (!packageStarted || packageResult) malformed = true;
        if (action === "run") {
          if (active.has(name)) malformed = true;
          active.add(name);
        } else if (action === "pass" || action === "fail" || action === "skip") {
          if (!active.delete(name)) malformed = true;
          if (action === "pass") testPasses[name] = testPasses[name]! + 1;
          if (action === "fail") testFailed = true;
          if (action === "skip") testSkipped = true;
        }
      }
    } catch { malformed = true; }
  }
  if (stage === "race") {
    const race = classifyGoRace({ ...capture, stdout: output.join(""), failure: null }, "/input/source");
    if (race.outcome === "RACE_DETECTED") {
      return { ...rejected("The Go race detector reproduced a data race."), testPasses, diagnosticOutcome: "RACE_DETECTED" };
    }
    if (race.failure === "incomplete-report") return { ...inconclusive("The Go race detector emitted an incomplete race report."), testPasses };
  }
  let result: Decision;
  if (malformed || !packageResult || active.size) result = inconclusive("Go test telemetry was malformed or incomplete.");
  else if (testFailed || packageResult === "fail") result = rejected("Go regression tests failed.");
  else if (capture.exitCode !== 0) result = inconclusive("Go test exit status disagrees with the package telemetry.");
  else if (testSkipped || packageResult === "skip" || expectedTests.some((name) => testPasses[name] !== expectedCount)) {
    result = rejected(`Expected tests did not all run and pass ${expectedCount} time(s).`);
  } else result = passed;
  return { ...result, testPasses };
}

export async function runCheck(stage: Exclude<VerificationStage, "integrity">, config: VerifyConfig,
  executor: VerificationExecutor, context: Omit<ExecutionRequest, "stage" | "command" | "timeoutMs">, local?: LocalChecks): Promise<VerificationStageResult> {
  const command = local ? stage === "isolation" ? raceSmokeCommand
    : stage === "build" ? ["go", "build", "-mod=readonly", "-o", "/scratch/compiled-package", packageArg(local.packageDir)]
    : stage === "vet" ? ["go", "vet", "-mod=readonly", packageArg(local.packageDir)]
    : localTest(local.packageDir, stage === "race" ? verificationLimits.raceRepetitions : 1, stage === "race")
    : stage === "isolation" ? preflightCommand : checkCommands[stage];
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const capture = await executor.execute({ ...context, stage, command, timeoutMs: stage === "race" ? config.raceTimeoutMs : config.timeoutMs });
  context.signal.throwIfAborted();
  const decision = classifyCheck(stage, capture, local);
  return {
    stage, command: [...command], startedAt, endedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started),
    exitCode: capture.exitCode, stdout: capture.stdout, stderr: capture.stderr, ...decision,
    ...(stage === "race" ? { diagnosticOutcome: decision.diagnosticOutcome ?? (decision.outcome === "PASSED" ? "CLEAN" : "INCONCLUSIVE") } : {}),
  };
}
