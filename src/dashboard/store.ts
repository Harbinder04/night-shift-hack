import type { CheckDetail, CheckPage, CheckRow, Diagnostic, SessionDetail, SessionEntry, SessionKind, SessionState, SonarObservation } from "./contract.js";
import { type EvidenceDatabase, readDatabase } from "./database.js";
import { type Data, EvidenceFiles, code, count, dateMs, file, id, list, object, oneOf, record, signature, timestamp } from "./evidence.js";
import { agents, checkDetail, checkState, diagnostic, emptyAgents, fresh, loadCheck, sonar, standaloneUsage, tokenTotal, verdict } from "./projection.js";
import { documents, overnightDocument, type ReportFormat } from "./reports.js";

const chartless = { signatures: null, recurring: null, missed: null };
const sortTime = (row: CheckRow) => row.dueAt ?? row.startedAt ?? "";

function sessionEntry(kind: SessionKind, row: Data, now: number): SessionEntry | null {
  const runId = id(row.id);
  if (!runId) return null;
  const state: SessionState = kind === "overnight" ? row.ended != null ? "ended" : fresh(row.lease_until, now) ? "running" :
    row.last_state === "session.paused" ? "paused" : "interrupted" : row.status === "completed" || row.status === "succeeded" ? "completed" :
    row.status === "failed" ? "failed" : row.status === "running" && fresh(row.lease_expires_ms, now) ? "running" : "interrupted";
  const label = kind === "overnight" ? code(row.key) : row.type === "orchestration" ? code(row.label) : file(row.label);
  return { kind, id: runId, label: label ?? `${kind === "overnight" ? "Overnight" : "Investigation"} ${runId.slice(0, 8)}`, state,
    startedAt: timestamp(kind === "overnight" ? row.start : row.started_at), outcome: code(row.final_outcome) };
}

function elapsed(start: string | null, stop: unknown) {
  const started = dateMs(start);
  const ended = dateMs(stop);
  return started !== null && ended !== null ? Math.max(0, ended - started) : null;
}

function flags(content: ReturnType<typeof documents>) {
  return { markdown: content.markdown !== null, json: content.json !== null, interim: content.interim };
}

function standaloneState(entry: SessionEntry, row: Data, data: ReturnType<typeof loadCheck>, now: number) {
  if (row.type !== "investigation") return entry;
  const verification = data.verificationRows.at(-1);
  const repairActive = fresh(data.repair.lease_expires_ms, now);
  if (repairActive || fresh(verification?.lease_expires_ms, now)) return { ...entry, state: "running" as const };
  return { ...entry, outcome: verdict(verification?.outcome) ?? entry.outcome };
}

function standaloneCheck(entry: SessionEntry, row: Data, data: ReturnType<typeof loadCheck>): CheckRow {
  const info = record(data.report.package);
  const issue = record(data.evidence.issue);
  const result = diagnostic(record(data.report.diagnostic).before ?? data.evidence.outcome);
  const target = file(info.importPath ?? record(data.evidence.localPackage).importPath) ?? file(info.packageDir) ??
    (issue.fixture === "racy-counter" || (data.report.schemaVersion === 1 && !data.report.package) ? "racy-counter" : "Package not recorded");
  const failure = code(record(data.report.failure).code ?? data.evidence.failure);
  return { id: entry.id, target, state: checkState(result, entry.state === "running" ? "running" : entry.state === "interrupted" ? "interrupted" : entry.state === "failed" ? "failed" : "unknown"),
    diagnostic: result, failure, dueAt: null, startedAt: timestamp(data.evidence.startedAt ?? entry.startedAt),
    endedAt: timestamp(data.evidence.endedAt ?? data.report.completedAt ?? row.completed_at), count: 1 };
}

function standaloneInfo(db: EvidenceDatabase, files: EvidenceFiles, entry: SessionEntry, row: Data, now: number) {
  const data = loadCheck(db, files, row.type === "orchestration" ? entry.id : null, row.type === "investigation" ? entry.id : id(row.investigation_id), row.report);
  const updated = standaloneState(entry, row, data, now);
  return { data, updated, check: standaloneCheck(updated, row, data) };
}

