import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, defineWorkflow, inputStep, outputStep, toolStep, workflowEdge,
  type AgentWorkflowCheckpoint, type JsonObject, type ModelProvider,
} from "@future-agi/omega-core";
import { tool } from "@future-agi/omega-sdk";
import { createInvestigatorProvider } from "../agents/investigator.js";
import { digest, type InvestigationConfig } from "../config.js";
import { runLabel, type ChildStage, type OrchestrationFailure, type OrchestrationOutcome, type OrchestrationReport, type OrchestrationStage } from "../orchestration-types.js";
import { CheckpointStore, VerificationIdentityChanged, WorkflowBusyError, type Lease } from "../persistence/checkpoints.js";
import { createRunLog } from "../persistence/run-log.js";
import { RepairError, repairFailureReason, repairLimits, repairModel, repairProvider, retryInitialDelay } from "../repair/config.js";
import { generationFeedback, systemRetryClock, verificationFeedback, type RetryClock, type RetryDecision } from "../repair/recovery.js";
import { assembleOrchestrationReport, publishOrchestrationReport } from "../report/orchestration.js";
import type { SonarRun } from "../sonar/client.js";
import { sonarVersion } from "../sonar/evidence.js";
import type { diagnoseRace, Fixture } from "../tools/go-race.js";
import { localPolicy, type LocalSnapshot } from "../tools/local-snapshot.js";
import { selectLocalTarget } from "../repair/local-target.js";
import type { InvestigationReport, VerificationReport } from "../types.js";
import type { BudgetScope } from "../overnight/store.js";
import type { VerificationExecutor } from "../verify/checks.js";
import type { VerifyConfig } from "../verify/config.js";
import { publishVerificationReport, verificationArtifactDir } from "../verify/report.js";
import { containerExecutor } from "../verify/runtime.js";
import { investigationVersion, runInvestigation } from "./investigate.js";
import { repairVersion, runRepair } from "./repair.js";
import { runVerification, verificationConfiguration, verificationVersion } from "./verify.js";

const legacyVersion = "night-shift-orchestration-v1";
const version = "night-shift-orchestration-v2";
const nodes = ["investigate", "repair", "verify", "feedback", "wait", "repair-retry", "verify-retry"] as const;
type Node = typeof nodes[number];
const stages = ["investigate", "repair", "verify", "report"] as const;
const stageOf = (node: Node | "report"): OrchestrationStage => node === "verify-retry" ? "verify"
  : node === "feedback" || node === "wait" || node === "repair-retry" ? "repair" : node;
const toolName = (node: Node) => `night_shift_${node.replaceAll("-", "_")}`;
const branch = (from: Node, to: Node) => workflowEdge(from, to, { kind: "branch", condition: { path: "output.content.next", equals: to } });
const graph = defineWorkflow({
  id: version,
  name: "Night Shift: investigate, repair, verify and report",
  steps: [inputStep(), ...nodes.map((node) => toolStep(node, toolName(node), { arguments: {}, retry: { maxAttempts: 1 } })), outputStep("report")],
  edges: [
    workflowEdge("input", "investigate"), branch("investigate", "repair"), branch("repair", "verify"), branch("repair", "feedback"),
    branch("verify", "feedback"), branch("feedback", "wait"), branch("feedback", "repair-retry"), branch("wait", "repair-retry"),
    branch("repair-retry", "verify-retry"),
    ...nodes.map((node) => workflowEdge(node, "report", { kind: "fallback" })),
  ],
}).workflow;

type Boundary = { kind: "child.finished"; stage: ChildStage } | { kind: "parent.checkpointed"; stage: OrchestrationStage }
  | { kind: "generation.committed" | "feedback.committed" | "retry.waiting"; stage: "repair" };
