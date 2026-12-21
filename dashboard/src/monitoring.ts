import type { CheckPage, CheckRow, CheckState, SessionDetail } from "../../src/dashboard/contract";
import type { Schedule } from "./session-evidence";

export type CellState = CheckState | "no-evidence";
export const cellStates: Record<CellState, { label: string; mark: string }> = {
  clean: { label: "Clean", mark: "✓" },
  race: { label: "Race detected", mark: "!" },
  failed: { label: "Execution failure", mark: "×" },
  missed: { label: "Missed", mark: "–" },
  queued: { label: "Pending", mark: "·" },
  running: { label: "Running", mark: "…" },
  interrupted: { label: "Interrupted", mark: "∥" },
  unknown: { label: "Unknown outcome", mark: "?" },
  "no-evidence": { label: "No saved check", mark: "" },
};

export function monitoringGrid(page: CheckPage, session: SessionDetail | null, schedule: Schedule) {
  const targets = new Set<string>([...(schedule?.targets ?? []), ...(session?.targets ?? [])]);
  const dates = new Set<number>();
  const rows = new Map<string, Map<number, CheckRow[]>>();
  const partial = page.rows.length < page.total;
  let oldest = Infinity;
  let grouped = false;
  for (const row of page.rows) {
    targets.add(row.target);
    const first = Date.parse(row.dueAt ?? row.startedAt ?? "");
    if (!Number.isFinite(first)) continue;
    oldest = Math.min(oldest, first);
    const scheduledRange = schedule && row.dueAt && first >= schedule.start && (first - schedule.start) % schedule.step === 0 &&
      (first - schedule.start) / schedule.step + row.count <= schedule.intervals;
    const repeats = row.state === "missed" && scheduledRange ? row.count : 1;
    if (row.state === "missed" && row.count > 1 && repeats === 1) grouped = true;
    const packageRows = rows.get(row.target) ?? new Map<number, CheckRow[]>();
    rows.set(row.target, packageRows);
    for (let i = 0; i < repeats; i++) {
      const at = first + i * (schedule?.step ?? 0);
      dates.add(at);
      const atRows = packageRows.get(at) ?? [];
      atRows.push(row);
      packageRows.set(at, atRows);
    }
  }
  const next = Date.parse(session?.nextAt ?? "");
  if (Number.isFinite(next)) dates.add(next);
  if (schedule) for (let i = 0; i < schedule.intervals; i++) {
    const at = schedule.start + i * schedule.step;
    if (!partial || at >= oldest) dates.add(at);
  }
  const asOf = Date.parse(session?.asOf ?? "");
  const isPlanned = (target: string, at: number) => Boolean(session?.state === "running" && at >= asOf &&
    (at === next || (schedule?.targets.includes(target) && at >= schedule.start &&
      (at - schedule.start) % schedule.step === 0 && (at - schedule.start) / schedule.step < schedule.intervals)));
  return { targets: [...targets], intervals: [...dates].sort((a, b) => a - b), rows, partial, grouped, isPlanned };
}
