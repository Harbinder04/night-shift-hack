import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { RepairError } from "../repair/config.js";
import { decodeSnapshot, encodeSnapshot, type LocalSnapshot } from "../tools/local-snapshot.js";
import type { OrchestrationReport } from "../orchestration-types.js";
import type { InvestigationReport } from "../types.js";

export type Session = { id: string; key: string; start: number; deadline: number; cursor: number; ended: number | null; token: string | null };
export type Slot = { id: string; target: string; due: number; started: number | null; ended: number | null;
  state: "queued" | "running" | "completed" | "failed" | "missed"; snapshotId: string | null; revision: string | null;
  report: OrchestrationReport | null; failure: string | null; orchestrationId: string | null; investigationId: string | null };
export type SessionEvent = { sequence: number; timestamp: string; event: string; slot: string | null; data: Record<string, unknown> };
export type BudgetScope = { sessionId: string; sessionToken: string; slotId: string };
const ttlMs = 15_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** Call inside the existing repair-attempt transaction, before the request is sent. */
export function reserveOvernight(db: DatabaseSync, scope: BudgetScope, repairId: string, attempt: number, now: number) {
  const { sessionId, sessionToken, slotId } = scope;
  const row = db.prepare(`SELECT s.id FROM overnight_sessions s JOIN overnight_slots p ON p.session_id = s.id
    JOIN overnight_repair_claims c ON c.slot_id = p.id AND c.session_id = s.id
    WHERE s.id = ? AND s.token = ? AND s.lease_until > ? AND s.deadline > ? AND s.ended IS NULL AND p.id = ? AND p.state = 'running'
    AND s.budget > (SELECT COUNT(*) FROM overnight_requests r WHERE r.session_id = s.id)`).get(sessionId, sessionToken, now, now, slotId);
  if (!row) throw new RepairError("session_budget");
  db.prepare("INSERT INTO overnight_requests (session_id, slot_id, repair_id, attempt, reserved_at) VALUES (?, ?, ?, ?, ?)")
    .run(sessionId, slotId, repairId, attempt, now);
  insertEvent(db, sessionId, now, "repair.request_reserved", slotId, { repairId, attempt });
}

function insertEvent(db: DatabaseSync, id: string, now: number, event: string, slot: string | null, data: Record<string, unknown>) {
  db.prepare("INSERT INTO overnight_events (session_id, timestamp, event, slot_id, data) VALUES (?, ?, ?, ?, ?)")
    .run(id, iso(now), event, slot, JSON.stringify(data));
}

