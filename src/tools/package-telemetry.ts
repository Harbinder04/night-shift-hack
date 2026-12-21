import type { LocalPackage, RaceEvidence } from "../types.js";
import { classifyGoRace } from "./go-race-output.js";
import type { ProcessCapture } from "./process.js";
import { compareCodeUnits } from "./string-order.js";

export const sourceMount = "/input/source";
export const validTestName = (name: unknown): name is string => typeof name === "string" && name.length <= 160 &&
  /^Test[\p{L}\p{N}_]*(?:\/[\p{L}\p{N}_.=+#-]+)*$/u.test(name);

export function testTelemetry(stdout: string, importPath: string) {
  const active = new Set<string>();
  const ran = new Set<string>();
  const failed = new Set<string>();
  const skipped = new Set<string>();
  const warningTests = new Set<string>();
  const passes = new Map<string, number>();
  const output: string[] = [];
  let started = false;
  let terminal: "pass" | "fail" | "skip" | undefined;
  let malformed = false;
  let buildFailed = false;
  let unsupportedWarningTest = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event?.Action !== "string") { malformed = true; continue; }
      const { Action: action, Test: name, Output: content } = event;
      if (action === "build-fail" && event.ImportPath === importPath) buildFailed = true;
      if (event.Package !== importPath) continue;
      if (action === "output" && typeof content === "string") {
        output.push(content);
        if (content.includes("WARNING: DATA RACE")) {
          if (validTestName(name)) warningTests.add(name);
          else if (name !== undefined) unsupportedWarningTest = true;
        }
      }
      if (name === undefined) {
        if (action === "start") {
          if (started || terminal) malformed = true;
          started = true;
        } else if (action === "pass" || action === "fail" || action === "skip") {
          if (!started || terminal) malformed = true;
          terminal = action;
        }
      } else if (validTestName(name)) {
        if (action === "run") {
          if (!started || terminal || active.has(name)) malformed = true;
          active.add(name);
          ran.add(name);
        } else if (action === "pass" || action === "fail" || action === "skip") {
          if (terminal || !active.delete(name)) malformed = true;
          if (action === "pass") passes.set(name, (passes.get(name) ?? 0) + 1);
          if (action === "fail") failed.add(name);
          if (action === "skip") skipped.add(name);
        }
      }
    } catch { malformed = true; }
  }
  return { terminal, malformed: malformed || active.size > 0 || !terminal, output: output.join(""), ran, warningTests, passes, failed, skipped, buildFailed, unsupportedWarningTest };
}

export function localRace(capture: ProcessCapture, pkg: LocalPackage, includeOffsets = false): Pick<RaceEvidence, "outcome" | "failure" | "races" | "requiredTests"> {
  const events = testTelemetry(capture.stdout, pkg.importPath);
  const diagnostic = classifyGoRace({ ...capture, stdout: events.output }, sourceMount, includeOffsets);
  if (capture.failure) return { ...diagnostic, races: [] };
  const unresolved = (): Pick<RaceEvidence, "outcome" | "failure" | "races"> => ({ outcome: "TOOL_ERROR", failure: "unexpected-output", races: [] });
  if (diagnostic.outcome === "RACE_DETECTED" && capture.exitCode === 1 && events.terminal === "fail") {
    const files = new Set([...pkg.implementation, ...pkg.tests]);
    const races = diagnostic.races.map((race) => {
      const failed = [...events.failed];
      const attributed = [...events.warningTests].filter((test) => events.ran.has(test) && events.failed.has(test));
      // test2json can briefly associate output with the wrong parallel test. Do not guess if sources disagree.
      const test = events.unsupportedWarningTest || events.malformed ? null
        : attributed.length === 1 && (!race.test || attributed[0]!.split("/")[0] === race.test) ? attributed[0]!
        : !attributed.length && race.test && events.ran.has(race.test) && events.failed.has(race.test) ? race.test
        : !attributed.length && !race.test && failed.length === 1 ? failed[0]! : null;
      return { ...race, package: pkg.importPath, test, accesses: race.accesses.map((access) => ({
        ...access, frames: access.frames.filter(({ file, line }) => files.has(file) && Number.isSafeInteger(line) && line > 0),
      })) };
    });
    const requiredTests = [...new Set([...events.passes.keys(), ...races.flatMap(({ test }) => test ? [test] : [])])].sort(compareCodeUnits);
    return { ...diagnostic, races, requiredTests };
  }
  if (diagnostic.failure === "incomplete-report") return diagnostic;
  if (capture.exitCode === 0 && !events.malformed && (events.terminal === "pass" || events.terminal === "skip")) {
    if (!events.passes.size) return { outcome: "TOOL_ERROR", failure: "no-tests", races: [] };
    if (events.terminal === "pass" && !events.failed.size && diagnostic.outcome !== "RACE_DETECTED") {
      return { outcome: "CLEAN", failure: null, races: [], requiredTests: [...events.passes.keys()].sort(compareCodeUnits) };
    }
  }
  if (capture.exitCode === 1 && (events.buildFailed || diagnostic.outcome === "BUILD_FAILURE")) return { outcome: "BUILD_FAILURE", failure: "build-failed", races: [] };
  if (capture.exitCode === 1 && !events.malformed && events.terminal === "fail" && diagnostic.outcome !== "RACE_DETECTED") {
    return { outcome: "TEST_FAILURE", failure: "test-failed", races: [] };
  }
  return unresolved();
}
