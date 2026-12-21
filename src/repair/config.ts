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
  OUTPUT_TRUNCATED: "OUTPUT_TRUNCATED: Model reached its output token limit. No candidate was saved.",
  unchanged: "The candidate source is unchanged (ignoring Go formatting).",
  duplicate: "The generated source duplicates a previously saved candidate.",
  interrupted: "The previous model request was interrupted before its response was committed.",
  syntax: "Candidate source is not a valid replacement for the selected Go file.",
  ambiguous_target: "Go race evidence does not identify one implementation file. Reproduce with a narrower test or inspect the recorded race frames manually.",
  multiple_targets: "Go race evidence points to multiple implementation files. This milestone only proposes single-file repairs; inspect the recorded race frames manually.",
  missing_reproducer: "The race could not be attributed to an executed Go test. Inspect the recorded evidence and reproduce with a test that exercises the race directly.",
  source_consent: "External repair sends bounded source and test context to OpenRouter. Review the code and set NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=1 to opt in, then resume the same run.",
  parser: "Unable to check candidate syntax with gofmt.",
  secret: "Repair content contained a credential and was rejected.",
  rate_limit: "OpenRouter rate limited the repair.",
  unavailable: "The OpenRouter free route is unavailable or refused the request. No fallback was used.",
  temporary: "The OpenRouter free route is temporarily unavailable. No fallback was used.",
  auth: "OpenRouter rejected the repair credentials.",
  provider_config: "The OpenRouter free route is unavailable or refused the request. No fallback was used.",
  timeout: "The repair model request timed out.",
  backoff: "A persisted provider retry is not yet eligible.",
  retry_deadline: "The persisted provider retry deadline expired.",
  session_budget: "The overnight session request budget or execution window is exhausted.",
  price: "OpenRouter reported a positive cost for the free route. The candidate was rejected.",
} as const;

export function repairFailureReason(code: string) {
  return Object.hasOwn(failures, code) ? failures[code as keyof typeof failures] : "Repair did not finish generating or publishing a candidate.";
}

export class RepairError extends Error {
  constructor(readonly code: keyof typeof failures, readonly retryAfterMs?: number,
    readonly syntaxLocation?: { line: number; column: number }, sourceFile?: string) {
    super(code === "syntax" && sourceFile ? `Candidate source is not a valid ${sourceFile} replacement.` : failures[code]);
  }
}

export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value || value.length > 64) return undefined;
  if (/^\d+$/.test(value)) return Math.min(8_640_000_000_000_000, now + Number(value) * 1_000);
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(now, date) : undefined;
}

export function retryInitialDelay(env: NodeJS.ProcessEnv) {
  const value = env.NIGHT_SHIFT_RETRY_INITIAL_MS ?? "15000";
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 30_000) {
    throw new Error("NIGHT_SHIFT_RETRY_INITIAL_MS must be an integer between 1 and 30000.");
  }
  return Number(value);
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

export function createRepairProvider(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch, now = Date.now) {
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
      let response: Response;
      try { response = await transport(url, { ...init, redirect: "error" }); }
      catch (error) {
        if (init.signal?.aborted) throw init.signal.reason;
        if (error instanceof Error && error.name === "TimeoutError") throw new RepairError("timeout");
        const cause = error instanceof Error ? error.cause : undefined;
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
        if (["EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(String(code))) {
          throw new RepairError("temporary");
        }
        throw new RepairError("unavailable");
      }
      if (!response.ok) {
        // Only retain the validated header as a time; never read an upstream error body.
        void response.body?.cancel().catch(() => {});
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"), now());
        if (response.status === 429) throw new RepairError("rate_limit", retryAfter);
        if (response.status === 401 || response.status === 403) throw new RepairError("auth");
        if ([408, 500, 502, 503, 504].includes(response.status)) throw new RepairError("temporary", retryAfter);
        throw new RepairError("provider_config");
      }
      return boundedResponse(response);
    },
  });
  return { provider, containsCredential };
}
