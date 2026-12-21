import { join } from "node:path";
import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  agentStep, defineWorkflow, inputStep, outputStep, toolStep,
  type JsonObject, type ModelProvider,
} from "@future-agi/omega-core";
import { tool } from "@future-agi/omega-sdk";
import { createInvestigatorProvider, evidencePrefix, investigator } from "../agents/investigator.js";
import { modelReceipt } from "../agents/repair.js";
import { digest, type InvestigationConfig } from "../config.js";
import { CheckpointStore } from "../persistence/checkpoints.js";
import { createRunLog } from "../persistence/run-log.js";
import type { SonarRun } from "../sonar/client.js";
import { sonarVersion } from "../sonar/evidence.js";
import { diagnoseRace, type Fixture } from "../tools/go-race.js";
import { diagnoseLocal, localIssue } from "../tools/local-diagnostic.js";
import { localPolicy, type LocalSnapshot } from "../tools/local-snapshot.js";
import type { VerificationExecutor } from "../verify/checks.js";
import type { ChildRunControl, InvestigationReport, InvestigatorEvidence, RaceEvidence, RepairUsage } from "../types.js";

export const investigationVersion = "night-shift-go-race-v2";
const diagnosticToolName = "go_race_diagnostic";
const sonarToolName = "sonar_reliability_evidence";

type Options = ChildRunControl & {
  config: InvestigationConfig;
  database: string;
  runsDir: string;
  cacheDir: string;
  runKey?: string;
  provider?: ModelProvider;
  diagnostic?: typeof diagnoseRace;
} & ({ fixture: Fixture; local?: never } | { fixture?: never; local: {
  snapshot: LocalSnapshot; executor: VerificationExecutor; configuration: unknown; sonar?: SonarRun;
} });

function assembleReport(runId: string, output: unknown): InvestigationReport {
  if (!output || typeof output !== "object" || !("evidence" in output) || !("summary" in output)) {
    throw new Error("Missing investigation report in Omega output.");
  }
  const { evidence, summary } = output as { evidence: InvestigatorEvidence; summary: unknown };
  const text = typeof summary === "string" ? summary : Array.isArray(summary)
    ? summary.flatMap((part: unknown) => (
        part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string"
          ? [part.text] : []
      )).join("")
    : "";
  if (!evidence?.artifact || !text.trim()) throw new Error("The investigation did not produce evidence and a summary.");
  const { sonar, ...goEvidence } = evidence;
  return { runId, evidence: goEvidence, summary: text.trim(), ...(sonar ? { sonar } : {}) };
}

