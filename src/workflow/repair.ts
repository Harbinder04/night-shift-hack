import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  agentStep, defineWorkflow, inputStep, outputStep,
  type ModelProvider, type ModelResponse,
} from "@future-agi/omega-core";
import { modelReceipt, parseRepairOutput, repairAgent, repairInputPrefix } from "../agents/repair.js";
import { CheckpointStore } from "../persistence/checkpoints.js";
import type { BudgetScope } from "../overnight/store.js";
import { prepareLocalRepair, prepareRepair, publishCandidate, sha256, unifiedPatch, validRunId, validateCandidate } from "../repair/candidate.js";
import { localPolicy } from "../tools/local-snapshot.js";
import { sonarRepairContext } from "../sonar/evidence.js";
import { createRepairProvider, RepairError, repairLimits, repairModel, repairProvider } from "../repair/config.js";
import { generationFeedback, isTransient, retryWindow, systemRetryClock, type CorrectiveFeedback, type RetryClock } from "../repair/recovery.js";
import type { ChildRunControl, RepairModelReceipt, RepairOutput, RepairReport } from "../types.js";

export const repairVersion = "night-shift-go-repair-v1";
const outputNode = "repair-result";

type Options = ChildRunControl & {
  investigationRunId: string;
  fixtureDir: string;
  database: string;
  runsDir: string;
  loadEnvironment?: () => NodeJS.ProcessEnv;
  provider?: ModelProvider;
  transport?: typeof fetch;
  targetAttempt?: number;
  automatic?: boolean;
  feedback?: CorrectiveFeedback;
  backoff?: { clock: RetryClock; initialMs: number };
  onGeneration?: () => void | Promise<void>;
  allowLocal?: boolean;
  allowExternalSourceUpload?: boolean;
  sessionBudget?: BudgetScope;
};

function modelFailure(error: unknown, deadline: AbortSignal): RepairError {
  if (error instanceof RepairError) return error;
  if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")) return new RepairError("timeout");
  if (error && typeof error === "object" && "status" in error) {
    if (error.status === 429) return new RepairError("rate_limit");
    if (error.status === 401 || error.status === 403) return new RepairError("auth");
    if ([408, 500, 502, 503, 504].includes(Number(error.status))) return new RepairError("temporary");
  }
  return new RepairError("unavailable");
}

function rejectReportedCost(response: ModelResponse) {
  if ((response.usage?.providerReportedCost ?? 0) > 0 || (response.usage?.costUsd ?? 0) > 0) throw new RepairError("price");
}

function modelContent({ sonarContextFindings: _metadata, ...output }: RepairOutput) {
  return { content: JSON.stringify(output) };
}

