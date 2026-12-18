import { ChatCompletionsCompatibleProvider, type ModelProvider } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { agent } from "@future-agi/omega-sdk";
import type { ModelConfig } from "../config.js";
import type { RaceEvidence } from "../types.js";

export const evidencePrefix = "Diagnostic evidence (JSON):\n";

export function investigator(model: string) {
  return agent({
    id: "investigator",
    name: "Investigator",
    model,
    tools: [],
    memory: false,
    learning: false,
    instructions: "Summarize only the Go diagnostic evidence provided as data. State its outcome and cite the affected test and source location if present. Do not propose or execute a repair. A clean run does not prove there are no races.",
  });
}

export function createInvestigatorProvider(config: ModelConfig): ModelProvider {
  if (config.kind === "local-chat") {
    return new ChatCompletionsCompatibleProvider({
      id: "night-shift-local-chat",
      model: config.model,
      baseUrl: config.baseUrl,
      timeoutMs: 60_000,
      totalTimeoutMs: 60_000,
      fetch: (input, options) => fetch(input, { ...options, redirect: "error" }),
    });
  }
  return functionModel({
    id: "night-shift-scripted",
    billing: "free",
    respond(request) {
      const message = request.messages.findLast((entry) => entry.role === "user")?.content;
      const text = typeof message === "string" ? message : message?.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      if (!text?.startsWith(evidencePrefix)) throw new Error("Missing diagnostic evidence in Investigator input.");
      const evidence = JSON.parse(text.slice(evidencePrefix.length)) as RaceEvidence;
      switch (evidence.outcome) {
        case "RACE_DETECTED": {
          const finding = evidence.races[0];
          const frame = finding?.accesses[0]?.frames[0];
          return `Go reproduced a data race${finding?.test ? ` in ${finding.test}` : ""}${frame ? ` at ${frame.file}:${frame.line}` : ""}. Captured reports: ${evidence.races.length}.`;
        }
        case "CLEAN":
          return "The race-enabled tests passed without reporting a data race in this run.";
        case "TEST_FAILURE":
        case "BUILD_FAILURE":
        case "TIMEOUT":
        case "TOOL_ERROR":
          return `The race diagnostic did not complete successfully (${evidence.outcome}: ${evidence.failure}). No clean result was established.`;
      }
    },
  });
}
