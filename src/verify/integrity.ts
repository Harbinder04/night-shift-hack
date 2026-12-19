import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { digest } from "../config.js";
import type { CheckpointStore } from "../persistence/checkpoints.js";
import { sha256, unifiedPatch, validRunId } from "../repair/candidate.js";
import { repairLimits } from "../repair/config.js";
import { fixtureFingerprint } from "../tools/go-race.js";
import { compareCodeUnits } from "../tools/string-order.js";
import type { DiagnosticOutcome, RepairReport, VerificationStageResult } from "../types.js";

const names = ["go.mod", "counter.go", "counter_test.go"] as const;
const fingerprint = /^[a-f0-9]{64}$/;
const artifactName = /^go-race-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/;
export const originalTest = "TestConcurrentIncrement";
export const fixturePackage = "nightshift.example/racy-counter";

class IntegrityError extends Error {}
function requireEvidence(value: unknown, reason: string): asserts value {
  if (!value) throw new IntegrityError(reason);
}

export class SafeDirectory {
  private constructor(private readonly fd: number) {}

  static open(dir: string) {
    if (process.platform !== "linux") throw new Error("Verification requires Linux secure filesystem primitives.");
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let fd = openSync(sep, flags);
    try {
      for (const component of resolve(dir).split(sep).filter(Boolean)) {
        const next = openSync(`/proc/self/fd/${fd}/${component}`, flags);
        closeSync(fd);
        fd = next;
      }
      return new SafeDirectory(fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  get path() { return `/proc/self/fd/${this.fd}`; }
  close() { closeSync(this.fd); }

  read(name: string, limit: number) {
    requireEvidence(name !== "." && name !== ".." && /^[\w.-]+$/.test(name), "Unsafe evidence filename.");
    const path = join(this.path, name);
    // Avoid opening special devices; validate the opened descriptor again after the pathname check.
    const entry = lstatSync(path, { bigint: true });
    requireEvidence(entry.isFile(), `${name} must be a regular file, not a symlink.`);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      requireEvidence(stat.isFile() && stat.nlink === 1n && stat.size <= limit &&
        stat.ino === entry.ino && stat.dev === entry.dev, `${name} is not a stable, bounded evidence file.`);
      const bytes = Buffer.alloc(limit + 1);
      let total = 0;
      for (let count: number; total < bytes.length && (count = readSync(fd, bytes, total, bytes.length - total, null)) > 0;) total += count;
      const after = fstatSync(fd, { bigint: true });
      requireEvidence(BigInt(total) === stat.size && after.size === stat.size && after.ctimeNs === stat.ctimeNs,
        `${name} changed while reading evidence.`);
      return bytes.subarray(0, total);
    } finally { closeSync(fd); }
  }
}

function readSources(path: string) {
  const dir = SafeDirectory.open(path);
  try {
    requireEvidence(isDeepStrictEqual(readdirSync(dir.path).sort(compareCodeUnits), [...names].sort(compareCodeUnits)),
      "Source directory must contain exactly counter.go, counter_test.go, and go.mod.");
    return names.map((name) => ({ name, contents: dir.read(name, repairLimits.sourceBytes) }));
  } finally { dir.close(); }
}

function text(contents: Buffer) {
  const decoded = contents.toString("utf8");
  requireEvidence(contents.equals(Buffer.from(decoded)), "Source files must contain valid UTF-8.");
  return decoded;
}

export type VerifiedFile = { name: typeof names[number]; contents: Buffer };
type Input = {
  investigationRunId: string;
  originalDiagnosticOutcome: DiagnosticOutcome | null;
  candidateSourceFingerprint: string | null;
  stage: VerificationStageResult;
  inputSeal: string;
  files?: VerifiedFile[];
};

export function inspectInputs(store: CheckpointStore, options: { repairId: string; candidateId?: string; fixtureDir: string; runsDir: string }): Input {
  const { repairId, candidateId = repairId, fixtureDir, runsDir } = options;
  const record = store.repairForVerification(repairId, candidateId);
  const startedAt = new Date().toISOString();
  const start = performance.now();
  let originalDiagnosticOutcome: DiagnosticOutcome | null = null;
  let candidateSourceFingerprint: string | null = null;
  let files: VerifiedFile[] | undefined;
  let inputSeal: string;
  let outcome: VerificationStageResult["outcome"] = "PASSED";
  let failure: string | null = null;
  try {
    const runId = record.investigationRunId;
    requireEvidence(validRunId(runId), "Stored investigation ID is invalid.");
    const repair = JSON.parse(record.reportJson ?? "null") as RepairReport | null;
    if (typeof repair?.candidateSourceFingerprint === "string" && fingerprint.test(repair.candidateSourceFingerprint)) {
      candidateSourceFingerprint = repair.candidateSourceFingerprint;
    }
    let investigation: ReturnType<CheckpointStore["completedInvestigation"]>;
    try { investigation = store.completedInvestigation(runId); }
    catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("Investigation") && !error.message.startsWith("Stored investigation")) throw error;
      throw new IntegrityError("Completed investigation evidence is missing or malformed.");
    }
    const { fixtureDigest, report: { evidence } } = investigation;
    originalDiagnosticOutcome = evidence.outcome ?? null;
    const generation = store.repairGeneration(repairId, record.candidate?.attempt);
    const checkpoint = record.candidate
      ? store.latestRepairCheckpoint(repairId, record.candidate.attempt) ?? (candidateId === repairId ? store.latestRepairCheckpoint(repairId, 0) : undefined)
      : store.latestRepairCheckpoint(repairId);
    requireEvidence(repair && generation?.output && candidateSourceFingerprint && checkpoint?.checkpoint.completedNodeIds.includes("repair-result"),
      "Completed repair is missing its candidate report or durable generation evidence.");
    requireEvidence(repair.repairId === repairId && (repair.candidateId ?? repairId) === candidateId && repair.investigationRunId === runId &&
      (!record.candidate || record.candidate.fingerprint === candidateSourceFingerprint && record.candidate.source === repair.candidateSource) &&
      repair.provider === record.provider && repair.requestedModel === record.requestedModel && repair.generatedAt === generation.generatedAt &&
      repair.candidateSource === generation.output.candidateSource && typeof repair.candidateSource === "string" &&
      Buffer.byteLength(repair.candidateSource) <= repairLimits.sourceBytes && sha256(repair.candidateSource) === candidateSourceFingerprint,
    "Candidate report does not match its persisted generation and fingerprint.");
    requireEvidence(evidence.outcome === "RACE_DETECTED" && evidence.issue?.kind === "go-data-race" &&
      evidence.issue.fixture === "racy-counter" && fingerprint.test(fixtureDigest) &&
      evidence.issue.sourceDigest === fixtureDigest && repair.originalFixtureDigest === fixtureDigest &&
      evidence.races?.some((race) => race.test === originalTest && race.package === fixturePackage &&
        race.accesses?.some((access) => access.frames?.some((frame) => frame.file === "counter.go"))),
    "Stored investigation does not document the expected counter race and fixture fingerprint.");
    requireEvidence(artifactName.test(evidence.artifact), "Investigation diagnostic artifact filename is invalid.");
    const runDir = SafeDirectory.open(join(runsDir, runId));
    try {
      const artifact = JSON.parse(runDir.read(evidence.artifact, 8 * 1024 * 1024).toString("utf8"));
      requireEvidence(isDeepStrictEqual(artifact?.evidence, evidence) && artifact.exitCode === evidence.exitCode &&
        typeof artifact.stdout === "string" && typeof artifact.stderr === "string" &&
        /(?:^|\n)WARNING: DATA RACE\r?\n/.test(`${artifact.stdout}\n${artifact.stderr}`),
      "Original diagnostic artifact does not match the completed investigation evidence.");
    } finally { runDir.close(); }
    const original = readSources(fixtureDir);
    requireEvidence(fixtureFingerprint(original) === fixtureDigest, "Original fixture fingerprint mismatch.");
    const candidatePath = resolve(runsDir, runId, "repairs", candidateId);
    requireEvidence(repair.candidateDirectory === candidatePath, "Candidate directory does not match its canonical repair path.");
    const candidate = readSources(candidatePath);
    const originalSource = text(original[1]!.contents);
    const candidateSource = text(candidate[1]!.contents);
    requireEvidence(candidateSource === repair.candidateSource && sha256(candidateSource) === candidateSourceFingerprint,
      "Candidate counter.go differs from the persisted candidate fingerprint or source.");
    requireEvidence(candidateSource !== originalSource && sha256(originalSource) === repair.originalSourceFingerprint &&
      unifiedPatch(originalSource, candidateSource) === repair.unifiedPatch, "Candidate patch does not match the persisted source evidence.");
    for (const index of [0, 2]) requireEvidence(candidate[index]!.contents.equals(original[index]!.contents),
      `Candidate ${candidate[index]!.name} was modified.`);
    files = candidate;
    inputSeal = digest(["validated", fixtureDigest, fixtureFingerprint(candidate), evidence]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (error instanceof IntegrityError || error instanceof SyntaxError || error instanceof TypeError ||
        code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      outcome = "REJECTED";
      failure = error instanceof IntegrityError ? error.message : "Required investigation or candidate evidence is missing, malformed, or uses an unsafe path.";
    } else {
      outcome = "INCONCLUSIVE";
      failure = "Could not securely read verification inputs.";
    }
    inputSeal = digest([outcome, failure, originalDiagnosticOutcome]);
  }
  return {
    investigationRunId: record.investigationRunId, originalDiagnosticOutcome, candidateSourceFingerprint, inputSeal,
    ...(files ? { files } : {}),
    stage: { stage: "integrity", command: null, startedAt, endedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - start), exitCode: null, stdout: "", stderr: "", outcome, failure },
  };
}
