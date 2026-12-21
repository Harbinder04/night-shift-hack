import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SafeDirectory } from "../tools/safe-directory.js";
import { type Data, reportLimit } from "./evidence.js";

function report(column: string) {
  return `CASE WHEN length(${column}) <= ${reportLimit} THEN ${column} END`;
}

function field(column: string, path: string) {
  return `CASE WHEN length(${column}) <= ${reportLimit} AND json_valid(${column}) THEN json_extract(${column}, '${path}') END`;
}

export function readDatabase<T>(path: string, read: (db: EvidenceDatabase | null) => T): T {
  let parent: SafeDirectory | undefined;
  let db: DatabaseSync | undefined;
  try {
    parent = SafeDirectory.open(dirname(path));
    const filename = join(parent.path, basename(path));
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        const stat = lstatSync(`${filename}${suffix}`);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe SQLite state file.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!suffix) return read(null);
      }
    }
    db = new DatabaseSync(filename, { readOnly: true, allowExtension: false, timeout: 100 });
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN");
    const result = read(new EvidenceDatabase(db));
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (!parent && (error as NodeJS.ErrnoException).code === "ENOENT") return read(null);
    throw error;
  } finally {
    db?.close();
    parent?.close();
  }
}

export class EvidenceDatabase {
  private readonly tables: Set<unknown>;
  constructor(private readonly db: DatabaseSync) {
    this.tables = new Set(this.all("SELECT name FROM sqlite_schema WHERE type = 'table'").map((row) => row.name));
  }

  private all(sql: string, ...params: SQLInputValue[]): Data[] { return this.db.prepare(sql).all(...params); }
  private get(sql: string, ...params: SQLInputValue[]): Data | undefined { return this.db.prepare(sql).get(...params); }
  private columns(table: string) { return new Set(this.all("SELECT name FROM pragma_table_info(?)", table).map(({ name }) => name)); }

  sessions(sessionId?: string) {
    if (!this.tables.has("overnight_sessions")) return [];
    return this.all(`SELECT id, key, start, deadline, cursor, budget, ended, lease_until,
      (SELECT timestamp FROM overnight_events WHERE session_id = s.id ORDER BY sequence DESC LIMIT 1) AS last_at,
      (SELECT event FROM overnight_events WHERE session_id = s.id AND event LIKE 'session.%' ORDER BY sequence DESC LIMIT 1) AS last_state
      FROM overnight_sessions s ${sessionId ? "WHERE id = ?" : ""}`, ...(sessionId ? [sessionId] : []));
  }

  standalones(runId?: string) {
    const params = runId ? [runId] : [];
    const parent = this.tables.has("orchestrations");
    const slots = this.tables.has("overnight_slots");
    const orchestrations = parent ? this.all(`SELECT orchestration_id AS id, 'orchestration' AS type, run_key AS label, status, started_at,
      updated_at, completed_at, lease_expires_ms, final_outcome, investigation_id, repair_id, verification_id,
      ${runId ? report("report_json") : "NULL"} AS report FROM orchestrations o WHERE 1 = 1
      ${slots ? "AND NOT EXISTS (SELECT 1 FROM overnight_slots s WHERE s.orchestration_id = o.orchestration_id)" : ""}
      ${runId ? "AND o.orchestration_id = ?" : ""}`, ...params) : [];
    const investigations = this.tables.has("runs") ? this.all(`SELECT run_id AS id, 'investigation' AS type, status, created_at AS started_at,
      updated_at, lease_expires_ms, ${field("report_json", "$.evidence.outcome")} AS final_outcome,
      ${field("report_json", "$.evidence.localPackage.importPath")} AS label
      FROM runs r WHERE 1 = 1 ${parent ? "AND NOT EXISTS (SELECT 1 FROM orchestrations o WHERE o.investigation_id = r.run_id)" : ""}
      ${slots ? "AND NOT EXISTS (SELECT 1 FROM overnight_slots s WHERE s.investigation_id = r.run_id)" : ""}
      ${runId ? "AND r.run_id = ?" : ""}`, ...params) : [];
    return [...orchestrations, ...investigations];
  }

  slots(sessionId: string) {
    if (!this.tables.has("overnight_slots")) return [];
    return this.all(`SELECT id, target, due, started, ended, state, failure, orchestration_id, investigation_id,
      ${field("report", "$.diagnostic.before")} AS diagnostic, ${field("report", "$.verification.outcome")} AS verification_outcome,
      ${field("report", "$.verificationId")} AS verification_id, ${field("report", "$.repair.candidateId")} AS candidate_id,
      ${field("report", "$.sonar.observation")} AS sonar, ${field("report", "$.schemaVersion")} AS version,
      ${field("report", "$.repair.attempts[0].attempt")} AS first_attempt
      FROM overnight_slots WHERE session_id = ? ORDER BY due, target`, sessionId);
  }

