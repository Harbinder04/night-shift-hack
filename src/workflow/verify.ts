import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  defineWorkflow, inputStep, outputStep, toolStep, type JsonObject,
} from "@future-agi/omega-core";
import { tool } from "@future-agi/omega-sdk";
import { digest } from "../config.js";
import { CheckpointStore } from "../persistence/checkpoints.js";
import { createRunLog } from "../persistence/run-log.js";
import { validRunId } from "../repair/candidate.js";
import type { ChildRunControl, VerificationReport, VerificationStage, VerificationStageResult } from "../types.js";
import { checkOrder, runCheck, type VerificationExecutor } from "../verify/checks.js";
import { verificationLimits, type VerifyConfig } from "../verify/config.js";
import { containerExecutor } from "../verify/runtime.js";
import { makeVerificationWorkspace, type VerificationWorkspace } from "../verify/harness.js";
import { inspectInputs } from "../verify/integrity.js";
import { publishVerificationReport, verificationArtifactDir, writeVerificationReport } from "../verify/report.js";

export const verificationVersion = "night-shift-go-verification-v2";
const outputNode = "verification-result";
const stageOrder = ["integrity", "isolation", ...checkOrder] as const;
const toolName = (stage: VerificationStage) => `verify_go_${stage}`;
const graph = defineWorkflow({
  id: verificationVersion,
  name: "Verify a persisted Go repair",
  steps: [inputStep(), ...stageOrder.map((stage) => toolStep(stage, toolName(stage), { arguments: {} })), outputStep(outputNode)],
}).workflow;

type Options = ChildRunControl & {
  repairId: string; candidateId?: string; database: string; fixtureDir: string; runsDir: string; config: VerifyConfig; expectedId?: string; allowLocal?: boolean;
};

export const verificationConfiguration = (config: VerifyConfig, executor: VerificationExecutor) => ({
  execution: executor.id, runtime: config.runtime, image: config.image, timeoutMs: config.timeoutMs,
  raceTimeoutMs: config.raceTimeoutMs, limits: verificationLimits,
});

