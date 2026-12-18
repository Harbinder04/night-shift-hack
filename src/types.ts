export type RaceIssue = {
  kind: "go-data-race";
  sourceDigest: string;
  fixture: "racy-counter";
};

export type RaceFrame = {
  function: string;
  file: string;
  line: number;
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
export type DiagnosticFailure = ProcessFailure | "test-failed" | "build-failed" | "incomplete-report" | "unexpected-output";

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
};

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

export type InvestigationReport = {
  runId: string;
  evidence: RaceEvidence;
  summary: string;
};
