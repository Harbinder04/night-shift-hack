import { SafeDirectory } from "../tools/safe-directory.js";

export type Data = Record<string, unknown>;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const hash = /^[a-f\d]{64}$/i;
const secretPattern = /\b(?:sk-(?:or-v1-|proj-)?[\w-]{20,}|(?:gh[pousr]|sqa|squ|sqp|glpat|xox[baprs])[_-][\w-]{15,}|AKIA[A-Z0-9]{16}|bearer\s+[\w./+~=-]{12,})\b|-----BEGIN [^-\r\n]{0,48}PRIVATE KEY-----|:\/\/[^\s/:@]+:[^\s/@]+@/i;
const secretAssignment = /\b\w*(?:token|secret|password|passwd|api_?key|private_?key|credential)s?\s*=\s*["']?[^\s"'`\],}]{4,}|["'](?:\w*_(?:token|secret|password)|token|secret|password|api_?key)["']\s*:\s*["']/i;
const deniedKey = /^(?:authorization|headers?|raw.*|environment|env|credentials?|secrets?|password|token|.*_token|.*api_?key|lease_?token|stdout|stderr|command|candidateSource|unifiedPatch)$/i;
// Compare only known inherited credentials; never load an environment file or serialize process.env.
const credentialNames = ["OPENROUTER_API_KEY", "NIGHT_SHIFT_SONAR_TOKEN", "SONAR_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"] as const;
const blockedText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const decoder = new TextDecoder("utf-8", { fatal: true });
export const reportLimit = 8 * 1024 * 1024;

function hasEnvAssignment(value: string): boolean {
  let awaitingEquals = false;
  for (let start = 0; start < value.length;) {
    const newline = value.indexOf("\n", start);
    const end = newline === -1 ? value.length : newline;
    const line = value.slice(start, end).trim();
    start = end + 1;
    if (!line) continue;
    if (awaitingEquals && line.startsWith("=")) return true;
    const assignment = line.startsWith("export") && /\s/.test(line.charAt(6)) ? line.slice(6).trimStart() : line;
    const name = /^[A-Z][A-Z\d_]{2,}/.exec(assignment)?.[0];
    const rest = name ? assignment.slice(name.length).trimStart() : null;
    if (rest?.startsWith("=")) return true;
    // The original whitespace allowance permits the equals sign on a later line.
    awaitingEquals = rest === "";
  }
  return false;
}

export function containsCredential(value: string) {
  return blockedText.test(value) || secretPattern.test(value) || secretAssignment.test(value) || hasEnvAssignment(value) || credentialNames.some((name) => {
    const credential = process.env[name]?.trim();
    return Boolean(credential && value.includes(credential));
  });
}

export function record(value: unknown): Data {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}

export function object(value: unknown): Data {
  return typeof value === "string" && value.length <= reportLimit ? record(parse(value)) : record(value);
}

export function parse(value: string): unknown {
  try { return JSON.parse(value) as unknown; } catch { return null; }
}

export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const id = (value: unknown) => typeof value === "string" && uuid.test(value) ? value : null;
export const signature = (value: unknown) => typeof value === "string" && hash.test(value) ? value : null;
export const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export const dateMs = (value: unknown) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15) return value;
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
};
export const timestamp = (value: unknown) => {
  const milliseconds = dateMs(value);
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
};
export const oneOf = <T extends string>(value: unknown, options: readonly T[]): T | null =>
  typeof value === "string" && options.includes(value as T) ? value as T : null;
export const text = (value: unknown, max = 4000) => typeof value === "string" && value.length <= max && !containsCredential(value) ? value : null;
export const code = (value: unknown) => typeof value === "string" && /^[\w][\w.-]{0,95}$/.test(value) ? text(value, 96) : null;
export const file = (value: unknown) => {
  if (typeof value !== "string") return null;
  const normalized = value.startsWith("/input/source/") ? value.slice(14) : value.replace(/^\.\//, "");
  // Never expose absolute host paths or treat a source location as a filesystem selector.
  return normalized.split("/").every((part) => /^(?!\.{1,2}$)[\w.-]+$/.test(part)) ? text(normalized, 512) : null;
};

export function safeDocument(value: unknown, depth = 0): boolean {
  if (depth > 30) return false;
  if (typeof value === "string") return !containsCredential(value);
  if (Array.isArray(value)) return value.every((item) => safeDocument(item, depth + 1));
  return Object.entries(record(value)).every(([key, item]) => !deniedKey.test(key) && !containsCredential(key) && safeDocument(item, depth + 1));
}

export class EvidenceFiles {
  constructor(private readonly root: string) {}

  read(runId: string, name: string, limit: number): string | null {
    if (!id(runId)) return null;
    try {
      const root = SafeDirectory.open(this.root);
      try {
        const dir = root.child(runId);
        try { return decoder.decode(dir.read(name, limit)); }
        finally { dir.close(); }
      } finally { root.close(); }
    } catch {
      // Missing/torn/oversized/unsafe evidence is not a reason to open a different path.
      return null;
    }
  }

  events(runId: string | null): Data[] {
    if (!runId) return [];
    const data = this.read(runId, "events.jsonl", reportLimit);
    if (!data) return [];
    // An append can leave an incomplete final record. Never treat it as evidence.
    return data.slice(0, data.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(object)
      .filter((event) => (event.runId === runId || event.sessionId === runId) && timestamp(event.timestamp) && typeof event.event === "string");
  }

  patch(orchestrationId: string | null, candidateId: string, selected: boolean, persisted: unknown) {
    const expected = text(persisted, 256 * 1024);
    if (typeof persisted === "string" && expected === null) return null;
    const bytes = orchestrationId && (this.read(orchestrationId, `candidate-${candidateId}.patch`, 256 * 1024)
      ?? (selected ? this.read(orchestrationId, "candidate.patch", 256 * 1024) : null));
    if (bytes !== null && expected !== null && bytes !== expected) return null;
    const patch = bytes ?? expected;
    return patch && /^--- a\/[\w./-]+\r?\n\+\+\+ b\/[\w./-]+\r?\n@@ /.test(patch) && !containsCredential(patch) ? patch : null;
  }
}
