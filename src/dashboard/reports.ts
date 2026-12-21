import { isDeepStrictEqual } from "node:util";
import type { SessionKind } from "./contract.js";
import { type Data, EvidenceFiles, containsCredential, count, object, reportLimit, safeDocument } from "./evidence.js";

export type ReportFormat = "markdown" | "json";
const overnightKeys = new Set(["schemaVersion", "sessionId", "sessionKey", "mode", "status", "startedAt", "plannedEndAt", "endedAt", "reportedAt", "elapsedMs",
  "intervalMs", "packages", "investigations", "findings", "repairs", "sonar", "failures", "missed", "recovery", "modelUsage", "recommendedActions", "artifacts"]);

export function overnightDocument(files: EvidenceFiles, runId: string, label: unknown) {
  const content = files.read(runId, "report.json", reportLimit);
  const json = object(content);
  return json.schemaVersion === 1 && json.sessionId === runId && json.sessionKey === label && Object.keys(json).every((key) => overnightKeys.has(key)) ? { content, json } : null;
}

export function documents(files: EvidenceFiles, kind: SessionKind, runId: string, label: unknown, saved?: Data) {
  const invocation = count(saved?.invocation);
  const interim = kind === "overnight" ? false : saved?.resumable === true && invocation !== null && invocation > 0;
  const stem = interim ? `incomplete-${invocation}` : "report";
  const published = kind === "overnight" ? overnightDocument(files, runId, label) : standaloneDocument(files, runId, stem, saved);
  const json = published && safeDocument(published.json) ? published.content : null;
  const md = json ? files.read(runId, interim ? `${stem}.md` : "morning-report.md", reportLimit) : null;
  const markdown = md && !containsCredential(md) && (kind === "overnight" ? /^# Night Shift overnight report\b/.test(md) : /^# Night Shift morning report\b/.test(md)) ? md : null;
  return { json, markdown, interim: kind === "overnight" ? published?.json.status === "paused" : interim };
}

function standaloneDocument(files: EvidenceFiles, runId: string, stem: string, saved?: Data) {
  const version = count(saved?.schemaVersion);
  if (!saved || saved.orchestrationId !== runId || version === null || version < 1 || version > 4) return null;
  const content = files.read(runId, `${stem}.json`, reportLimit);
  const json = object(content);
  return isDeepStrictEqual(saved, json) ? { content, json } : null;
}
