import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readFixture, type Fixture } from "../tools/go-race.js";
import { hasUnsupportedCandidateSource } from "../tools/go-source-policy.js";
import { compareCodeUnits } from "../tools/string-order.js";
import { resolveTrustedExecutable } from "../tools/trusted-executable.js";
import type { InvestigationReport, LocalRepairInput, RaceFinding, RaceFrame, RepairInput } from "../types.js";
import { checkSnapshotTree, type LocalSnapshot } from "../tools/local-snapshot.js";
import { selectLocalTarget } from "./local-target.js";
import { RepairError, repairLimits } from "./config.js";

const target = "counter.go";
const testFile = "counter_test.go";
const fixtureNames = [target, testFile, "go.mod"] as const;
const fingerprintPattern = /^[a-f0-9]{64}$/;
const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const validRunId = (id: string) => runIdPattern.test(id);
export const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

export async function prepareRepair(dir: string, report: InvestigationReport, expectedDigest: string) {
  const evidence = report.evidence;
  if (evidence.outcome !== "RACE_DETECTED") throw new Error("Repair requires a RACE_DETECTED investigation.");
  if (evidence.issue?.kind !== "go-data-race" || evidence.issue.fixture !== "racy-counter" ||
      !fingerprintPattern.test(expectedDigest) || evidence.issue.sourceDigest !== expectedDigest) {
    throw new Error("Investigation fixture fingerprint is inconsistent.");
  }
  for (const name of fixtureNames) {
    const file = await lstat(join(dir, name));
    if (!file.isFile() || file.size > repairLimits.sourceBytes) throw new Error("Repair requires small regular files in the pinned fixture.");
  }
  const fixture = await readFixture(dir);
  if (fixture.issue.sourceDigest !== expectedDigest) throw new Error("Original fixture fingerprint mismatch; repair was not started.");
  const source: Record<string, string> = {};
  for (const file of fixture.files) {
    const text = file.contents.toString("utf8");
    if (file.contents.length > repairLimits.sourceBytes) throw new RepairError("input");
    if (!file.contents.equals(Buffer.from(text))) throw new Error("Repair requires UTF-8 fixture files.");
    source[file.name] = text;
  }
  if (!Array.isArray(evidence.races) || !evidence.races.length || evidence.races.length > repairLimits.maxFindings) {
    throw new Error("Stored race evidence is missing or exceeds the repair limit.");
  }
  const groups = new Map<string, RaceFinding & { occurrences: number }>();
  const locations = new Map<string, RaceFrame>();
  for (const finding of evidence.races) {
    if (!Array.isArray(finding?.accesses) || finding.accesses.length < 2 || finding.accesses.length > 8 ||
        !finding.accesses.some((access) => access?.operation === "write")) throw new Error("Stored race accesses are malformed.");
    const accesses = finding.accesses.map((access) => {
      if ((access?.operation !== "read" && access?.operation !== "write") || !Array.isArray(access.frames) ||
          access.frames.length > 128 || typeof access.goroutine !== "string" || !/^(goroutine \d+|main goroutine)$/.test(access.goroutine)) {
        throw new Error("Stored race accesses are malformed.");
      }
      const frames = access.frames.filter((frame) => frame?.file === target || frame?.file === testFile).map((frame) => {
        if (!Number.isSafeInteger(frame.line) || frame.line < 1) throw new Error("Stored source location is malformed.");
        const location = { file: frame.file, line: frame.line, function: evidenceText(frame.function) };
        locations.set(JSON.stringify(location), location);
        return location;
      });
      return { operation: access.operation, goroutine: access.goroutine, frames };
    });
    if (!accesses.some((access) => access.frames.some((frame) => frame.file === target))) {
      throw new Error("Stored race evidence does not point to counter.go.");
    }
    const pkg = finding.package === null ? null : evidenceText(finding.package);
    const test = finding.test === null ? null : evidenceText(finding.test);
    // Detector repeats may invert the conflicting accesses or assign different goroutine numbers.
    const key = JSON.stringify([pkg, test, accesses.map(({ operation, frames }) => JSON.stringify([operation, frames])).sort(compareCodeUnits)]);
    const existing = groups.get(key);
    if (existing) existing.occurrences++;
    else groups.set(key, { package: pkg, test, accesses, occurrences: 1 });
  }
  const input: RepairInput = {
    investigationRunId: report.runId,
    outcome: evidence.outcome,
    originalFixtureDigest: expectedDigest,
    groups: [...groups.values()],
    affectedLocations: [...locations.values()],
    target: { file: target, source: source[target]! },
    readOnlyTest: { file: testFile, source: source[testFile]! },
  };
  if (Buffer.byteLength(JSON.stringify(input)) > repairLimits.inputBytes) throw new RepairError("input");
  return { fixture, input };
}

