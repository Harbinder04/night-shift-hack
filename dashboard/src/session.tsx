import { Activity, ArrowRight, BarChart3, CheckCheck, ChevronDown, Clock3, Download, FileCode2, FileText, Fingerprint, Layers3, Microscope, Radio, RefreshCw, ScanLine, ShieldCheck, Wrench, XCircle } from "lucide-react";
import type { AgentActivity, CheckPage, SessionDetail, SessionEntry, SonarObservation } from "../../src/dashboard/contract";
import { contextualOutcome, type Schedule, sessionSummary } from "./session-evidence";
import { Badge, CopyId, count, duration, Empty, label, quantity, TimeField } from "./ui";

export function SessionOverview({ entry, data, schedule, checks, pending, refresh }: {
  entry: SessionEntry; data: SessionDetail | null; schedule: Schedule; checks: CheckPage | null; pending: boolean; refresh: () => void;
}) {
  const state = data?.state ?? entry.state;
  const outcome = contextualOutcome(entry, data, checks);
  return <section className="overview panel" aria-labelledby="overview-heading">
    <div className="overview-main">
      <div className="eyebrow"><Radio size={14} aria-hidden="true" /> Session overview</div>
      <div className="overview-title"><h1 id="overview-heading">{data?.label ?? entry.label}</h1><Badge value={state} /></div>
      {data && <p className="overview-story">{sessionSummary(data, schedule, checks)}</p>}
      <div className="overview-meta">
        {data && <span>Mode: <strong>{data.mode === "monitor" ? "Monitoring only" : label(data.mode)}</strong></span>}
        <span>Outcome: <Badge value={outcome} /></span>
      </div>
      <div className="overview-id">{label(entry.kind)} <span aria-hidden="true">/</span> <CopyId value={entry.id} name="Session ID" /></div>
    </div>
    <div className="overview-side">
      <div className="overview-side-title"><Clock3 size={15} aria-hidden="true" /> Session timing
        <button className="button button-small overview-refresh" type="button" disabled={pending} onClick={refresh}><RefreshCw size={14} aria-hidden="true" /> Refresh</button>
      </div>
      <dl className="key-values overview-timing">
        <TimeField name="Started" value={data?.startedAt ?? entry.startedAt} />
        {data && data.elapsedMs !== null && <div><dt>Elapsed</dt><dd>{duration(data.elapsedMs)}</dd></div>}
        <TimeField name="Ended" value={data?.endedAt ?? null} />
        <TimeField name="Next check" value={data?.nextAt ?? null} />
        <TimeField name="Data as of" value={data?.asOf ?? null} />
      </dl>
      {data?.kind === "overnight" && <div className="schedule-progress">
        <div className="progress-caption"><strong id="progress-label">Investigations completed</strong><span className="mono">{count(data.metrics.investigations)}{schedule && ` / ${count(schedule.planned)}`}</span></div>
        {schedule ? <progress aria-labelledby="progress-label" value={data.metrics.investigations} max={schedule.planned} /> : <>
          {state === "running" && <progress aria-labelledby="progress-label" aria-describedby="progress-note" />}
          <p className="small muted" id="progress-note">The planned total is available when a schedule report is saved.</p>
        </>}
      </div>}
      {state === "running" && <div className="poll-note"><span className="live-dot" aria-hidden="true" /> Refreshing every 10 seconds</div>}
    </div>
  </section>;
}

const metrics = [
  { key: "packages", label: "Packages", icon: Layers3 },
  { key: "investigations", label: "Investigations", icon: Microscope },
  { key: "signatures", label: "Signatures", icon: Fingerprint },
  { key: "recurring", label: "Recurring", icon: Activity },
  { key: "verified", label: "Verified", icon: CheckCheck },
  { key: "failed", label: "Failed", icon: XCircle },
  { key: "missed", label: "Missed", icon: Clock3 },
] as const;

export function SessionMetrics({ data }: { data: SessionDetail }) {
  return <section className="metrics" aria-labelledby="metrics-heading">
    <h2 id="metrics-heading" className="sr-only">Session metrics</h2>
    <dl className="metric-grid">{metrics.map(({ key, label: name, icon: Icon }) => {
      const value = data.metrics[key];
      if (value === null || (key === "verified" && data.mode === "monitor" && value === 0)) return null;
      return <div className={`metric metric-${key}`} key={key}>
        <dt><Icon size={15} aria-hidden="true" />{name}</dt><dd>{count(value)}</dd>
      </div>;
    })}</dl>
  </section>;
}