export async function runRepair(options: Options): Promise<RepairReport> {
  const runId = options.investigationRunId;
  if (!validRunId(runId)) throw new Error("Invalid investigation run ID.");
  const store = new CheckpointStore(options.database);
  try {
    options.signal?.throwIfAborted();
    const reuse = (report: RepairReport) => {
      options.onIdentity?.(report.repairId);
      return report;
    };
    const snapshot = store.investigationSnapshot(runId);
    if (snapshot && !options.allowLocal) throw new Error("External repairs must run through night-shift with --repo and --package.");
    const completed = store.completedRepair(runId);
    if (completed && options.targetAttempt === undefined) return reuse(completed);
    const { fixtureDigest, report: investigation } = store.completedInvestigation(runId);
    const local = snapshot ? prepareLocalRepair(snapshot, investigation) : undefined;
    const bundled = snapshot ? undefined : await prepareRepair(options.fixtureDir, investigation, fixtureDigest);
    const input = local?.input ?? bundled!.input;
    const workflowVersion = local ? `${repairVersion}-${localPolicy}` : repairVersion;
    const providerId = options.provider?.id ?? repairProvider;
    options.signal?.throwIfAborted();
    const claimed = store.claimRepair({ investigationRunId: runId, provider: providerId, requestedModel: repairModel, workflowVersion }, options.targetAttempt);
    if ("report" in claimed) return reuse(claimed.report);
    const { lease } = claimed;
    const repairId = lease.runId;
    const controller = new AbortController();
    const runSignal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const heartbeat = setInterval(() => {
      try { store.renewRepair(lease); }
      catch (error) { controller.abort(error); }
    }, 5_000);
    heartbeat.unref();
    try {
      options.onIdentity?.(repairId);
      const attempts = store.repairAttempts(repairId);
      const latest = attempts.at(-1);
      const unfinished = latest && (latest.status === "succeeded" || store.repairProjection(repairId, latest.attempt));
      const target = options.targetAttempt ?? (unfinished ? latest.attempt : (latest?.attempt ?? 0) + 1);
      const recorded = attempts.find((attempt) => attempt.attempt === target);
      const previous = attempts.find((attempt) => attempt.attempt === target - 1);
      if (!recorded && target > repairLimits.attempts) throw new Error("Repair attempt budget exhausted for this investigation.");
      const clock = options.backoff?.clock ?? systemRetryClock;
      if (recorded && recorded.status !== "running" && recorded.status !== "succeeded") {
        if (recorded.status === "duplicate") throw new RepairError("duplicate");
        // The parent classifies the original, durable failure rather than requesting again on replay.
        throw new Error("The requested repair attempt already ended without a publishable candidate.");
      }
      const version = recorded?.candidateId ? store.candidate(recorded.candidateId) : undefined;
      if (version?.report) {
        store.failRepair(lease);
        return version.report;
      }
      const feedback = options.feedback ?? (previous && generationFeedback(previous.attempt, previous.status, previous.syntaxLocation, local?.input.target.file));
      const promptInput = feedback ? { ...input, correctiveFeedback: feedback } : input;
      const prompt = repairInputPrefix + JSON.stringify(promptInput);
      const sonar = investigation.sonar;
      const advisory = local ? sonarRepairContext(sonar, input.target.file) : [];
      const interruptedCheckpoint = previous?.status === "interrupted" ? store.latestRepairCheckpoint(repairId, previous.attempt) : undefined;
      const inputOnly = interruptedCheckpoint?.checkpoint.completedNodeIds.length === 1 && interruptedCheckpoint.checkpoint.state.input === prompt;
      const saved = store.latestRepairCheckpoint(repairId, target) ?? (recorded?.status === "succeeded" && !recorded.candidateId
        ? store.latestRepairCheckpoint(repairId, 0) : inputOnly ? interruptedCheckpoint : undefined);
      if (!saved?.checkpoint.completedNodeIds.includes(outputNode)) {
        let generationError: Error | undefined;
        let invoked = false;
        const model: ModelProvider = {
          id: providerId,
          supports: ["text"],
          async generate(request) {
            try {
              if (invoked) throw new RepairError("request");
              invoked = true;
              runSignal.throwIfAborted();
              const receipt = store.repairGeneration(repairId, target);
              if (receipt) return modelContent(receipt.output);
              let output = store.repairProjection(repairId, target);
              let receiptData: RepairModelReceipt = recorded ?? { actualModel: null, usage: null };
              let containsCredential = (text: string) => /\bsk-or-v1-[a-f0-9]{64}\b/i.test(text);
              if (!output) {
                if (local && !options.provider && !options.allowExternalSourceUpload) throw new RepairError("source_consent");
                const messages = JSON.stringify(request.messages);
                if (Buffer.byteLength(messages) > repairLimits.inputBytes) throw new RepairError("input");
                const live = options.provider ? undefined : createRepairProvider(options.loadEnvironment?.() ?? process.env, options.transport, clock.now);
                const genericSecret = containsCredential;
                containsCredential = (text) => genericSecret(text) || (live?.containsCredential(text) ?? false);
                if (containsCredential(messages) || containsCredential(prompt)) throw new RepairError("secret");
                // Measure the actual wire messages, and never let optional context displace required Go evidence.
                const userIndex = request.messages.findLastIndex((message) => message.role === "user" && message.content === prompt);
                let outgoing = request.messages;
                let included = 0;
                if (userIndex >= 0 && sonar) for (let n = advisory.length; n > 0; n--) {
                  const content = repairInputPrefix + JSON.stringify({ ...promptInput, sonarAdvisory: {
                    note: "Static analysis context only. Not proof of this race, a repair requirement, or confirmation of any SonarQube fix.",
                    revisionStatus: sonar.revision.status, findings: advisory.slice(0, n),
                  } });
                  const enriched = request.messages.map((message, index) => index === userIndex ? { ...message, content } : message);
                  const serialized = JSON.stringify(enriched);
                  if (Buffer.byteLength(serialized) <= repairLimits.inputBytes && !containsCredential(serialized)) {
                    outgoing = enriched;
                    included = n;
                    break;
                  }
                }
                const provider = options.provider ?? live!.provider;
                const now = clock.now();
                store.takeRepairAttempt(lease, repairLimits.attempts, target, live && !options.transport ? "live" : "offline", options.automatic ?? false, now,
                  options.sessionBudget);
                const timeout = Math.min(repairLimits.timeoutMs, previous?.window ? previous.window.deadline - now : repairLimits.timeoutMs);
                const timeoutController = new AbortController();
                const timer = setTimeout(() => timeoutController.abort(new DOMException("Repair deadline exceeded.", "TimeoutError")), timeout);
                timer.unref();
                const deadline = timeoutController.signal;
                const signal = AbortSignal.any([runSignal, deadline, ...(request.signal ? [request.signal] : [])]);
                try {
                  const response = await provider.generate({ ...request, messages: outgoing, maxOutputTokens: repairLimits.outputTokens, signal });
                  signal.throwIfAborted();
                  receiptData = modelReceipt(response, containsCredential);
                  rejectReportedCost(response);
                  output = parseRepairOutput(response, containsCredential);
                  if (included) output.sonarContextFindings = included;
                } catch (error) {
                  runSignal.throwIfAborted();
                  const failure = modelFailure(error, deadline);
                  const window = options.backoff && target < repairLimits.attempts && isTransient(failure.code)
                    ? retryWindow(target, options.backoff.initialMs, clock, failure.retryAfterMs) : undefined;
                  store.finishRepairAttempt(lease, target, receiptData, failure.code, { now: clock.now(), ...(window ? { window } : {}) });
                  throw failure;
                } finally { clearTimeout(timer); }
                store.saveRepairProjection(lease, target, receiptData, output);
                await options.onGeneration?.();
              }
              const proposed = output.candidateSource;
              let source: string;
              try {
                source = await validateCandidate(input.target.source, proposed, runSignal, local?.packageName, input.target.file);
                if (containsCredential(source)) throw new RepairError("secret");
              } catch (error) {
                runSignal.throwIfAborted();
                if (!(error instanceof RepairError) || error.code === "parser") throw error;
                const candidate = error.code === "syntax" || error.code === "unchanged"
                  ? { source: proposed, fingerprint: sha256(proposed), validation: error.code } : undefined;
                store.finishRepairAttempt(lease, target, receiptData, error.code, {
                  now: clock.now(), ...(candidate ? { candidate } : {}), ...(error.syntaxLocation ? { syntaxLocation: error.syntaxLocation } : {}),
                });
                throw error;
              }
              output.candidateSource = source;
              const status = store.finishRepairAttempt(lease, target, receiptData, output, {
                now: clock.now(), candidate: { source, fingerprint: sha256(source), validation: "valid" },
              });
              if (status === "duplicate") throw new RepairError("duplicate");
              // Only the validated projection may reach Omega's responses and durable checkpoints.
              return modelContent(output);
            } catch (error) {
              generationError = error instanceof Error ? error : new RepairError("unavailable");
              throw generationError;
            }
          },
        };
        const previousAttemptUnchanged = feedback?.failure === "unchanged";
        const agent = repairAgent(model.id, previousAttemptUnchanged, local?.input.target.file);
        const graph = defineWorkflow({
          id: workflowVersion,
          name: "Repair an investigated Go data race",
          steps: [inputStep(), agentStep("generate", agent, { retry: { maxAttempts: 1 } }), outputStep(outputNode)],
        }).workflow;
        const runtime = new OmegaRuntime({
          tools: new ToolRegistry({ validateInput: true }),
          providers: new ProviderRegistry().register(model),
          modelRetry: false,
          maxTurns: 1,
          onTurnLimit: "error",
        });
        const runner = new AgentWorkflowRunner({
          runtime,
          agents: [agent.spec],
          journal: false,
          onEvent(event) {
            if (event.kind === "workflow.checkpointed" && event.checkpoint?.phase === "after_superstep") {
              runSignal.throwIfAborted();
              store.saveRepairCheckpoint(lease, { omegaRunId: event.workflowRunId, checkpoint: event.checkpoint }, target);
            }
          },
        });
        const request = { input: prompt, signal: runSignal };
        const result = saved
          ? await runner.resume(graph, request, { checkpoint: saved.checkpoint, runId: saved.omegaRunId })
          : await runner.run(graph, request);
        if (result.status !== "succeeded") throw generationError ?? new Error("Repair workflow did not complete.");
      }
      const generation = store.repairGeneration(repairId, target);
      const checkpoint = store.latestRepairCheckpoint(repairId, target) ?? saved;
      if (!generation || !checkpoint?.checkpoint.completedNodeIds.includes(outputNode)) {
        throw new Error("Repair did not produce a durable generation and workflow output.");
      }
      runSignal.throwIfAborted();
      const { output, ...receipt } = generation;
      const patch = unifiedPatch(input.target.source, output.candidateSource, input.target.file);
      const fingerprint = sha256(output.candidateSource);
      const candidateId = store.adoptRepairGeneration(lease, target, fingerprint, output.candidateSource);
      const candidateDirectory = await publishCandidate({
        runsDir: options.runsDir, investigationRunId: runId, repairId: candidateId, source: output.candidateSource,
        ...(snapshot ? { snapshot, targetFile: input.target.file } : { fixture: bundled!.fixture }),
        renew: () => { runSignal.throwIfAborted(); store.renewRepair(lease); },
      });
      const report: RepairReport = {
        ...output, ...receipt, investigationRunId: runId, repairId, candidateId, attempt: target, originalFixtureDigest: fixtureDigest,
        originalSourceFingerprint: sha256(input.target.source), candidateSourceFingerprint: fingerprint,
        unifiedPatch: patch, candidateDirectory, requestedModel: repairModel, provider: providerId, verificationStatus: "PENDING",
        ...(local ? { targetFile: input.target.file } : {}),
      };
      runSignal.throwIfAborted();
      store.completeRepair(lease, report);
      return report;
    } catch (error) {
      store.failRepair(lease);
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  } finally {
    store.close();
  }
}
