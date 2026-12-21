import { posix, win32 } from "node:path";
import type { ProcessFailure, RaceAccess, RaceEvidence, RaceFinding } from "../types.js";

type Capture = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failure: ProcessFailure | null;
};

function parseFrameLocation(line: string, cwd: string, includeOffsets: boolean) {
  // Peel off the optional offset, then split at the final colon so spaces and drive letters stay in the filename.
  const lastSpace = line.lastIndexOf(" ");
  const suffix = lastSpace < 0 ? "" : line.slice(lastSpace + 1);
  const end = /^\+0x[0-9a-f]+$/i.test(suffix) ? lastSpace : line.length;
  const colon = line.lastIndexOf(":", end - 1);
  const lineNumber = line.slice(colon + 1, end);
  if (colon < 2 || !/^\d+$/.test(lineNumber)) return undefined;
  const location = { line: Number(lineNumber),
    ...(includeOffsets && end !== line.length && suffix.length <= 19 ? { offset: suffix.toLowerCase() } : {}) };
  const prefix = line.slice(0, colon);
  const file = prefix.trimStart() || prefix.slice(-1);
  if (/[\r\n\u2028\u2029]/.test(file)) return undefined;

  // Use the path syntax shown in the diagnostic, not the OS running the parser.
  const windowsCwd = win32.isAbsolute(cwd) && !posix.isAbsolute(cwd);
  const paths = win32.isAbsolute(file) && (!posix.isAbsolute(file) || (windowsCwd && file.startsWith("//"))) ? win32 : posix;
  const samePathSyntax = paths === win32 ? windowsCwd : !windowsCwd;
  if (!paths.isAbsolute(file) || !samePathSyntax) return { file, ...location };
  const path = paths.relative(cwd, file);
  const inside = !paths.isAbsolute(path) && path !== ".." && !path.startsWith(`..${paths.sep}`);
  return { file: inside ? path : file, ...location };
}

function parsePackageResults(output: string) {
  return output.split(/\r\n|[\r\n\u2028\u2029]/).flatMap((line) => {
    const prefix = /^(ok|FAIL)[\t ]+(\S+)/.exec(line);
    if (!prefix?.[1] || !prefix[2]) return [];
    const tail = line.slice(prefix[0].length);
    if (tail && !/^[\t ]/.test(tail)) return [];
    return [{ status: prefix[1], name: prefix[2], detail: tail.replace(/^[\t ]+/, "") }];
  });
}

function parseReports(text: string, cwd: string, includeOffsets: boolean) {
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
        const location = functionName ? parseFrameLocation(line, cwd, includeOffsets) : undefined;
        if (functionName && location) {
          current.frames.push({ function: functionName, ...location });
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
  includeOffsets = false,
): Pick<RaceEvidence, "outcome" | "failure" | "races"> {
  const parsed = [parseReports(capture.stdout, cwd, includeOffsets), parseReports(capture.stderr, cwd, includeOffsets)];
  const output = `${capture.stdout}\n${capture.stderr}`;
  const results = parsePackageResults(output);
  const packages = [...new Set(results.map(({ name }) => name))];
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
  if (capture.exitCode === 0 && results.some(({ status }) => status === "ok")) return { outcome: "CLEAN", failure: null, races };
  if (capture.exitCode !== 0) {
    if (results.some(({ status, detail }) => status === "FAIL" && /^\[(?:build|setup) failed\]/.test(detail))) {
      return { outcome: "BUILD_FAILURE", failure: "build-failed", races };
    }
    if (failedTests.length > 0 || results.some(({ status, detail }) => status === "FAIL" && /^\d+(?:\.\d+)?s\b/.test(detail))) {
      return { outcome: "TEST_FAILURE", failure: "test-failed", races };
    }
  }
  return { outcome: "TOOL_ERROR", failure: "unexpected-output", races };
}
