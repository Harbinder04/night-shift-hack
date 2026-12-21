import { ChevronDown, ChevronLeft, ChevronRight, ListFilter, ListTree } from "lucide-react";
import type { CheckPage, CheckState } from "../../src/dashboard/contract";
import { PAGE_SIZE } from "./data";
import { cellStates } from "./monitoring";
import { Badge, checkStates, count, duration, elapsed, Empty, label, Loading, quantity, RequestError, ShortId, Timestamp } from "./ui";

interface TimelineProps {
  standalone: boolean;
  locations?: Map<string, string[]> | undefined;
  page: CheckPage | null;
  error: string | null;
  pending: boolean;
  offset: number;
  target: string;
  targets: string[];
  state: CheckState | "";
  selected: string | null;
  refresh: () => void;
  selectTarget: (target: string) => void;
  selectState: (state: CheckState | "") => void;
  selectOffset: (offset: number) => void;
  selectCheck: (id: string, trigger: HTMLButtonElement) => void;
}

export function InvestigationHistory({ standalone, locations, page, error, pending, offset, target, targets, state, selected, refresh, selectTarget, selectState, selectOffset, selectCheck }: TimelineProps) {
  const hasPrevious = offset > 0;
  const hasNext = page !== null && offset + PAGE_SIZE < page.total;
  const range = page?.rows.length ? `${count(offset + 1)}–${count(offset + page.rows.length)} of ${count(page.total)}` :
    page ? `0 shown of ${count(page.total)}` : error ? "Page unavailable" : "Loading page";
  return <details className="panel disclosure timeline" open={standalone || undefined}>
    <summary className="panel-heading"><span className="section-icon"><ListTree size={17} aria-hidden="true" /></span>
      <h2>Investigation history</h2>
      {page && <span className="disclosure-meta">{quantity(page.total, "record")}</span>}
      <ChevronDown size={15} aria-hidden="true" />
    </summary>
    <div className="filters">
      <div className="filter-heading"><ListFilter size={15} aria-hidden="true" /> Filters</div>
      <label>Package <select value={target} onChange={(event) => selectTarget(event.currentTarget.value)}>
        <option value="">All packages</option>{[...new Set(target ? [...targets, target] : targets)].map((name) => <option value={name} key={name}>{name}</option>)}
      </select></label>
      <label>State <select value={state} onChange={(event) => selectState(event.currentTarget.value as CheckState | "")}>
        <option value="">All states</option>{checkStates.map((value) => <option value={value} key={value}>{cellStates[value].label}</option>)}
      </select></label>
    </div>
    {error && <RequestError error={error} pending={pending} retry={refresh} stale={page !== null} />}
    {!page && !error && <Loading>Loading package checks…</Loading>}
    {page && (page.rows.length === 0 ? <Empty>{target || state ? "No checks match these filters." : "No package checks recorded."}</Empty> :
      <div className="scroll-frame timeline-frame" role="region" aria-label="Package check results, scrollable" tabIndex={0}>
        <table className="timeline-table">
          <thead><tr><th scope="col">Package / check</th><th scope="col">Outcome</th><th scope="col">{standalone ? "Started" : "Due / started"} (UTC)</th><th scope="col">Duration</th></tr></thead>
          <tbody>{page.rows.map((row) => {
            const source = locations?.get(row.id);
            const timestamp = row.dueAt ?? row.startedAt;
            const runtime = elapsed(row.startedAt, row.endedAt);
            const outcome = row.state === "failed" && row.diagnostic === "RACE_DETECTED" ? "failed" : row.diagnostic ?? row.state;
            return <tr key={row.id} className={row.id === selected ? "selected-row" : undefined}>
              <td><button type="button" className="check-link" aria-expanded={row.id === selected}
                aria-controls={row.id === selected ? "check-detail" : undefined}
                onClick={(event) => selectCheck(row.id, event.currentTarget)}><span>{row.target}</span><span className="check-id"><ShortId value={row.id} /></span></button>
                {source?.length ? <div className="history-source mono" title={source.join(", ")}>{source[0]}{source.length > 1 && ` +${source.length - 1}`}</div> : null}</td>
              <td><Badge value={outcome === "queued" ? "Pending" : outcome} />
                {row.failure && <span className="cell-note" title={row.failure}>{label(row.failure)}</span>}
                {row.count > 1 && <span className="cell-note">{quantity(row.count, "check")} in this record</span>}</td>
              <td>{timestamp && <span className="cell-time"><Timestamp value={timestamp} /></span>}</td>
              <td className="mono">{runtime === null ? <span aria-label="Duration unavailable">—</span> : duration(runtime)}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>)}
    <nav className="pagination" aria-label="Check pages">
      <span className="muted small" role="status">{range}</span>
      <div><button type="button" className="button button-small" aria-disabled={!hasPrevious} onClick={() => { if (hasPrevious) selectOffset(Math.max(0, offset - PAGE_SIZE)); }}><ChevronLeft size={15} aria-hidden="true" /> Previous</button>
        <button type="button" className="button button-small" aria-disabled={!hasNext} onClick={() => { if (hasNext) selectOffset(offset + PAGE_SIZE); }}>Next <ChevronRight size={15} aria-hidden="true" /></button></div>
    </nav>
  </details>;
}
