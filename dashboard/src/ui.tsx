import { useId, useRef, useState, type ReactNode } from "react";
import { AlertCircle, ArrowRight, Copy, Minus } from "lucide-react";

export const NOT_RECORDED = "Not recorded";
export const checkStates = ["clean", "race", "failed", "missed", "queued", "running", "interrupted", "unknown"] as const;

const labels: Record<string, string> = { OK: "OK", WARN: "Warning", ERROR: "Error", NONE: "No gate", RACE_DETECTED: "Race detected", race: "Race detected" };
export function label(value: string | null): string {
  if (value === null) return NOT_RECORDED;
  const known = Object.hasOwn(labels, value) ? labels[value] : undefined;
  return known ?? value.replace(/[_-]/g, " ").toLowerCase().replace(/^\w/, (letter) => letter.toUpperCase());
}

const tones: Record<string, string> = {
  running: "green", clean: "green", CLEAN: "green", VERIFIED: "green", OK: "green", complete: "green", completed: "green", passed: "green", PASSED: "green", PASS: "green",
  race: "amber", RACE_DETECTED: "amber", partial: "amber", WARN: "amber", mismatch: "amber", paused: "amber", INCONCLUSIVE: "amber", missed: "amber",
  failed: "red", REJECTED: "red", ERROR: "red", TEST_FAILURE: "red", BUILD_FAILURE: "red", TIMEOUT: "red", TOOL_ERROR: "red", unavailable: "red",
};

export function Badge({ value }: { value: string | null }) {
  const tone = value && Object.hasOwn(tones, value) ? tones[value] : undefined;
  return <span className={`badge tone-${tone ?? "muted"}`}><span aria-hidden="true" className="badge-dot" />{label(value)}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty"><Minus size={15} aria-hidden="true" />{children}</p>;
}

export function Loading({ children }: { children: ReactNode }) {
  return <p className="empty" role="status">{children}</p>;
}

export function RequestError({ error, pending, retry, stale }: { error: string; pending: boolean; retry: () => void; stale?: boolean }) {
  return <div className="request-error" role="alert">
    <AlertCircle size={16} aria-hidden="true" />
    <div>{stale && <strong>Could not refresh; showing the last saved response. </strong>}{error}</div>
    <button type="button" className="button button-small" disabled={pending} onClick={retry}>Retry <ArrowRight size={13} aria-hidden="true" /></button>
  </div>;
}

export function ScrollFrame({ name, className, children }: { name: string; className: string; children: ReactNode }) {
  const id = useId();
  const frame = useRef<HTMLElement>(null);
  const instructionsId = `${id}-instructions`;
  return <>
    <div className="scroll-frame-controls">
      <button type="button" className="button button-small" aria-controls={id} aria-describedby={instructionsId}
        aria-label={`Focus scroll area: ${name}`} onClick={() => frame.current?.focus()}>Focus scroll area</button>
      <span id={instructionsId} className="sr-only">Use the arrow keys to scroll after focusing the area. Press Tab to continue.</span>
    </div>
    <section ref={frame} id={id} className={`scroll-frame ${className}`} aria-label={`${name}, scrollable`} tabIndex={-1}>
      {children}
    </section>
  </>;
}

const timeFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
export const validTime = (value: string | null) => value !== null && Number.isFinite(Date.parse(value));
export const formatTimestamp = (value: string) => `${timeFormat.format(new Date(value))} UTC`;

export function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{formatTimestamp(value)}</time>;
}

export function TimeField({ name, value }: { name: string; value: string | null }) {
  return value && validTime(value) ? <div><dt>{name}</dt><dd><Timestamp value={value} /></dd></div> : null;
}

export function ShortId({ value }: { value: string }) {
  return <code title={value}>{value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value}</code>;
}

export function CopyId({ value, name }: { value: string; name: string }) {
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(`${name} copied`);
    } catch {
      setMessage(`Could not copy ${name.toLowerCase()}`);
    }
  }
  return <span className="copy-id"><ShortId value={value} />
    <button className="button button-small copy-button" type="button" onClick={() => void copy()} aria-label={`Copy ${name.toLowerCase()}`} title={`Copy ${name.toLowerCase()}`}><Copy size={13} aria-hidden="true" /></button>
    <span role="status" className="small muted">{message}</span>
  </span>;
}

export function elapsed(start: string | null, end: string | null) {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function duration(value: number) {
  if (value < 1_000) return `${value} ms`;
  const seconds = Math.floor(value / 1_000);
  if (seconds < 60) return `${(value / 1_000).toFixed(value % 1_000 ? 1 : 0)} s`;
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? `${hours}h ${minutes}m ${seconds % 60}s` : `${minutes}m ${seconds % 60}s`;
}

const number = new Intl.NumberFormat("en-US");
export const count = (value: number) => number.format(value);
export const quantity = (value: number, noun: string, plural = `${noun}s`) => `${count(value)} ${value === 1 ? noun : plural}`;