const workflow = [
  { agent: "Investigator", title: "Investigator", icon: Microscope, action: "Reproduce" },
  { agent: "Repair", title: "Repair Agent", icon: Wrench, action: "Repair" },
  { agent: "Verifier", title: "Verifier", icon: ShieldCheck, action: "Verify" },
] as const;

const execution = { scripted: "Scripted · no live model", "live inference": "Live model", "local inference": "Local model", deterministic: "Deterministic checks" };
const skipReasons: Record<string, string> = {
  monitor_only: "Monitoring-only mode does not generate patches.",
  duplicate_problem: "A repair was already selected for this race signature.",
  session_budget: "The session reached its repair-call budget or scheduled end.",
  "No race detected": "The check did not detect a race to repair.",
};

function agentStatus(data: SessionDetail, role: AgentActivity["agent"], latest: AgentActivity | undefined, repair: AgentActivity | undefined) {
  const note = latest?.note;
  if (note && Object.hasOwn(skipReasons, note)) return { status: "skipped", reason: skipReasons[note] };
  if (latest && latest.state !== "not-recorded") return { status: latest.state, reason: latest.state === "skipped" ? "The saved workflow skipped this step." : null };
  if (note) return { status: "Awaiting evidence", reason: note };
  if (role !== "Investigator" && data.mode === "monitor") return { status: "skipped", reason: role === "Repair" ?
    skipReasons.monitor_only : "There was no patch to verify in monitoring-only mode." };
  if (role === "Verifier" && repair?.state === "skipped") return { status: "skipped", reason: "The saved workflow skipped repair, so it had no candidate to verify for that check." };
  return { status: null, reason: role === "Investigator" ? "No investigator activity is saved yet." :
    role === "Repair" ? "No repair attempt is saved for this session." : "No verification activity is saved for this session." };
}

export function AgentPanel({ data }: { data: SessionDetail }) {
  const { metrics, usage } = data;
  const repair = data.agents.find(({ agent }) => agent === "Repair");
  return <section className="panel workflow" aria-labelledby="agents-heading">
    <div className="panel-heading"><div className="section-icon"><Activity size={17} aria-hidden="true" /></div><div><h2 id="agents-heading">Agent workflow</h2><p>Session totals and the latest saved activity for each role</p></div></div>
    <ol className="workflow-cards">{workflow.map(({ agent, title, icon: Icon, action }, index) => {
      const latest = data.agents.find((activity) => activity.agent === agent);
      const { status, reason } = agentStatus(data, agent, latest, repair);
      const totals = agent === "Investigator" ? [quantity(metrics.investigations, "investigation completed", "investigations completed"),
        usage.scripted !== null && quantity(usage.scripted, "scripted call")] : agent === "Repair" ?
        data.mode !== "monitor" && [usage.liveRecorded !== null && quantity(usage.liveRecorded, "live call recorded", "live calls recorded"),
          usage.liveReserved !== null && quantity(usage.liveReserved, "live call reserved", "live calls reserved")] :
        (data.mode !== "monitor" || metrics.verified > 0) && [quantity(metrics.verified, "repair verified", "repairs verified")];
      const note = latest?.note;
      const verdict = agent === "Verifier" && note && ["VERIFIED", "REJECTED", "INCONCLUSIVE"].includes(note) ? note : null;
      return <li className={`workflow-card${agent === "Verifier" && metrics.verified > 0 ? " workflow-verified" : ""}`} key={agent}>
        <div className="eyebrow workflow-step"><Icon size={15} aria-hidden="true" /> 0{index + 1} / {action}</div>
        <h3>{title}</h3>
        {totals && <ul className="workflow-totals">{totals.filter((total): total is string => typeof total === "string").map((total) => <li key={total}>{total}</li>)}</ul>}
        {status && <div className="workflow-status"><Badge value={verdict ?? status} />{latest?.mode && status !== "skipped" && <span>{execution[latest.mode]}</span>}</div>}
        {reason && <p className="small muted saved-text">{reason}</p>}
        {latest && status && (latest.startedAt || latest.endedAt || (!reason && latest.target) || (!reason && note && !verdict)) && <details className="agent-record">
          <summary>Latest saved activity</summary>
          <dl className="key-values compact">
            {latest.target && <div><dt>Package</dt><dd className="mono">{latest.target}</dd></div>}
            <TimeField name="Started" value={latest.startedAt} /><TimeField name="Ended" value={latest.endedAt} />
          </dl>
          {note && !verdict && <p className="small muted saved-text">{reason ? note : label(note)}</p>}
        </details>}
        {index < workflow.length - 1 && <ArrowRight size={15} className="workflow-arrow" aria-hidden="true" />}
      </li>;
    })}</ol>
  </section>;
}