export async function runInvestigation(options: Options): Promise<InvestigationReport> {
  const { config, fixture, local } = options;
  const provider = options.provider ?? createInvestigatorProvider(config.model);
  const sonar = local?.sonar;
  const workflowVersion = local ? `${investigationVersion}-${localPolicy}${sonar ? `-${sonarVersion}` : ""}` : investigationVersion;
  const configFingerprint = digest(local ? [config, provider.id, local.configuration,
    ...(sonar ? [sonar.integration.scope, sonar.checkoutRevision] : [])] : [config, provider.id]);
  const issue = local ? localIssue(local.snapshot) : fixture.issue;
  const fixtureDigest = issue.sourceDigest;
  const key = digest([workflowVersion, fixtureDigest, configFingerprint, options.runKey ?? "default"]);
  const store = new CheckpointStore(options.database);
  try {
    options.signal?.throwIfAborted();
    const claimed = store.claim({ key, workflowVersion, fixtureDigest, configFingerprint, ...(local ? { snapshot: local.snapshot } : {}) });
    if ("report" in claimed) {
      options.onIdentity?.(claimed.report.runId);
      return claimed.report;
    }
    const { lease } = claimed;
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let committed: InvestigationReport | undefined;
    const heartbeat = setInterval(() => {
      if (!committed) {
        try { store.renew(lease); }
        catch (error) { controller.abort(error); }
      }
    }, 5000);
    heartbeat.unref();
    try {
      options.onIdentity?.(lease.runId);
      const runDir = join(options.runsDir, lease.runId);
      const log = createRunLog(runDir, lease.runId);
      const saved = store.latest(lease.runId);
      log(saved ? "run.resumed" : "run.started", { next: saved?.checkpoint.nextNodeIds });
      const diagnose = tool<JsonObject, RaceEvidence>({
        name: diagnosticToolName,
        description: "Reproduce a Go data race in the pinned Go package.",
        execute: async () => {
          for (;;) {
            signal.throwIfAborted();
            const attempt = store.takeAttempt(lease, "diagnose", config.maxStageAttempts);
            log("diagnostic.started", { stage: "diagnose", attempt });
            const evidence = local ? await diagnoseLocal(local.snapshot, { runDir, runId: lease.runId, executor: local.executor,
              timeoutMs: config.goTimeoutMs, signal, renew: () => store.renew(lease),
            }) : await (options.diagnostic ?? diagnoseRace)(fixture, { runDir, cacheDir: options.cacheDir, timeoutMs: config.goTimeoutMs, signal });
            signal.throwIfAborted();
            log("diagnostic.finished", { stage: "diagnose", attempt, outcome: evidence.outcome, failure: evidence.failure, artifact: evidence.artifact });
            if (evidence.failure !== "timeout" || attempt >= config.maxStageAttempts) return evidence;
            log("diagnostic.retrying", { stage: "diagnose", attempt, reason: "timeout" });
          }
        },
      });
      const tools = new ToolRegistry({ validateInput: true }).register(diagnose);
      if (sonar) tools.register(tool<JsonObject, InvestigatorEvidence>({
        name: sonarToolName,
        description: "Attach read-only SonarQube Cloud findings to the independent Go diagnostic.",
        inputSchema: { type: "object", properties: { evidence: { type: "object" } }, required: ["evidence"], additionalProperties: false },
        async execute(args) {
          const evidence = args.evidence as RaceEvidence;
          const observation = await sonar.integration.observe(evidence, sonar.checkoutRevision, signal);
          signal.throwIfAborted();
          log("sonar.observed", { availability: observation.availability, reason: observation.reason });
          return { ...evidence, sonar: observation };
        },
      }));
      const evidenceNode = sonar ? "sonar" : "diagnose";
      const evidenceOutput = `{{nodes.${evidenceNode}.content}}`;
      const analyst = investigator(provider.id, !!sonar);
      const graph = defineWorkflow({
        id: workflowVersion,
        name: "Investigate a Go data race",
        steps: [
          inputStep(),
          toolStep("diagnose", diagnosticToolName, { arguments: {} }),
          ...(sonar ? [toolStep("sonar", sonarToolName, { arguments: { evidence: "{{nodes.diagnose.content}}" }, retry: { maxAttempts: 1 } })] : []),
          agentStep("investigate", analyst, { input: `${evidencePrefix}${evidenceOutput}` }),
          outputStep("report", { input: { evidence: evidenceOutput, summary: "{{nodes.investigate.content}}" } }),
        ],
      }).workflow;
      const runtime = new OmegaRuntime({
        tools,
        providers: new ProviderRegistry().register(provider),
      });
      let usage: RepairUsage | null = null;
      const runner = new AgentWorkflowRunner({
        runtime,
        agents: [analyst.spec],
        stepHooks: {
          agentRunOptions: () => ({ onModelResponse(response) { usage = modelReceipt(response, () => false).usage; } }),
          afterNode({ node }, { output }) {
            if (node.id === "investigate" && usage && output && typeof output === "object" && !Array.isArray(output)) {
              return { output: { ...output, usage } };
            }
          },
        },
        journal: false, // SQLite owns stage durability; the fixed diagnostic is replayable if interrupted.
        onEvent(event) {
          if (event.kind === "workflow.step.started" && event.nodeId === "investigate") {
            const attempt = store.takeAttempt(lease, "investigate", config.maxStageAttempts);
            log("investigator.started", { stage: "investigate", attempt });
          }
          const checkpoint = event.kind === "workflow.checkpointed" ? event.checkpoint : undefined;
          if (checkpoint?.phase !== "after_superstep") return;
          signal.throwIfAborted();
          const outputs = checkpoint.state.nodes;
          const report = checkpoint.completedNodeIds.includes("report") && outputs && typeof outputs === "object" && !Array.isArray(outputs)
            ? assembleReport(lease.runId, outputs.report) : undefined;
          store.save(lease, { omegaRunId: event.workflowRunId, checkpoint }, report);
          committed = report;
          log("workflow.checkpointed", { completed: checkpoint.completedNodeIds, next: checkpoint.nextNodeIds });
        },
      });
      const input = { input: issue, signal };
      const result = saved
        ? await runner.resume(graph, input, { checkpoint: saved.checkpoint, runId: saved.omegaRunId })
        : await runner.run(graph, input);
      if (result.status !== "succeeded" || !committed) {
        const failed = result.steps.findLast((step) => step.status === "failed");
        log("run.failed", { stage: failed?.nodeId, status: result.status });
        throw new Error(`Investigation ${result.status}${failed ? ` at ${failed.nodeId}: ${failed.error ?? "unknown error"}` : ""}. Run: ${lease.runId}`);
      }
      log("run.finished", { outcome: committed.evidence.outcome });
      return committed;
    } catch (error) {
      store.fail(lease);
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  } finally {
    store.close();
  }
}
