import { relative, isAbsolute, sep } from "node:path";
import type { ProcessFailure, RaceAccess, RaceEvidence, RaceFinding } from "../types.js";

type Capture = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failure: ProcessFailure | null;
};

function parseReports(text: string, cwd: string) {
  const races: RaceFinding[] = [];
  let sawWarning = false;
  let accesses: RaceAccess[] | undefined;
  let current: RaceAccess | undefined;
  let functionName: string | undefined;

  for (const line of text.split(/\r?\n/)) {
    if (line === "WARNING: DATA RACE") {
      sawWarning = true;
      accesses = [];
      current = undefined;
      functionName = undefined;
    } else if (accesses && line === "==================") {
      if (accesses.length >= 2 && accesses.some((access) => access.operation === "write")) {
        races.push({ package: null, test: null, accesses });
      }
      accesses = undefined;
    } else if (accesses) {
      const match = /^(?:Previous )?(read|write) at \S+ by (goroutine \d+|main goroutine):$/i.exec(line);
      if (match?.[1] && match[2]) {
        current = { operation: match[1].toLowerCase() === "read" ? "read" : "write", goroutine: match[2], frames: [] };
        accesses.push(current);
        functionName = undefined;
      } else if (current && line.startsWith("  ")) {
        const location = /^\s+(.+):(\d+)(?: \+0x[\da-f]+)?$/i.exec(line);
        if (functionName && location?.[1] && location[2]) {
          const path = isAbsolute(location[1]) ? relative(cwd, location[1]) : location[1];
          const file = isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`) ? location[1] : path;
          current.frames.push({ function: functionName, file, line: Number(location[2]) });
          functionName = undefined;
        } else {
          functionName = line.trim();
        }
      } else if (current) {
        current = undefined;
        functionName = undefined;
      }
    }
  }

  return { races, sawWarning };
}

export function classifyGoRace(
  capture: Capture,
  cwd: string,
): Pick<RaceEvidence, "outcome" | "failure" | "races"> {
  const parsed = [parseReports(capture.stdout, cwd), parseReports(capture.stderr, cwd)];
  const output = `${capture.stdout}\n${capture.stderr}`;
  const results = [...output.matchAll(/^(ok|FAIL)[\t ]+(\S+)(?:[\t ]+([^\r\n]*))?\r?$/gm)];
  const packages = [...new Set(results.map((match) => match[2]))];
  const failedTests = [...new Set([...output.matchAll(/^[\t ]*--- FAIL: (\S+)/gm)].map((match) => match[1]))];
  const races = parsed.flatMap((stream) => stream.races).map((race) => {
    const frames = race.accesses.flatMap((access) => access.frames);
    const stackTest = frames.map((frame) => /(?:^|\.)(Test[\p{L}\p{N}_]+)\(/u.exec(frame.function.replace(/\.func\d+\(/, "("))?.[1]).find(Boolean);
    return {
      ...race,
      package: packages.length === 1 ? (packages[0] ?? null) : null,
      test: stackTest ?? (failedTests.length === 1 ? (failedTests[0] ?? null) : null),
    };
  });
  if (capture.failure) return { outcome: capture.failure === "timeout" ? "TIMEOUT" : "TOOL_ERROR", failure: capture.failure, races };
  if (races.length > 0) return { outcome: "RACE_DETECTED", failure: null, races };
  if (parsed.some((stream) => stream.sawWarning)) return { outcome: "TOOL_ERROR", failure: "incomplete-report", races };
  if (capture.exitCode === 0 && results.some(([, result]) => result === "ok")) return { outcome: "CLEAN", failure: null, races };
  if (capture.exitCode !== 0) {
    if (results.some(([, result, , detail]) => result === "FAIL" && /^\[(?:build|setup) failed\]/.test(detail ?? ""))) {
      return { outcome: "BUILD_FAILURE", failure: "build-failed", races };
    }
    if (failedTests.length > 0 || results.some(([, result, , detail]) => result === "FAIL" && /^\d+(?:\.\d+)?s\b/.test(detail ?? ""))) {
      return { outcome: "TEST_FAILURE", failure: "test-failed", races };
    }
  }
  return { outcome: "TOOL_ERROR", failure: "unexpected-output", races };
}
