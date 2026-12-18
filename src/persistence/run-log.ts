import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function createRunLog(runDir: string, runId: string) {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const path = join(runDir, "events.jsonl");
  return (event: string, fields: Record<string, unknown> = {}) => {
    const line = JSON.stringify({ ...fields, timestamp: new Date().toISOString(), runId, event });
    appendFileSync(path, line + "\n", { mode: 0o600 });
  };
}