  slotReport(sessionId: string, slotId: string) {
    return this.get(`SELECT ${report("report")} AS report FROM overnight_slots WHERE session_id = ? AND id = ?`, sessionId, slotId)?.report;
  }

  events(sessionId: string) {
    if (!this.tables.has("overnight_events")) return [];
    return this.all(`SELECT sequence, timestamp, event, slot_id AS slot,
      CASE WHEN length(data) <= 131072 THEN data END AS data FROM overnight_events WHERE session_id = ?
      AND event IN ('diagnostic.observed', 'slot.missed', 'investigation.failed', 'repair.skipped', 'sonar.observed') ORDER BY sequence`, sessionId);
  }

  requestCount(sessionId: string) {
    return this.tables.has("overnight_requests") ? Number(this.get("SELECT count(*) AS total FROM overnight_requests WHERE session_id = ?", sessionId)?.total) : null;
  }

  overnightUsage(sessionId: string) {
    const investigations = this.get(`SELECT sum(r.investigate_attempts) AS scripted FROM runs r WHERE r.run_id IN (
      SELECT coalesce(s.investigation_id, o.investigation_id) FROM overnight_slots s
      LEFT JOIN orchestrations o ON o.orchestration_id = s.orchestration_id WHERE s.session_id = ?)`, sessionId);
    const attempts = this.all(`SELECT a.actual_model IS NOT NULL AS has_model, a.status, a.usage_json FROM repair_attempts a
      JOIN overnight_requests r ON r.repair_id = a.repair_id AND r.attempt = a.attempt WHERE r.session_id = ?`, sessionId);
    return { scripted: investigations?.scripted, attempts };
  }

  orchestration(orchestrationId: string) {
    return this.get(`SELECT investigation_id, repair_id, verification_id, current_stage, lease_expires_ms, ${report("report_json")} AS report
      FROM orchestrations WHERE orchestration_id = ?`, orchestrationId);
  }

  investigation(runId: string) {
    return this.get(`SELECT status, lease_expires_ms, investigate_attempts, ${report("report_json")} AS report
      FROM runs WHERE run_id = ?`, runId);
  }

  investigationProgress(runId: string) {
    return this.get(`SELECT ${field("checkpoint_json", "$.state.nodes.diagnose.content")} AS diagnostic,
      ${field("checkpoint_json", "$.state.nodes.sonar.content.sonar")} AS sonar, completed_json, created_at
      FROM checkpoints WHERE run_id = ? ORDER BY seq DESC LIMIT 1`, runId);
  }

  repair(investigationId: string) {
    return this.get(`SELECT repair_id, status, lease_expires_ms, updated_at, ${report("report_json")} AS report FROM repairs WHERE investigation_run_id = ?`, investigationId);
  }

  attempts(repairId: string) {
    const columns = this.columns("repair_attempts");
    return this.all(`SELECT attempt, status, actual_model, usage_json, started_at, ended_at,
      ${columns.has("inference_mode") ? "inference_mode" : "NULL"} AS inference_mode,
      ${columns.has("candidate_id") ? "candidate_id" : "NULL"} AS candidate_id
      FROM repair_attempts WHERE repair_id = ? ORDER BY attempt`, repairId);
  }

  candidates(repairId: string) {
    return this.tables.has("repair_candidates") ? this.all(`SELECT candidate_id, attempt, fingerprint, validation, ${report("report_json")} AS report
      FROM repair_candidates WHERE repair_id = ? ORDER BY attempt`, repairId) : [];
  }

  verifications(repairId: string) {
    const candidate = this.columns("verification_runs").has("candidate_id");
    return this.all(`SELECT verification_id, lease_expires_ms, outcome, candidate_fingerprint, updated_at,
      ${candidate ? "candidate_id" : "NULL"} AS candidate_id, ${report("report_json")} AS report
      FROM verification_runs WHERE repair_id = ? ORDER BY created_at, verification_id`, repairId);
  }

  stages(verificationId: string) {
    return this.all(`SELECT ${report("result_json")} AS result FROM verification_stages WHERE verification_id = ? ORDER BY seq`, verificationId);
  }

  decisions(orchestrationId: string) {
    return this.tables.has("repair_decisions") ? this.all(`SELECT created_at, decision_json FROM repair_decisions WHERE orchestration_id = ? ORDER BY created_at, decision_key`, orchestrationId) : [];
  }
}
