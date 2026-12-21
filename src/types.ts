import type { SonarEvidence } from "./sonar/evidence.js";

export type RaceIssue = { kind: "go-data-race"; sourceDigest: string } & (
  { fixture: "racy-counter"; local?: never } | { fixture?: never; local: { repository: string; packageDir: string } }
);

export type LocalPackage = {
  modulePath: string;
  importPath: string;
  name: string;
  implementation: string[];
  tests: string[];
};

export type RaceFrame = {
  function: string;
  file: string;
  line: number;
  /** Relative instruction offset, retained only when comparing raw overnight evidence. */
  offset?: string;
};

export type RaceAccess = {
  operation: "read" | "write";
  goroutine: string;
  frames: RaceFrame[];
};

export type RaceFinding = {
  package: string | null;
  test: string | null;
  accesses: RaceAccess[];
};

export type DiagnosticOutcome = "RACE_DETECTED" | "CLEAN" | "TEST_FAILURE" | "BUILD_FAILURE" | "TIMEOUT" | "TOOL_ERROR";

export type ProcessFailure = "spawn-error" | "timeout" | "output-limit" | "signal";
export type DiagnosticFailure = ProcessFailure | "test-failed" | "build-failed" | "incomplete-report" | "unexpected-output"
  | "no-tests" | "unsupported-package" | "unsupported-dependencies" | "isolation-unavailable";

export type RaceEvidence = {
  issue: RaceIssue;
  outcome: DiagnosticOutcome;
  failure: DiagnosticFailure | null;
  command: string[];
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  races: RaceFinding[];
  artifact: string;
  detail?: string;
  localPackage?: LocalPackage;
  requiredTests?: string[];
};

/** Investigator input can include advisory evidence without changing the verifier's raw Go evidence. */
export type InvestigatorEvidence = RaceEvidence & { sonar?: SonarEvidence };

export type CandidatePatch = {
  issue: RaceIssue;
  baselineDigest: string;
  unifiedDiff: string;
  rationale: string;
};

export type VerificationResult = {
  decision: "accepted" | "rejected" | "inconclusive";
  baseline: RaceEvidence;
  patched: RaceEvidence;
  regression: "passed" | "failed" | "not-run";
  testFilesUnchanged: boolean;
  reason: string;
};

export type WorkflowStage = "diagnose" | "investigate";
export type WorkflowStatus = "running" | "succeeded" | "failed";

export type ChildRunControl = { onIdentity?: (id: string) => void; signal?: AbortSignal };

export type InvestigationReport = {
  runId: string;
  evidence: RaceEvidence;
  summary: string;
  sonar?: SonarEvidence;
};

export type RepairInput = {
  investigationRunId: string;
  outcome: "RACE_DETECTED";
  originalFixtureDigest: string;
  groups: (RaceFinding & { occurrences: number })[];
  affectedLocations: RaceFrame[];
  target: { file: "counter.go"; source: string };
  readOnlyTest: { file: "counter_test.go"; source: string };
};

export type LocalRepairInput = Omit<RepairInput, "originalFixtureDigest" | "target" | "readOnlyTest"> & {
  snapshotId: string;
  package: string;
  target: { file: string; source: string };
  readOnlyTests: { file: string; startLine: number; excerpt: string }[];
};

export type RepairOutput = {
  rootCause: string;
  repairStrategy: string;
  explanation: string;
  candidateSource: string;
  potentialRisks: string[];
  /** Recorded by Night Shift, never read from a model response. */
  sonarContextFindings?: number;
};

export type RepairUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
};

export type RepairModelReceipt = { actualModel: string | null; usage: RepairUsage | null; finishReason?: string };
export type RepairGeneration = RepairModelReceipt & { output: RepairOutput; generatedAt: string };

export type RepairReport = RepairOutput & RepairModelReceipt & {
  investigationRunId: string;
  repairId: string;
  candidateId?: string;
  attempt?: number;
  originalFixtureDigest: string;
  originalSourceFingerprint: string;
  candidateSourceFingerprint: string;
  targetFile?: string;
  unifiedPatch: string;
  candidateDirectory: string;
  provider: string;
  requestedModel: string;
  generatedAt: string;
  verificationStatus: "PENDING" | VerificationOutcome;
};

export type VerificationOutcome = "VERIFIED" | "REJECTED" | "INCONCLUSIVE";
export type VerificationCheck = "build" | "test" | "race" | "vet";
export type VerificationStage = "integrity" | "isolation" | VerificationCheck;
export type VerificationStageResult = {
  stage: VerificationStage;
  command: string[] | null;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outcome: "PASSED" | "REJECTED" | "INCONCLUSIVE";
  failure: string | null;
  testPasses?: Record<string, number>;
  failedTests?: string[];
  diagnosticOutcome?: "CLEAN" | "RACE_DETECTED" | "INCONCLUSIVE";
};

export type VerificationReport = {
  investigationRunId: string;
  repairId: string;
  verificationId: string;
  candidateId?: string;
  originalDiagnosticOutcome: DiagnosticOutcome | null;
  candidateSourceFingerprint: string | null;
  stages: VerificationStageResult[];
  checksNotRun: VerificationCheck[];
  raceTestRepetitions: number;
  outcome: VerificationOutcome;
  durationMs: number;
  failure: string | null;
  execution: string;
};
