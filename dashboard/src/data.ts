import { useCallback, useEffect, useRef, useState } from "react";
import type { CheckPage, CheckRow, CheckState, SessionEntry } from "../../src/dashboard/contract";

export const PAGE_SIZE = 25;
export const POLL_INTERVAL = 10_000;
export const sessionKey = ({ kind, id }: SessionEntry) => `${kind}:${id}`;
export const sessionPath = ({ kind, id }: SessionEntry) => `/api/sessions/${kind}/${encodeURIComponent(id)}`;
export const checkPath = (base: string, id: string) => `${base}/checks/${encodeURIComponent(id)}`;

export function newestFirst(entries: SessionEntry[]): SessionEntry[] {
  const time = (entry: SessionEntry) => {
    const parsed = Date.parse(entry.startedAt ?? "");
    return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
  };
  return [...entries].sort((a, b) => time(b) - time(a) || 0);
}

export function pagePath(base: string, offset: number, target: string, state: CheckState | "") {
  const query = new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) });
  if (target) query.set("target", target);
  if (state) query.set("state", state);
  return `${base}/checks?${query}`;
}

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, headers: { Accept: "application/json" }, cache: "no-store" });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : null;
    throw new Error(message || `Request failed (HTTP ${response.status}).`);
  }
  return response.json() as Promise<T>;
}

// The overview is independent of the history's filters. Bound reads on long
// sessions; the paginated history still exposes every saved record.
export async function readMonitoringChecks(path: string, signal: AbortSignal) {
  const rows = new Map<string, CheckRow>();
  let total = 0;
  let offset = 0;
  do {
    signal.throwIfAborted();
    const page = await readJson<CheckPage>(`${path}?offset=${offset}&limit=100`, signal);
    total = page.total;
    for (const row of page.rows) rows.set(row.id, row);
    if (page.rows.length === 0) break;
    offset += page.rows.length;
  } while (offset < Math.min(total, 500));
  return { rows: [...rows.values()], total };
}

type Snapshot<T> = { path: string | null; data: T | null; error: string | null; pending: boolean };
const empty = <T,>(path: string | null): Snapshot<T> => ({ path, data: null, error: null, pending: path !== null });

// Each resource owns exactly one request. Replacing its URL invalidates both the
// result and the network request, even if fetch resolves after cancellation.
export function useResource<T>(path: string | null, loadJson: (path: string, signal: AbortSignal) => Promise<T> = readJson<T>) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>(() => empty(path));
  const start = useRef<(() => Promise<void>) | null>(null);
  const refresh = useCallback(() => start.current?.() ?? Promise.resolve(), []);

  useEffect(() => {
    setSnapshot(empty(path));
    if (path === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let active: Promise<void> | null = null;
    const load = () => {
      if (active) return active;
      setSnapshot((previous) => ({ ...(previous.path === path ? previous : empty<T>(path)), pending: true }));
      active = loadJson(path, signal)
        .then((data) => {
          if (!signal.aborted) setSnapshot({ path, data, error: null, pending: false });
        })
        .catch((cause: unknown) => {
          if (!signal.aborted) {
            const error = cause instanceof Error ? cause.message : "Could not load persisted data.";
            setSnapshot((previous) => ({ ...previous, error, pending: false }));
          }
        })
        .finally(() => { active = null; });
      return active;
    };
    start.current = load;
    void load();
    return () => {
      start.current = null;
      controller.abort();
    };
  }, [path, loadJson]);

  return { ...(snapshot.path === path ? snapshot : empty<T>(path)), refresh };
}

export function usePolling(enabled: boolean, session: () => Promise<void>, page: () => Promise<void>, check: () => Promise<void>, monitoring: () => Promise<void>, unfiltered: () => Promise<void>) {
  // Refresh functions are stable for the lifetime of the selected session.
  useEffect(() => {
    if (!enabled) return;
    let busy = false;
    const timer = window.setInterval(() => {
      if (busy) return;
      busy = true;
      void Promise.all([session(), page(), check(), monitoring(), unfiltered()]).finally(() => { busy = false; });
    }, POLL_INTERVAL);
    return () => window.clearInterval(timer);
  }, [enabled, session, page, check, monitoring, unfiltered]);
}