type Options = {
  runKey: string; fixtureDir: string; database: string; runsDir: string; cacheDir: string;
  investigationConfig: InvestigationConfig; verifyConfig: VerifyConfig;
  diagnostic?: typeof diagnoseRace; investigatorProvider?: ModelProvider; repairProvider?: ModelProvider;
  executor?: VerificationExecutor; loadRepairEnvironment?: () => NodeJS.ProcessEnv;
  signal?: AbortSignal; retryInitialMs?: number; retryClock?: RetryClock; repairTransport?: typeof fetch;
  onBoundary?: (boundary: Boundary) => void | Promise<void>;
  onIdentity?: (id: string) => void;
  allowExternalSourceUpload?: boolean;
  sonar?: SonarRun;
  overnight?: { budget: BudgetScope; observe: (report: InvestigationReport) => void;
    decideRepair: (report: InvestigationReport) => "monitor_only" | "duplicate_problem" | "session_budget" | null };
} & ({ fixture: Fixture; local?: never } | { fixture?: never; local: LocalSnapshot });
type Selection = { attempt?: number; candidateId?: string; verificationId?: string };
type StageResult = ({ next: "repair" | "verify" | "verify-retry" | "feedback" | "wait" | "repair-retry"; decision?: RetryDecision } | {
  next: "report"; outcome: OrchestrationOutcome; resumable?: boolean; failure?: OrchestrationFailure;
}) & Selection;
class ParentPersistenceError extends Error {}

function conclude(outcome: OrchestrationOutcome, failure?: OrchestrationFailure, resumable = false, selection: Selection = {}): StageResult {
  return { next: "report", outcome, ...selection, ...(resumable ? { resumable } : {}), ...(failure ? { failure } : {}) };
}

function lastResult(checkpoint: AgentWorkflowCheckpoint): StageResult | undefined {
  const outputs = checkpoint.state.nodes as Partial<Record<Node, { content?: StageResult }>> | undefined;
  for (const node of [...nodes].reverse()) {
    if (checkpoint.completedNodeIds.includes(node)) return outputs?.[node]?.content;
  }
}

