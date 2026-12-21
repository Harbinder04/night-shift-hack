import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { digest } from "../config.js";
import type { CheckpointStore } from "../persistence/checkpoints.js";
import { sha256, unifiedPatch, validRunId } from "../repair/candidate.js";
import { RepairError } from "../repair/config.js";
import { selectLocalTarget } from "../repair/local-target.js";
import { checkSnapshotTree, type SnapshotFile } from "../tools/local-snapshot.js";
import { localRace, validTestName } from "../tools/package-telemetry.js";
import type { ProcessCapture } from "../tools/process.js";
import type { LocalChecks } from "./checks.js";
import { repairLimits } from "../repair/config.js";
import { fixtureFingerprint } from "../tools/go-race.js";
import { compareCodeUnits } from "../tools/string-order.js";
import { SafeDirectory, UnsafeSourceError } from "../tools/safe-directory.js";
export { SafeDirectory } from "../tools/safe-directory.js";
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
  files?: SnapshotFile[];
  local?: LocalChecks;
};

export function inspectInputs(store: CheckpointStore, options: { repairId: string; candidateId?: string; fixtureDir: string; runsDir: string; allowLocal?: boolean }): Input {
  const { repairId, candidateId = repairId, fixtureDir, runsDir } = options;
  const record = store.repairForVerification(repairId, candidateId);
  if (!options.allowLocal && store.investigationSnapshot(record.investigationRunId)) {
    throw new Error("External candidates must be verified through night-shift with --repo and --package.");
  }
  const startedAt = new Date().toISOString();
  const start = performance.now();
  let originalDiagnosticOutcome: DiagnosticOutcome | null = null;
  let candidateSourceFingerprint: string | null = null;
  let files: SnapshotFile[] | undefined;
  let local: LocalChecks | undefined;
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
    const snapshot = store.investigationSnapshot(runId);
    requireEvidence(evidence.outcome === "RACE_DETECTED" && evidence.issue?.kind === "go-data-race" && fingerprint.test(fixtureDigest) &&
      evidence.issue.sourceDigest === fixtureDigest && repair.originalFixtureDigest === fixtureDigest,
    "Stored investigation does not document a race on the pinned source.");
    if (!snapshot) requireEvidence(evidence.issue.fixture === "racy-counter" &&
      evidence.races?.some((race) => race.test === originalTest && race.package === fixturePackage &&
        race.accesses?.some((access) => access.frames?.some((frame) => frame.file === "counter.go"))),
    "Stored investigation does not document the expected counter race and fixture fingerprint.");
    else requireEvidence(options.allowLocal, "External candidates must be verified through night-shift with --repo and --package.");
    requireEvidence(artifactName.test(evidence.artifact), "Investigation diagnostic artifact filename is invalid.");
    const runDir = SafeDirectory.open(join(runsDir, runId));
    try {
      const artifact = JSON.parse(runDir.read(evidence.artifact, 8 * 1024 * 1024).toString("utf8")) as ProcessCapture & { evidence: unknown };
      requireEvidence(isDeepStrictEqual(artifact?.evidence, evidence) && artifact.exitCode === evidence.exitCode &&
        typeof artifact.stdout === "string" && typeof artifact.stderr === "string", "Original diagnostic artifact does not match the completed investigation evidence.");
      if (snapshot) {
        const selection = selectLocalTarget(evidence, snapshot);
        const replay = localRace(artifact, selection.pkg);
        requireEvidence(replay.outcome === "RACE_DETECTED" && isDeepStrictEqual(replay.races, evidence.races) &&
          isDeepStrictEqual(replay.requiredTests, evidence.requiredTests), "Original Go race and test evidence could not be reproduced from the artifact.");
      } else requireEvidence(/(?:^|\n)WARNING: DATA RACE\r?\n/.test(`${artifact.stdout}\n${artifact.stderr}`), "Original artifact does not contain a Go race report.");
    } finally { runDir.close(); }
    const candidatePath = resolve(runsDir, runId, "repairs", candidateId);
    requireEvidence(repair.candidateDirectory === candidatePath, "Candidate directory does not match its canonical repair path.");
    if (snapshot) {
      const { file, pkg, required } = selectLocalTarget(evidence, snapshot);
      requireEvidence(repair.targetFile === file && required.every(validTestName), "Candidate target or required tests changed.");
      const source = text(snapshot.files.find(({ name }) => name === file)!.contents);
      requireEvidence(sha256(source) === repair.originalSourceFingerprint && source !== repair.candidateSource &&
        unifiedPatch(source, repair.candidateSource, file) === repair.unifiedPatch, "Candidate patch does not match the pinned implementation file.");
      const candidate = snapshot.files.map((entry) => entry.name === file ? { name: file, contents: Buffer.from(repair.candidateSource) } : entry);
      checkSnapshotTree(candidatePath, candidate);
      local = { packageDir: snapshot.packageDir, pkg, required };
      inputSeal = digest(["local-validated", snapshot.id, file, candidateSourceFingerprint, local, evidence]);
      files = candidate;
    } else {
      const original = readSources(fixtureDir);
      requireEvidence(fixtureFingerprint(original) === fixtureDigest, "Original fixture fingerprint mismatch.");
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
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (error instanceof IntegrityError || error instanceof UnsafeSourceError || error instanceof RepairError || error instanceof SyntaxError || error instanceof TypeError ||
        code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      outcome = "REJECTED";
      failure = error instanceof IntegrityError || error instanceof UnsafeSourceError || error instanceof RepairError ? error.message : "Required investigation or candidate evidence is missing, malformed, or uses an unsafe path.";
    } else {
      outcome = "INCONCLUSIVE";
      failure = "Could not securely read verification inputs.";
    }
    inputSeal = digest([outcome, failure, originalDiagnosticOutcome]);
  }
  return {
    investigationRunId: record.investigationRunId, originalDiagnosticOutcome, candidateSourceFingerprint, inputSeal,
    ...(files ? { files } : {}), ...(local ? { local } : {}),
    stage: { stage: "integrity", command: null, startedAt, endedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - start), exitCode: null, stdout: "", stderr: "", outcome, failure },
  };
}