function SonarList({ observations }: { observations: SonarObservation[] }) {
  return <ul className="item-list">{observations.map((sonar, index) => <li key={index}>
    <div className="item-title"><h3 className="mono">{sonar.target}</h3><Badge value={sonar.state} /></div>
    <dl className="key-values compact">
      {sonar.gate && <div><dt>Quality gate</dt><dd><Badge value={sonar.gate} /></dd></div>}
      {sonar.revision && <div><dt>Revision</dt><dd>{label(sonar.revision)}</dd></div>}
      <TimeField name="Analysis" value={sonar.analysisAt} /><TimeField name="Retrieved" value={sonar.retrievedAt} />
    </dl>
    {sonar.reason && <p className="saved-text muted">{sonar.reason}</p>}
    {sonar.findings.length > 0 && <ul className="findings">{sonar.findings.map((finding, findingIndex) => <li key={findingIndex}>
      <span className="mono">{finding.file}{finding.line === null ? "" : `:${finding.line}`}</span> {finding.severity && <Badge value={finding.severity} />}
      <p className="small muted">{finding.key}{finding.correlation && ` · Correlation: ${finding.correlation}`}</p>
    </li>)}</ul>}
  </li>)}</ul>;
}

export function SonarPanel({ data }: { data: SessionDetail }) {
  const disabled = data.sonar.filter(({ state }) => state === "disabled");
  const absent = data.sonar.filter(({ state }) => state === "not-recorded");
  const observed = data.sonar.filter(({ state }) => state !== "disabled" && state !== "not-recorded");
  return <details className="panel disclosure" open={observed.length > 0}>
    <summary className="panel-heading"><span className="section-icon"><ScanLine size={17} aria-hidden="true" /></span><h2>SonarQube</h2>
      <span className="disclosure-meta">{observed.length ? "Saved observations" : disabled.length ? "Disabled" : "No observations saved"}</span><ChevronDown size={15} aria-hidden="true" />
    </summary>
    {observed.length > 0 && <SonarList observations={observed} />}
    {disabled.length > 0 && (disabled.length === data.sonar.length ?
      <Empty>{[...new Set(disabled.map(({ reason }) => reason).filter(Boolean))].join(" ") || "SonarQube was disabled for this session."}</Empty> :
      <Empty>SonarQube was disabled for {disabled.map(({ target }) => target).join(", ")}.</Empty>)}
    {(data.sonar.length === 0 || absent.length > 0) && <Empty>{observed.length || disabled.length ?
      `No observations saved for ${absent.map(({ target }) => target).join(", ")}.` : "No SonarQube observations recorded."}</Empty>}
  </details>;
}

const usage = [
  ["scripted", "Scripted calls"], ["liveReserved", "Live calls reserved"], ["liveRecorded", "Live calls recorded"], ["tokens", "Tokens recorded"], ["budget", "Live call budget"],
] as const;

export function ReportsPanel({ base, data }: { base: string; data: SessionDetail }) {
  const available = data.reports.json || data.reports.markdown;
  const fields = usage.filter(([key]) => data.usage[key] !== null && (data.mode !== "monitor" || key === "scripted"));
  return <section className="panel reports" aria-labelledby="reports-heading">
    <div className="panel-heading"><div className="section-icon"><FileText size={17} aria-hidden="true" /></div><div><h2 id="reports-heading">Morning report &amp; model usage</h2><p>Download persisted reports and review recorded usage</p></div></div>
    <div className="report-body">
      <div className="report-downloads">
        <h3><Download size={15} aria-hidden="true" /> Downloads {available && data.reports.interim && <Badge value="interim" />}</h3>
        {available ? <div className="download-actions">{(["markdown", "json"] as const).map((format) => {
          const name = format === "json" ? "JSON" : "Markdown";
          const Icon = format === "json" ? FileCode2 : FileText;
          return data.reports[format] ? <a key={format} className="button" href={`${base}/reports/${format}`} download><Icon size={15} aria-hidden="true" /> Download {name}</a> :
            <span key={format} className="button unavailable"><Icon size={15} aria-hidden="true" /> {name} unavailable</span>;
        })}</div> : <p className="small muted">No downloadable report has been published for this session.</p>}
        {available && data.reports.interim && <p className="muted small">This report is an interim snapshot, not a final report.</p>}
      </div>
      <div className="report-usage"><h3><BarChart3 size={15} aria-hidden="true" /> Model usage</h3>
        {fields.length ? <dl className="key-values">{fields.map(([key, name]) => <div key={key}><dt>{name}</dt><dd>{count(data.usage[key]!)}</dd></div>)}</dl> :
          <p className="small muted">No model usage is saved for this session.</p>}
      </div>
    </div>
  </section>;
}
