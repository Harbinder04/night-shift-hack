import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import type { ChildStage, OrchestrationReport, OrchestrationStage } from "../orchestration-types.js";
import { reserveOvernight, type BudgetScope } from "../overnight/store.js";
import { RepairError } from "../repair/config.js";
import type { RetryDecision, RetryWindow } from "../repair/recovery.js";
import { decodeSnapshot, encodeSnapshot, type LocalSnapshot } from "../tools/local-snapshot.js";
import type {
  InvestigationReport, RepairGeneration, RepairModelReceipt, RepairOutput, RepairReport,
  VerificationReport, VerificationStageResult, WorkflowStage,
} from "../types.js";

export type Lease = { runId: string; token: string };
type RunIdentity = { key: string; workflowVersion: string; fixtureDigest: string; configFingerprint: string; snapshot?: LocalSnapshot };
type SavedCheckpoint = { omegaRunId: string; checkpoint: AgentWorkflowCheckpoint };
type RepairIdentity = { investigationRunId: string; workflowVersion: string; provider: string; requestedModel: string };
type VerificationIdentity = {
  repairId: string;
  key: string;
  inputSeal: string;
  candidateFingerprint: string | null;
  configJson: string;
  workflowVersion: string;
  expectedId?: string;
  candidateId?: string;
};
export type OrchestrationIdentity = {
  key: string; runKey: string; workflowVersion: string; sourceFingerprint: string; configurationFingerprint: string;
};
export type OrchestrationProgress = {
  orchestrationId: string; startedAt: string; invocation: number;
  investigationId: string | null; repairId: string | null; verificationId: string | null;
  completedStages: OrchestrationStage[];
};
export type RepairAttempt = RepairModelReceipt & {
  attempt: number; status: string; startedAt: string; endedAt: string | null;
  mode: "live" | "offline" | "unknown"; candidateId: string | null; automatic: boolean;
  window?: RetryWindow; syntaxLocation?: { line: number; column: number };
};
export type CandidateRecord = {
  id: string; repairId: string; attempt: number; fingerprint: string; validation: string; source: string; report?: RepairReport;
};
export class WorkflowBusyError extends Error {}
export class VerificationIdentityChanged extends Error {}
const childIdColumn = { investigate: "investigation_id", repair: "repair_id", verify: "verification_id" } as const;
const iso = () => new Date().toISOString();

