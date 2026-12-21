import { setTimeout as delay } from "node:timers/promises";
import type { VerificationStageResult } from "../types.js";
import { sourceMount, validTestName } from "../tools/package-telemetry.js";

export type RetryClock = { now: () => number; random: () => number; wait: (ms: number, signal: AbortSignal) => Promise<void> };
export const systemRetryClock: RetryClock = { now: Date.now, random: Math.random, wait: (ms, signal) => delay(ms, undefined, { signal }) };
export type RetryWindow = { scheduledAt: number; retryAt: number; deadline: number };

export function isTransient(code: string) {
  return code === "rate_limit" || code === "temporary" || code === "timeout";
}

export function retryWindow(attempt: number, initialMs: number, clock: RetryClock, retryAfter?: number): RetryWindow {
  const scheduledAt = clock.now();
  const base = Math.min(30_000, initialMs * 2 ** (attempt - 1));
  // Jitter upwards so free endpoints still get the configured minimum congestion delay.
  const localDelay = Math.min(30_000, Math.ceil(base * (1 + clock.random() * 0.5)));
  return { scheduledAt, retryAt: Math.max(scheduledAt + localDelay, retryAfter ?? 0), deadline: scheduledAt + 240_000 };
}

const generationReasons = {
  unchanged: "The previous candidate was identical to the original after Go formatting. Make a substantive concurrency repair.",
  malformed: "Return exactly one valid JSON object with the required fields, escaped strings, and no framing or additional text.",
  OUTPUT_TRUNCATED: "The previous response reached its output limit. Keep explanations short and prioritize complete source and the closing JSON brace.",
  syntax: "The previous source failed counter.go syntax or source validation. Return a complete, syntactically valid replacement.",
} as const;

type SourceLocation = { file: string; line: number; column?: number };
type Evidence = { locations?: SourceLocation[]; diagnostic?: string; test?: string; expected?: number; actual?: number; exitCode?: number };
export type CorrectiveFeedback = { previousAttempt: number; failure: string; instruction: string; check?: string; evidence?: Evidence };

export function generationFeedback(previousAttempt: number, code: string, location?: { line: number; column: number }, target?: string): CorrectiveFeedback | undefined {
  if (!Object.hasOwn(generationReasons, code)) return undefined;
  const instruction = target && code === "syntax" ? "The previous candidate failed Go syntax or source validation. Return one complete replacement for the selected file."
    : generationReasons[code as keyof typeof generationReasons];
  return { previousAttempt, failure: code, instruction,
    ...(location ? { evidence: { locations: [{ file: target ?? "counter.go", ...location }] } } : {}) };
}

export function verificationFeedback(previousAttempt: number, stage: VerificationStageResult | undefined, localFiles?: readonly string[]): CorrectiveFeedback | undefined {
  if (stage?.outcome !== "REJECTED") return undefined;
  const common = { previousAttempt, check: stage.stage };
  const evidence: Evidence = stage.exitCode === null ? {} : { exitCode: stage.exitCode };
  // Read untrusted diagnostics only to select known tokens and bounded numeric fields. Never echo text or paths.
  const output = `${stage.stderr}\n${stage.stdout}`;
  const locations: SourceLocation[] = [];
  const positions = localFiles ? /(?:^|[\s"])((?:\/input\/source\/|\.\/)?[A-Za-z0-9_.\/-]+\.go):(\d{1,6})(?::(\d{1,6}))?(?!\d)/gm
    : /(?:^|[\s/"\\])(counter\.go|counter_test\.go):(\d{1,6})(?::(\d{1,6}))?(?!\d)/gm;
  for (const match of output.matchAll(positions)) {
    const file = match[1]!.replace(`${sourceMount}/`, "").replace(/^\.\//, "");
    if (localFiles && !localFiles.includes(file)) continue;
    const found: SourceLocation = { file, line: Number(match[2]), ...(match[3] ? { column: Number(match[3]) } : {}) };
    if (!locations.some((item) => item.file === found.file && item.line === found.line && item.column === found.column)) locations.push(found);
    if (locations.length >= 3) break;
  }
  if (locations.length) evidence.locations = locations;
  if (stage.stage === "build") {
    if (/:\s*undefined:/.test(output)) evidence.diagnostic = "undefined identifier";
    else if (/:\s*cannot use\b/.test(output)) evidence.diagnostic = "incompatible type";
    return { ...common, failure: "compile_failure", instruction: "Correct the compilation failure without changing the public contract.", evidence };
  }
  if (stage.stage === "vet") {
    if (/copies lock value|passes lock by value/.test(output)) evidence.diagnostic = "lock copied by value";
    return { ...common, failure: "vet_failure", instruction: "Address the go vet rejection while preserving the public contract.", evidence };
  }
  if (stage.stage === "race" && stage.diagnosticOutcome === "RACE_DETECTED") {
    evidence.diagnostic = "confirmed conflicting accesses";
    return { ...common, failure: "race_detected", instruction: "Remove the conflicting accesses; the race detector still reproduced a data race.", evidence };
  }
  if (stage.stage === "test" || stage.stage === "race") {
    if (localFiles) {
      const test = stage.failedTests?.find(validTestName);
      return { ...common, failure: "regression_failure", instruction: "Preserve the public behavior and make all required Go tests run and pass.",
        evidence: { ...evidence, ...(test ? { test } : {}) } };
    }
    const assertion = /counter after (\d{1,9}) increments: got (-?\d{1,9})(?!\d)/.exec(output);
    if (assertion) Object.assign(evidence, { test: "TestNightShiftCounterContract", expected: Number(assertion[1]), actual: Number(assertion[2]) });
    else if (/--- FAIL: TestConcurrentIncrement\b/.test(output)) evidence.test = "TestConcurrentIncrement";
    return { ...common, failure: "regression_failure", instruction: "Preserve the counter's functional contract and make all existing tests pass.", evidence };
  }
}

export type RetryDecision = {
  attempt: number | null;
  classification: string;
  decision: "regenerate" | "wait" | "ready" | "stop" | "manual";
  reason: string;
  remaining: number;
  candidateId: string | null;
  verificationId: string | null;
  verificationResult: string | null;
  window?: RetryWindow;
  feedback?: CorrectiveFeedback;
};
