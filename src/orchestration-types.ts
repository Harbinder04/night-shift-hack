import type { RetryDecision } from "./repair/recovery.js";
import type { SonarEvidence } from "./sonar/evidence.js";
import type { DiagnosticOutcome, RepairUsage, VerificationReport, VerificationStageResult } from "./types.js";

export type OrchestrationStage = "investigate" | "repair" | "verify" | "report";
export type ChildStage = Exclude<OrchestrationStage, "report">;
export type OrchestrationOutcome = "CLEAN" | "VERIFIED" | "REJECTED" | "INCOMPLETE" | "INCONCLUSIVE";
export type OrchestrationFailure = { stage: ChildStage; code: string; reason: string };
export const runLabel = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export type OrchestrationReport = {
  schemaVersion: 1 | 2 | 3 | 4;
  package?: { repository: string; packageDir: string; modulePath?: string; importPath?: string; requiredTests?: string[] };
  orchestrationId: string;
  runKey: string;
  sourceFingerprint: string;
  configurationFingerprint: string;
  investigationId: string | null;
  repairId: string | null;
  verificationId: string | null;
  currentStage: OrchestrationStage | "done";
  completedStages: OrchestrationStage[];
  outcome: OrchestrationOutcome;
  resumable: boolean;
  invocation: number;
  startedAt: string;
  reportedAt: string;
  completedAt: string | null;
  durationMs: number;
  investigation: {
    summary: string | null;
    locations: { file: string; line: number; function: string; test: string | null }[];
    artifact: string | null;
    durationMs: number | null;
    model: string;
    usage: RepairUsage | null;
  };
  repair: {
    rootCause: string | null;
    strategy: string | null;
    candidateDirectory: string | null;
    candidateFingerprint: string | null;
    patchArtifact: string | null;
    candidateId?: string;
    targetFile?: string;
    provider: string;
    requestedModel: string;
    attempts: { attempt: number; status: string; actualModel: string | null; usage: RepairUsage | null; finishReason: string | null;
      mode?: "offline" | "live" | "unknown"; automatic?: boolean; candidateId?: string | null; startedAt?: string; endedAt?: string | null }[];
  } | null;
  verification: (Pick<VerificationReport, "outcome" | "durationMs" | "checksNotRun" | "raceTestRepetitions" | "execution"> & {
    artifact: string | null;
    stages: Omit<VerificationStageResult, "stdout" | "stderr" | "command">[];
  }) | null;
  diagnostic: { before: DiagnosticOutcome | null; after: NonNullable<VerificationStageResult["diagnosticOutcome"]> | "NOT_RUN" };
  sonar?: { observation: SonarEvidence | null; influence: { investigation: string; repair: string } };
  failure: OrchestrationFailure | null;
  recommendedAction: string;
  recovery?: {
    decisions: { orchestrationId: string; key: string; timestamp: string; decision: RetryDecision }[];
    candidates: { id: string; attempt: number; fingerprint: string; validation: string; directory: string | null; patch: string | null;
      verifications: { id: string; outcome: VerificationReport["outcome"] | null; artifact: string | null;
        stages: { stage: VerificationStageResult["stage"]; outcome: VerificationStageResult["outcome"] }[] }[] }[];
    metrics: {
      totalModelRequests: number; investigationModelRequests: number; repairModelRequests: number;
      liveRepairRequests: number; offlineRepairRequests: number; investigatorMode: "offline" | "local";
      totalTokensReported: number | null; distinctCandidates: number; verificationAttempts: number;
      automaticRetries: number; totalRetryWaitingMs: number; automaticRecoverySucceeded: boolean;
      selfCorrectionSucceeded: boolean; manualInterventionRequired: boolean;
    };
  };
  artifacts: { json: string; markdown: string; events: string };
};
