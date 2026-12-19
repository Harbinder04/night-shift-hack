import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  agentStep, defineWorkflow, inputStep, outputStep,
  type ModelProvider, type ModelResponse,
} from "@future-agi/omega-core";
import { modelReceipt, parseRepairOutput, repairAgent, repairInputPrefix } from "../agents/repair.js";
import { CheckpointStore } from "../persistence/checkpoints.js";
import { prepareRepair, publishCandidate, sha256, unifiedPatch, validRunId, validateCandidate } from "../repair/candidate.js";
import { createRepairProvider, RepairError, repairLimits, repairModel, repairProvider } from "../repair/config.js";
import type { RepairModelReceipt, RepairReport } from "../types.js";

const workflowVersion = "night-shift-go-repair-v1";
const outputNode = "repair-result";

type Options = {
  investigationRunId: string;
  fixtureDir: string;
  database: string;
  runsDir: string;
  loadEnvironment?: () => NodeJS.ProcessEnv;
  provider?: ModelProvider;
  transport?: typeof fetch;
};

function modelFailure(error: unknown, deadline: AbortSignal): RepairError {
  if (error instanceof RepairError) return error;
  if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")) return new RepairError("timeout");
  if (error && typeof error === "object" && "status" in error && error.status === 429) return new RepairError("rate_limit");
  return new RepairError("unavailable");
}

function rejectReportedCost(response: ModelResponse) {
  if ((response.usage?.providerReportedCost ?? 0) > 0 || (response.usage?.costUsd ?? 0) > 0) throw new RepairError("price");
}

export async function runRepair(options: Options): Promise<RepairReport> {
  const runId = options.investigationRunId;
  if (!validRunId(runId)) throw new Error("Invalid investigation run ID.");
  const store = new CheckpointStore(options.database);
  try {
    const completed = store.completedRepair(runId);
    if (completed) return completed;
    const { fixtureDigest, report: investigation } = store.completedInvestigation(runId);
    const { fixture, input } = await prepareRepair(options.fixtureDir, investigation, fixtureDigest);
    const prompt = repairInputPrefix + JSON.stringify(input);
    const providerId = options.provider?.id ?? repairProvider;
    const claimed = store.claimRepair({ investigationRunId: runId, provider: providerId, requestedModel: repairModel, workflowVersion });
    if ("report" in claimed) return claimed.report;
    const { lease } = claimed;
    const repairId = lease.runId;
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      try { store.renewRepair(lease); }
      catch (error) { controller.abort(error); }
    }, 5_000);
    heartbeat.unref();
    try {
      const saved = store.latestRepairCheckpoint(repairId);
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
              controller.signal.throwIfAborted();
              const receipt = store.repairGeneration(repairId);
              if (receipt) return { content: JSON.stringify(receipt.output) };
              const messages = JSON.stringify(request.messages);
              if (Buffer.byteLength(messages) > repairLimits.inputBytes) throw new RepairError("input");
              const live = options.provider ? undefined : createRepairProvider(options.loadEnvironment?.() ?? process.env, options.transport);
              const containsCredential = live?.containsCredential ?? (() => false);
              if (containsCredential(messages) || containsCredential(prompt)) throw new RepairError("secret");
              const provider = options.provider ?? live!.provider;
              const attempt = store.takeRepairAttempt(lease, repairLimits.attempts);
              const deadline = AbortSignal.timeout(repairLimits.timeoutMs);
              const signal = AbortSignal.any([controller.signal, deadline, ...(request.signal ? [request.signal] : [])]);
              let receiptData: RepairModelReceipt = { actualModel: null, usage: null };
              try {
                const response = await provider.generate({ ...request, maxOutputTokens: repairLimits.outputTokens, signal });
                signal.throwIfAborted();
                receiptData = modelReceipt(response, containsCredential);
                rejectReportedCost(response);
                const output = parseRepairOutput(response, containsCredential);
                output.candidateSource = await validateCandidate(input.target.source, output.candidateSource, signal);
                if (containsCredential(output.candidateSource)) throw new RepairError("secret");
                store.finishRepairAttempt(lease, attempt, receiptData, output);
                // Only the validated projection may reach Omega's responses and durable checkpoints.
                return { content: JSON.stringify(output) };
              } catch (error) {
                controller.signal.throwIfAborted();
                const failure = modelFailure(error, deadline);
                store.finishRepairAttempt(lease, attempt, receiptData, failure.code);
                throw failure;
              }
            } catch (error) {
              generationError = error instanceof Error ? error : new RepairError("unavailable");
              throw generationError;
            }
          },
        };
        const agent = repairAgent(model.id);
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
              store.saveRepairCheckpoint(lease, { omegaRunId: event.workflowRunId, checkpoint: event.checkpoint });
            }
          },
        });
        const request = { input: prompt, signal: controller.signal };
        const result = saved
          ? await runner.resume(graph, request, { checkpoint: saved.checkpoint, runId: saved.omegaRunId })
          : await runner.run(graph, request);
        if (result.status !== "succeeded") throw generationError ?? new Error("Repair workflow did not complete.");
      }
      const generation = store.repairGeneration(repairId);
      if (!generation || !store.latestRepairCheckpoint(repairId)?.checkpoint.completedNodeIds.includes(outputNode)) {
        throw new Error("Repair did not produce a durable generation and workflow output.");
      }
      controller.signal.throwIfAborted();
      const { output, ...receipt } = generation;
      const patch = unifiedPatch(input.target.source, output.candidateSource);
      const candidateDirectory = await publishCandidate({
        runsDir: options.runsDir, investigationRunId: runId, repairId, fixture, source: output.candidateSource,
        renew: () => store.renewRepair(lease),
      });
      const report: RepairReport = {
        ...output, ...receipt, investigationRunId: runId, repairId, originalFixtureDigest: fixtureDigest,
        originalSourceFingerprint: sha256(input.target.source), candidateSourceFingerprint: sha256(output.candidateSource),
        unifiedPatch: patch, candidateDirectory, requestedModel: repairModel, provider: providerId, verificationStatus: "PENDING",
      };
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