export class CheckpointStore {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly leaseMs = 15_000) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        run_key TEXT NOT NULL UNIQUE,
        workflow_version TEXT NOT NULL,
        fixture_digest TEXT NOT NULL,
        config_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
        invocations INTEGER NOT NULL DEFAULT 0,
        diagnose_attempts INTEGER NOT NULL DEFAULT 0,
        investigate_attempts INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_ms INTEGER,
        report_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        seq INTEGER NOT NULL,
        omega_run_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        completed_json TEXT NOT NULL,
        next_json TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      );
      CREATE TABLE IF NOT EXISTS repairs (
        repair_id TEXT PRIMARY KEY,
        investigation_run_id TEXT NOT NULL UNIQUE REFERENCES runs(run_id),
        workflow_version TEXT NOT NULL,
        provider TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_ms INTEGER,
        report_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repair_checkpoints (
        repair_id TEXT NOT NULL REFERENCES repairs(repair_id),
        seq INTEGER NOT NULL,
        omega_run_id TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (repair_id, seq)
      );
      CREATE TABLE IF NOT EXISTS repair_attempts (
        repair_id TEXT NOT NULL REFERENCES repairs(repair_id),
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        actual_model TEXT,
        finish_reason TEXT,
        usage_json TEXT,
        output_json TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        PRIMARY KEY (repair_id, attempt)
      );
      CREATE TABLE IF NOT EXISTS verification_runs (
        verification_id TEXT PRIMARY KEY,
        repair_id TEXT NOT NULL REFERENCES repairs(repair_id),
        identity_key TEXT NOT NULL,
        input_seal TEXT NOT NULL,
        candidate_fingerprint TEXT,
        config_json TEXT NOT NULL,
        workflow_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'interrupted', 'completed')),
        lease_token TEXT,
        lease_expires_ms INTEGER,
        outcome TEXT CHECK (outcome IN ('VERIFIED', 'REJECTED', 'INCONCLUSIVE')),
        report_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (identity_key, input_seal)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS verification_active_repair
        ON verification_runs(repair_id) WHERE lease_token IS NOT NULL;
      CREATE TABLE IF NOT EXISTS verification_checkpoints (
        verification_id TEXT NOT NULL REFERENCES verification_runs(verification_id),
        seq INTEGER NOT NULL,
        omega_run_id TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (verification_id, seq)
      );
      CREATE TABLE IF NOT EXISTS verification_stages (
        verification_id TEXT NOT NULL REFERENCES verification_runs(verification_id),
        stage TEXT NOT NULL,
        seq INTEGER NOT NULL,
        result_json TEXT NOT NULL,
        PRIMARY KEY (verification_id, stage),
        FOREIGN KEY (verification_id, seq) REFERENCES verification_checkpoints(verification_id, seq)
      );
      CREATE TABLE IF NOT EXISTS orchestrations (
        orchestration_id TEXT PRIMARY KEY,
        identity_key TEXT NOT NULL UNIQUE,
        run_key TEXT NOT NULL,
        workflow_version TEXT NOT NULL,
        source_fingerprint TEXT NOT NULL,
        config_fingerprint TEXT NOT NULL,
        investigation_id TEXT REFERENCES runs(run_id),
        repair_id TEXT REFERENCES repairs(repair_id),
        verification_id TEXT REFERENCES verification_runs(verification_id),
        status TEXT NOT NULL CHECK (status IN ('running', 'interrupted', 'completed')),
        current_stage TEXT NOT NULL CHECK (current_stage IN ('investigate', 'repair', 'verify', 'report', 'done')),
        completed_json TEXT NOT NULL DEFAULT '[]',
        final_outcome TEXT CHECK (final_outcome IN ('CLEAN', 'VERIFIED', 'REJECTED', 'INCOMPLETE', 'INCONCLUSIVE')),
        invocations INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        lease_expires_ms INTEGER,
        report_json TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS orchestration_active_label
        ON orchestrations(run_key, source_fingerprint) WHERE lease_token IS NOT NULL;
      CREATE TABLE IF NOT EXISTS orchestration_checkpoints (
        orchestration_id TEXT NOT NULL REFERENCES orchestrations(orchestration_id),
        seq INTEGER NOT NULL,
        omega_run_id TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (orchestration_id, seq)
      );
    `);
    const hasFinishReason = () => this.db.prepare("PRAGMA table_info(repair_attempts)").all().some((column) => column.name === "finish_reason");
    if (!hasFinishReason()) this.transaction(() => {
      // Recheck under the write lock: another CLI may have added the column after our first read.
      if (!hasFinishReason()) this.db.exec("ALTER TABLE repair_attempts ADD COLUMN finish_reason TEXT");
    });
    const hasVerificationStatus = () => this.db.prepare("PRAGMA table_info(repairs)").all()
      .some((column) => column.name === "verification_status");
    if (!hasVerificationStatus()) this.transaction(() => {
      if (!hasVerificationStatus()) this.db.exec(`ALTER TABLE repairs ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (verification_status IN ('PENDING', 'VERIFIED', 'REJECTED', 'INCONCLUSIVE'))`);
    });
    this.migrateRecovery();
    this.migrateSnapshots();
  }

  private migrateSnapshots() {
    const ready = () => Number(this.db.prepare("PRAGMA user_version").get()?.user_version) >= 6;
    if (ready()) return;
    this.transaction(() => {
      if (ready()) return;
      this.db.exec("CREATE TABLE IF NOT EXISTS source_snapshots (snapshot_id TEXT PRIMARY KEY, contents_json TEXT NOT NULL)");
      if (!this.db.prepare("PRAGMA table_info(runs)").all().some((row) => row.name === "snapshot_id")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN snapshot_id TEXT REFERENCES source_snapshots(snapshot_id)");
      }
      this.db.exec("PRAGMA user_version = 6");
    });
  }

  private migrateRecovery() {
    if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) > 6) throw new Error("Night Shift database schema is newer than this CLI.");
    const has = (table: string, column: string) => this.db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
    const ready = () => Number(this.db.prepare("PRAGMA user_version").get()?.user_version) >= 5 &&
      has("repair_attempts", "projection_json") && has("repair_checkpoints", "attempt") &&
      has("verification_runs", "candidate_id") && has("orchestrations", "manual_required");
    if (ready()) return;
    this.transaction(() => {
      if (ready()) return;
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS repair_candidates (
          candidate_id TEXT PRIMARY KEY, repair_id TEXT NOT NULL REFERENCES repairs(repair_id), attempt INTEGER NOT NULL,
          fingerprint TEXT NOT NULL, validation TEXT NOT NULL, source TEXT NOT NULL, report_json TEXT,
          UNIQUE (repair_id, fingerprint), FOREIGN KEY (repair_id, attempt) REFERENCES repair_attempts(repair_id, attempt)
        );
        CREATE TABLE IF NOT EXISTS repair_decisions (
          orchestration_id TEXT NOT NULL REFERENCES orchestrations(orchestration_id),
          decision_key TEXT NOT NULL, decision_json TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (orchestration_id, decision_key)
        );
        CREATE TABLE IF NOT EXISTS orchestration_repair_slots (
          orchestration_id TEXT NOT NULL REFERENCES orchestrations(orchestration_id), slot TEXT NOT NULL, attempt INTEGER NOT NULL,
          PRIMARY KEY (orchestration_id, slot)
        );
        CREATE TABLE IF NOT EXISTS orchestration_candidate_checks (
          orchestration_id TEXT NOT NULL REFERENCES orchestrations(orchestration_id),
          candidate_id TEXT NOT NULL REFERENCES repair_candidates(candidate_id),
          verification_id TEXT NOT NULL REFERENCES verification_runs(verification_id),
          PRIMARY KEY (orchestration_id, candidate_id)
        );
      `);
      const add = (table: string, name: string, definition: string) => {
        if (!has(table, name)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        }
      };
      add("repair_attempts", "projection_json", "TEXT");
      add("repair_attempts", "candidate_id", "TEXT REFERENCES repair_candidates(candidate_id)");
      add("repair_attempts", "inference_mode", "TEXT NOT NULL DEFAULT 'unknown'");
      add("repair_attempts", "automatic", "INTEGER NOT NULL DEFAULT 0");
      add("repair_attempts", "retry_json", "TEXT");
      add("repair_attempts", "syntax_location_json", "TEXT");
      add("repair_checkpoints", "attempt", "INTEGER NOT NULL DEFAULT 0");
      add("verification_runs", "candidate_id", "TEXT REFERENCES repair_candidates(candidate_id)");
      add("orchestrations", "manual_required", "INTEGER NOT NULL DEFAULT 0");
      // Only backfill when upgrading; schema repair on an already-upgraded database must not mutate historical inputs.
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 5) this.db.exec(`
        INSERT OR IGNORE INTO repair_candidates (candidate_id, repair_id, attempt, fingerprint, validation, source, report_json)
        SELECT r.repair_id, r.repair_id, a.attempt, json_extract(r.report_json, '$.candidateSourceFingerprint'),
          'valid', json_extract(r.report_json, '$.candidateSource'), r.report_json FROM repairs r
        JOIN repair_attempts a ON a.repair_id = r.repair_id AND a.status = 'succeeded'
        WHERE r.status = 'succeeded' AND json_valid(r.report_json) AND json_valid(a.output_json)
          AND a.ended_at = json_extract(r.report_json, '$.generatedAt')
          AND json_type(r.report_json, '$.candidateSourceFingerprint') = 'text'
          AND json_extract(a.output_json, '$.candidateSource') = json_extract(r.report_json, '$.candidateSource');
        UPDATE repair_attempts AS a SET candidate_id = a.repair_id WHERE a.candidate_id IS NULL AND EXISTS (
          SELECT 1 FROM repair_candidates c WHERE c.candidate_id = a.repair_id AND c.attempt = a.attempt);
        UPDATE verification_runs AS v SET candidate_id = v.repair_id WHERE v.candidate_id IS NULL AND EXISTS (
          SELECT 1 FROM repair_candidates c WHERE c.candidate_id = v.repair_id AND c.fingerprint = v.candidate_fingerprint);
        UPDATE repair_attempts SET inference_mode = 'live' WHERE inference_mode = 'unknown' AND repair_id IN (
          SELECT repair_id FROM repairs WHERE provider = 'openrouter');
        PRAGMA user_version = 5;
      `);
    });
  }

  close() { this.db.close(); }

  finishedOrchestration(id: string): OrchestrationReport | undefined {
    const row = this.db.prepare("SELECT report_json FROM orchestrations WHERE orchestration_id = ? AND status = 'completed'").get(id);
    return typeof row?.report_json === "string" ? JSON.parse(row.report_json) as OrchestrationReport : undefined;
  }

  archivedOrchestration(key: string): OrchestrationReport | undefined {
    const row = this.db.prepare("SELECT report_json FROM orchestrations WHERE identity_key = ? AND status = 'completed'").get(key);
    return typeof row?.report_json === "string" ? JSON.parse(row.report_json) as OrchestrationReport : undefined;
  }

  claimOrchestration(identity: OrchestrationIdentity): { lease: Lease } | { report: OrchestrationReport } {
    return this.transaction(() => {
      const { key, runKey, sourceFingerprint, configurationFingerprint, workflowVersion } = identity;
      const row = this.db.prepare(`SELECT orchestration_id, status, report_json FROM orchestrations WHERE identity_key = ?`).get(key);
      if (row?.status === "completed") return { report: JSON.parse(String(row.report_json)) as OrchestrationReport };
      const now = Date.now();
      const active = this.db.prepare(`SELECT 1 FROM orchestrations WHERE run_key = ? AND source_fingerprint = ? AND lease_expires_ms > ?`)
        .get(runKey, sourceFingerprint, now);
      if (active) throw new WorkflowBusyError("This night-shift run is already active. Try again after its lease expires.");
      this.db.prepare(`UPDATE orchestrations SET status = 'interrupted', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
        WHERE run_key = ? AND source_fingerprint = ? AND lease_token IS NOT NULL`).run(iso(), runKey, sourceFingerprint);
      const runId = row ? String(row.orchestration_id) : randomUUID();
      const token = randomUUID();
      if (!row) {
        const started = iso();
        this.db.prepare(`INSERT INTO orchestrations (orchestration_id, identity_key, run_key, workflow_version, source_fingerprint,
          config_fingerprint, status, current_stage, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'running', 'investigate', ?, ?)`)
          .run(runId, key, runKey, workflowVersion, sourceFingerprint, configurationFingerprint, started, started);
      }
      this.db.prepare(`UPDATE orchestrations SET status = 'running', invocations = invocations + 1,
        lease_token = ?, lease_expires_ms = ?, updated_at = ? WHERE orchestration_id = ?`)
        .run(token, now + this.leaseMs, iso(), runId);
      return { lease: { runId, token } };
    });
  }

  renewOrchestration(lease: Lease) {
    const now = Date.now();
    const updated = this.db.prepare(`UPDATE orchestrations SET lease_expires_ms = ?, updated_at = ?
      WHERE orchestration_id = ? AND lease_token = ? AND lease_expires_ms > ?`)
      .run(now + this.leaseMs, iso(), lease.runId, lease.token, now);
    if (updated.changes !== 1) throw new Error("Orchestration lost its run lease.");
  }

  linkOrchestrationChild(lease: Lease, stage: ChildStage, id: string) {
    this.transaction(() => {
      this.renewOrchestration(lease);
      const column = childIdColumn[stage];
      const updated = this.db.prepare(`UPDATE orchestrations SET ${column} = ? WHERE orchestration_id = ?
        AND (${column} IS NULL OR ${column} = ?)`).run(id, lease.runId, id);
      if (updated.changes !== 1) throw new Error("Orchestration child identity changed.");
    });
  }

  linkOrchestrationCheck(lease: Lease, candidateId: string, verificationId: string) {
    this.transaction(() => {
      this.renewOrchestration(lease);
      this.db.prepare(`INSERT OR IGNORE INTO orchestration_candidate_checks (orchestration_id, candidate_id, verification_id) VALUES (?, ?, ?)`)
        .run(lease.runId, candidateId, verificationId);
      if (this.orchestrationCheck(lease.runId, candidateId) !== verificationId) throw new Error("Orchestration verification identity changed.");
      this.db.prepare(`UPDATE orchestrations SET verification_id = COALESCE(verification_id, ?) WHERE orchestration_id = ?`)
        .run(verificationId, lease.runId);
    });
  }

  orchestrationCheck(id: string, candidateId: string): string | undefined {
    return this.db.prepare(`SELECT verification_id FROM orchestration_candidate_checks WHERE orchestration_id = ? AND candidate_id = ?`)
      .get(id, candidateId)?.verification_id as string | undefined;
  }

  candidateVerifications(repairId: string) {
    return this.db.prepare(`SELECT verification_id, candidate_id, outcome FROM verification_runs WHERE repair_id = ? ORDER BY rowid`)
      .all(repairId).map((row) => ({ id: String(row.verification_id), candidateId: String(row.candidate_id ?? repairId),
        outcome: row.outcome as VerificationReport["outcome"] | null }));
  }

  orchestrationProgress(id: string): OrchestrationProgress {
    const row = this.db.prepare(`SELECT orchestration_id, started_at, invocations, investigation_id, repair_id,
      verification_id, completed_json FROM orchestrations WHERE orchestration_id = ?`).get(id)!;
    return {
      orchestrationId: String(row.orchestration_id), startedAt: String(row.started_at), invocation: Number(row.invocations),
      investigationId: row.investigation_id as string | null, repairId: row.repair_id as string | null,
      verificationId: row.verification_id as string | null, completedStages: JSON.parse(String(row.completed_json)) as OrchestrationStage[],
    };
  }

  latestOrchestration(id: string): SavedCheckpoint | undefined {
    const row = this.db.prepare(`SELECT omega_run_id, checkpoint_json FROM orchestration_checkpoints
      WHERE orchestration_id = ? ORDER BY seq DESC LIMIT 1`).get(id);
    if (row) return { omegaRunId: String(row.omega_run_id), checkpoint: JSON.parse(String(row.checkpoint_json)) as AgentWorkflowCheckpoint };
    return undefined;
  }

  saveOrchestration(lease: Lease, saved: SavedCheckpoint, current: OrchestrationStage | "done",
    completed: OrchestrationStage[], report?: OrchestrationReport) {
    this.transaction(() => {
      this.renewOrchestration(lease);
      // An incomplete repair report is durable, but not a resume point past the blocked repair.
      if (!report?.resumable) this.db.prepare(`INSERT INTO orchestration_checkpoints (orchestration_id, seq, omega_run_id, checkpoint_json, created_at)
        VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM orchestration_checkpoints WHERE orchestration_id = ?), ?, ?, ?)`)
        .run(lease.runId, lease.runId, saved.omegaRunId, JSON.stringify(saved.checkpoint), saved.checkpoint.createdAt);
      this.db.prepare(`UPDATE orchestrations SET current_stage = ?, completed_json = ?, updated_at = ? WHERE orchestration_id = ?`)
        .run(current, JSON.stringify(completed), iso(), lease.runId);
      if (report) this.db.prepare(`UPDATE orchestrations SET status = ?, report_json = ?, final_outcome = ?, completed_at = ?,
        manual_required = MAX(manual_required, ?), lease_token = NULL, lease_expires_ms = NULL WHERE orchestration_id = ?`)
        .run(report.resumable ? "interrupted" : "completed", JSON.stringify(report), report.resumable ? null : report.outcome,
          report.completedAt, Number(report.resumable), lease.runId);
    });
  }

  interruptOrchestration(lease: Lease) {
    this.db.prepare(`UPDATE orchestrations SET status = 'interrupted', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
      WHERE orchestration_id = ? AND lease_token = ?`).run(iso(), lease.runId, lease.token);
  }

  investigationReport(id: string): InvestigationReport | undefined {
    const row = this.db.prepare(`SELECT report_json FROM runs WHERE run_id = ? AND status = 'succeeded'`).get(id);
    return typeof row?.report_json === "string" ? JSON.parse(row.report_json) as InvestigationReport : undefined;
  }

  repairAttempts(id: string): RepairAttempt[] {
    return this.db.prepare(`SELECT attempt, status, actual_model, usage_json, finish_reason, started_at, ended_at,
      candidate_id, inference_mode, automatic, retry_json, syntax_location_json FROM repair_attempts
      WHERE repair_id = ? ORDER BY attempt`).all(id).map((row) => ({
      attempt: Number(row.attempt), status: String(row.status), actualModel: row.actual_model as string | null,
      usage: typeof row.usage_json === "string" ? JSON.parse(row.usage_json) : null,
      ...(typeof row.finish_reason === "string" ? { finishReason: row.finish_reason } : {}),
      startedAt: String(row.started_at), endedAt: row.ended_at as string | null, candidateId: row.candidate_id as string | null,
      mode: row.inference_mode as RepairAttempt["mode"], automatic: row.automatic === 1,
      ...(typeof row.retry_json === "string" ? { window: JSON.parse(row.retry_json) } : {}),
      ...(typeof row.syntax_location_json === "string" ? { syntaxLocation: JSON.parse(row.syntax_location_json) } : {}),
    }));
  }

  repairIdForInvestigation(id: string): string | undefined {
    return this.db.prepare("SELECT repair_id FROM repairs WHERE investigation_run_id = ?").get(id)?.repair_id as string | undefined;
  }

  orchestrationTarget(lease: Lease, slot: string, target: number, advanceFrom?: number): number {
    return this.transaction(() => {
      this.renewOrchestration(lease);
      this.db.prepare(`INSERT INTO orchestration_repair_slots (orchestration_id, slot, attempt) VALUES (?, ?, ?)
        ON CONFLICT (orchestration_id, slot) DO UPDATE SET attempt = excluded.attempt WHERE attempt = ?`)
        .run(lease.runId, slot, target, advanceFrom ?? null);
      return Number(this.db.prepare(`SELECT attempt FROM orchestration_repair_slots WHERE orchestration_id = ? AND slot = ?`)
        .get(lease.runId, slot)?.attempt);
    });
  }

  saveRetryDecision(lease: Lease, key: string, decision: RetryDecision): RetryDecision {
    return this.transaction(() => {
      this.renewOrchestration(lease);
      this.db.prepare(`INSERT OR IGNORE INTO repair_decisions (orchestration_id, decision_key, decision_json, created_at) VALUES (?, ?, ?, ?)`)
        .run(lease.runId, key, JSON.stringify(decision), iso());
      return this.retryDecisions(lease.runId).find((entry) => entry.key === key)!.decision;
    });
  }

  retryDecisions(id: string, acrossRepair = false): { orchestrationId: string; key: string; timestamp: string; decision: RetryDecision }[] {
    return this.db.prepare(`SELECT d.orchestration_id, d.decision_key, d.decision_json, d.created_at FROM repair_decisions d
      JOIN orchestrations o ON o.orchestration_id = d.orchestration_id
      WHERE d.orchestration_id = ? OR (? = 1 AND o.repair_id = (SELECT repair_id FROM orchestrations WHERE orchestration_id = ?))
      ORDER BY d.rowid`).all(id, Number(acrossRepair), id).map((row) => ({ orchestrationId: String(row.orchestration_id),
        key: String(row.decision_key), timestamp: String(row.created_at), decision: JSON.parse(String(row.decision_json)) }));
  }

  manualRequired(id: string) {
    return this.db.prepare("SELECT manual_required FROM orchestrations WHERE orchestration_id = ?").get(id)?.manual_required === 1;
  }

  investigationRequests(id: string) {
    return Number(this.db.prepare("SELECT investigate_attempts FROM runs WHERE run_id = ?").get(id)?.investigate_attempts ?? 0);
  }

  completedVerification(id: string): VerificationReport | undefined {
    const row = this.db.prepare(`SELECT report_json FROM verification_runs WHERE verification_id = ? AND status = 'completed'`).get(id);
    return typeof row?.report_json === "string" ? JSON.parse(row.report_json) as VerificationReport : undefined;
  }

  private transaction<T>(execute: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = execute();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claim(identity: RunIdentity): { lease: Lease } | { report: InvestigationReport } {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT run_id, status, report_json, lease_expires_ms, snapshot_id FROM runs WHERE run_key = ?")
        .get(identity.key);
      const snapshotId = identity.snapshot?.id ?? null;
      if (row && row.snapshot_id !== snapshotId) throw new Error("Investigation snapshot identity changed.");
      if (row?.status === "succeeded") return { report: JSON.parse(String(row.report_json)) as InvestigationReport };
      const now = Date.now();
      if (typeof row?.lease_expires_ms === "number" && row.lease_expires_ms > now) {
        throw new WorkflowBusyError("This investigation is already running. Try again after the active lease expires.");
      }
      const runId = row ? String(row.run_id) : randomUUID();
      const token = randomUUID();
      if (!row) {
        const timestamp = iso();
        if (identity.snapshot) {
          const contents = encodeSnapshot(identity.snapshot);
          this.db.prepare("INSERT OR IGNORE INTO source_snapshots (snapshot_id, contents_json) VALUES (?, ?)").run(identity.snapshot.id, contents);
          if (this.db.prepare("SELECT contents_json FROM source_snapshots WHERE snapshot_id = ?").get(identity.snapshot.id)?.contents_json !== contents) {
            throw new Error("Stored source snapshot does not match the captured package.");
          }
        }
        this.db.prepare(`INSERT INTO runs (run_id, run_key, workflow_version, fixture_digest, config_fingerprint, snapshot_id,
          status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)`)
          .run(runId, identity.key, identity.workflowVersion, identity.fixtureDigest, identity.configFingerprint, snapshotId, timestamp, timestamp);
      }
      this.db.prepare(`UPDATE runs SET status = 'running', invocations = invocations + 1,
        lease_token = ?, lease_expires_ms = ?, updated_at = ? WHERE run_id = ?`)
        .run(token, now + this.leaseMs, iso(), runId);
      return { lease: { runId, token } };
    });
  }

  renew(lease: Lease) {
    const now = Date.now();
    const result = this.db.prepare(`UPDATE runs SET lease_expires_ms = ?, updated_at = ?
      WHERE run_id = ? AND lease_token = ? AND lease_expires_ms > ?`)
      .run(now + this.leaseMs, iso(), lease.runId, lease.token, now);
    if (result.changes !== 1) throw new Error("The investigation lost its run lease.");
  }

  takeAttempt(lease: Lease, stage: WorkflowStage, maximum: number): number {
    const column = stage === "diagnose" ? "diagnose_attempts" : "investigate_attempts";
    const row = this.db.prepare(`UPDATE runs SET ${column} = ${column} + 1, updated_at = ?
      WHERE run_id = ? AND lease_token = ? AND lease_expires_ms > ? AND ${column} < ? RETURNING ${column} AS attempt`)
      .get(iso(), lease.runId, lease.token, Date.now(), maximum);
    if (!row) throw new Error(`Cannot start ${stage}: attempt budget exhausted or lease lost.`);
    return Number(row.attempt);
  }

  latest(runId: string): SavedCheckpoint | undefined {
    const row = this.db.prepare(`SELECT omega_run_id, checkpoint_json FROM checkpoints
      WHERE run_id = ? ORDER BY seq DESC LIMIT 1`).get(runId);
    if (row) return { omegaRunId: String(row.omega_run_id), checkpoint: JSON.parse(String(row.checkpoint_json)) as AgentWorkflowCheckpoint };
    return undefined;
  }

  save(lease: Lease, saved: SavedCheckpoint, report?: InvestigationReport) {
    this.transaction(() => {
      this.renew(lease);
      const { checkpoint } = saved;
      this.db.prepare(`INSERT INTO checkpoints (run_id, seq, omega_run_id, phase, completed_json, next_json,
        checkpoint_json, created_at) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM checkpoints WHERE run_id = ?), ?, ?, ?, ?, ?, ?)`)
        .run(lease.runId, lease.runId, saved.omegaRunId, checkpoint.phase, JSON.stringify(checkpoint.completedNodeIds),
          JSON.stringify(checkpoint.nextNodeIds), JSON.stringify(checkpoint), checkpoint.createdAt);
      if (report) {
        this.db.prepare(`UPDATE runs SET status = 'succeeded', report_json = ?, lease_token = NULL,
          lease_expires_ms = NULL, updated_at = ? WHERE run_id = ? AND lease_token = ?`)
          .run(JSON.stringify(report), iso(), lease.runId, lease.token);
      }
    });
  }

  fail(lease: Lease) {
    this.db.prepare(`UPDATE runs SET status = 'failed', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
      WHERE run_id = ? AND lease_token = ?`).run(iso(), lease.runId, lease.token);
  }

  investigationSnapshot(runId: string): LocalSnapshot | undefined {
    const run = this.db.prepare("SELECT snapshot_id FROM runs WHERE run_id = ?").get(runId);
    if (run?.snapshot_id == null) return undefined;
    const row = this.db.prepare("SELECT contents_json FROM source_snapshots WHERE snapshot_id = ?").get(run.snapshot_id);
    if (typeof row?.contents_json !== "string") throw new Error("Stored package snapshot is missing.");
    return decodeSnapshot(String(run.snapshot_id), row.contents_json);
  }

  completedInvestigation(runId: string): { fixtureDigest: string; report: InvestigationReport } {
    const row = this.db.prepare("SELECT status, fixture_digest, report_json FROM runs WHERE run_id = ?").get(runId);
    if (!row) throw new Error("Investigation run not found.");
    if (row.status !== "succeeded" || typeof row.report_json !== "string") throw new Error("Investigation is not completed.");
    try {
      const report = JSON.parse(row.report_json) as InvestigationReport;
      if (report?.runId !== runId || !report.evidence) throw new Error();
      return { fixtureDigest: String(row.fixture_digest), report };
    } catch {
      throw new Error("Stored investigation report is malformed.");
    }
  }

  completedRepair(runId: string): RepairReport | undefined {
    const row = this.db.prepare("SELECT report_json, verification_status FROM repairs WHERE investigation_run_id = ? AND status = 'succeeded'").get(runId);
    if (!row) return undefined;
    return { ...JSON.parse(String(row.report_json)) as RepairReport, verificationStatus: row.verification_status as RepairReport["verificationStatus"] };
  }

  claimRepair(identity: RepairIdentity, targetAttempt?: number): { lease: Lease } | { report: RepairReport } {
    return this.transaction(() => {
      const report = this.completedRepair(identity.investigationRunId);
      if (report && (targetAttempt === undefined || report.attempt === targetAttempt)) return { report };
      const row = this.db.prepare(`SELECT repair_id, workflow_version, provider, requested_model, lease_expires_ms
        FROM repairs WHERE investigation_run_id = ?`).get(identity.investigationRunId);
      const now = Date.now();
      if (typeof row?.lease_expires_ms === "number" && row.lease_expires_ms > now) {
        throw new WorkflowBusyError("This repair is already running. Try again after the active lease expires.");
      }
      if (row && (row.workflow_version !== identity.workflowVersion || row.provider !== identity.provider || row.requested_model !== identity.requestedModel)) {
        throw new Error("The existing repair was started with a different workflow or provider.");
      }
      const runId = row ? String(row.repair_id) : randomUUID();
      const token = randomUUID();
      const timestamp = iso();
      if (!row) {
        this.db.prepare(`INSERT INTO repairs (repair_id, investigation_run_id, workflow_version, provider,
          requested_model, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`)
          .run(runId, identity.investigationRunId, identity.workflowVersion, identity.provider, identity.requestedModel, timestamp, timestamp);
      }
      this.db.prepare(`UPDATE repair_attempts SET status = 'interrupted', ended_at = ?
        WHERE repair_id = ? AND status = 'running' AND projection_json IS NULL`).run(timestamp, runId);
      this.db.prepare(`UPDATE repairs SET status = CASE WHEN report_json IS NULL THEN 'running' ELSE 'succeeded' END,
        lease_token = ?, lease_expires_ms = ?, updated_at = ? WHERE repair_id = ?`)
        .run(token, now + this.leaseMs, timestamp, runId);
      return { lease: { runId, token } };
    });
  }

  renewRepair(lease: Lease) {
    const now = Date.now();
    const result = this.db.prepare(`UPDATE repairs SET lease_expires_ms = ?, updated_at = ?
      WHERE repair_id = ? AND lease_token = ? AND lease_expires_ms > ?`)
      .run(now + this.leaseMs, iso(), lease.runId, lease.token, now);
    if (result.changes !== 1) throw new Error("The repair lost its run lease.");
  }

  takeRepairAttempt(lease: Lease, maximum: number, target: number, mode: RepairAttempt["mode"], automatic: boolean, now: number,
    session?: BudgetScope): number {
    return this.transaction(() => {
      this.renewRepair(lease);
      const previous = this.repairAttempts(lease.runId).at(-1);
      if (previous?.window) {
        if (now >= previous.window.deadline || previous.window.retryAt >= previous.window.deadline) throw new RepairError("retry_deadline");
        if (now < previous.window.retryAt) throw new RepairError("backoff");
      }
      const timestamp = new Date(now).toISOString();
      const row = this.db.prepare(`UPDATE repairs SET attempts = attempts + 1, updated_at = ?
        WHERE repair_id = ? AND attempts < ? AND attempts = ? RETURNING attempts`).get(timestamp, lease.runId, maximum, target - 1);
      if (!row) throw new Error("Repair attempt budget exhausted for this investigation or request already reserved.");
      if (session) reserveOvernight(this.db, session, lease.runId, target, now);
      this.db.prepare(`INSERT INTO repair_attempts (repair_id, attempt, status, started_at, inference_mode, automatic) VALUES (?, ?, 'running', ?, ?, ?)`)
        .run(lease.runId, Number(row.attempts), timestamp, mode, Number(automatic));
      return Number(row.attempts);
    });
  }

  saveRepairProjection(lease: Lease, attempt: number, receipt: RepairModelReceipt, output: RepairOutput) {
    this.transaction(() => {
      this.renewRepair(lease);
      const updated = this.db.prepare(`UPDATE repair_attempts SET projection_json = ?, actual_model = ?, finish_reason = ?, usage_json = ?
        WHERE repair_id = ? AND attempt = ? AND status = 'running' AND projection_json IS NULL`)
        .run(JSON.stringify(output), receipt.actualModel, receipt.finishReason ?? null, receipt.usage && JSON.stringify(receipt.usage), lease.runId, attempt);
      if (updated.changes !== 1) throw new Error("The repair attempt is no longer active.");
    });
  }

  repairProjection(repairId: string, attempt: number): RepairOutput | undefined {
    const row = this.db.prepare(`SELECT projection_json FROM repair_attempts WHERE repair_id = ? AND attempt = ? AND status = 'running'`).get(repairId, attempt);
    return typeof row?.projection_json === "string" ? JSON.parse(row.projection_json) ?? undefined : undefined;
  }

  finishRepairAttempt(lease: Lease, attempt: number, receipt: RepairModelReceipt, result: RepairOutput | string, options: {
    now: number; window?: RetryWindow; syntaxLocation?: { line: number; column: number };
    candidate?: { fingerprint: string; source: string; validation: string };
  }) {
    return this.transaction(() => {
      this.renewRepair(lease);
      const output = typeof result !== "string" ? JSON.stringify(result) : null;
      let status = typeof result === "string" ? result : "succeeded";
      let candidateId: string | null = null;
      if (options.candidate) {
        const { fingerprint, source, validation } = options.candidate;
        const duplicate = this.db.prepare("SELECT candidate_id FROM repair_candidates WHERE repair_id = ? AND fingerprint = ?")
          .get(lease.runId, fingerprint);
        if (duplicate) {
          candidateId = String(duplicate.candidate_id);
          if (status === "succeeded") status = "duplicate";
        } else {
          const primary = validation === "valid" && !this.candidate(lease.runId);
          candidateId = primary ? lease.runId : randomUUID();
          this.db.prepare(`INSERT INTO repair_candidates (candidate_id, repair_id, attempt, fingerprint, validation, source)
            VALUES (?, ?, ?, ?, ?, ?)`).run(candidateId, lease.runId, attempt, fingerprint, validation, source);
        }
      }
      const updated = this.db.prepare(`UPDATE repair_attempts SET status = ?, actual_model = ?, finish_reason = ?, usage_json = ?,
        output_json = ?, projection_json = NULL, ended_at = ?, candidate_id = ?, retry_json = ?, syntax_location_json = ?
        WHERE repair_id = ? AND attempt = ? AND status = 'running'`)
        .run(status, receipt.actualModel, receipt.finishReason ?? null, receipt.usage && JSON.stringify(receipt.usage), output,
          new Date(options.now).toISOString(), candidateId, options.window ? JSON.stringify(options.window) : null,
          options.syntaxLocation ? JSON.stringify(options.syntaxLocation) : null, lease.runId, attempt);
      if (updated.changes !== 1) throw new Error("The repair attempt is no longer active.");
      return status;
    });
  }

  adoptRepairGeneration(lease: Lease, attempt: number, fingerprint: string, source: string): string {
    return this.transaction(() => {
      this.renewRepair(lease);
      const row = this.db.prepare(`SELECT candidate_id FROM repair_attempts WHERE repair_id = ? AND attempt = ? AND status = 'succeeded'`)
        .get(lease.runId, attempt);
      if (!row) throw new Error("Cannot adopt an uncommitted repair generation.");
      if (typeof row.candidate_id === "string") return row.candidate_id;
      this.db.prepare(`INSERT INTO repair_candidates (candidate_id, repair_id, attempt, fingerprint, validation, source)
        VALUES (?, ?, ?, ?, 'valid', ?)`).run(lease.runId, lease.runId, attempt, fingerprint, source);
      this.db.prepare("UPDATE repair_attempts SET candidate_id = ? WHERE repair_id = ? AND attempt = ?").run(lease.runId, lease.runId, attempt);
      return lease.runId;
    });
  }

  candidate(id: string): CandidateRecord | undefined {
    const row = this.db.prepare("SELECT * FROM repair_candidates WHERE candidate_id = ?").get(id);
    if (!row) return undefined;
    return { id, repairId: String(row.repair_id), attempt: Number(row.attempt), fingerprint: String(row.fingerprint),
      validation: String(row.validation), source: String(row.source),
      ...(typeof row.report_json === "string" ? { report: JSON.parse(row.report_json) as RepairReport } : {}) };
  }

  candidates(repairId: string): CandidateRecord[] {
    return this.db.prepare("SELECT candidate_id FROM repair_candidates WHERE repair_id = ? ORDER BY attempt").all(repairId)
      .map((row) => this.candidate(String(row.candidate_id))!);
  }

  repairGeneration(repairId: string, attempt?: number): RepairGeneration | undefined {
    const row = this.db.prepare(`SELECT actual_model, finish_reason, usage_json, output_json, ended_at FROM repair_attempts
      WHERE repair_id = ? AND status = 'succeeded' AND (? IS NULL OR attempt = ?) ORDER BY attempt DESC LIMIT 1`).get(repairId, attempt ?? null, attempt ?? null);
    if (!row) return undefined;
    return {
      actualModel: typeof row.actual_model === "string" ? row.actual_model : null,
      ...(typeof row.finish_reason === "string" ? { finishReason: row.finish_reason } : {}),
      usage: typeof row.usage_json === "string" ? JSON.parse(row.usage_json) as RepairModelReceipt["usage"] : null,
      output: JSON.parse(String(row.output_json)) as RepairOutput,
      generatedAt: String(row.ended_at),
    };
  }

  latestRepairCheckpoint(repairId: string, attempt?: number): SavedCheckpoint | undefined {
    const row = this.db.prepare(`SELECT omega_run_id, checkpoint_json FROM repair_checkpoints WHERE repair_id = ?
      AND (? IS NULL OR attempt = ?) ORDER BY seq DESC LIMIT 1`).get(repairId, attempt ?? null, attempt ?? null);
    if (!row) return undefined;
    return { omegaRunId: String(row.omega_run_id), checkpoint: JSON.parse(String(row.checkpoint_json)) as AgentWorkflowCheckpoint };
  }

  saveRepairCheckpoint(lease: Lease, saved: SavedCheckpoint, attempt: number) {
    this.transaction(() => {
      this.renewRepair(lease);
      this.db.prepare(`INSERT INTO repair_checkpoints (repair_id, seq, omega_run_id, checkpoint_json, created_at, attempt)
        VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM repair_checkpoints WHERE repair_id = ?), ?, ?, ?, ?)`)
        .run(lease.runId, lease.runId, saved.omegaRunId, JSON.stringify(saved.checkpoint), saved.checkpoint.createdAt, attempt);
    });
  }

  completeRepair(lease: Lease, report: RepairReport) {
    this.transaction(() => {
      this.renewRepair(lease);
      const result = this.db.prepare(`UPDATE repair_candidates SET report_json = ? WHERE candidate_id = ? AND repair_id = ? AND report_json IS NULL`)
        .run(JSON.stringify(report), report.candidateId ?? lease.runId, lease.runId);
      if (result.changes !== 1) throw new Error("Could not publish the pinned candidate report.");
      this.db.prepare(`UPDATE repairs SET status = 'succeeded', report_json = COALESCE(report_json, ?), lease_token = NULL, lease_expires_ms = NULL,
        updated_at = ? WHERE repair_id = ?`).run(JSON.stringify(report), iso(), lease.runId);
    });
  }

  failRepair(lease: Lease) {
    this.db.prepare(`UPDATE repairs SET status = CASE WHEN report_json IS NULL THEN 'failed' ELSE 'succeeded' END,
      lease_token = NULL, lease_expires_ms = NULL, updated_at = ? WHERE repair_id = ? AND lease_token = ?`).run(iso(), lease.runId, lease.token);
  }

  repairForVerification(repairId: string, candidateId = repairId) {
    const row = this.db.prepare(`SELECT investigation_run_id, status, report_json, provider, requested_model
      FROM repairs WHERE repair_id = ?`).get(repairId);
    if (!row) throw new Error("Repair ID not found.");
    if (row.status !== "succeeded") throw new Error("Repair generation is not completed.");
    const candidate = this.candidate(candidateId);
    if (candidateId !== repairId && (candidate?.repairId !== repairId || !candidate.report)) throw new Error("Candidate generation is not completed.");
    return {
      investigationRunId: String(row.investigation_run_id), candidate,
      provider: String(row.provider), requestedModel: String(row.requested_model),
      reportJson: candidateId !== repairId ? JSON.stringify(candidate!.report) : typeof row.report_json === "string" ? row.report_json : null,
    };
  }

  claimVerification(identity: VerificationIdentity): { lease: Lease } | { report: VerificationReport } {
    return this.transaction(() => {
      const now = Date.now();
      const active = this.db.prepare(`SELECT 1 FROM verification_runs WHERE repair_id = ? AND lease_expires_ms > ?`)
        .get(identity.repairId, now);
      if (active) throw new WorkflowBusyError("This repair already has an active verification. Try again after its lease expires.");
      this.db.prepare(`UPDATE verification_runs SET status = 'interrupted', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
        WHERE repair_id = ? AND lease_token IS NOT NULL`).run(iso(), identity.repairId);
      const row = this.db.prepare(`SELECT verification_id, status, report_json FROM verification_runs
        WHERE identity_key = ? AND input_seal = ?`).get(identity.key, identity.inputSeal);
      if (identity.expectedId && row?.verification_id !== identity.expectedId) {
        throw new VerificationIdentityChanged("Verification inputs changed since this orchestration claimed them.");
      }
      if (row?.status === "completed") {
        const report = JSON.parse(String(row.report_json)) as VerificationReport;
        this.setCandidateStatus(identity.repairId, identity.candidateId, report.outcome);
        return { report };
      }
      const runId = row ? String(row.verification_id) : randomUUID();
      const token = randomUUID();
      const timestamp = iso();
      if (!row) this.db.prepare(`INSERT INTO verification_runs (verification_id, repair_id, identity_key, input_seal,
        candidate_fingerprint, config_json, workflow_version, status, created_at, updated_at, candidate_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`)
        .run(runId, identity.repairId, identity.key, identity.inputSeal, identity.candidateFingerprint, identity.configJson,
          identity.workflowVersion, timestamp, timestamp, identity.candidateId ?? null);
      this.db.prepare(`UPDATE verification_runs SET status = 'running', lease_token = ?, lease_expires_ms = ?, updated_at = ?
        WHERE verification_id = ?`).run(token, now + this.leaseMs, timestamp, runId);
      return { lease: { runId, token } };
    });
  }

  renewVerification(lease: Lease) {
    const now = Date.now();
    const result = this.db.prepare(`UPDATE verification_runs SET lease_expires_ms = ?, updated_at = ?
      WHERE verification_id = ? AND lease_token = ? AND lease_expires_ms > ?`)
      .run(now + this.leaseMs, iso(), lease.runId, lease.token, now);
    if (result.changes !== 1) throw new Error("Verification lost its lease.");
  }

  latestVerification(id: string): SavedCheckpoint | undefined {
    const row = this.db.prepare(`SELECT omega_run_id, checkpoint_json FROM verification_checkpoints
      WHERE verification_id = ? ORDER BY seq DESC LIMIT 1`).get(id);
    if (row) return { omegaRunId: String(row.omega_run_id), checkpoint: JSON.parse(String(row.checkpoint_json)) as AgentWorkflowCheckpoint };
    return undefined;
  }

  verificationStages(id: string): VerificationStageResult[] {
    return this.db.prepare(`SELECT result_json FROM verification_stages WHERE verification_id = ? ORDER BY seq`).all(id)
      .map((row) => JSON.parse(String(row.result_json)) as VerificationStageResult);
  }

  saveVerification(lease: Lease, saved: SavedCheckpoint, stage?: VerificationStageResult, report?: VerificationReport) {
    this.transaction(() => {
      this.renewVerification(lease);
      const row = this.db.prepare(`INSERT INTO verification_checkpoints (verification_id, seq, omega_run_id, checkpoint_json, created_at)
        VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM verification_checkpoints WHERE verification_id = ?), ?, ?, ?) RETURNING seq`)
        .get(lease.runId, lease.runId, saved.omegaRunId, JSON.stringify(saved.checkpoint), saved.checkpoint.createdAt)!;
      if (stage) this.db.prepare(`INSERT INTO verification_stages (verification_id, stage, seq, result_json) VALUES (?, ?, ?, ?)`)
        .run(lease.runId, stage.stage, Number(row.seq), JSON.stringify(stage));
      if (report) {
        this.db.prepare(`UPDATE verification_runs SET status = 'completed', outcome = ?, report_json = ?, lease_token = NULL,
          lease_expires_ms = NULL, updated_at = ? WHERE verification_id = ?`)
          .run(report.outcome, JSON.stringify(report), iso(), lease.runId);
        this.setCandidateStatus(report.repairId, report.candidateId, report.outcome);
      }
    });
  }

  private setCandidateStatus(repairId: string, candidateId: string | undefined, outcome: VerificationReport["outcome"]) {
    if (candidateId && candidateId !== repairId) return;
    this.db.prepare("UPDATE repairs SET verification_status = ? WHERE repair_id = ? AND verification_status <> ?")
      .run(outcome, repairId, outcome);
  }

  interruptVerification(lease: Lease) {
    this.db.prepare(`UPDATE verification_runs SET status = 'interrupted', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
      WHERE verification_id = ? AND lease_token = ?`).run(iso(), lease.runId, lease.token);
  }
}
