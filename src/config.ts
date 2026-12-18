import { createHash } from "node:crypto";

export type ModelConfig = { kind: "scripted" } | { kind: "local-chat"; baseUrl: string; model: string };
export type InvestigationConfig = { model: ModelConfig; goTimeoutMs: number; maxStageAttempts: number };

function integer(value: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv): InvestigationConfig {
  const mode = env.NIGHT_SHIFT_PROVIDER ?? "scripted";
  let model: ModelConfig;
  if (mode === "scripted") {
    model = { kind: "scripted" };
  } else if (mode === "local-chat") {
    const name = env.NIGHT_SHIFT_MODEL?.trim();
    if (!name) throw new Error("NIGHT_SHIFT_MODEL is required for the local-chat provider.");
    const baseUrl = URL.parse(env.NIGHT_SHIFT_MODEL_BASE_URL ?? "http://127.0.0.1:11434/v1");
    if (!baseUrl || !["http:", "https:"].includes(baseUrl.protocol) ||
      !["127.0.0.1", "[::1]"].includes(baseUrl.hostname) ||
      baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
      throw new Error("NIGHT_SHIFT_MODEL_BASE_URL must be a loopback HTTP(S) URL without credentials, query, or fragment.");
    }
    model = { kind: "local-chat", model: name, baseUrl: baseUrl.href.replace(/\/$/, "") };
  } else {
    throw new Error("NIGHT_SHIFT_PROVIDER must be scripted or local-chat.");
  }
  return {
    model,
    goTimeoutMs: integer(env.NIGHT_SHIFT_GO_TIMEOUT_MS, "NIGHT_SHIFT_GO_TIMEOUT_MS", 120_000, 1000, 600_000),
    maxStageAttempts: integer(env.NIGHT_SHIFT_MAX_ATTEMPTS, "NIGHT_SHIFT_MAX_ATTEMPTS", 3, 1, 5),
  };
}

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