export async function runVerification(options: Options, executor: VerificationExecutor = containerExecutor(options.config)): Promise<VerificationReport> {
  const { repairId, candidateId = repairId, database, runsDir, config } = options;
  if (!validRunId(repairId) || !validRunId(candidateId)) throw new Error("Invalid repair ID.");
  const store = new CheckpointStore(database);
  try {
    options.signal?.throwIfAborted();
    // Re-read and seal the exact bytes on both fresh invocation and resume, before consulting a cached verdict.
    const input = inspectInputs(store, options);
    const configJson = JSON.stringify(verificationConfiguration(config, executor));
    const claim = store.claimVerification({
      repairId, key: digest([candidateId, input.candidateSourceFingerprint, configJson, verificationVersion]),
      ...(store.candidate(candidateId) ? { candidateId } : {}),
      inputSeal: input.inputSeal, candidateFingerprint: input.candidateSourceFingerprint, configJson, workflowVersion: verificationVersion,
      ...(options.expectedId ? { expectedId: options.expectedId } : {}),
    });
    if ("report" in claim) {
      options.onIdentity?.(claim.report.verificationId);
      publishVerificationReport(runsDir, claim.report);
      return claim.report;
    }
    const { lease } = claim;
    const verificationId = lease.runId;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const renew = () => store.renewVerification(lease);
    let report: VerificationReport | undefined;
    let workspace: VerificationWorkspace | undefined;
    let artifactDir: ReturnType<typeof verificationArtifactDir> | undefined;
    const heartbeat = setInterval(() => {
      if (!report) {
        try { renew(); }
        catch (error) { controller.abort(error); }
      }
    }, 5_000);
    heartbeat.unref();
    try {
      options.onIdentity?.(verificationId);
      // A damaged artifact root must not hide an integrity rejection or permit candidate execution.
      let artifactUnavailable = false;
      try { artifactDir = verificationArtifactDir(runsDir, verificationId); }
      catch { artifactUnavailable = true; }
      const log = artifactDir ? createRunLog(artifactDir.path, verificationId) : () => {};
      const saved = store.latestVerification(verificationId);
      const stages = store.verificationStages(verificationId);
      log(saved ? "run.resumed" : "run.started", { repairId, investigationRunId: input.investigationRunId, next: saved?.checkpoint.nextNodeIds });
      let pending: VerificationStageResult | undefined;
      const tools = new ToolRegistry({ validateInput: true });
      for (const stage of stageOrder) tools.register(tool<JsonObject, JsonObject>({
        name: toolName(stage),
        description: `Run the ${stage} verification stage for the persisted Go candidate.`,
        execute: async () => {
          signal.throwIfAborted();
          renew();
          if (stages.some(({ outcome }) => outcome !== "PASSED")) return { stage, skipped: true };
          log("verification.stage.started", { stage });
          if (stage === "integrity") pending = input.stage;
          else {
            const start = new Date().toISOString();
            try {
              if (artifactUnavailable || !input.files) throw new Error("No safe verification workspace.");
              workspace ??= await makeVerificationWorkspace(input.files, Boolean(input.local));
              pending = await runCheck(stage, config, executor, { workspace, repairId, signal, renew }, input.local);
            } catch {
              signal.throwIfAborted();
              pending = { stage, command: null, startedAt: start, endedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(start),
                exitCode: null, stdout: "", stderr: "", outcome: "INCONCLUSIVE", failure: "Could not set up or run the restricted verification stage." };
            }
          }
          return { stage, outcome: pending.outcome };
        },
      }));
      const runner = new AgentWorkflowRunner({
        runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry(), modelRetry: false }),
        agents: [], journal: false, durability: "sync",
        onCheckpoint(checkpoint, event) {
          if (checkpoint.phase !== "after_superstep") return;
          signal.throwIfAborted();
          const completedStage = pending;
          const terminal = checkpoint.completedNodeIds.includes(outputNode) ? assemble() : undefined;
          store.saveVerification(lease, { omegaRunId: event.workflowRunId, checkpoint }, completedStage, terminal);
          if (completedStage) {
            stages.push(completedStage);
            pending = undefined;
            log("verification.stage.checkpointed", { stage: completedStage.stage, outcome: completedStage.outcome });
          }
          if (terminal) report = terminal;
        },
      });
      function assemble(): VerificationReport {
        const failure = stages.find(({ outcome }) => outcome !== "PASSED");
        if (!failure && !stageOrder.every((stage, i) => stages[i]?.stage === stage)) throw new Error("Missing required verification stages.");
        return {
          investigationRunId: input.investigationRunId, repairId, verificationId,
          originalDiagnosticOutcome: input.originalDiagnosticOutcome, candidateSourceFingerprint: input.candidateSourceFingerprint,
          ...(store.candidate(candidateId) ? { candidateId } : {}),
          stages, checksNotRun: checkOrder.filter((stage) => !stages.some((result) => result.stage === stage)),
          raceTestRepetitions: verificationLimits.raceRepetitions,
          outcome: failure?.outcome === "REJECTED" ? "REJECTED" : failure ? "INCONCLUSIVE" : "VERIFIED",
          durationMs: stages.reduce((sum, stage) => sum + stage.durationMs, 0), failure: failure?.failure ?? null,
          execution: executor.id,
        };
      }
      const request = { input: { repairId, verificationId }, signal };
      const result = saved
        ? await runner.resume(graph, request, { checkpoint: saved.checkpoint, runId: saved.omegaRunId })
        : await runner.run(graph, request);
      if (result.status !== "succeeded" || !report) throw new Error(`Verification interrupted before committing its report: ${verificationId}.`);
      if (artifactDir) writeVerificationReport(artifactDir, report);
      log("run.finished", { outcome: report.outcome, failedStage: report.stages.find((stage) => stage.outcome !== "PASSED")?.stage });
      return report;
    } catch (error) {
      if (!report) store.interruptVerification(lease);
      throw error;
    } finally {
      clearInterval(heartbeat);
      artifactDir?.close();
      await workspace?.close();
    }
  } finally { store.close(); }
}