export class OvernightStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS overnight_sessions (
        id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, start INTEGER NOT NULL, deadline INTEGER NOT NULL,
        cursor INTEGER NOT NULL, budget INTEGER NOT NULL, ended INTEGER, token TEXT, lease_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS overnight_slots (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES overnight_sessions(id), target TEXT NOT NULL, due INTEGER NOT NULL,
        state TEXT NOT NULL, started INTEGER, ended INTEGER, snapshot_id TEXT REFERENCES source_snapshots(snapshot_id), revision TEXT,
        report TEXT, failure TEXT, orchestration_id TEXT REFERENCES orchestrations(orchestration_id), investigation_id TEXT REFERENCES runs(run_id),
        UNIQUE (session_id, target, due)
      );
      CREATE TABLE IF NOT EXISTS overnight_repair_claims (
        fingerprint TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES overnight_sessions(id), slot_id TEXT NOT NULL REFERENCES overnight_slots(id)
      );
      CREATE TABLE IF NOT EXISTS overnight_requests (
        session_id TEXT NOT NULL REFERENCES overnight_sessions(id), slot_id TEXT NOT NULL REFERENCES overnight_slots(id),
        repair_id TEXT NOT NULL, attempt INTEGER NOT NULL, reserved_at INTEGER NOT NULL, PRIMARY KEY(repair_id, attempt)
      );
      CREATE TABLE IF NOT EXISTS overnight_events (
        sequence INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES overnight_sessions(id), timestamp TEXT NOT NULL,
        event TEXT NOT NULL, slot_id TEXT, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS overnight_event_session ON overnight_events(session_id, sequence);
      CREATE INDEX IF NOT EXISTS overnight_request_session ON overnight_requests(session_id);
    `);
  }

  close() { this.db.close(); }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  claim(key: string, fingerprint: string, now: number, duration: number, budget: number): Session {
    return this.tx(() => {
      const previous = this.db.prepare("SELECT * FROM overnight_sessions WHERE key = ?").get(key);
      if (previous && previous.fingerprint !== fingerprint) throw new Error("Resume the overnight session with its original settings or choose a new key.");
      if (previous?.ended != null) return { id: String(previous.id), key, start: Number(previous.start), deadline: Number(previous.deadline),
        cursor: Number(previous.cursor), ended: Number(previous.ended), token: null };
      if (previous && Number(previous.lease_until) > now) throw new Error("The overnight session is already active.");
      const id = previous ? String(previous.id) : randomUUID();
      const token = randomUUID();
      if (!previous) this.db.prepare(`INSERT INTO overnight_sessions (id, key, fingerprint, start, deadline, cursor, budget) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(id, key, fingerprint, now, now + duration, now, budget);
      this.db.prepare("UPDATE overnight_sessions SET token = ?, lease_until = ? WHERE id = ?").run(token, now + ttlMs, id);
      insertEvent(this.db, id, now, previous ? "session.resumed" : "session.started", null, {});
      return { id, key, start: Number(previous?.start ?? now), deadline: Number(previous?.deadline ?? (now + duration)),
        cursor: Number(previous?.cursor ?? now), ended: null, token };
    });
  }

  renew(session: Session, now: number) {
    if (this.db.prepare("UPDATE overnight_sessions SET lease_until = ? WHERE id = ? AND token = ? AND lease_until > ? AND ended IS NULL")
      .run(now + ttlMs, session.id, session.token, now).changes !== 1) throw new Error("The overnight session lost its lease.");
  }

  private mutate<T>(session: Session, now: number, fn: () => T): T {
    return this.tx(() => { this.renew(session, now); return fn(); });
  }

  queue(session: Session, now: number, id: string, target: string, due: number) {
    return this.mutate(session, now, () => {
      const inserted = this.db.prepare("INSERT OR IGNORE INTO overnight_slots (id, session_id, target, due, state) VALUES (?, ?, ?, ?, 'queued')")
        .run(id, session.id, target, due).changes === 1;
      insertEvent(this.db, session.id, now, inserted ? "slot.queued" : "slot.duplicate", id, { target, due: iso(due) });
      return inserted;
    });
  }

  advance(session: Session, now: number, current: number, interval: number, targets: string[]) {
    this.mutate(session, now, () => {
      const row = this.db.prepare("SELECT cursor FROM overnight_sessions WHERE id = ?").get(session.id)!;
      const from = Number(row.cursor);
      const stale = this.db.prepare(`SELECT id, target, due FROM overnight_slots WHERE session_id = ? AND state = 'queued' AND due < ?`)
        .all(session.id, current);
      for (const slot of stale) {
        this.db.prepare("DELETE FROM overnight_slots WHERE id = ?").run(slot.id!);
        // A queued slot below the cursor was not part of the unplanned range.
        if (Number(slot.due) < from) insertEvent(this.db, session.id, now, "slot.missed", String(slot.id),
          { target: slot.target, due: iso(Number(slot.due)), count: 1 });
      }
      const skipped = Math.floor((current - from) / interval);
      if (skipped > 0) for (const target of targets) insertEvent(this.db, session.id, now, "slot.missed", null,
        { target, from: iso(from), through: iso(from + (skipped - 1) * interval), count: skipped });
      this.db.prepare("UPDATE overnight_sessions SET cursor = ? WHERE id = ?").run(current, session.id);
    });
    session.cursor = current;
  }

  setQueuedThrough(session: Session, now: number, next: number) {
    this.mutate(session, now, () => this.db.prepare("UPDATE overnight_sessions SET cursor = ? WHERE id = ?").run(next, session.id));
    session.cursor = next;
  }

  slots(id: string): Slot[] {
    return this.db.prepare(`SELECT id, target, due, started, ended, state, snapshot_id AS snapshotId, revision, failure, report, orchestration_id AS orchestrationId, investigation_id AS investigationId
      FROM overnight_slots WHERE session_id = ? ORDER BY due, target`).all(id).map((row) => ({ ...row,
        report: typeof row.report === "string" ? JSON.parse(row.report) : null } as Slot));
  }

  nextSlot(id: string, order: string[]): Slot | undefined {
    const row = this.db.prepare(`SELECT id, target, due, started, ended, state, snapshot_id AS snapshotId, revision, failure, report, orchestration_id AS orchestrationId, investigation_id AS investigationId
      FROM overnight_slots WHERE session_id = ? AND state IN ('running', 'queued')
      ORDER BY CASE WHEN state = 'running' THEN 0 ELSE 1 END, due, CASE target ${order.map((_, i) => `WHEN ? THEN ${i}`).join(" ")} END LIMIT 1`)
      .get(id, ...order);
    return row as Slot | undefined;
  }

  resumePinned(session: Session, now: number, slot: Slot) {
    this.mutate(session, now, () => {
      const row = this.db.prepare(`SELECT 1 FROM overnight_slots WHERE id = ? AND session_id = ?
        AND state = 'running' AND started IS NOT NULL AND snapshot_id = ?`).get(slot.id, session.id, slot.snapshotId);
      if (!row) throw new Error("Cannot resume an overnight investigation without its pinned source.");
      insertEvent(this.db, session.id, now, "investigation.resumed", slot.id, { target: slot.target });
    });
  }

  failUnpinned(session: Session, now: number) {
    this.mutate(session, now, () => {
      // Older versions could commit a start before capturing source. Keep the old
      // timestamps and events, but never attach today's checkout to that start.
      const slots = this.db.prepare(`UPDATE overnight_slots SET state = 'failed', ended = ?, failure = 'interrupted_before_source_pin'
        WHERE session_id = ? AND state = 'running' AND snapshot_id IS NULL RETURNING id, target`).all(now, session.id);
      for (const { id, target } of slots) {
        insertEvent(this.db, session.id, now, "investigation.failed", String(id), { target, failure: "interrupted_before_source_pin" });
      }
    });
  }

  failSnapshot(session: Session, now: number, slot: Slot) {
    this.mutate(session, now, () => {
      if (this.db.prepare(`UPDATE overnight_slots SET state = 'failed', ended = ?, failure = 'snapshot_unavailable'
        WHERE id = ? AND session_id = ? AND state = 'queued' AND snapshot_id IS NULL`).run(now, slot.id, session.id).changes !== 1) {
        throw new Error("Cannot record a source capture failure for an active investigation.");
      }
      insertEvent(this.db, session.id, now, "investigation.failed", slot.id, { target: slot.target, failure: "snapshot_unavailable" });
    });
  }

  link(session: Session, now: number, slot: Slot, orchestrationId: string) {
    this.mutate(session, now, () => {
      if (this.db.prepare("UPDATE overnight_slots SET orchestration_id = ? WHERE id = ? AND orchestration_id IS NULL")
        .run(orchestrationId, slot.id).changes === 1) return;
      if (this.db.prepare("SELECT orchestration_id FROM overnight_slots WHERE id = ?").get(slot.id)?.orchestration_id !== orchestrationId) {
        throw new Error("Overnight slot's workflow identity changed.");
      }
    });
  }

  observe(session: Session, now: number, slot: Slot, investigation: InvestigationReport, findings: string[]) {
    this.mutate(session, now, () => {
      const { runId, evidence, sonar } = investigation;
      if (this.db.prepare("UPDATE overnight_slots SET investigation_id = ? WHERE id = ? AND investigation_id IS NULL").run(runId, slot.id).changes === 1) {
        insertEvent(this.db, session.id, now, "diagnostic.observed", slot.id, { target: slot.target, investigationId: runId, outcome: evidence.outcome, findings });
        if (sonar) insertEvent(this.db, session.id, now, "sonar.observed", slot.id, { target: slot.target, availability: sonar.availability,
          analysisAt: sonar.analysisAt, qualityGate: sonar.qualityGate, reason: sonar.reason });
      } else if (this.db.prepare("SELECT investigation_id FROM overnight_slots WHERE id = ?").get(slot.id)?.investigation_id !== runId) {
        throw new Error("Overnight slot's investigation identity changed.");
      }
    });
  }

  investigation(id: string) {
    const row = this.db.prepare("SELECT report_json FROM runs WHERE run_id = ? AND status = 'succeeded'").get(id);
    return typeof row?.report_json === "string" ? JSON.parse(row.report_json) as InvestigationReport : null;
  }

  snapshot(id: string) {
    const row = this.db.prepare("SELECT contents_json FROM source_snapshots WHERE snapshot_id = ?").get(id);
    if (typeof row?.contents_json !== "string") throw new Error("Overnight pinned snapshot is missing.");
    return decodeSnapshot(id, row.contents_json);
  }

  pinAndStart(session: Session, now: number, slot: Slot, snapshot: LocalSnapshot, revision: string | null) {
    this.mutate(session, now, () => {
      const contents = encodeSnapshot(snapshot);
      this.db.prepare("INSERT OR IGNORE INTO source_snapshots (snapshot_id, contents_json) VALUES (?, ?)").run(snapshot.id, contents);
      if (this.db.prepare("SELECT contents_json FROM source_snapshots WHERE snapshot_id = ?").get(snapshot.id)?.contents_json !== contents) {
        throw new Error("Stored overnight snapshot does not match captured source.");
      }
      const previous = this.db.prepare(`SELECT snapshot_id FROM overnight_slots WHERE session_id = ? AND target = ? AND due < ?
        AND snapshot_id IS NOT NULL ORDER BY due DESC LIMIT 1`).get(session.id, slot.target, slot.due)?.snapshot_id;
      if (this.db.prepare(`UPDATE overnight_slots SET snapshot_id = ?, revision = ?, state = 'running', started = ?
        WHERE id = ? AND session_id = ? AND state = 'queued' AND snapshot_id IS NULL AND started IS NULL`)
        .run(snapshot.id, revision, now, slot.id, session.id).changes !== 1) throw new Error("Overnight snapshot can only start a queued investigation once.");
      insertEvent(this.db, session.id, now, previous == null ? "source.baseline" : previous === snapshot.id ? "source.unchanged" : "source.changed",
        slot.id, { target: slot.target, snapshot: snapshot.id, previous: previous ?? null });
      insertEvent(this.db, session.id, now, "investigation.started", slot.id, { target: slot.target });
    });
  }

  decideRepair(session: Session, now: number, slot: Slot, fingerprint: string) {
    return this.mutate(session, now, () => {
      const winner = this.db.prepare("SELECT slot_id FROM overnight_repair_claims WHERE fingerprint = ?").get(fingerprint);
      if (winner?.slot_id === slot.id) return null;
      const budget = this.db.prepare("SELECT budget FROM overnight_sessions WHERE id = ?").get(session.id)?.budget;
      const code = winner ? "duplicate_problem" : now >= session.deadline || this.requestCount(session.id) >= Number(budget) ? "session_budget" : null;
      if (!code) this.db.prepare("INSERT INTO overnight_repair_claims (fingerprint, session_id, slot_id) VALUES (?, ?, ?)").run(fingerprint, session.id, slot.id);
      insertEvent(this.db, session.id, now, code ? "repair.skipped" : "repair.selected", slot.id,
        { target: slot.target, fingerprint, reason: code, ...(winner ? { originalSlot: winner.slot_id } : {}) });
      return code;
    });
  }

  event(session: Session, now: number, event: string, slot: string | null, data: Record<string, unknown>) {
    this.mutate(session, now, () => insertEvent(this.db, session.id, now, event, slot, data));
  }

  requestCount(id: string) {
    return Number(this.db.prepare("SELECT COUNT(*) AS count FROM overnight_requests WHERE session_id = ?").get(id)?.count);
  }

  complete(session: Session, now: number, slot: Slot, report: OrchestrationReport | null, failure: string | null) {
    this.mutate(session, now, () => {
      if (this.db.prepare("UPDATE overnight_slots SET state = ?, ended = ?, report = ?, failure = ? WHERE id = ? AND state = 'running'")
        .run(report ? "completed" : "failed", now, report && JSON.stringify(report), failure, slot.id).changes !== 1) throw new Error("Overnight slot is not active.");
      this.db.prepare(`DELETE FROM overnight_repair_claims WHERE slot_id = ? AND NOT EXISTS
        (SELECT 1 FROM overnight_requests WHERE slot_id = ?)`).run(slot.id, slot.id);
      for (const { decision } of report?.recovery?.decisions ?? []) insertEvent(this.db, session.id, now, "repair.decision", slot.id,
        { target: slot.target, decision: decision.decision, classification: decision.classification, attempt: decision.attempt });
      if (report?.verification) insertEvent(this.db, session.id, now, "repair.verification", slot.id, { target: slot.target, outcome: report.verification.outcome });
      insertEvent(this.db, session.id, now, report && !failure ? "investigation.completed" : "investigation.failed", slot.id,
        { target: slot.target, outcome: report?.diagnostic.before ?? null, reportId: report?.orchestrationId ?? null, failure });
    });
  }

  stop(session: Session, now: number, finished: boolean) {
    this.mutate(session, now, () => {
      if (finished) {
        const unfinished = this.db.prepare("SELECT id, target FROM overnight_slots WHERE session_id = ? AND state = 'running'").all(session.id);
        for (const slot of unfinished) insertEvent(this.db, session.id, now, "investigation.failed", String(slot.id), { target: slot.target, failure: "session_deadline" });
        this.db.prepare(`DELETE FROM overnight_repair_claims WHERE session_id = ? AND NOT EXISTS
          (SELECT 1 FROM overnight_requests WHERE slot_id = overnight_repair_claims.slot_id)`).run(session.id);
        this.db.prepare("UPDATE overnight_slots SET state = 'failed', ended = ?, failure = 'session_deadline' WHERE session_id = ? AND state = 'running'").run(now, session.id);
      }
      this.db.prepare("UPDATE overnight_sessions SET ended = ?, token = NULL, lease_until = NULL WHERE id = ?")
        .run(finished ? now : null, session.id);
      insertEvent(this.db, session.id, now, finished ? "session.ended" : "session.paused", null, {});
    });
    session.ended = finished ? now : null;
  }

  events(id: string, after = 0): SessionEvent[] {
    return this.db.prepare(`SELECT sequence, timestamp, event, slot_id AS slot, data FROM overnight_events
      WHERE session_id = ? AND sequence > ? ORDER BY sequence`).all(id, after).map((row) => ({ ...row, data: JSON.parse(String(row.data)) } as SessionEvent));
  }
}
