import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { VerificationReport } from "../types.js";
import { SafeDirectory } from "./integrity.js";

function ensureDir(parent: SafeDirectory, dir: string) {
  try { mkdirSync(join(parent.path, dir), { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

export function verificationArtifactDir(root: string, id: string) {
  const runsDir = resolve(root);
  const base = SafeDirectory.open(dirname(runsDir));
  try { ensureDir(base, basename(runsDir)); }
  finally { base.close(); }
  const runs = SafeDirectory.open(runsDir);
  try { ensureDir(runs, id); }
  finally { runs.close(); }
  return SafeDirectory.open(join(runsDir, id));
}

export function publishVerificationReport(runsDir: string, report: VerificationReport) {
  const dir = verificationArtifactDir(runsDir, report.verificationId);
  try { writeVerificationReport(dir, report); }
  finally { dir.close(); }
}

export function writeVerificationReport(dir: SafeDirectory, report: VerificationReport) {
  const filename = "verification.json";
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + "\n");
  try {
    if (!dir.read(filename, bytes.length).equals(bytes)) throw new Error("Existing verification artifact differs from SQLite evidence.");
    return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const pending = join(dir.path, `.report-${randomUUID()}`);
  try {
    writeFileSync(pending, bytes, { mode: 0o600, flag: "wx" });
    renameSync(pending, join(dir.path, filename));
  } finally { rmSync(pending, { force: true }); }
}
