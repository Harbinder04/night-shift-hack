import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import type { InvestigationReport, WorkflowStage } from "../types.js";

export type Lease = { runId: string; token: string };
type RunIdentity = { key: string; workflowVersion: string; fixtureDigest: string; configFingerprint: string };
type SavedCheckpoint = { omegaRunId: string; checkpoint: AgentWorkflowCheckpoint };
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
    `);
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
}
