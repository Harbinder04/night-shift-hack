import type { OrchestrationOutcome, OrchestrationReport } from "../orchestration-types.js";
import type { CheckpointStore, OrchestrationProgress, RepairAttempt } from "../persistence/checkpoints.js";
import type { RepairUsage } from "../types.js";

export function repairHistory(store: CheckpointStore, progress: OrchestrationProgress, context: {
  outcome: OrchestrationOutcome; resumable: boolean; selectedAttempt?: number; investigatorUsage: RepairUsage | null;
  investigatorMode: "offline" | "local"; redact: (text: string) => string;
}): NonNullable<OrchestrationReport["recovery"]> {
  const { orchestrationId, investigationId, repairId } = progress;
  const { outcome, resumable, selectedAttempt, investigatorUsage, investigatorMode, redact } = context;
  const attempts = repairId ? store.repairAttempts(repairId) : [];
  const verifications = repairId ? store.candidateVerifications(repairId) : [];
  const decisions = store.retryDecisions(orchestrationId, true);
  const candidates = (repairId ? store.candidates(repairId) : []).map((candidate) => ({
    id: candidate.id, attempt: candidate.attempt, fingerprint: candidate.fingerprint, validation: candidate.validation,
    directory: candidate.report ? `runs/${investigationId}/repairs/${candidate.id}` : null,
    patch: candidate.report && redact(candidate.report.unifiedPatch) === candidate.report.unifiedPatch
      ? `runs/${orchestrationId}/candidate-${candidate.id}.patch` : null,
    verifications: verifications.filter(({ candidateId }) => candidateId === candidate.id).map(({ id, outcome }) => ({
      id, outcome, artifact: outcome ? `runs/${id}/verification.json` : null,
      stages: store.verificationStages(id).map(({ stage, outcome }) => ({ stage, outcome })),
    })),
  }));
  const totals = [investigatorUsage, ...attempts.map(({ usage }) => usage)].flatMap((usage) => {
    if (!usage) return [];
    if (usage.totalTokens !== undefined) return [usage.totalTokens];
    return usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.reasoningTokens !== undefined
      ? [(usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0)] : [];
  });
  const investigationModelRequests = investigationId ? store.investigationRequests(investigationId) : 0;
  const automatic = attempts.filter((attempt) => attempt.automatic);
  const automaticRecoverySucceeded = outcome === "VERIFIED" && automatic.some(({ attempt }) => attempt === selectedAttempt);
  const selfCorrectionSucceeded = automaticRecoverySucceeded && decisions.some(({ decision }) =>
    decision.decision === "regenerate" && !!decision.feedback && decision.attempt === (selectedAttempt ?? 0) - 1);
  const manualContinuation = attempts.some((attempt) => attempt.attempt > 1 && !attempt.automatic);
  return { candidates, decisions, metrics: {
    totalModelRequests: investigationModelRequests + attempts.length, investigationModelRequests, repairModelRequests: attempts.length,
    liveRepairRequests: attempts.filter(({ mode }) => mode === "live").length,
    offlineRepairRequests: attempts.filter(({ mode }) => mode === "offline").length, investigatorMode,
    totalTokensReported: totals.length ? totals.reduce((sum, value) => sum + value, 0) : null,
    distinctCandidates: candidates.length, verificationAttempts: verifications.length, automaticRetries: automatic.length,
    totalRetryWaitingMs: waitTime(decisions, attempts), automaticRecoverySucceeded, selfCorrectionSucceeded,
    manualInterventionRequired: resumable || manualContinuation || store.manualRequired(orchestrationId) || !["CLEAN", "VERIFIED"].includes(outcome),
  } };
}

function waitTime(decisions: NonNullable<OrchestrationReport["recovery"]>["decisions"], attempts: RepairAttempt[]) {
  const counted = new Set<number>();
  return decisions.reduce((total, { decision }) => {
    const request = decision.attempt;
    if (decision.decision !== "wait" || !decision.window || request === null || counted.has(request)) return total;
    counted.add(request);
    const { retryAt, scheduledAt } = decision.window;
    const next = attempts.find(({ attempt }) => attempt === request + 1);
    const elapsed = decisions.some(({ key }) => key === `retry-ready-${request}` || key === `deadline-${request}` ||
      key === `generation-${request + 1}-retry_deadline`);
    // Elapsed wall time under backoff, including downtime, but not time after the scheduled wake-up.
    return total + (elapsed ? retryAt - scheduledAt : next ? Math.max(0, Math.min(retryAt, Date.parse(next.startedAt)) - scheduledAt) : 0);
  }, 0);
}