function overnightInfo(db: EvidenceDatabase, files: EvidenceFiles, entry: SessionEntry, row: Data) {
  const saved = overnightDocument(files, entry.id, row.key)?.json ?? {};
  const slots = db.slots(entry.id);
  const persistedEvents = db.events(entry.id);
  const events = persistedEvents.length ? persistedEvents : files.events(entry.id).filter((event) => event.sessionId === entry.id);
  const diagnostics = new Map<unknown, Diagnostic>();
  const skips = new Map<unknown, string>();
  const observations = new Map<unknown, Data>();
  const failures = new Set<unknown>();
  const signatures = new Map<unknown, CheckDetail["signatures"]>();
  const previous = new Set<string>();
  const missed: CheckRow[] = [];
  const slotIds = new Set(slots.map((slot) => slot.id));

  function observe(slot: unknown, fingerprints: unknown[]) {
    if (!slotIds.has(slot)) return;
    const existing = signatures.get(slot) ?? [];
    const seen = new Set(existing.map((item) => item.fingerprint));
    for (const key of new Set(fingerprints.map(signature))) if (key && !seen.has(key)) {
      existing.push({ fingerprint: key, recurring: previous.has(key) });
      previous.add(key);
    }
    if (existing.length) signatures.set(slot, existing);
  }

  for (const event of events) {
    const data = object(event.data);
    const slot = event.slot;
    if (event.event === "diagnostic.observed" && slotIds.has(slot)) {
      const result = diagnostic(data.outcome);
      if (result) diagnostics.set(slot, result);
      if (result === "RACE_DETECTED") observe(slot, Array.isArray(data.findings) ? data.findings : [data.finding]);
    } else if (event.event === "repair.skipped") {
      const reason = code(data.reason);
      if (reason) skips.set(slot, reason);
    } else if (event.event === "sonar.observed") {
      observations.set(slot, data);
    } else if (event.event === "investigation.failed") {
      if (slotIds.has(slot)) failures.add(slot);
    } else if (event.event === "slot.missed") {
      const sequence = count(event.sequence);
      const total = count(data.count);
      const target = code(data.target);
      if (sequence && total && target) missed.push({ id: `missed-${sequence}`, target, state: "missed", diagnostic: null, failure: null,
        dueAt: timestamp(data.due ?? data.from), startedAt: null, endedAt: null, count: total });
    }
  }
  if (!signatures.size) for (const item of list(saved.findings)) {
    const finding = record(item);
    observe(finding.slot, [finding.fingerprint]);
  }
  const checks = slots.flatMap((slot): CheckRow[] => {
    const key = signature(slot.id);
    const target = code(slot.target);
    if (!key || !target) return [];
    const diagnosticValue = diagnostic(slot.diagnostic) ?? diagnostics.get(key) ?? null;
    const failure = code(slot.failure);
    const state = failure || failures.has(key) || slot.state === "failed" ? "failed" : slot.state === "missed" ? "missed" :
      checkState(diagnosticValue, slot.state === "running" && entry.state !== "running" ? "interrupted" : oneOf(slot.state, ["queued", "running"]) ?? "unknown");
    return [{ id: key, target, state, diagnostic: diagnosticValue, failure, dueAt: timestamp(slot.due), startedAt: timestamp(slot.started), endedAt: timestamp(slot.ended), count: 1 }];
  });
  const targets = [...new Set([...list(saved.packages).flatMap((item) => code(record(item).name) ?? []), ...[...checks, ...missed].map((check) => check.target)])];
  return { saved, slots, checks: [...checks, ...missed].sort((a, b) => sortTime(b).localeCompare(sortTime(a)) || a.target.localeCompare(b.target)),
    targets, skips, signatures, observations, previous };
}

type Overnight = ReturnType<typeof overnightInfo>;

function overnightSonar(db: EvidenceDatabase, overnight: Overnight): SonarObservation[] {
  return overnight.targets.map((target) => {
    const slots = overnight.slots.filter((slot) => slot.target === target);
    for (let i = slots.length - 1; i >= 0; i--) {
      const slot = slots[i]!;
      const investigationId = id(slot.investigation_id);
      const early = investigationId && overnight.observations.has(slot.id) ? record(object(db.investigation(investigationId)?.report).sonar) : {};
      const saved = object(slot.sonar);
      const observed = overnight.observations.get(slot.id);
      if (saved.availability || early.availability || observed) return sonar(target, saved.availability ? saved : early.availability ? early : observed);
    }
    // v3 is the current local orchestration report without enabled Sonar; older missing fields are ambiguous.
    return sonar(target, null, slots.some((slot) => slot.version === 3) && !slots.some((slot) => slot.version === 4));
  });
}