export function prepareLocalRepair(snapshot: LocalSnapshot, report: InvestigationReport) {
  const { file, packageName, pkg, required } = selectLocalTarget(report.evidence, snapshot);
  const targetSource = snapshot.files.find(({ name }) => name === file)!.contents;
  if (targetSource.length > repairLimits.sourceBytes) throw new RepairError("input");
  const groups = new Map<string, RaceFinding & { occurrences: number }>();
  const locations = new Map<string, RaceFrame>();
  for (const { test, accesses: original } of report.evidence.races) {
    const accesses = original.slice(0, 4).map(({ operation, goroutine, frames }) => ({ operation, goroutine: evidenceText(goroutine),
      frames: frames.filter((frame) => frame.file === file || pkg.tests.includes(frame.file)).slice(0, 4).map((frame) => ({
        ...frame, function: frame.function.slice(0, 160),
      })),
    }));
    const key = JSON.stringify([test, accesses.map(({ operation, frames }) => JSON.stringify([operation, frames])).sort(compareCodeUnits)]);
    const previous = groups.get(key);
    if (previous) previous.occurrences++;
    else if (groups.size < 8) groups.set(key, { package: pkg.importPath, test, accesses, occurrences: 1 });
    for (const frame of accesses.flatMap(({ frames }) => frames)) if (locations.size < 12) locations.set(JSON.stringify(frame), frame);
  }
  const readOnlyTests: LocalRepairInput["readOnlyTests"] = [];
  const roots = new Set(required.map((test) => test.split("/")[0]!));
  for (const entry of snapshot.files.filter(({ name }) => pkg.tests.includes(name))) {
    const lines = entry.contents.toString("utf8").split("\n");
    const index = lines.findIndex((line) => roots.has(/^\s*func\s+([\p{L}\p{N}_]+)\s*\(/u.exec(line)?.[1] ?? ""));
    const frame = [...locations.values()].find(({ file }) => file === entry.name);
    if (index === -1 && !frame) continue;
    const startLine = Math.max(1, (index < 0 ? frame!.line : index + 1) - 3);
    const excerpt = lines.slice(startLine - 1, startLine + 24).join("\n").slice(0, 900);
    readOnlyTests.push({ file: entry.name, startLine, excerpt });
    if (readOnlyTests.length === 2) break;
  }
  const input: LocalRepairInput = { investigationRunId: report.runId, outcome: "RACE_DETECTED", snapshotId: snapshot.id,
    package: pkg.importPath, groups: [...groups.values()], affectedLocations: [...locations.values()],
    target: { file, source: targetSource.toString("utf8") }, readOnlyTests };
  if (Buffer.byteLength(JSON.stringify(input)) > repairLimits.inputBytes) throw new RepairError("input");
  return { input, packageName };
}

function evidenceText(value: unknown): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > 256) throw new Error("Stored race evidence is malformed.");
  return value;
}

