import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OrchestrationFailure, OrchestrationOutcome, OrchestrationReport, OrchestrationStage } from "../orchestration-types.js";
import type { CheckpointStore, OrchestrationIdentity, OrchestrationProgress } from "../persistence/checkpoints.js";
import type { RaceEvidence, RepairUsage, VerificationStageResult } from "../types.js";
import { checkOrder } from "../verify/checks.js";
import { verificationLimits } from "../verify/config.js";
import { verificationArtifactDir } from "../verify/report.js";
import { repairHistory } from "./repair-history.js";

const action: Record<OrchestrationOutcome, string> = {
  CLEAN: "No repair was generated. A clean diagnostic run does not prove the fixture is race-free.",
  VERIFIED: "Review the patch and pinned verification evidence before applying it manually.",
  REJECTED: "Review the preserved candidate and the failed check. Do not apply the patch as-is.",
  INCOMPLETE: "Review the repair failure and attempt history. No candidate was verified.",
  INCONCLUSIVE: "Review the diagnostic evidence and address the failure before trusting the result.",
};

export function assembleOrchestrationReport(store: CheckpointStore, identity: OrchestrationIdentity, progress: OrchestrationProgress, result: {
  outcome: OrchestrationOutcome; failure?: OrchestrationFailure; resumable?: boolean; completed: OrchestrationStage[];
  attempt?: number; candidateId?: string; verificationId?: string;
}, context: { investigatorModel: string; investigatorMode: "offline" | "local"; repairProvider: string; repairModel: string; executor: string; redact: (text: string) => string }): OrchestrationReport {
  const { orchestrationId, investigationId, repairId, invocation, startedAt } = progress;
  const verificationId = result.verificationId ?? (result.candidateId ? store.orchestrationCheck(orchestrationId, result.candidateId) ?? null : progress.verificationId);
  const { outcome, completed } = result;
  const resumable = result.resumable ?? false;
  const { redact } = context;
  const runPath = `runs/${orchestrationId}`;
  const basename = resumable ? `incomplete-${invocation}` : "report";
  const investigation = investigationId ? store.investigationReport(investigationId) : undefined;
  const nodes = investigationId ? store.latest(investigationId)?.checkpoint.state.nodes as {
    diagnose?: { content?: RaceEvidence }; investigate?: { usage?: RepairUsage };
  } | undefined : undefined;
  const evidence = investigation?.evidence ?? nodes?.diagnose?.content;
  const candidate = result.candidateId ? store.candidate(result.candidateId) : undefined;
  const repair = candidate?.report ?? (!result.candidateId && investigationId && repairId ? store.completedRepair(investigationId) : undefined);
  const recovery = repairHistory(store, progress, { outcome, resumable, investigatorUsage: nodes?.investigate?.usage ?? null,
    investigatorMode: context.investigatorMode, redact, ...(result.attempt ? { selectedAttempt: result.attempt } : {}) });
  const verification = verificationId ? store.completedVerification(verificationId) : undefined;
  const rawStages = verification?.stages ?? (verificationId ? store.verificationStages(verificationId) : []);
  const stages = rawStages.map(({ stage, startedAt, endedAt, durationMs, exitCode, outcome, failure, testPasses, diagnosticOutcome }) => ({
    stage, startedAt, endedAt, durationMs, exitCode, outcome, failure: failure ? redact(failure) : null,
    ...(testPasses ? { testPasses } : {}), ...(diagnosticOutcome ? { diagnosticOutcome } : {}),
  }));
  const race = rawStages.find(({ stage }) => stage === "race");
  const after = race ? (race.diagnosticOutcome ?? (race.outcome === "PASSED" ? "CLEAN" : "INCONCLUSIVE")) : "NOT_RUN";
  const locations = new Map<string, OrchestrationReport["investigation"]["locations"][number]>();
  for (const finding of evidence?.races ?? []) for (const access of finding.accesses) for (const frame of access.frames) {
    const location = { file: redact(frame.file), line: frame.line, function: redact(frame.function), test: finding.test ? redact(finding.test) : null };
    locations.set(JSON.stringify(location), location);
  }
  const failure = result.failure ? { ...result.failure, reason: redact(result.failure.reason) } : null;
  const reportedAt = new Date().toISOString();
  return {
    schemaVersion: 2, orchestrationId, runKey: redact(identity.runKey), sourceFingerprint: identity.sourceFingerprint,
    configurationFingerprint: identity.configurationFingerprint, investigationId, repairId, verificationId,
    currentStage: resumable ? "repair" : "done", completedStages: completed, outcome, resumable, invocation,
    startedAt, reportedAt, completedAt: resumable ? null : reportedAt, durationMs: Date.parse(reportedAt) - Date.parse(startedAt),
    investigation: {
      summary: investigation ? redact(investigation.summary) : null, locations: [...locations.values()],
      artifact: investigationId && evidence && /^go-race-[\w-]+\.json$/.test(evidence.artifact) ? `runs/${investigationId}/${evidence.artifact}` : null,
      durationMs: evidence?.durationMs ?? null, model: redact(context.investigatorModel), usage: nodes?.investigate?.usage ?? null,
    },
    repair: completed.includes("repair") || resumable ? {
      rootCause: repair ? redact(repair.rootCause) : null, strategy: repair ? redact(repair.repairStrategy) : null,
      candidateDirectory: repair ? `runs/${investigationId}/repairs/${repair.candidateId ?? repairId}` : null,
      ...(repair?.candidateId ? { candidateId: repair.candidateId } : {}),
      candidateFingerprint: repair?.candidateSourceFingerprint ?? null,
      patchArtifact: repair && redact(repair.unifiedPatch) === repair.unifiedPatch ? `${runPath}/candidate.patch` : null,
      provider: redact(repair?.provider ?? context.repairProvider), requestedModel: redact(repair?.requestedModel ?? context.repairModel),
      attempts: repairId ? store.repairAttempts(repairId).map(({ attempt, status, actualModel, finishReason, usage, mode, automatic, candidateId, startedAt, endedAt }) => ({
        attempt, status, usage, mode, automatic, candidateId, startedAt, endedAt, actualModel: actualModel ? redact(actualModel) : null,
        finishReason: finishReason ? redact(finishReason) : null,
      })) : [],
    } : null,
    verification: verificationId ? {
      outcome: verification?.outcome ?? "INCONCLUSIVE", durationMs: verification?.durationMs ?? stages.reduce((sum, stage) => sum + stage.durationMs, 0),
      checksNotRun: verification?.checksNotRun ?? checkOrder.filter((check) => !stages.some(({ stage }) => check === stage)),
      raceTestRepetitions: verification?.raceTestRepetitions ?? verificationLimits.raceRepetitions,
      execution: redact(verification?.execution ?? context.executor), artifact: verification ? `runs/${verificationId}/verification.json` : null, stages,
    } : null,
    diagnostic: { before: evidence?.outcome ?? null, after }, failure,
    recommendedAction: resumable ? "Resolve the repair failure, then rerun Night Shift with the same run key and settings to resume."
      : action[outcome],
    recovery,
    artifacts: { json: `${runPath}/${basename}.json`, markdown: `${runPath}/${resumable ? basename : "morning-report"}.md`, events: `${runPath}/events.jsonl` },
  };
}

