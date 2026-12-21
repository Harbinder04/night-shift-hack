import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckDetail, CheckRow, SessionDetail, SessionEntry } from "../../src/dashboard/contract";
import { App } from "./app";

const when = "2026-05-04T23:10:00Z";
const overnight: SessionEntry = { kind: "overnight", id: "night/1", label: "Monday overnight", state: "running", startedAt: when, outcome: null };
const standalone: SessionEntry = { kind: "standalone", id: "single", label: "Manual check", state: "completed", startedAt: "2026-05-04T20:00:00Z", outcome: "VERIFIED" };
const base = "/api/sessions/overnight/night%2F1";
const single = "/api/sessions/standalone/single";
const row: CheckRow = { id: "check/1", target: "cmd/queue&ops", state: "race", diagnostic: "RACE_DETECTED", failure: null, dueAt: when, startedAt: when, endedAt: when, count: 1 };
const checkURL = `${base}/checks/check%2F1`;
const pageURL = `${base}/checks?offset=0&limit=25`;
const monitoringURL = `${base}/checks?offset=0&limit=100`;
const reportURL = `${base}/reports/json`;
const report = {
  schemaVersion: 1, sessionId: overnight.id, sessionKey: overnight.label, startedAt: when, plannedEndAt: "2026-05-04T23:40:00Z",
  intervalMs: 60_000, packages: [{ name: row.target, planned: 30 }], investigations: [], repairs: [],
};

function session(entry: SessionEntry = overnight, changes: Partial<SessionDetail> = {}): SessionDetail {
  return {
    ...entry, asOf: when, endedAt: null, elapsedMs: null, nextAt: null, mode: entry.kind === "overnight" ? "live-repair" : "standalone",
    metrics: { packages: 1, investigations: 1, signatures: null, recurring: null, verified: 0, failed: 0, missed: null },
    agents: [{ agent: "Investigator", state: "completed", mode: "scripted", target: row.target, startedAt: when, endedAt: when, note: null }],
    sonar: [{ target: row.target, state: "disabled", gate: null, analysisAt: null, retrievedAt: null, reason: "SonarQube is switched off.", revision: null, findings: [] }],
    targets: [row.target], reports: { json: true, markdown: false, interim: true },
    usage: { scripted: 1, liveReserved: 0, liveRecorded: 0, tokens: null, budget: null }, ...changes,
  };
}