async function gofmt(source: string, signal: AbortSignal, file: string): Promise<string> {
  signal.throwIfAborted();
  const binary = resolveTrustedExecutable("gofmt");
  if (!binary) throw new RepairError("parser");
  return new Promise((resolve, reject) => {
    // Parse stdin only; no shell, source path, compiler, tests, or execution of the input.
    const child = execFile(binary, [], {
      timeout: 3_000, maxBuffer: 64 * 1024, signal,
      env: {},
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else if (signal.aborted) reject(signal.reason);
      else if (error.killed || typeof error.code !== "number") reject(new RepairError("parser"));
      else {
        const location = /^<standard input>:(\d{1,6}):(\d{1,6}):/m.exec(stderr);
        reject(new RepairError("syntax", undefined, location ? { line: Number(location[1]), column: Number(location[2]) } : undefined, file));
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(source);
  });
}

function skipTrivia(source: string, cursor = 0): number {
  while (cursor < source.length) {
    if (/\s/.test(source[cursor]!)) {
      cursor++;
    } else if (source.startsWith("//", cursor)) {
      const end = source.indexOf("\n", cursor + 2);
      if (end === -1) break;
      cursor = end + 1;
    } else if (source.startsWith("/*", cursor)) {
      const end = source.indexOf("*/", cursor + 2);
      if (end === -1) break;
      cursor = end + 2;
    } else {
      break;
    }
  }
  return cursor;
}

function hasDirective(source: string): boolean {
  return source.split("\n").some((line) => {
    const comment = line.trimStart();
    return comment.startsWith("//go:") || (comment.startsWith("//") && /^\+build\b/.test(comment.slice(2).trimStart()));
  });
}

export async function validateCandidate(original: string, candidate: string, signal: AbortSignal, localPackage?: string, file = target) {
  if (original === candidate) throw new RepairError("unchanged");
  const formatted = await gofmt(candidate, signal, file);
  const start = skipTrivia(formatted);
  const packageLine = `package ${localPackage ?? "counter"}\n`;
  if (!formatted.startsWith(packageLine, start) || skipTrivia(formatted, start + packageLine.length) === formatted.length ||
      Buffer.byteLength(formatted) > repairLimits.sourceBytes || hasDirective(formatted)) throw new RepairError("syntax", undefined, undefined, file);
  const baseline = await gofmt(original, signal, file);
  if (localPackage && (hasUnsupportedCandidateSource(formatted) ||
      (formatted.match(/^func init\s*\(/gm)?.length ?? 0) > (baseline.match(/^func init\s*\(/gm)?.length ?? 0))) throw new RepairError("syntax", undefined, undefined, file);
  if (formatted === baseline) throw new RepairError("unchanged");
  return formatted;
}

function patchLines(text: string) {
  const lines: string[] = [];
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    lines.push(text.slice(start, end + 1));
    start = end + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

export function unifiedPatch(original: string, candidate: string, file = target): string {
  const before = patchLines(original);
  const after = patchLines(candidate);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  if (start === before.length && start === after.length) throw new RepairError("unchanged");
  let suffix = 0;
  while (suffix < before.length - start && suffix < after.length - start && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const from = Math.max(0, start - 3);
  const oldEnd = before.length - suffix;
  const newEnd = after.length - suffix;
  const contextEnd = Math.min(before.length, oldEnd + 3);
  const oldCount = contextEnd - from;
  const newCount = newEnd - from + contextEnd - oldEnd;
  const format = (lines: string[], prefix: string) => lines.map((line) => `${prefix}${line}${line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"}`).join("");
  return `--- a/${file}\n+++ b/${file}\n@@ -${oldCount ? from + 1 : from},${oldCount} +${newCount ? from + 1 : from},${newCount} @@\n` +
    format(before.slice(from, start), " ") + format(before.slice(start, oldEnd), "-") +
    format(after.slice(start, newEnd), "+") + format(before.slice(oldEnd, contextEnd), " ");
}

async function exists(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function directory(path: string, recursive = false) {
  try { await mkdir(path, { recursive, mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!(await lstat(path)).isDirectory()) throw new Error("Repair workspace paths must be real directories.");
}

export async function publishCandidate(options: {
  runsDir: string;
  investigationRunId: string;
  repairId: string;
  source: string;
  renew: () => void;
} & ({ fixture: Fixture; snapshot?: never; targetFile?: never } | { fixture?: never; snapshot: LocalSnapshot; targetFile: string })) {
  const { investigationRunId, repairId, fixture, snapshot, source, renew } = options;
  const targetFile = options.targetFile ?? target;
  if (!validRunId(investigationRunId) || !validRunId(repairId)) throw new Error("Invalid repair workspace identity.");
  const root = resolve(options.runsDir);
  await directory(root, true);
  const run = join(root, investigationRunId);
  await directory(run);
  const repairs = join(run, "repairs");
  await directory(repairs);
  const output = join(repairs, repairId);
  const files = (snapshot?.files ?? fixture!.files).map(({ name, contents }) => ({ name, contents: name === targetFile ? Buffer.from(source) : contents }));
  if (await exists(output)) {
    // A process may have published the directory, then died before committing the completed report.
    if (snapshot) {
      checkSnapshotTree(output, files);
      return output;
    }
    if (!(await lstat(output)).isDirectory() || (await readdir(output)).sort(compareCodeUnits).join("\n") !== [...fixtureNames].sort(compareCodeUnits).join("\n")) {
      throw new Error("Existing repair workspace does not match the checkpointed candidate.");
    }
    for (const { name, contents } of files) {
      const path = join(output, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.size !== contents.length || !(await readFile(path)).equals(contents)) {
        throw new Error("Existing repair workspace does not match the checkpointed candidate.");
      }
    }
    return output;
  }
  const staging = await mkdtemp(join(repairs, `.${repairId}-`));
  try {
    for (const { name, contents } of files) {
      const destination = join(staging, name);
      if (snapshot) await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await writeFile(destination, contents, { flag: "wx", mode: name === targetFile ? 0o600 : 0o400 });
    }
    renew();
    renameSync(staging, output);
    return output;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
