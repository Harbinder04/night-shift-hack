import type { CheckPage, SessionDetail, SessionEntry } from "../../src/dashboard/contract";
import { count, quantity } from "./ui";

export type Schedule = ReturnType<typeof readSchedule>;

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const safeFile = (value: unknown): value is string => typeof value === "string" && value.length <= 512 &&
  value.split("/").every((part) => /^(?!\.{1,2}$)[\w.-]+$/.test(part));

// The existing report endpoint serves validated artifacts. Read only the fields
// used in the dashboard, not arbitrary nested report data or artifact paths.
export function readSchedule(value: unknown, session: SessionDetail) {
  const report = object(value);
  const start = Date.parse(session.startedAt ?? "");
  const end = typeof report.plannedEndAt === "string" ? Date.parse(report.plannedEndAt) : Number.NaN;
  const step = report.intervalMs;
  if (report.schemaVersion !== 1 || report.sessionId !== session.id || report.sessionKey !== session.label ||
      typeof report.startedAt !== "string" || Date.parse(report.startedAt) !== start ||
      !Number.isFinite(end) || end <= start || !integer(step)) return null;
  const intervals = Math.ceil((end - start) / step);
  const packages = list(report.packages).map(object);
  const names = packages.flatMap(({ name, planned }) => typeof name === "string" && session.targets.includes(name) && planned === intervals ? [name] : []);
  const planned = intervals * names.length;
  if (!names.length || names.length !== packages.length || new Set(names).size !== names.length || planned > 10_000) return null;

  const locations = new Map<string, string[]>();
  for (const item of list(report.investigations)) {
    const { slot, locations: frames } = object(item);
    if (typeof slot !== "string") continue;
    const names = list(frames).flatMap((frame) => {
      const { file, line } = object(frame);
      return safeFile(file) && integer(line) ? [`${file}:${line}`] : [];
    });
    if (names.length) locations.set(slot, [...new Set(names)]);
  }
  const verified = list(report.repairs).flatMap((item) => {
    const { slot, target, verification } = object(item);
    return typeof slot === "string" && /^[a-f\d]{64}$/.test(slot) && typeof target === "string" && names.includes(target) &&
      object(verification).outcome === "VERIFIED" ? [{ id: slot, target }] : [];
  });
  return { start, step, intervals, targets: names, planned, locations, verified };
}

export function sessionSummary(data: SessionDetail, schedule: Schedule, checks: CheckPage | null) {
  const { metrics } = data;
  const monitored = metrics.packages === null ? "" : ` across ${quantity(metrics.packages, "package")}`;
  const completed = schedule ? `${count(metrics.investigations)} of ${count(schedule.planned)} planned investigations` : quantity(metrics.investigations, "investigation");
  const complete = metrics.investigations === 0 && !schedule ? "No completed investigations are saved yet." :
    `${completed.charAt(0).toUpperCase()}${completed.slice(1)} completed${monitored}.`;
  const races = checks?.rows.filter(({ diagnostic }) => diagnostic === "RACE_DETECTED").length ?? 0;
  const outcomes = [races > 0 && `${quantity(races, "race detection")}${checks && checks.rows.length < checks.total ? " in the latest records" : ""}`,
    metrics.failed > 0 && quantity(metrics.failed, "failed check"),
    metrics.missed !== null && metrics.missed > 0 && quantity(metrics.missed, "missed check"),
    metrics.verified > 0 && quantity(metrics.verified, "verified repair")].filter(Boolean);
  if (outcomes.length) return `${complete} Saved evidence: ${outcomes.join(" · ")}.`;
  if (checks && checks.rows.length > 0 && checks.rows.length === checks.total && checks.rows.every(({ state }) => state === "clean")) {
    return `${complete} Every recorded check was clean.`;
  }
  return complete;
}

export function contextualOutcome(entry: SessionEntry, data: SessionDetail | null, checks: CheckPage | null) {
  const recorded = data?.outcome ?? entry.outcome;
  if (recorded) return recorded;
  if (data?.metrics.verified) return "VERIFIED";
  if (entry.kind === "standalone" && checks?.total === 1 && checks.rows[0]?.diagnostic) return checks.rows[0].diagnostic;
  switch (data?.state ?? entry.state) {
    case "running": return "In progress";
    case "paused": return "Paused before the schedule finished";
    case "interrupted": return "Stopped before completion";
    case "failed": return "Execution failed";
    default:
      if (data?.metrics.failed) return "Completed with failed checks";
      if (checks?.rows.some(({ diagnostic }) => diagnostic === "RACE_DETECTED")) return "Races detected";
      if (data?.metrics.missed) return "Completed with missed checks";
      if (checks && checks.rows.length > 0 && checks.rows.length === checks.total && checks.rows.every(({ state }) => state === "clean")) return "All saved checks clean";
      if (data?.metrics.investigations === 0) return "No diagnostic results saved";
      return entry.kind === "overnight" ? "Monitoring complete" : "Run complete";
  }
}

export const persistedLocations = (locations: { file: string; line: number }[]) =>
  [...new Set(locations.map(({ file, line }) => `${file}:${line}`))];