function markdownText(value: string | number | null | undefined) {
  return String(value ?? "Not available").replace(/\s+/g, " ").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)
    .replace(/[\\`*_{}\[\]|!]/g, "\\$&");
}

function usageText(usage: RepairUsage | null) {
  return usage ? Object.entries(usage).map(([name, value]) => `${name}: ${value}`).join(", ") : "not reported";
}

function morningReport(report: OrchestrationReport) {
  const render = markdownText;
  const { investigation, repair, verification, diagnostic, failure } = report;
  return [
    `# Night Shift morning report: ${render(report.outcome)}`, "",
    `- Run: ${render(report.runKey)} (${report.orchestrationId})`,
    `- Started: ${report.startedAt}; completed: ${render(report.completedAt)}; elapsed: ${report.durationMs} ms`,
    `- Completed stages: ${report.completedStages.join(", ")}; resumable: ${report.resumable ? "yes" : "no"}`,
    `- Before: ${render(diagnostic.before)}; after (candidate race check): ${diagnostic.after}`,
    "", "## Investigation", "", render(investigation.summary), "",
    `- Model: ${render(investigation.model)}; token usage: ${usageText(investigation.usage)}`,
    `- Evidence: ${render(investigation.artifact)}; diagnostic duration: ${render(investigation.durationMs)} ms`,
    ...(investigation.locations.length ? investigation.locations.map((location) =>
      `- ${render(location.file)}:${location.line} — ${render(location.function)} (${render(location.test)})`) : ["- No race locations recorded."]),
    "", "## Repair", "", ...(repair ? [
      `- Proposed root cause: ${render(repair.rootCause)}`,
      `- Strategy: ${render(repair.strategy)}`,
      `- Candidate: ${render(repair.candidateDirectory)}; fingerprint: ${render(repair.candidateFingerprint)}`,
      `- Patch: ${render(repair.patchArtifact)}`,
      `- Provider: ${render(repair.provider)}; requested model: ${render(repair.requestedModel)}`,
      ...repair.attempts.map((attempt) => `- Attempt ${attempt.attempt}: ${render(attempt.status)}; actual model: ${render(attempt.actualModel)}; finish: ${render(attempt.finishReason)}; token usage: ${usageText(attempt.usage)}`),
    ] : ["Repair did not run."]),
    "", "## Verification", "", ...(verification ? [
      `- ${verification.outcome} (${render(verification.execution)}, ${verification.durationMs} ms); evidence: ${render(verification.artifact)}`,
      `- Race-check repetitions configured: ${verification.raceTestRepetitions}`,
      ...verification.stages.map((stage) => `- ${stage.stage}: ${stage.outcome}, ${stage.durationMs} ms${stage.failure ? ` — ${render(stage.failure)}` : ""}`),
      `- Checks not run: ${verification.checksNotRun.join(", ") || "none"}`,
    ] : ["Verification did not run or did not reach a durable verification ID."]),
    ...renderRecovery(report.recovery),
    "", "## Failure and next action", "",
    failure ? `${failure.stage} (${render(failure.code)}): ${render(failure.reason)}` : "No failure was recorded.",
    "", report.recommendedAction, "", `Orchestration events: ${render(report.artifacts.events)}`, "",
  ].join("\n");
}

