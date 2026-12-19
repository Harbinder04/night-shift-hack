import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import type {
  InvestigationReport, RepairGeneration, RepairModelReceipt, RepairOutput, RepairReport,
  VerificationReport, VerificationStageResult, WorkflowStage,
} from "../types.js";

export type Lease = { runId: string; token: string };
type RunIdentity = { key: string; workflowVersion: string; fixtureDigest: string; configFingerprint: string };
type SavedCheckpoint = { omegaRunId: string; checkpoint: AgentWorkflowCheckpoint };
type RepairIdentity = { investigationRunId: string; workflowVersion: string; provider: string; requestedModel: string };
type VerificationIdentity = {
  repairId: string;
  key: string;
  inputSeal: string;
  candidateFingerprint: string | null;
  configJson: string;
  workflowVersion: string;
};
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
  }

  close() { this.db.close(); }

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
      const row = this.db.prepare("SELECT run_id, status, report_json, lease_expires_ms FROM runs WHERE run_key = ?")
        .get(identity.key);
      if (row?.status === "succeeded") return { report: JSON.parse(String(row.report_json)) as InvestigationReport };
      const now = Date.now();
      if (typeof row?.lease_expires_ms === "number" && row.lease_expires_ms > now) {
        throw new Error("This investigation is already running. Try again after the active lease expires.");
      }
      const runId = row ? String(row.run_id) : randomUUID();
      const token = randomUUID();
      if (!row) {
        const timestamp = iso();
        this.db.prepare(`INSERT INTO runs (run_id, run_key, workflow_version, fixture_digest, config_fingerprint,
          status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`)
          .run(runId, identity.key, identity.workflowVersion, identity.fixtureDigest, identity.configFingerprint, timestamp, timestamp);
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

  claimRepair(identity: RepairIdentity): { lease: Lease } | { report: RepairReport } {
    return this.transaction(() => {
      const report = this.completedRepair(identity.investigationRunId);
      if (report) return { report };
      const row = this.db.prepare(`SELECT repair_id, workflow_version, provider, requested_model, lease_expires_ms
        FROM repairs WHERE investigation_run_id = ?`).get(identity.investigationRunId);
      const now = Date.now();
      if (typeof row?.lease_expires_ms === "number" && row.lease_expires_ms > now) {
        throw new Error("This repair is already running. Try again after the active lease expires.");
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
      this.db.prepare(`UPDATE repair_attempts SET status = 'interrupted', ended_at = ? WHERE repair_id = ? AND status = 'running'`)
        .run(timestamp, runId);
      this.db.prepare(`UPDATE repairs SET status = 'running', lease_token = ?, lease_expires_ms = ?, updated_at = ? WHERE repair_id = ?`)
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

  takeRepairAttempt(lease: Lease, maximum: number): number {
    return this.transaction(() => {
      this.renewRepair(lease);
      const timestamp = iso();
      const row = this.db.prepare(`UPDATE repairs SET attempts = attempts + 1, updated_at = ?
        WHERE repair_id = ? AND attempts < ? RETURNING attempts`).get(timestamp, lease.runId, maximum);
      if (!row) throw new Error("Repair attempt budget exhausted for this investigation.");
      this.db.prepare(`INSERT INTO repair_attempts (repair_id, attempt, status, started_at) VALUES (?, ?, 'running', ?)`)
        .run(lease.runId, Number(row.attempts), timestamp);
      return Number(row.attempts);
    });
  }

  finishRepairAttempt(lease: Lease, attempt: number, receipt: RepairModelReceipt, result: RepairOutput | string) {
    this.transaction(() => {
      this.renewRepair(lease);
      const output = typeof result !== "string" ? JSON.stringify(result) : null;
      const updated = this.db.prepare(`UPDATE repair_attempts SET status = ?, actual_model = ?, finish_reason = ?, usage_json = ?,
        output_json = ?, ended_at = ? WHERE repair_id = ? AND attempt = ? AND status = 'running'`)
        .run(typeof result === "string" ? result : "succeeded", receipt.actualModel, receipt.finishReason ?? null,
          receipt.usage && JSON.stringify(receipt.usage), output, iso(), lease.runId, attempt);
      if (updated.changes !== 1) throw new Error("The repair attempt is no longer active.");
    });
  }

  repairGeneration(repairId: string): RepairGeneration | undefined {
    const row = this.db.prepare(`SELECT actual_model, finish_reason, usage_json, output_json, ended_at FROM repair_attempts
      WHERE repair_id = ? AND status = 'succeeded' ORDER BY attempt DESC LIMIT 1`).get(repairId);
    if (!row) return undefined;
    return {
      actualModel: typeof row.actual_model === "string" ? row.actual_model : null,
      ...(typeof row.finish_reason === "string" ? { finishReason: row.finish_reason } : {}),
      usage: typeof row.usage_json === "string" ? JSON.parse(row.usage_json) as RepairModelReceipt["usage"] : null,
      output: JSON.parse(String(row.output_json)) as RepairOutput,
      generatedAt: String(row.ended_at),
    };
  }

  latestRepairCheckpoint(repairId: string): SavedCheckpoint | undefined {
    const row = this.db.prepare(`SELECT omega_run_id, checkpoint_json FROM repair_checkpoints WHERE repair_id = ? ORDER BY seq DESC LIMIT 1`).get(repairId);
    if (!row) return undefined;
    return { omegaRunId: String(row.omega_run_id), checkpoint: JSON.parse(String(row.checkpoint_json)) as AgentWorkflowCheckpoint };
  }

  saveRepairCheckpoint(lease: Lease, saved: SavedCheckpoint) {
    this.transaction(() => {
      this.renewRepair(lease);
      this.db.prepare(`INSERT INTO repair_checkpoints (repair_id, seq, omega_run_id, checkpoint_json, created_at)
        VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM repair_checkpoints WHERE repair_id = ?), ?, ?, ?)`)
        .run(lease.runId, lease.runId, saved.omegaRunId, JSON.stringify(saved.checkpoint), saved.checkpoint.createdAt);
    });
  }

  completeRepair(lease: Lease, report: RepairReport) {
    this.transaction(() => {
      this.renewRepair(lease);
      this.db.prepare(`UPDATE repairs SET status = 'succeeded', report_json = ?, lease_token = NULL, lease_expires_ms = NULL,
        updated_at = ? WHERE repair_id = ?`).run(JSON.stringify(report), iso(), lease.runId);
    });
  }

  failRepair(lease: Lease) {
    this.db.prepare(`UPDATE repairs SET status = 'failed', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
      WHERE repair_id = ? AND lease_token = ?`).run(iso(), lease.runId, lease.token);
  }

  repairForVerification(repairId: string) {
    const row = this.db.prepare(`SELECT investigation_run_id, status, report_json, provider, requested_model
      FROM repairs WHERE repair_id = ?`).get(repairId);
    if (!row) throw new Error("Repair ID not found.");
    if (row.status !== "succeeded") throw new Error("Repair generation is not completed.");
    return {
      investigationRunId: String(row.investigation_run_id),
      provider: String(row.provider), requestedModel: String(row.requested_model),
      reportJson: typeof row.report_json === "string" ? row.report_json : null,
    };
  }

  claimVerification(identity: VerificationIdentity): { lease: Lease } | { report: VerificationReport } {
    return this.transaction(() => {
      const now = Date.now();
      const active = this.db.prepare(`SELECT 1 FROM verification_runs WHERE repair_id = ? AND lease_expires_ms > ?`)
        .get(identity.repairId, now);
      if (active) throw new Error("This repair already has an active verification. Try again after its lease expires.");
      this.db.prepare(`UPDATE verification_runs SET status = 'interrupted', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
        WHERE repair_id = ? AND lease_token IS NOT NULL`).run(iso(), identity.repairId);
      const row = this.db.prepare(`SELECT verification_id, status, report_json FROM verification_runs
        WHERE identity_key = ? AND input_seal = ?`).get(identity.key, identity.inputSeal);
      if (row?.status === "completed") {
        const report = JSON.parse(String(row.report_json)) as VerificationReport;
        this.setCandidateStatus(identity.repairId, report.outcome);
        return { report };
      }
      const runId = row ? String(row.verification_id) : randomUUID();
      const token = randomUUID();
      const timestamp = iso();
      if (!row) this.db.prepare(`INSERT INTO verification_runs (verification_id, repair_id, identity_key, input_seal,
        candidate_fingerprint, config_json, workflow_version, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`)
        .run(runId, identity.repairId, identity.key, identity.inputSeal, identity.candidateFingerprint,
          identity.configJson, identity.workflowVersion, timestamp, timestamp);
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
        this.setCandidateStatus(report.repairId, report.outcome);
      }
    });
  }

  private setCandidateStatus(repairId: string, outcome: VerificationReport["outcome"]) {
    this.db.prepare("UPDATE repairs SET verification_status = ? WHERE repair_id = ? AND verification_status <> ?")
      .run(outcome, repairId, outcome);
  }

  interruptVerification(lease: Lease) {
    this.db.prepare(`UPDATE verification_runs SET status = 'interrupted', lease_token = NULL, lease_expires_ms = NULL, updated_at = ?
      WHERE verification_id = ? AND lease_token = ?`).run(iso(), lease.runId, lease.token);
  }
}
