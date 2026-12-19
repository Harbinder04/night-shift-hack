import { createProviderFromModel } from "@future-agi/omega-core";

export const repairProvider = "openrouter";
export const repairModel = "openrouter:openrouter/free";
const wireModel = "openrouter/free";
const endpoint = "https://openrouter.ai/api/v1/chat/completions";
const disabledPlugins = ["response-healing", "context-compression", "file-parser"] as const;
const reasoningTokens = 1_024;
export const repairLimits = {
  attempts: 2,
  timeoutMs: 180_000,
  inputBytes: 16 * 1024,
  requestBytes: 32 * 1024,
  responseBytes: 128 * 1024,
  // OpenRouter's generation cap is shared by reasoning and visible output.
  outputTokens: reasoningTokens + 4_096,
  sourceBytes: 8 * 1024,
  maxFindings: 1_024,
} as const;

const failures = {
  route: "Repair only permits NIGHT_SHIFT_REPAIR_PROVIDER=openrouter and NIGHT_SHIFT_REPAIR_MODEL=openrouter:openrouter/free.",
  key: "OPENROUTER_API_KEY is required for repair generation.",
  request: "Blocked an unexpected repair model request.",
  input: "Repair input exceeds the milestone size limit.",
  malformed: "Model returned an invalid repair response.",
  OUTPUT_TRUNCATED: "OUTPUT_TRUNCATED: Model reached its output token limit. No candidate was saved and no automatic retry was made.",
  unchanged: "The candidate source is unchanged (ignoring Go formatting).",
  syntax: "Candidate source is not a valid counter.go replacement.",
  parser: "Unable to check candidate syntax with gofmt.",
  secret: "Repair content contained a credential and was rejected.",
  rate_limit: "OpenRouter rate limited the repair. No automatic retry was made.",
  unavailable: "The OpenRouter free route is unavailable or refused the request. No fallback was used.",
  timeout: "The repair model request timed out. No automatic retry was made.",
  price: "OpenRouter reported a positive cost for the free route. The candidate was rejected.",
} as const;

export class RepairError extends Error {
  constructor(readonly code: keyof typeof failures) {
    super(failures[code]);
  }
}

function boundedResponse(response: Response): Response {
  if (!response.body) return response;
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > repairLimits.responseBytes) throw new RepairError("malformed");
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createRepairProvider(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch) {
  if ((env.NIGHT_SHIFT_REPAIR_PROVIDER ?? repairProvider) !== repairProvider ||
      (env.NIGHT_SHIFT_REPAIR_MODEL ?? repairModel) !== repairModel) throw new RepairError("route");
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) throw new RepairError("key");
  const containsCredential = (text: string) => text.includes(apiKey);
  let sent = false;
  const provider = createProviderFromModel(repairModel, {
    apiKey,
    env: {},
    oneKey: false,
    retry: false,
    nativeStructuredOutput: false,
    providerDefaults: false,
    timeoutMs: repairLimits.timeoutMs,
    totalTimeoutMs: repairLimits.timeoutMs,
    openRouter: {
      appAttribution: false,
      // Ask for a token budget only; OpenRouter can map it to effort for effort-only models.
      reasoning: { maxTokens: reasoningTokens },
      provider: { allowFallbacks: false, requireParameters: true, maxPrice: { prompt: 0, completion: 0, request: 0, image: 0 } },
      plugins: disabledPlugins.map((id) => ({ id, enabled: false })),
    },
    async fetch(url, init) {
      if (sent || String(url) !== endpoint || init?.method !== "POST" || typeof init.body !== "string") throw new RepairError("request");
      if (Buffer.byteLength(init.body) > repairLimits.requestBytes) throw new RepairError("input");
      if (containsCredential(init.body)) throw new RepairError("secret");
      const body = JSON.parse(init.body);
      const plugins = body.plugins as { id: string; enabled?: boolean }[] | undefined;
      if (body.model !== wireModel || body.max_tokens !== repairLimits.outputTokens || body.stream || body.models || body.preset ||
          body.reasoning?.max_tokens !== reasoningTokens || Object.keys(body.reasoning).length !== 1 || body.reasoning_effort !== undefined ||
          body.tools || body.web_search_options || body.response_format || body.provider?.allow_fallbacks !== false ||
          body.provider?.require_parameters !== true ||
          ["prompt", "completion", "request", "image"].some((field) => body.provider?.max_price?.[field] !== 0) ||
          !Array.isArray(plugins) || plugins.some((plugin) => plugin.enabled !== false) ||
          ![...disabledPlugins, "web"].every((id) => plugins.some((plugin) => plugin.id === id))) {
        throw new RepairError("request");
      }
      sent = true;
      const response = await transport(url, { ...init, redirect: "error" });
      if (response.status === 429 || !response.ok) {
        // Don't let provider diagnostics or error bodies move into Omega traces or SQLite.
        void response.body?.cancel().catch(() => {});
        throw new RepairError(response.status === 429 ? "rate_limit" : "unavailable");
      }
      return boundedResponse(response);
    },
  });
  return { provider, containsCredential };
}