function renderRecovery(recovery: OrchestrationReport["recovery"]) {
  if (!recovery) return [];
  const { metrics, decisions, candidates } = recovery;
  const yesNo = (value: boolean) => value ? "yes" : "no";
  return ["", "## Self-correction and repair history", "",
    `- Model requests reserved: ${metrics.totalModelRequests} (Investigator: ${metrics.investigationModelRequests}, ${metrics.investigatorMode}; Repair: ${metrics.repairModelRequests}, ${metrics.liveRepairRequests} live, ${metrics.offlineRepairRequests} offline)`,
    `- Total tokens reported: ${markdownText(metrics.totalTokensReported)}`,
    `- Distinct candidates: ${metrics.distinctCandidates}; verification attempts: ${metrics.verificationAttempts}`,
    `- Automatic retries: ${metrics.automaticRetries}; time under backoff: ${metrics.totalRetryWaitingMs} ms`,
    `- Automatic recovery succeeded: ${yesNo(metrics.automaticRecoverySucceeded)}; self-correction succeeded: ${yesNo(metrics.selfCorrectionSucceeded)}`,
    `- Manual intervention required: ${yesNo(metrics.manualInterventionRequired)}`,
    ...decisions.map(({ decision }) => `- Attempt ${markdownText(decision.attempt)}: ${markdownText(decision.classification)} → ${decision.decision}; ${markdownText(decision.reason)} (${decision.remaining} request(s) remaining)` +
      (decision.window ? `; retry at ${new Date(decision.window.retryAt).toISOString()}, deadline ${new Date(decision.window.deadline).toISOString()}` : "")),
    ...candidates.flatMap((candidate) => [
      `- Candidate ${markdownText(candidate.id)} (attempt ${candidate.attempt}, ${markdownText(candidate.validation)}): ${candidate.fingerprint}; directory: ${markdownText(candidate.directory)}; patch: ${markdownText(candidate.patch)}`,
      ...candidate.verifications.map((check) => `  - Verification ${check.id}: ${check.outcome ?? "interrupted"}; ${check.stages.map(({ stage, outcome }) => `${stage}: ${outcome}`).join(", ")}; evidence: ${markdownText(check.artifact)}`),
    ]),
  ];
}

export function publishOrchestrationReport(runsDir: string, report: OrchestrationReport, patch: string | undefined,
  candidatePatches: { id: string; patch: string }[] = []) {
  const dir = verificationArtifactDir(runsDir, report.orchestrationId);
  try {
    const name = report.resumable ? `incomplete-${report.invocation}` : "report";
    if (report.repair?.patchArtifact) {
      if (!patch) throw new Error("Stored patch is unavailable for publication.");
      write("candidate.patch", patch);
    }
    for (const candidate of candidatePatches) write(`candidate-${candidate.id}.patch`, candidate.patch);
    write(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    write(report.resumable ? `${name}.md` : "morning-report.md", morningReport(report));
  } finally { dir.close(); }

  function write(name: string, contents: string) {
    const bytes = Buffer.from(contents);
    try { if (dir.read(name, bytes.length).equals(bytes)) return; }
    catch { /* Recover missing or unreadable report copies from SQLite. */ }
    const temporary = join(dir.path, `.orchestration-${randomUUID()}`);
    try {
      writeFileSync(temporary, bytes, { mode: 0o600, flag: "wx" });
      renameSync(temporary, join(dir.path, name));
    } finally { rmSync(temporary, { force: true }); }
  }
}