function overnightAgents(db: EvidenceDatabase, files: EvidenceFiles, overnight: Overnight, active: boolean, now: number) {
  const { slots, skips } = overnight;
  const latest = (active ? slots.find((slot) => slot.state === "running") : undefined) ?? slots.findLast((slot) => slot.started != null);
  if (!latest) return emptyAgents();
  const repair = slots.findLast((slot) => slot.first_attempt != null || skips.has(slot.id));
  const verification = slots.findLast((slot) => slot.verification_id != null);
  const inspect = (slot: Data, running: boolean) => agents(loadCheck(db, files, id(slot.orchestration_id), id(slot.investigation_id)),
    code(slot.target) ?? "Package not recorded", now, true, running, skips.get(slot.id) ?? null);
  const result = inspect(latest, active && latest.state === "running");
  if (result[1]?.state === "not-recorded" && result[1].startedAt === null && repair && repair !== latest) {
    const previous = inspect(repair, false)[1];
    if (previous) result[1] = previous;
  }
  if (result[2]?.state === "not-recorded" && result[2].startedAt === null && verification && verification !== latest) {
    const previous = inspect(verification, false)[2];
    if (previous) result[2] = previous;
  }
  return result;
}

export class DashboardStore {
  private readonly files: EvidenceFiles;
  constructor(private readonly database: string, runs: string, private readonly clock = Date.now) {
    this.files = new EvidenceFiles(runs);
  }