export async function runNightShift(options: Options): Promise<OrchestrationReport> {
  const { runKey, fixture, local, database, fixtureDir, runsDir, cacheDir, investigationConfig, verifyConfig } = options;
  options.signal?.throwIfAborted();
  const clock = options.retryClock ?? systemRetryClock;
  const initialMs = options.retryInitialMs ?? retryInitialDelay({});
  if (!Number.isInteger(initialMs) || initialMs < 1 || initialMs > 30_000) throw new Error("Invalid initial retry delay.");
  if (!runLabel.test(runKey)) throw new Error("Invalid night-shift run key.");
  if (local && investigationConfig.model.kind !== "scripted") throw new Error("External investigations require NIGHT_SHIFT_PROVIDER=scripted; only structured offline summaries are supported.");
  const investigator = options.investigatorProvider ?? createInvestigatorProvider(investigationConfig.model);
  const investigatorModel = investigationConfig.model.kind === "local-chat" ? investigationConfig.model.model : investigator.id;
  const repairProviderId = options.repairProvider?.id ?? repairProvider;
  const executor = options.executor ?? containerExecutor(verifyConfig);
  const sourceFingerprint = local?.id ?? fixture!.issue.sourceDigest;
  const sonar = local ? options.sonar : undefined;
  const localRuntime = { runtime: verifyConfig.runtime, image: verifyConfig.image, execution: executor.id, policy: localPolicy };
  const configurationFingerprint = digest([
    investigationVersion, investigationConfig, investigator.id, repairVersion, repairProviderId, repairModel, repairLimits,
    verificationVersion, verificationConfiguration(verifyConfig, executor), ...(local ? [localRuntime] : []),
    ...(sonar ? [[sonarVersion, sonar.integration.scope, sonar.checkoutRevision]] : []),
    ...(options.overnight ? [["overnight-v1", options.overnight.budget.sessionId, options.overnight.budget.slotId]] : []),
  ]);
  const workflowVersion = local ? `${version}-${localPolicy}` : version;
  const identity = { key: digest([workflowVersion, runKey, sourceFingerprint, configurationFingerprint]), runKey,
    sourceFingerprint, configurationFingerprint, workflowVersion };
  const credentials = new Set<string>();
  const rememberCredentials = (env: NodeJS.ProcessEnv) => {
    const key = env.OPENROUTER_API_KEY?.trim();
    if (key) credentials.add(key);
  };
  rememberCredentials(process.env);
  const redact = (text: string) => {
    for (const value of [...credentials].sort((a, b) => b.length - a.length)) text = text.replaceAll(value, "[redacted]");
    return text.replace(/\bsk-or-v1-[a-f0-9]{64}\b/gi, "[redacted]")
      .replace(/(?<![\w:/])(?:[A-Za-z]:[\\/]|\/(?=[\w.~]))[^\s"'`<>]+/g, "[path redacted]");
  };
  const store = new CheckpointStore(database);
  try {
    const legacy = local ? undefined : store.archivedOrchestration(digest([legacyVersion, runKey, sourceFingerprint, configurationFingerprint]));
    if (legacy?.outcome === "VERIFIED" || legacy?.outcome === "CLEAN") return publish(legacy);
    const claim = store.claimOrchestration(identity);
    if ("report" in claim) {
      options.onIdentity?.(claim.report.orchestrationId);
      return publish(claim.report);
    }
    return await drive(claim.lease);
  } finally { store.close(); }

  function publish(report: OrchestrationReport) {
    const repair = report.repair?.candidateId ? store.candidate(report.repair.candidateId)?.report
      : report.investigationId ? store.completedRepair(report.investigationId) : undefined;
    const patch = repair && redact(repair.unifiedPatch) === repair.unifiedPatch ? repair.unifiedPatch : undefined;
    const checks = new Set([report.verificationId, ...(report.recovery?.candidates ?? []).flatMap((candidate) =>
      candidate.verifications.filter(({ artifact }) => artifact).map(({ id }) => id))]);
    for (const id of checks) {
      const verification = id ? store.completedVerification(id) : undefined;
      if (verification) {
        // A broken individual artifact must not suppress the unified report; SQLite holds the evidence.
        try { publishVerificationReport(runsDir, verification); } catch { /* Evidence remains durable. */ }
      }
    }
    const patches = (report.recovery?.candidates ?? []).flatMap(({ id, patch }) => {
      const source = patch ? store.candidate(id)?.report?.unifiedPatch : undefined;
      return source && redact(source) === source ? [{ id, patch: source }] : [];
    });
    publishOrchestrationReport(runsDir, report, patch, patches);
    return report;
  }

  async function drive(lease: Lease) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let report: OrchestrationReport | undefined;
    let stageFault: Error | undefined;
    const progress = () => store.orchestrationProgress(lease.runId);
    const renew = () => { signal.throwIfAborted(); store.renewOrchestration(lease); };
    const heartbeat = setInterval(() => {
      if (!report) try { renew(); } catch (error) { controller.abort(error); }
    }, 5_000);
    heartbeat.unref();
    const control = (stage: ChildStage) => ({ signal, onIdentity(id: string) {
      signal.throwIfAborted();
      try { store.linkOrchestrationChild(lease, stage, id); }
      catch { throw new ParentPersistenceError("Could not persist orchestration child identity."); }
    } });
    const allowStageFailure = (error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof WorkflowBusyError || error instanceof ParentPersistenceError ||
        (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_SQLITE"))) throw error;
    };
    const getInvestigation = () => {
      const { investigationId } = progress();
      return investigationId ? store.investigationReport(investigationId) : undefined;
    };
    const saved = store.latestOrchestration(lease.runId);
    let previous = saved ? lastResult(saved.checkpoint) : undefined;
    let recordDecision: (key: string, decision: RetryDecision) => RetryDecision;
    const decisionBase = (attempt: number | null, classification: string, selection: Selection, verificationResult: string | null = null) => ({
      attempt, classification, remaining: Math.max(0, repairLimits.attempts - Math.max(attempt ?? 0, history().at(-1)?.attempt ?? 0)),
      candidateId: selection.candidateId ?? null, verificationId: selection.verificationId ?? null, verificationResult,
    });
    const history = () => {
      const { repairId } = progress();
      return repairId ? store.repairAttempts(repairId) : [];
    };
    const priorRejection = () => store.retryDecisions(lease.runId).map(({ decision }) => decision)
      .find((decision) => decision.verificationResult === "REJECTED" && decision.verificationId && decision.candidateId);
    const steps: Record<Node, () => Promise<StageResult>> = {
      async investigate() {
        let child = getInvestigation();
        try {
          child ??= await runInvestigation({ ...(local ? { local: { snapshot: local, executor, configuration: localRuntime, ...(sonar ? { sonar } : {}) } } : { fixture }),
            database, runsDir, cacheDir, runKey, config: investigationConfig,
            provider: investigator, ...(options.diagnostic ? { diagnostic: options.diagnostic } : {}), ...control("investigate"),
          });
        } catch (error) {
          allowStageFailure(error);
          child = getInvestigation();
        }
        if (!child) return conclude("INCONCLUSIVE", {
          stage: "investigate", code: "investigation_failed", reason: "The Investigator workflow did not complete. Review the stored diagnostic evidence and Investigator setup.",
        });
        options.overnight?.observe(child);
        const { outcome, failure } = child.evidence;
        if (outcome === "CLEAN") return conclude("CLEAN");
        if (outcome === "RACE_DETECTED") {
          const skip = options.overnight?.decideRepair(child);
          if (skip) return conclude("INCOMPLETE", { stage: "repair", code: skip,
            reason: skip === "monitor_only" ? "Overnight monitoring does not request repairs."
              : skip === "duplicate_problem" ? "An existing overnight investigation already owns repair attempts for this unchanged problem."
                : repairFailureReason(skip) });
          return { next: "repair" };
        }
        return conclude("INCONCLUSIVE", {
          stage: "investigate", code: local && failure ? failure : outcome,
          reason: child.evidence.detail ?? `Go diagnostic ended with ${outcome}${failure ? ` (${failure})` : ""}.`,
        });
      },
      repair: () => generate(false),
      verify: () => verify(false),
      async feedback() {
        const decision = previous && "decision" in previous ? previous.decision : undefined;
        if (!decision || decision.attempt === null) throw new ParentPersistenceError("Missing durable corrective decision.");
        await options.onBoundary?.({ kind: "feedback.committed", stage: "repair" });
        return { next: decision.decision === "wait" ? "wait" : "repair-retry", decision };
      },
      async wait() {
        const decision = previous && "decision" in previous ? previous.decision : undefined;
        if (!decision?.window || decision.attempt === null) throw new ParentPersistenceError("Missing durable retry schedule.");
        const { retryAt, deadline } = decision.window;
        await options.onBoundary?.({ kind: "retry.waiting", stage: "repair" });
        while (clock.now() < retryAt && retryAt < deadline) {
          signal.throwIfAborted();
          await clock.wait(retryAt - clock.now(), signal);
        }
        signal.throwIfAborted();
        if (clock.now() >= deadline || retryAt >= deadline) {
          const reason = repairFailureReason("retry_deadline");
          recordDecision(`deadline-${decision.attempt}`, { ...decision, classification: "retry_deadline", decision: "stop", reason });
          return conclude("INCOMPLETE", { stage: "repair", code: "retry_deadline", reason });
        }
        recordDecision(`retry-ready-${decision.attempt}`, { ...decision, decision: "ready", reason: "The scheduled provider backoff elapsed." });
        return { next: "repair-retry", decision };
      },
      "repair-retry": () => generate(true),
      "verify-retry": () => verify(true),
    };

    async function generate(correcting: boolean): Promise<StageResult> {
      const { investigationId, invocation } = progress();
      if (!investigationId) throw new ParentPersistenceError("Cannot repair without a durable investigation ID.");
      const existing = store.repairIdForInvestigation(investigationId);
      if (existing) store.linkOrchestrationChild(lease, "repair", existing);
      const latest = history().at(-1);
      const decision = previous && "decision" in previous ? previous.decision : undefined;
      const canAdvance = !correcting && invocation > 1 && store.manualRequired(lease.runId) && latest?.status === "unavailable";
      const target = store.orchestrationTarget(lease, correcting ? "repair-retry" : "repair", correcting
        ? (decision?.attempt ?? repairLimits.attempts) + 1 : (latest?.attempt ?? 1) + Number(canAdvance), canAdvance ? latest?.attempt : undefined);
      try {
        const candidate = await runRepair({ investigationRunId: investigationId, database, fixtureDir, runsDir, ...control("repair"),
          targetAttempt: target, automatic: correcting, backoff: { clock, initialMs },
          ...(options.overnight ? { sessionBudget: options.overnight.budget } : {}),
          ...(local ? { allowLocal: true, allowExternalSourceUpload: options.allowExternalSourceUpload === true } : {}),
          ...(decision?.feedback ? { feedback: decision.feedback } : {}),
          ...(options.repairProvider ? { provider: options.repairProvider } : {}),
          ...(options.repairTransport ? { transport: options.repairTransport } : {}),
          ...(options.onBoundary ? { onGeneration: () => options.onBoundary!({ kind: "generation.committed", stage: "repair" }) } : {}),
          loadEnvironment() {
            const env = options.loadRepairEnvironment?.() ?? process.env;
            rememberCredentials(env);
            return env;
          },
        });
        return { next: correcting ? "verify-retry" : "verify", attempt: target, candidateId: candidate.candidateId ?? candidate.repairId };
      } catch (error) {
        allowStageFailure(error);
        const attempt = history().find((item) => item.attempt === target);
        const code = error instanceof RepairError ? error.code : attempt && !["running", "succeeded"].includes(attempt.status) ? attempt.status : "repair_failed";
        const selection = { ...(attempt?.candidateId ? { candidateId: attempt.candidateId } : {}), ...(attempt ? { attempt: target } : {}) };
        const base = decisionBase(attempt?.attempt ?? null, code, selection);
        const targetFile = local && attempt ? selectLocalTarget(getInvestigation()!.evidence, local).file : undefined;
        const feedback = attempt ? generationFeedback(target, code, attempt.syntaxLocation, targetFile) : undefined;
        const window = attempt?.window;
        const canRetry = !correcting && base.remaining > 0;
        const resumable = code === "source_consent" || code === "key" || code === "parser" || code === "backoff" || (code === "unavailable" && base.remaining > 0)
          || (code === "repair_failed" && (attempt?.status === "running" || attempt?.status === "succeeded"));
        const route = canRetry && window && window.retryAt < window.deadline ? "wait"
          : canRetry && (feedback || code === "interrupted") ? "regenerate" : resumable ? "manual" : "stop";
        const detail = window && window.retryAt >= window.deadline ? "The provider Retry-After exceeds the retry deadline." : repairFailureReason(code);
        const reason = base.remaining === 0 && !resumable ? `${detail} The repair attempt budget is exhausted.` : detail;
        const persisted = recordDecision(`generation-${target}-${code}`, { ...base, reason, decision: route, ...(feedback ? { feedback } : {}), ...(window ? { window } : {}) });
        if (route === "regenerate" || route === "wait") return { next: "feedback", ...selection, decision: persisted };
        const rejection = priorRejection();
        if (rejection?.candidateId && rejection.verificationId && !resumable) {
          const check = store.completedVerification(rejection.verificationId)?.stages.find(({ outcome }) => outcome === "REJECTED");
          return conclude("REJECTED", { stage: "verify", code: check?.stage ?? "verification_failed", reason: `${rejection.reason} ${reason}` }, false,
            { candidateId: rejection.candidateId, verificationId: rejection.verificationId });
        }
        return conclude("INCOMPLETE", { stage: "repair", code, reason }, resumable, selection);
      }
    }

    async function verify(correcting: boolean): Promise<StageResult> {
      const { repairId } = progress();
      const { candidateId, attempt } = previous ?? {};
      if (!repairId || !candidateId || !attempt) throw new ParentPersistenceError("Cannot verify without a durable candidate identity.");
      const expectedId = store.orchestrationCheck(lease.runId, candidateId);
      const link = (id: string) => {
        signal.throwIfAborted();
        try { store.linkOrchestrationCheck(lease, candidateId, id); }
        catch { throw new ParentPersistenceError("Could not persist candidate verification identity."); }
      };
      const pkg = local ? getInvestigation()?.evidence.localPackage : undefined;
      const localFiles = pkg ? [...pkg.implementation, ...pkg.tests] : undefined;
      const result = (child: VerificationReport): StageResult => {
        const failed = child.stages.find(({ outcome }) => outcome !== "PASSED");
        const feedback = verificationFeedback(attempt, failed, localFiles);
        const selection = { attempt, candidateId, verificationId: child.verificationId };
        const base = decisionBase(attempt, feedback?.failure ?? (failed ? `${failed.stage}_${child.outcome.toLowerCase()}` : "verified"), selection, child.outcome);
        const canRetry = !correcting && !!feedback && base.remaining > 0;
        const reason = child.outcome === "INCONCLUSIVE" ? "The restricted verification runtime is unavailable or its checks were inconclusive."
          : feedback?.failure === "compile_failure" ? "Candidate compilation failed." : feedback?.instruction
          ?? (failed ? "The verification integrity or isolation policy rejected the candidate." : "All restricted checks passed.");
        const decision = recordDecision(`verify-${child.verificationId}`, { ...base, decision: canRetry ? "regenerate" : "stop", reason, ...(feedback ? { feedback } : {}) });
        if (canRetry) return { next: "feedback", ...selection, decision };
        return conclude(child.outcome, failed ? { stage: "verify", code: failed.stage, reason } : undefined, false, selection);
      };
      try {
        const cached = expectedId ? store.completedVerification(expectedId) : store.candidateVerifications(repairId)
          .filter((entry) => entry.candidateId === candidateId && entry.outcome === "REJECTED").map(({ id }) => store.completedVerification(id))
          .find((child) => !!verificationFeedback(attempt, child?.stages.find(({ outcome }) => outcome !== "PASSED"), localFiles));
        if (cached) { link(cached.verificationId); return result(cached); }
        return result(await runVerification({ repairId, candidateId, database, fixtureDir, runsDir, config: verifyConfig, signal,
          onIdentity: link, ...(expectedId ? { expectedId } : {}), ...(local ? { allowLocal: true } : {}),
        }, executor));
      } catch (error) {
        allowStageFailure(error);
        const id = store.orchestrationCheck(lease.runId, candidateId);
        const completed = id ? store.completedVerification(id) : undefined;
        if (completed) return result(completed);
        const selection = { attempt, candidateId, ...(id ? { verificationId: id } : {}) };
        const code = error instanceof VerificationIdentityChanged ? "verification_inputs_changed" : "verification_failed";
        const reason = error instanceof VerificationIdentityChanged ? error.message : "Verification did not complete in the restricted environment.";
        recordDecision(`verification-${candidateId}-${code}`, { ...decisionBase(attempt, code, selection, "INCONCLUSIVE"), decision: "stop", reason });
        return conclude("INCONCLUSIVE", { stage: "verify", code, reason }, false, selection);
      }
    }
    let directory: ReturnType<typeof verificationArtifactDir> | undefined;
    try {
      options.onIdentity?.(lease.runId);
      directory = verificationArtifactDir(runsDir, lease.runId);
      const log = createRunLog(directory.path, lease.runId);
      const { invocation } = progress();
      log(invocation > 1 ? "orchestration.resumed" : "orchestration.started", { invocation });
      const mirrored = new Set<string>();
      if (invocation > 1) {
        try {
          for (const line of directory.read("events.jsonl", 1024 * 1024).toString().split("\n")) {
            try { const { eventId } = JSON.parse(line); if (typeof eventId === "string") mirrored.add(eventId); }
            catch { /* The durable decision ledger is authoritative, even after a torn JSONL write. */ }
          }
        } catch { /* The event mirror may have been removed; replay available decisions. */ }
      }
      const mirrorDecisions = () => {
        for (const { key, timestamp, decision } of store.retryDecisions(lease.runId)) {
          if (mirrored.has(key)) continue;
          log("orchestration.repair.decision", { eventId: key, decidedAt: timestamp, attempt: decision.attempt,
            failureClassification: decision.classification, retryDecision: decision.decision, retryReason: decision.reason,
            remainingAttempts: decision.remaining, scheduledRetryAt: decision.window ? new Date(decision.window.retryAt).toISOString() : null,
            retryDeadline: decision.window ? new Date(decision.window.deadline).toISOString() : null,
            candidateId: decision.candidateId, verificationId: decision.verificationId, verificationResult: decision.verificationResult });
          mirrored.add(key);
        }
      };
      mirrorDecisions();
      recordDecision = (key, decision) => {
        const committed = store.saveRetryDecision(lease, key, decision);
        mirrorDecisions();
        return committed;
      };
      const tools = new ToolRegistry({ validateInput: true });
      for (const node of nodes) tools.register(tool<JsonObject, StageResult>({
        name: toolName(node), description: `Run the persisted ${node} workflow step.`,
        execute: async () => {
          const stage = stageOf(node) as ChildStage;
          try {
            renew();
            log("orchestration.stage.started", { stage, node, invocation });
            const result = await steps[node]();
            renew();
            if (result.next === "verify" || result.next === "verify-retry") log("orchestration.candidate.ready", {
              attempt: result.attempt, candidateId: result.candidateId, remainingAttempts: repairLimits.attempts - (history().at(-1)?.attempt ?? 0),
            });
            await options.onBoundary?.({ kind: "child.finished", stage });
            return result;
          } catch (error) {
            stageFault = error instanceof WorkflowBusyError ? error : new Error(`Orchestration interrupted during ${stage}.`);
            log("orchestration.stage.interrupted", { stage, node, invocation });
            throw stageFault;
          }
        },
      }));
      const runner = new AgentWorkflowRunner({
        runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry(), modelRetry: false }),
        journal: false, durability: "sync",
        async onCheckpoint(checkpoint, event) {
          if (checkpoint.phase !== "after_superstep") return;
          signal.throwIfAborted();
          const completed = stages.filter((stage) => [...nodes, "report" as const]
            .some((node) => stageOf(node) === stage && checkpoint.completedNodeIds.includes(node)));
          const terminal = completed.includes("report");
          const result = lastResult(checkpoint);
          const incomplete = result?.next === "report" && result.resumable;
          // A manual/infrastructure stop renders a report without advancing past the pending node.
          if (incomplete && !terminal) return;
          const next = [...nodes, "report" as const].find((node) => checkpoint.nextNodeIds.includes(node));
          previous = result;
          if (terminal) {
            if (result?.next !== "report") throw new Error("Missing orchestration verdict.");
            const done = incomplete ? progress().completedStages : completed;
            const final = assembleOrchestrationReport(store, identity, progress(), { ...result, completed: done }, {
              investigatorModel, investigatorMode: investigationConfig.model.kind === "local-chat" && !options.investigatorProvider ? "local" : "offline",
              repairProvider: repairProviderId, repairModel, executor: executor.id, redact, ...(sonar ? { sonarEnabled: true } : {}),
              ...(local ? { local: { repository: local.repository, packageDir: local.packageDir } } : {}),
            });
            store.saveOrchestration(lease, { omegaRunId: event.workflowRunId, checkpoint }, final.currentStage, done, final);
            report = final;
            log("orchestration.report.checkpointed", { invocation, outcome: final.outcome, resumable: final.resumable, failure: final.failure?.code });
          } else {
            if (!next) throw new Error("Missing next orchestration stage.");
            store.saveOrchestration(lease, { omegaRunId: event.workflowRunId, checkpoint }, stageOf(next), completed);
            log("orchestration.checkpointed", { invocation, completed, next, ...(result?.next === "report" ? { outcome: result.outcome } : {}) });
          }
          const stage = completed.at(-1);
          if (stage) await options.onBoundary?.({ kind: "parent.checkpointed", stage });
        },
      });
      const input = { input: { orchestrationId: lease.runId }, signal };
      const result = saved ? await runner.resume(graph, input, { checkpoint: saved.checkpoint, runId: saved.omegaRunId }) : await runner.run(graph, input);
      if (result.status !== "succeeded" || !report) throw stageFault ?? new Error("Night Shift did not reach a durable report.");
      return publish(report);
    } catch (error) {
      if (!report) store.interruptOrchestration(lease);
      throw error;
    } finally {
      clearInterval(heartbeat);
      directory?.close();
    }
  }
}