const first = { id: "verification-one", outcome: "REJECTED" as const, execution: "go-local", repetitions: 20, checksNotRun: ["vet"], stages: [
  { stage: "race", outcome: "REJECTED", startedAt: when, endedAt: when, durationMs: 1000, tests: [{ name: "TestParallel", passes: 3 }, { name: "TestQueue", passes: 0 }] },
] };
const second = { id: "verification-two", outcome: "INCONCLUSIVE" as const, execution: null, repetitions: 20, checksNotRun: ["race"], stages: [] };
const check: CheckDetail = {
  ...row, summary: "Found a shared counter.", locations: [{ file: "queue.go", line: 8, test: "TestParallel" }], signatures: [{ fingerprint: "signature-alpha", recurring: true }],
  attempts: [{ attempt: 1, status: "rejected", mode: "offline", startedAt: when, endedAt: when, model: null, tokens: null, candidateId: "candidate-one" }],
  retries: [{ at: when, attempt: 1, classification: "verification", decision: "retry", retryAt: when }],
  candidates: [{ id: "candidate-one", attempt: 1, file: "queue.go", rootCause: "Unsynchronized increment", strategy: "Hold the existing mutex", patch: "--- a/queue.go\n+++ b/queue.go\n@@ -8 +9,2 @@\n-var i = 0\n+var i = 1\n+// corrected", verification: [first, second] }],
  verification: [first, second],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const list = () => json({ sessions: [standalone, overnight] });
const pages = (rows: CheckRow[] = [row], total = rows.length) => json({ rows, total });
function mockFetch(respond: (path: string, signal: AbortSignal | null | undefined) => Response | Promise<Response>) {
  const mock = vi.fn((path: string, init?: RequestInit) => Promise.resolve(respond(path, init?.signal)));
  vi.stubGlobal("fetch", mock);
  return mock;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function handlers(path: string) {
  if (path === "/api/sessions") return list();
  if (path === base) return json(session());
  if (path === single) return json(session(standalone, { agents: [], sonar: [], reports: { json: false, markdown: true, interim: false } }));
  if (path === checkURL) return json(check);
  if (path === reportURL) return json(report);
  if (path.startsWith(`${base}/checks?`)) return pages();
  if (path.startsWith(`${single}/checks?`)) return pages([]);
  return json({ error: "Unexpected request" }, 500);
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Night Shift dashboard", () => {
  it("selects the most recent session from an unsorted list and shows persisted or missing fields", async () => {
    const fetch = mockFetch(handlers);
    render(<App />);
    const sessionPicker = await screen.findByRole("combobox", { name: "Session" }) as HTMLSelectElement;
    expect(sessionPicker.value).toBe("overnight:night/1");
    expect(await screen.findByRole("heading", { name: "Monday overnight" })).toBeTruthy();
    expect(screen.getByText("You sleep. We reproduce, repair and verify.")).toBeTruthy();
    expect((await screen.findByText("Disabled")).closest("details")?.open).toBe(false);
    expect(screen.queryByText("Not recorded")).toBeNull();
    expect(await screen.findByText(/1 of 30 planned investigations completed/)).toBeTruthy();
    const progress = screen.getByRole("progressbar", { name: "Investigations completed" });
    expect(progress).toHaveProperty("value", 1);
    expect(progress).toHaveProperty("max", 30);
    expect(screen.getByRole("link", { name: "Download JSON" }).getAttribute("href")).toBe(`${base}/reports/json`);
    expect(screen.queryByRole("link", { name: "Download Markdown" })).toBeNull();
    expect(screen.getByText("Markdown unavailable")).toBeTruthy();
    expect(screen.getByText(/interim snapshot/)).toBeTruthy();
    expect(fetch.mock.calls.some(([path]) => path === pageURL)).toBe(true);
    fireEvent.change(sessionPicker, { target: { value: "standalone:single" } });
    expect(await screen.findByRole("link", { name: "Download Markdown" })).toHaveProperty("href", `${window.location.origin}${single}/reports/markdown`);
    expect(screen.getByText("No investigator activity is saved yet.")).toBeTruthy();
    expect(screen.getByText("No SonarQube observations recorded.")).toBeTruthy();
    expect(screen.getByText("No package checks recorded.")).toBeTruthy();
    expect(screen.queryByText(/refreshing every/i)).toBeNull();
    const beforeRefresh = fetch.mock.calls.length;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh" })); });
    expect(fetch.mock.calls.slice(beforeRefresh).map(([path]) => path)).toEqual(["/api/sessions", single, `${single}/checks?offset=0&limit=25`]);
  });

  it("does not infer planned checks from a report with a malformed end time", async () => {
    mockFetch((path) => path === reportURL ? json({ ...report, plannedEndAt: 0 }) : handlers(path));
    render(<App />);
    await screen.findByRole("region", { name: "Monitoring intervals, scrollable" });
    expect(screen.getByText(/Intervals from the saved check records/)).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Investigations completed" }).hasAttribute("value")).toBe(false);
  });

  it("paginates, applies URL-encoded filters, and dismisses focused check details by keyboard", async () => {
    const fetch = mockFetch((path) => path === pageURL ? pages([row], 30) : path.includes("offset=25") ? pages([row], 30) : path.includes("target=") && path.includes("state=") ? pages([]) : handlers(path));
    render(<App />);
    await screen.findByText("1–1 of 30");
    const history = screen.getByRole("heading", { name: "Investigation history" }).closest("details")!;
    expect(history.open).toBe(false);
    history.open = true;
    expect(within(history).getByRole("button", { name: "Previous" }).getAttribute("aria-disabled")).toBe("true");
    const next = screen.getByRole("button", { name: "Next" });
    next.focus();
    fireEvent.click(next);
    await screen.findByText("26–26 of 30");
    expect(document.activeElement).toBe(next);
    expect(next.getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(screen.getByRole("combobox", { name: "Package" }), { target: { value: row.target } });
    const trigger = await within(history).findByRole("button", { name: /cmd\/queue&ops/ });
    fireEvent.click(trigger);
    const heading = await screen.findByRole("heading", { name: "Check details" });
    expect(document.activeElement).toBe(heading);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByText("Found a shared counter.")).toBeTruthy();
    expect(screen.getByText("Unsynchronized increment")).toBeTruthy();
    expect(screen.getByText("Hold the existing mutex")).toBeTruthy();
    expect(screen.getByText("signature-alpha")).toBeTruthy();
    expect(screen.getByText("Retry decisions")).toBeTruthy();
    expect(screen.getAllByText("Reported race repetitions")).toHaveLength(2);
    expect(screen.getByText("Observed race test passes")).toBeTruthy();
    expect(screen.getByText("Race check was not run")).toBeTruthy();
    const pass = screen.getByText("TestQueue").closest("li")!;
    expect(within(pass).getByText("0")).toBeTruthy();
    expect(screen.getAllByText("verification-one")).toHaveLength(1);
    const diff = screen.getByRole("region", { name: /unified diff/i });
    const added = within(diff).getByText("1", { selector: ".token.number" }).closest("tr")!;
    expect(within(added).getByText("9")).toBeTruthy();
    const removed = within(diff).getByText("0", { selector: ".token.number" }).closest("tr")!;
    expect(within(removed).getByText("8")).toBeTruthy();
    fireEvent.keyDown(heading, { key: "Escape" });
    expect(screen.queryByRole("heading", { name: "Check details" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.change(screen.getByRole("combobox", { name: "State" }), { target: { value: "clean" } });
    expect(await screen.findByText("No checks match these filters.")).toBeTruthy();
    expect(fetch.mock.calls.some(([path]) => path === `${pageURL}&target=cmd%2Fqueue%26ops&state=clean`)).toBe(true);
  });

  it("renders a scrollable 30-interval schedule without mistaking missing evidence for misses", async () => {
    const at = (minute: number) => new Date(Date.parse(when) + 60_000 * minute).toISOString();
    const dateRow = (id: string, minute: number, state: CheckRow["state"], diagnostic: CheckRow["diagnostic"] = null): CheckRow =>
      ({ ...row, id, state, diagnostic, dueAt: at(minute), startedAt: null, endedAt: null });
    const targets = [row.target, "worker"];
    const rows = [row, dateRow("clean", 1, "clean", "CLEAN"), dateRow("running", 2, "running"), dateRow("queued", 3, "queued"),
      { ...dateRow("failure", 4, "failed", "BUILD_FAILURE"), target: "worker" }, { ...dateRow("missed-1", 5, "missed"), count: 2 }];
    const fetch = mockFetch((path) => path === base ? json(session(overnight, { asOf: at(8), targets })) : path === monitoringURL ? pages(rows) :
      path === reportURL ? json({ ...report, investigations: [{ slot: row.id, locations: [{ file: "queue.go", line: 8 }, { file: "../private", line: 1 }] }],
        packages: targets.map((name) => ({ name, planned: 30 })) }) : handlers(path));
    render(<App />);
    await screen.findByText("30 intervals");
    const grid = screen.getByRole("region", { name: "Monitoring intervals, scrollable" });
    const focusGrid = screen.getByRole("button", { name: "Focus scroll area: Monitoring intervals" });
    expect(focusGrid.getAttribute("aria-controls")).toBe(grid.id);
    expect(grid.tabIndex).toBe(-1);
    fireEvent.click(focusGrid);
    expect(document.activeElement).toBe(grid);
    expect(within(grid).getAllByRole("columnheader")).toHaveLength(31);
    expect(within(grid).getAllByRole("rowheader")).toHaveLength(2);
    for (const name of ["Clean", "Running", "Pending", "Execution failure"]) {
      expect(within(grid).getByRole("button", { name: new RegExp(`: ${name},`) })).toBeTruthy();
    }
    expect(within(grid).getAllByRole("button", { name: /: Missed,/ })).toHaveLength(2);
    expect(within(grid).getAllByText("No saved check").length).toBeGreaterThan(0);
    const race = within(grid).getByRole("button", { name: /Race detected/ });
    act(() => race.focus());
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("queue.go:8");
    expect(tooltip.textContent).not.toContain("../private");
    expect(tooltip.textContent).toContain("23:10:00 UTC");
    expect(race.getAttribute("aria-describedby")).toBe(tooltip.id);
    expect(fetch.mock.calls.some(([path]) => path === checkURL)).toBe(false);
    fireEvent.keyDown(race, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(race);
    expect(await screen.findByText("Found a shared counter.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close check details" }));
    expect(document.activeElement).toBe(race);
    const history = screen.getByRole("heading", { name: "Investigation history" }).closest("details")!;
    history.open = true;
    const historyFrame = within(history).getByRole("region", { name: "Package check results, scrollable" });
    const focusHistory = within(history).getByRole("button", { name: "Focus scroll area: Package check results" });
    expect(historyFrame.tabIndex).toBe(-1);
    expect(focusHistory.getAttribute("aria-controls")).toBe(historyFrame.id);
    fireEvent.click(focusHistory);
    expect(document.activeElement).toBe(historyFrame);
    expect(within(history).getByText("queue.go:8")).toBeTruthy();
    expect(within(history).getByText("0 ms")).toBeTruthy();
  });

  it("pages the monitoring view independently and loads saved locations on focus when no report exists", async () => {
    const rows = Array.from({ length: 108 }, (_, i): CheckRow => ({ ...row, id: `check-${i}`, dueAt: new Date(Date.parse(when) - i * 60_000).toISOString() }));
    rows[0] = row;
    const fetch = mockFetch((path) => path === base ? json(session(overnight, { reports: { json: false, markdown: false, interim: false } })) :
      path === monitoringURL ? pages(rows.slice(0, 100), rows.length) : path === `${base}/checks?offset=100&limit=100` ? pages(rows.slice(100), rows.length) : handlers(path));
    render(<App />);
    const grid = await screen.findByRole("region", { name: "Monitoring intervals, scrollable" });
    expect(within(grid).getAllByRole("columnheader")).toHaveLength(37);
    expect(await screen.findByText("Intervals 73–108 of 108")).toBeTruthy();
    expect(fetch.mock.calls.some(([path]) => path === checkURL)).toBe(false);
    const race = within(grid).getByRole("button", { name: /23:10:00.000Z/ });
    fireEvent.mouseEnter(race);
    expect(await within(screen.getByRole("tooltip")).findByText("queue.go:8")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Earlier" }));
    expect(screen.getByText("Intervals 37–72 of 108")).toBeTruthy();
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.getByText("Intervals 73–108 of 108")).toBeTruthy();
    expect(screen.getByText(/planned total is available/)).toBeTruthy();
    expect(screen.getByRole("progressbar").hasAttribute("value")).toBe(false);
  });

  it("explains monitoring-only skips and hides empty repair fields", async () => {
    const clean = { ...row, state: "clean", diagnostic: "CLEAN" } as const;
    mockFetch((path) => path === base ? json(session(overnight, { mode: "monitor", state: "ended", agents: [...session().agents,
      { agent: "Repair", state: "skipped", mode: null, target: row.target, startedAt: null, endedAt: null, note: "monitor_only" }] })) :
      path === checkURL ? json({ ...check, ...clean, locations: [], signatures: [], summary: null, attempts: [], retries: [], candidates: [], verification: [] }) :
      path === monitoringURL ? pages([clean]) : handlers(path));
    render(<App />);
    expect(await screen.findByText("Monitoring-only mode does not generate patches.")).toBeTruthy();
    expect(screen.getByText("There was no patch to verify in monitoring-only mode.")).toBeTruthy();
    expect(screen.getByText("Scripted · no live model")).toBeTruthy();
    expect(screen.queryByText(/live calls reserved/i)).toBeNull();
    expect(await screen.findByText(/Every recorded check was clean/)).toBeTruthy();
    expect(screen.getByText("All saved checks clean")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /: Clean,/ }));
    expect(await screen.findByText("This check passed without a reported race.")).toBeTruthy();
    expect(screen.queryByText("Repair evidence")).toBeNull();
  });

  it("keeps a past next-check time and grouped misses honest when there is no published schedule", async () => {
    const missed: CheckRow = { ...row, id: "missed-12", diagnostic: null, state: "missed", startedAt: null, endedAt: null, count: 4 };
    const nextAt = "2026-05-04T23:11:00Z";
    mockFetch((path) => path === base ? json(session(overnight, { asOf: "2026-05-04T23:12:00Z", nextAt,
      reports: { json: false, markdown: false, interim: false },
      sonar: [{ ...session().sonar[0]!, state: "complete", gate: "OK", revision: "match", analysisAt: when, reason: null,
        findings: [{ key: "saved-finding", file: "queue.go", line: 8, severity: "WARN", correlation: "same location" }] }] })) :
      path === monitoringURL ? pages([missed]) : path === `${base}/checks/${missed.id}` ?
        json({ ...missed, summary: null, locations: [], signatures: [], attempts: [], retries: [], candidates: [], verification: [] }) : handlers(path));
    render(<App />);
    const grid = await screen.findByRole("region", { name: "Monitoring intervals, scrollable" });
    expect(within(grid).getByText("No saved check")).toBeTruthy();
    expect(within(grid).queryByText("Pending")).toBeNull();
    const cell = within(grid).getByRole("button", { name: /: Missed,/ });
    fireEvent.mouseEnter(cell);
    expect(screen.getByRole("tooltip").textContent).toContain("4 missed checks");
    expect(screen.getByText(/missed checks are saved as groups/)).toBeTruthy();
    fireEvent.click(cell);
    expect(await screen.findByText(/scheduler marked this check as missed/)).toBeTruthy();
    expect(await screen.findByText(/saved-finding · Correlation: same location/)).toBeTruthy();
  });

  it("highlights linked verified repairs, compares saved outcomes and copies full identifiers", async () => {
    const longId = "6".repeat(64);
    const verified = { ...first, outcome: "VERIFIED" as const, stages: [{ ...first.stages[0], stage: "race", outcome: "PASSED", startedAt: when, endedAt: when, durationMs: 1000, tests: [] }] };
    const repair = { ...check.candidates[0]!, id: "candidate-verified", verification: [verified] };
    const clipboard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Clipboard unavailable"));
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: clipboard } }));
    mockFetch((path) => {
      if (path === base) return json(session(overnight, { metrics: { ...session().metrics, verified: 1 }, usage: { ...session().usage, liveRecorded: 1, liveReserved: 2 },
        agents: [...session().agents, { agent: "Repair", state: "completed", mode: "live inference", target: row.target, startedAt: when, endedAt: when, note: "succeeded" }] }));
      if (path === reportURL) return json({ ...report, repairs: [{ slot: longId, target: row.target, verification: { outcome: "VERIFIED" } }] });
      if (path === `${base}/checks/${longId}`) return json({ ...check, id: longId, candidates: [repair], verification: [verified] });
      return handlers(path);
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "1 verified repair" })).toBeTruthy();
    expect(screen.getByText("Live model", { selector: ".workflow-status span:not(.badge)" })).toBeTruthy();
    expect(screen.getByText("2 live calls reserved", { selector: "li" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "View repair evidence" }));
    expect(await screen.findByRole("heading", { name: "Verified repair" })).toBeTruthy();
    const comparison = screen.getByText("After · candidate race check").closest("dl")!;
    expect(within(comparison).getByText("Passed")).toBeTruthy();
    expect(within(comparison).getByText("Race detected")).toBeTruthy();
    expect(screen.getByText("66666666…6666").getAttribute("title")).toBe(longId);
    const copy = screen.getByRole("button", { name: "Copy check id" });
    fireEvent.click(copy);
    expect(await screen.findByText("Check ID copied")).toBeTruthy();
    expect(clipboard).toHaveBeenCalledWith(longId);
    fireEvent.click(copy);
    expect(await screen.findByText("Could not copy check id")).toBeTruthy();
  });

  it("polls running selections every 10 seconds, skips overlap, and stops on completion", async () => {
    vi.useFakeTimers();
    const last = deferred<Response>();
    let requests = 0;
    const fetch = mockFetch((path) => path === base && ++requests === 2 ? last.promise : handlers(path));
    const called = (path: string) => fetch.mock.calls.filter(([url]) => url === path).length;
    await act(async () => { render(<App />); });
    const monitoring = screen.getByRole("region", { name: "Monitoring intervals, scrollable" });
    await act(async () => { fireEvent.click(within(monitoring).getByRole("button", { name: /cmd\/queue&ops/ })); });
    expect(called(base)).toBe(1);
    expect(called(pageURL)).toBe(1);
    expect(called(checkURL)).toBe(1);
    expect(called(monitoringURL)).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
    expect(called(base)).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(called(base)).toBe(2);
    expect(called(pageURL)).toBe(2);
    expect(called(checkURL)).toBe(2);
    expect(called(monitoringURL)).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(called(base)).toBe(2);
    expect(called(pageURL)).toBe(2);
    await act(async () => { last.resolve(json(session(overnight, { state: "ended" }))); });
    expect(screen.queryByText(/refreshing every/i)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(called(base)).toBe(2);
    expect(called(checkURL)).toBe(2);
  });

  it("aborts old session, page and detail requests and ignores late responses", async () => {
    const slowSession = deferred<Response>();
    const slowCheck = deferred<Response>();
    const slowPage = deferred<Response>();
    const fetch = mockFetch((path) => path === base ? slowSession.promise : path === checkURL ? slowCheck.promise : path.includes("state=race") ? slowPage.promise : handlers(path));
    render(<App />);
    const history = (await screen.findByRole("heading", { name: "Investigation history" })).closest("details")!;
    history.open = true;
    fireEvent.click(await within(history).findByRole("button", { name: /cmd\/queue&ops/ }));
    expect(await screen.findByText("Loading check details…")).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "State" }), { target: { value: "race" } });
    const signalFor = (url: string) => fetch.mock.calls.find(([path]) => path === url)?.[1]?.signal;
    expect(signalFor(checkURL)?.aborted).toBe(true);
    fireEvent.change(screen.getByRole("combobox", { name: "Session" }), { target: { value: "standalone:single" } });
    expect(await screen.findByRole("heading", { name: "Manual check" })).toBeTruthy();
    expect(signalFor(base)?.aborted).toBe(true);
    expect(signalFor(`${pageURL}&state=race`)?.aborted).toBe(true);
    await act(async () => { slowSession.resolve(json(session())); slowCheck.resolve(json(check)); slowPage.resolve(pages()); });
    expect(screen.queryByText("Found a shared counter.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Monday overnight" })).toBeNull();
    expect(screen.queryByRole("button", { name: /cmd\/queue&ops/ })).toBeNull();
  });

  it("keeps the last persisted snapshot visible when a background refresh fails", async () => {
    vi.useFakeTimers();
    let requests = 0;
    mockFetch((path) => path === base && ++requests === 2 ? json({ error: "Read is temporarily unavailable" }, 503) : handlers(path));
    await act(async () => { render(<App />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByRole("alert").textContent).toContain("showing the last saved response");
    expect(screen.getByRole("alert").textContent).toContain("Read is temporarily unavailable");
    expect((screen.getByText("Disabled")).closest("details")?.open).toBe(false);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows API errors and permits retry without inventing session data", async () => {
    mockFetch(vi.fn().mockReturnValueOnce(json({ error: "Saved sessions unavailable" }, 503)).mockReturnValue(json({ sessions: [] })));
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("Saved sessions unavailable");
    expect(screen.queryByRole("combobox", { name: "Session" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "No saved sessions" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
