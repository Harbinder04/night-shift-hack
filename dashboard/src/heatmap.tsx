import { CalendarClock, ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { CheckDetail, CheckPage, CheckRow, SessionDetail } from "../../src/dashboard/contract";
import { checkPath, useResource } from "./data";
import { cellStates, type CellState, monitoringGrid } from "./monitoring";
import { persistedLocations, type Schedule } from "./session-evidence";
import { Empty, label, Loading, quantity, RequestError, Timestamp } from "./ui";

const intervalPage = 36;
const utcTime = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
const legend: CellState[] = ["clean", "race", "failed", "missed", "queued", "running", "interrupted", "unknown"];
type Hint = { key: string; row: CheckRow; at: number };

function Marker({ state }: { state: CellState }) {
  return <span className={`heat-marker heat-${state}`} aria-hidden="true">{cellStates[state].mark}</span>;
}

function CheckHint({ hint, locations, loading, failed }: { hint: Hint; locations: string[]; loading: boolean; failed: boolean }) {
  const { at, row } = hint;
  const scheduled = row.dueAt !== null;
  return <div className="heat-hint" id="check-tooltip" role="tooltip">
    <strong>{row.target} · {cellStates[row.state].label}</strong>
    <span>{scheduled ? "Due" : "Started"} <Timestamp value={new Date(at).toISOString()} />
      {scheduled && row.startedAt && <> · Started <Timestamp value={row.startedAt} /></>}
      {row.endedAt && <> · Ended <Timestamp value={row.endedAt} /></>}
    </span>
    {(row.failure || (row.diagnostic && label(row.diagnostic) !== cellStates[row.state].label)) &&
      <span>{[row.diagnostic && label(row.diagnostic), row.failure && label(row.failure)].filter(Boolean).join(" · ")}</span>}
    {row.count > 1 && <span>One saved record covers {quantity(row.count, "missed check")}.</span>}
    {locations.length > 0 ? <span>Source: <code>{locations.slice(0, 4).join(", ")}</code>{locations.length > 4 && ` and ${locations.length - 4} more in check details`}</span> :
      (row.diagnostic === "RACE_DETECTED" || row.state === "race") && <span>{loading ? "Loading saved source locations…" : failed ?
        "Source locations unavailable. Open check details to retry." : "No source locations saved for this check."}</span>}
  </div>;
}

export function Heatmap({ base, session, schedule, page, pending, error, refresh, selected, detail, selectCheck }: {
  base: string; session: SessionDetail | null; schedule: Schedule; page: CheckPage | null; pending: boolean; error: string | null;
  refresh: () => void; selected: string | null; detail: CheckDetail | null; selectCheck: (id: string, trigger: HTMLButtonElement) => void;
}) {
  const [focus, setFocus] = useState<Hint | null>(null);
  const [hover, setHover] = useState<Hint | null>(null);
  const [older, setOlder] = useState(0);
  const hint = hover ?? focus;
  const savedLocations = hint && (detail?.id === hint.row.id ? persistedLocations(detail.locations) : schedule?.locations.get(hint.row.id));
  const needsLocations = hint && (hint.row.state === "race" || hint.row.diagnostic === "RACE_DETECTED") && savedLocations === undefined && selected !== hint.row.id;
  const lookup = useResource<CheckDetail>(needsLocations ? checkPath(base, hint.row.id) : null);
  const locations = savedLocations ?? (lookup.data ? persistedLocations(lookup.data.locations) : []);
  const grid = page && (session || page.rows.length > 0) ? monitoringGrid(page, session, schedule) : null;
  const length = grid?.intervals.length ?? 0;
  const maxOlder = Math.max(0, Math.ceil(length / intervalPage) - 1);
  const windowEnd = length - Math.min(older, maxOlder) * intervalPage;
  const windowStart = Math.max(0, windowEnd - intervalPage);
  const dates = grid?.intervals.slice(windowStart, windowEnd) ?? [];
  function changeWindow(delta: number) {
    setFocus(null);
    setHover(null);
    setOlder(Math.min(maxOlder, Math.max(0, older + delta)));
  }
  return <section className="panel monitoring" aria-labelledby="monitoring-heading" onMouseLeave={() => setHover(null)}
    onKeyDown={(event) => { if (event.key === "Escape" && hint) { setFocus(null); setHover(null); } }}>
    <div className="panel-heading"><div className="section-icon"><CalendarClock size={17} aria-hidden="true" /></div>
      <div><h2 id="monitoring-heading">Monitoring timeline</h2><p>{schedule ? "Scheduled intervals by package" : "Intervals from the saved check records"} · UTC</p></div>
      {length > 0 && <span className="timeline-total mono">{quantity(length, "interval")}</span>}
    </div>
    {error && <RequestError error={error} pending={pending} retry={refresh} stale={page !== null} />}
    {!page && !error && <Loading>Loading monitoring intervals…</Loading>}
    {page && (!grid || !dates.length ? <Empty>No timed monitoring checks are saved yet.</Empty> : <>
      <ul className="heat-legend" aria-label="Timeline legend">{legend.map((state) => <li key={state}><Marker state={state} />{cellStates[state].label}</li>)}</ul>
      <div className="heatmap-frame scroll-frame" role="region" aria-label="Monitoring intervals, scrollable" tabIndex={0}>
        <table className="heatmap">
          <thead><tr><th scope="col" className="heat-target">Package</th>{dates.map((at) => <th key={at} scope="col"><time dateTime={new Date(at).toISOString()} title={new Date(at).toISOString()}>{utcTime.format(at)}</time></th>)}</tr></thead>
          <tbody>{grid.targets.map((target) => <tr key={target}><th scope="row" className="heat-target" title={target}>{target}</th>
            {dates.map((at) => {
              const checks = grid.rows.get(target)?.get(at);
              const blank = grid.isPlanned(target, at) ? "queued" : "no-evidence";
              return <td key={at}>{checks?.length ? <div className="heat-cell">{checks.map((row) => {
                const key = `${row.id}@${at}`;
                const info = { key, row, at };
                return <button className="heat-button" key={row.id} type="button" aria-label={`${target}: ${cellStates[row.state].label}, ${new Date(at).toISOString()}`}
                  aria-describedby={hint?.key === key ? "check-tooltip" : undefined} aria-expanded={row.id === selected}
                  aria-controls={row.id === selected ? "check-detail" : undefined}
                  onFocus={() => { setHover(null); setFocus(info); }} onBlur={() => setFocus(null)} onMouseEnter={() => setHover(info)}
                  onClick={(event) => { setFocus(null); setHover(null); selectCheck(row.id, event.currentTarget); }}><Marker state={row.state} /></button>;
              })}</div> : <span className="heat-blank" title={cellStates[blank].label} onMouseEnter={() => setHover(null)}><Marker state={blank} /><span className="sr-only">{cellStates[blank].label}</span></span>}</td>;
            })}</tr>)}</tbody>
        </table>
      </div>
      <div className="heat-notes small muted">
        {hint && <CheckHint hint={hint} locations={locations} loading={lookup.pending || (selected === hint.row.id && !detail)} failed={lookup.error !== null} />}
        <p>Scroll across intervals. Select a saved check for details. Blank cells have no saved result.</p>
        {grid.grouped && <p>Some missed checks are saved as groups; the first interval shows the count in check details.</p>}
        {grid.partial && <p>Showing the latest saved records. Older checks are available in Investigation history.</p>}
      </div>
      {maxOlder > 0 && <nav className="pagination" aria-label="Monitoring interval pages">
        <span className="small muted" role="status">Intervals {windowStart + 1}–{windowEnd} of {length}</span>
        <div><button type="button" className="button button-small" aria-disabled={older >= maxOlder} onClick={() => changeWindow(1)}><ChevronLeft size={15} aria-hidden="true" /> Earlier</button>
          <button type="button" className="button button-small" aria-disabled={older === 0} onClick={() => changeWindow(-1)}>Later <ChevronRight size={15} aria-hidden="true" /></button></div>
      </nav>}
    </>)}
  </section>;
}