  sessions() {
    const now = this.clock();
    return readDatabase(this.database, (db) => !db ? [] : [
      ...db.sessions().flatMap((row) => sessionEntry("overnight", row, now) ?? []),
      ...db.standalones().flatMap((row) => sessionEntry("standalone", row, now) ?? []),
    ].sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || (b.startedAt ?? "").localeCompare(a.startedAt ?? "")));
  }

  private withEntry<T>(kind: SessionKind, runId: string, fn: (db: EvidenceDatabase, entry: SessionEntry, row: Data, now: number) => T): T | null {
    if (!id(runId)) return null;
    const now = this.clock();
    return readDatabase(this.database, (db) => {
      if (!db) return null;
      const row = (kind === "overnight" ? db.sessions(runId) : db.standalones(runId))[0];
      const entry = row && sessionEntry(kind, row, now);
      return entry && row ? fn(db, entry, row, now) : null;
    });
  }

  detail(kind: SessionKind, runId: string): SessionDetail | null {
    return this.withEntry(kind, runId, (db, entry, row, now) => {
      const asOf = new Date(now).toISOString();
      if (kind === "standalone") {
        const { data, updated, check } = standaloneInfo(db, this.files, entry, row, now);
        const endedAt = updated.state === "completed" || updated.state === "failed" ? timestamp(row.completed_at ?? data.verificationRows.at(-1)?.updated_at ?? data.repair.updated_at ?? row.updated_at) : null;
        const usage = standaloneUsage(data);
        return { ...updated, asOf, endedAt, elapsedMs: elapsed(entry.startedAt, updated.state === "running" ? now : endedAt ?? row.updated_at),
          nextAt: null, mode: (usage.liveReserved ?? 0) > 0 ? "live-repair" : "standalone", targets: [check.target],
          metrics: { ...chartless, packages: check.target === "Package not recorded" ? null : 1, investigations: Number(check.diagnostic !== null &&
            (data.investigation.status === "succeeded" || list(data.report.completedStages).includes("investigate"))),
            failed: Number(check.state === "failed"), verified: new Set(data.verificationRows.filter((item) => item.outcome === "VERIFIED")
              .map((item) => item.candidate_id ?? item.candidate_fingerprint ?? item.verification_id)).size },
          agents: agents(data, check.target, now, false, updated.state === "running", check.diagnostic === "CLEAN" ? "No race detected" : null),
          sonar: [sonar(check.target, record(data.report.sonar).observation ?? data.investigationReport.sonar ?? object(data.progress.sonar),
            [2, 3].includes(count(data.report.schemaVersion) ?? 0))],
          reports: flags(documents(this.files, kind, runId, row.label, data.report)), usage };
      }
      const overnight = overnightInfo(db, this.files, entry, row);
      const { checks, targets, signatures, previous, slots, saved } = overnight;
      const usage = db.overnightUsage(runId);
      const budget = count(row.budget);
      const reserved = db.requestCount(runId);
      const deadline = dateMs(row.deadline);
      const active = entry.state === "running";
      const next = active && deadline !== null && now < deadline ? [dateMs(row.cursor), ...slots.filter((slot) => slot.state === "queued").map((slot) => dateMs(slot.due))]
        .filter((due): due is number => due !== null && due < deadline).sort((a, b) => a - b)[0] : null;
      const tokens = usage.attempts.flatMap(({ usage_json }) => tokenTotal(usage_json) ?? []);
      const recordedSignatures = checks.some((check) => check.diagnostic === "RACE_DETECTED" && !signatures.has(check.id)) ? null : previous.size;
      return { ...entry, asOf, endedAt: timestamp(row.ended), elapsedMs: elapsed(entry.startedAt, active ? now : row.ended ?? row.last_at), nextAt: timestamp(next),
        mode: budget === 0 ? "monitor" : "live-repair", targets, metrics: { packages: targets.length || null,
          investigations: checks.filter((check) => check.diagnostic !== null).length, signatures: recordedSignatures,
          recurring: recordedSignatures === null ? null : [...signatures.values()].flat().filter(({ recurring }) => recurring).length,
          verified: new Set(slots.filter((slot) => slot.verification_outcome === "VERIFIED").map((slot) => slot.candidate_id ?? slot.verification_id ?? slot.id)).size,
          failed: checks.filter((check) => check.state === "failed").length, missed: checks.filter((check) => check.state === "missed").reduce((total, check) => total + check.count, 0) },
        agents: overnightAgents(db, this.files, overnight, active, now), sonar: overnightSonar(db, overnight), reports: flags(documents(this.files, kind, runId, row.key)),
        usage: { budget, scripted: count(usage.scripted), liveReserved: reserved, liveRecorded: usage.attempts.filter((item) => item.has_model === 1 || item.status === "succeeded" || tokenTotal(item.usage_json) !== null).length,
          tokens: tokens.length ? tokens.reduce((total, value) => total + value, 0) : active ? null : count(record(saved.modelUsage).reportedTokens) } };
    });
  }

  checks(kind: SessionKind, runId: string, filter: { target?: string; state?: string; limit: number; offset: number }): CheckPage | null {
    return this.withEntry(kind, runId, (db, entry, row, now) => {
      const source = kind === "overnight" ? overnightInfo(db, this.files, entry, row).checks : [standaloneInfo(db, this.files, entry, row, now).check];
      const rows = source.filter((item) => (!filter.target || item.target === filter.target) && (!filter.state || item.state === filter.state));
      return { rows: rows.slice(filter.offset, filter.offset + filter.limit), total: rows.length };
    });
  }

  check(kind: SessionKind, runId: string, checkId: string): CheckDetail | null {
    return this.withEntry(kind, runId, (db, entry, row, now) => {
      if (kind === "standalone") {
        if (runId !== checkId) return null;
        const { data, check } = standaloneInfo(db, this.files, entry, row, now);
        return checkDetail(db, data, check, []);
      }
      const overnight = overnightInfo(db, this.files, entry, row);
      const check = overnight.checks.find((item) => item.id === checkId);
      if (!check) return null;
      const slot = overnight.slots.find((item) => item.id === checkId);
      if (!slot) return { ...check, summary: null, locations: [], signatures: [], attempts: [], retries: [], candidates: [], verification: [] };
      const data = loadCheck(db, this.files, id(slot.orchestration_id), id(slot.investigation_id), db.slotReport(runId, checkId));
      return checkDetail(db, data, check, overnight.signatures.get(checkId) ?? []);
    });
  }

  download(kind: SessionKind, runId: string, format: ReportFormat): string | null {
    return this.withEntry(kind, runId, (_db, _entry, row) => documents(this.files, kind, runId, kind === "overnight" ? row.key : row.label, object(row.report))[format]);
  }
}
