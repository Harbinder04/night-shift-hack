export type SessionKind = "overnight" | "standalone";
export type SessionState = "running" | "ended" | "paused" | "interrupted" | "completed" | "failed";
export type Diagnostic = "CLEAN" | "RACE_DETECTED" | "TEST_FAILURE" | "BUILD_FAILURE" | "TIMEOUT" | "TOOL_ERROR";
export type CheckState = "clean" | "race" | "failed" | "missed" | "queued" | "running" | "interrupted" | "unknown";
export type Outcome = "VERIFIED" | "REJECTED" | "INCONCLUSIVE";

export interface SessionEntry {
  kind: SessionKind;
  id: string;
  label: string;
  state: SessionState;
  startedAt: string | null;
  outcome: string | null;
}

export interface CheckRow {
  id: string;
  target: string;
  state: CheckState;
  diagnostic: Diagnostic | null;
  failure: string | null;
  dueAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  count: number;
}

export interface AgentActivity {
  agent: "Investigator" | "Repair" | "Verifier";
  state: "running" | "completed" | "failed" | "interrupted" | "skipped" | "not-recorded";
  mode: "scripted" | "local inference" | "live inference" | "deterministic" | null;
  startedAt: string | null;
  endedAt: string | null;
  target: string | null;
  note: string | null;
}

export interface SonarObservation {
  target: string;
  state: "complete" | "partial" | "unavailable" | "disabled" | "not-recorded";
  gate: "OK" | "WARN" | "ERROR" | "NONE" | null;
  analysisAt: string | null;
  retrievedAt: string | null;
  reason: string | null;
  revision: "match" | "mismatch" | "unknown" | null;
  findings: { key: string; file: string; line: number | null; severity: string | null; correlation: string | null }[];
}

export interface SessionDetail extends SessionEntry {
  asOf: string;
  endedAt: string | null;
  elapsedMs: number | null;
  nextAt: string | null;
  mode: "monitor" | "live-repair" | "standalone";
  metrics: {
    packages: number | null;
    investigations: number;
    signatures: number | null;
    recurring: number | null;
    verified: number;
    failed: number;
    missed: number | null;
  };
  targets: string[];
  agents: AgentActivity[];
  sonar: SonarObservation[];
  reports: { json: boolean; markdown: boolean; interim: boolean };
  usage: { scripted: number | null; liveReserved: number | null; liveRecorded: number | null; tokens: number | null; budget: number | null };
}

export interface CheckPage {
  rows: CheckRow[];
  total: number;
}

export interface Verification {
  id: string;
  outcome: Outcome | null;
  execution: string | null;
  repetitions: number | null;
  checksNotRun: string[];
  stages: { stage: string; outcome: string | null; startedAt: string | null; endedAt: string | null; durationMs: number | null; tests: { name: string; passes: number }[] }[];
}

export interface CheckDetail extends CheckRow {
  summary: string | null;
  locations: { file: string; line: number; test: string | null }[];
  signatures: { fingerprint: string; recurring: boolean }[];
  attempts: { attempt: number; status: string; mode: "live" | "offline" | "unknown"; startedAt: string | null; endedAt: string | null; model: string | null; tokens: number | null; candidateId: string | null }[];
  retries: { at: string | null; attempt: number | null; decision: string; classification: string | null; retryAt: string | null }[];
  candidates: { id: string; attempt: number | null; file: string | null; rootCause: string | null; strategy: string | null; patch: string | null; verification: Verification[] }[];
  verification: Verification[];
}
