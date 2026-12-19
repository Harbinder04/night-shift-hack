import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

export function createRunLog(runDir: string, runId: string) {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const path = join(runDir, "events.jsonl");
  return (event: string, fields: Record<string, unknown> = {}) => {
    const line = JSON.stringify({ ...fields, timestamp: new Date().toISOString(), runId, event });
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("Run event log must be a private regular file.");
      appendFileSync(fd, line + "\n");
    } finally { closeSync(fd); }
  };
}
