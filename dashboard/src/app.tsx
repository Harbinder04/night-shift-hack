import { ArrowRight, ChevronDown, Database, MoonStar, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CheckDetail, CheckPage, CheckState, SessionDetail, SessionEntry } from "../../src/dashboard/contract";
import { CheckDetailPanel } from "./check-detail";
import { checkPath, newestFirst, pagePath, readMonitoringChecks, sessionKey, sessionPath, usePolling, useResource } from "./data";
import { Heatmap } from "./heatmap";
import { readSchedule } from "./session-evidence";
import { AgentPanel, ReportsPanel, SessionMetrics, SessionOverview, SonarPanel } from "./session";
import { InvestigationHistory } from "./timeline";
import { Empty, label, Loading, quantity, RequestError } from "./ui";

function SelectedSession({ entry, refreshSessions }: { entry: SessionEntry; refreshSessions: () => Promise<void> }) {
  const base = sessionPath(entry);
  const [target, setTarget] = useState("");
  const [state, setState] = useState<CheckState | "">("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const overview = useResource<SessionDetail>(base);
  const page = useResource<CheckPage>(pagePath(base, offset, target, state));
  const detail = useResource<CheckDetail>(selected !== null ? checkPath(base, selected) : null);
  const data = overview.data;
  const scheduled = entry.kind === "overnight";
  const monitoring = useResource(scheduled ? `${base}/checks` : null, readMonitoringChecks);
  const unfiltered = useResource<CheckPage>(!scheduled && (target || state || offset) ? pagePath(base, 0, "", "") : null);
  const report = useResource<unknown>(scheduled && data?.reports.json ? `${base}/reports/json` : null);
  const schedule = useMemo(() => data && report.data ? readSchedule(report.data, data) : null, [data, report.data]);
  const checks = scheduled ? monitoring.data : target || state || offset ? unfiltered.data : page.data;
  const verified = data?.metrics.verified ? scheduled ? schedule?.verified.at(-1) : checks?.rows[0] : null;
  usePolling((data?.state ?? entry.state) === "running", overview.refresh, page.refresh, detail.refresh, monitoring.refresh, unfiltered.refresh);

  useEffect(() => { if (selected !== null) detailHeading.current?.focus(); }, [selected]);

  const clearCheck = () => { setSelected(null); trigger.current = null; };
  const close = () => {
    if (trigger.current?.isConnected) trigger.current.focus();
    clearCheck();
  };
  const selectCheck = (id: string, button: HTMLButtonElement) => {
    trigger.current = button;
    if (selected === id) detailHeading.current?.focus();
    else setSelected(id);
  };

  return <>
    <SessionOverview entry={entry} data={data} schedule={schedule} checks={checks} pending={overview.pending} refresh={() => {
      void Promise.all([refreshSessions(), overview.refresh(), page.refresh(), detail.refresh(), monitoring.refresh(), unfiltered.refresh(), report.refresh()]);
    }} />
    {overview.error && <RequestError error={overview.error} pending={overview.pending} retry={overview.refresh} stale={data !== null} />}
    {!data && !overview.error && <Loading>Loading session overview…</Loading>}
    {data && <SessionMetrics data={data} />}
    {data && data.metrics.verified > 0 && <section className="panel verified-spotlight" aria-labelledby="verified-heading">
      <div className="section-icon"><ShieldCheck size={20} aria-hidden="true" /></div>
      <div><h2 id="verified-heading">{quantity(data.metrics.verified, "verified repair")}</h2>
        <p>{verified ? `${verified.target} · ` : ""}Verification passed on a candidate. No patch was applied to the checkout.</p></div>
      {verified && <button className="button" type="button" aria-expanded={verified.id === selected}
        aria-controls={verified.id === selected ? "check-detail" : undefined}
        onClick={(event) => selectCheck(verified.id, event.currentTarget)}>View repair evidence <ArrowRight size={15} aria-hidden="true" /></button>}
    </section>}
    {data && <AgentPanel data={data} />}
    {scheduled && <Heatmap base={base} session={data} schedule={schedule} page={monitoring.data} error={monitoring.error} pending={monitoring.pending}
      refresh={monitoring.refresh} selected={selected} detail={detail.data} selectCheck={selectCheck} />}
    <InvestigationHistory standalone={!scheduled} locations={schedule?.locations} page={page.data} error={page.error} pending={page.pending}
      offset={offset} target={target} state={state} selected={selected} targets={data?.targets ?? []} refresh={page.refresh} selectCheck={selectCheck}
      selectOffset={(value) => { setOffset(value); clearCheck(); }}
      selectTarget={(value) => { setTarget(value); setOffset(0); clearCheck(); }}
      selectState={(value) => { setState(value); setOffset(0); clearCheck(); }} />
    {selected !== null && <CheckDetailPanel id={selected} data={detail.data} error={detail.error} pending={detail.pending}
      monitoringOnly={data?.mode === "monitor"} headingRef={detailHeading} refresh={detail.refresh} close={close} />}
    {data && <><SonarPanel data={data} /><ReportsPanel base={base} data={data} /></>}
  </>;
}

export function App() {
  const list = useResource<{ sessions: SessionEntry[] }>("/api/sessions");
  const [selection, setSelection] = useState<string | null>(null);
  const entries = newestFirst(list.data?.sessions ?? []);
  const current = entries.find((entry) => sessionKey(entry) === selection) ?? entries[0];
  const repeats = new Map<string, number>();
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.label}`;
    repeats.set(key, (repeats.get(key) ?? 0) + 1);
  }
  return <>
    <a className="skip-link" href="#content">Skip to dashboard content</a>
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand"><span className="brand-icon"><MoonStar size={23} strokeWidth={1.7} aria-hidden="true" /></span>
          <div><span className="brand-title">Night Shift</span><span className="brand-subtitle">You sleep. We reproduce, repair and verify.</span></div>
        </div>
        {entries.length > 0 && <label className="session-select"><span>Session</span><span className="select-shell">
          <select value={current ? sessionKey(current) : ""} onChange={(event) => setSelection(event.currentTarget.value)}>
            {entries.map((entry) => {
              const suffix = (repeats.get(`${entry.kind}:${entry.label}`) ?? 0) > 1 ? ` · ${entry.outcome ? label(entry.outcome) : label(entry.state)} · ${entry.id.slice(0, 8)}` : "";
              return <option key={sessionKey(entry)} value={sessionKey(entry)}>{entry.label} — {label(entry.kind)}{suffix}</option>;
            })}
          </select><ChevronDown aria-hidden="true" size={16} />
        </span></label>}
      </div>
    </header>
    <main className="dashboard" id="content" tabIndex={-1}>
      {list.error && <RequestError error={list.error} pending={list.pending} retry={list.refresh} stale={list.data !== null} />}
      {!list.data && !list.error && <Loading>Loading saved sessions…</Loading>}
      {list.data && entries.length === 0 && <section className="panel no-sessions" aria-labelledby="no-sessions-heading">
        <div className="section-icon"><Database size={18} aria-hidden="true" /></div><h1 id="no-sessions-heading">No saved sessions</h1>
        <Empty>Persisted overnight and standalone sessions will appear here when available.</Empty>
      </section>}
      {current && <SelectedSession key={sessionKey(current)} entry={current} refreshSessions={list.refresh} />}
    </main>
    <footer className="footer"><Database size={14} aria-hidden="true" /> Night Shift <span aria-hidden="true">/</span> Persisted session data</footer>
  </>;
}
