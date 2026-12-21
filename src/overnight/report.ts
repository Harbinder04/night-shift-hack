import { appendFileSync, closeSync, constants, fstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { verificationArtifactDir } from "../verify/report.js";
import type { SessionConfig } from "./config.js";
import type { OvernightStore, Session, SessionEvent } from "./store.js";

const time = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

function atomic(dir: string, file: string, content: string) {
  const temporary = join(dir, `.overnight-${randomUUID()}`);
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(dir, file));
  } finally { rmSync(temporary, { force: true }); }
}

export function sessionPublisher(runsDir: string, store: OvernightStore, session: Session, config: SessionConfig) {
  const directory = verificationArtifactDir(runsDir, session.id);
  const ledger = (events: SessionEvent[]) => events.map((event) => JSON.stringify({ ...event, sessionId: session.id }) + "\n").join("");
  let sequence = 0;
  let initialized = false;
  function mirror() {
    const events = store.events(session.id, sequence);
    const text = ledger(events);
    if (!initialized) {
      atomic(directory.path, "events.jsonl", text);
      initialized = true;
    } else if (events.length) {
      const fd = openSync(join(directory.path, "events.jsonl"), constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Overnight JSONL must be a private regular file.");
        appendFileSync(fd, text);
      } finally { closeSync(fd); }
    }
    sequence = events.at(-1)?.sequence ?? sequence;
  }
  return { mirror, close: () => directory.close(), publish(now: number) {
    mirror();
    const report = assembleSessionReport(store, session, config, now);
    atomic(directory.path, "report.json", JSON.stringify(report, null, 2) + "\n");
    atomic(directory.path, "morning-report.md", markdown(report));
    return report;
  } };
}

function assembleSessionReport(store: OvernightStore, session: Session, config: SessionConfig, now: number) {
  const events = store.events(session.id);
  const slots = store.slots(session.id).map((slot) => ({ ...slot, early: slot.investigationId && !slot.report ? store.investigation(slot.investigationId) : null }));
  const previous = new Set<string>();
  const sonarSeen = new Set<string>();
  const findings = events.flatMap(({ slot, timestamp, data }) => {
    if (data.outcome !== "RACE_DETECTED") return [];
    const keys: unknown[] = Array.isArray(data.findings) ? data.findings : [data.finding];
    return keys.filter((key): key is string => typeof key === "string").map((fingerprint) => {
      const recurring = previous.has(fingerprint);
      previous.add(fingerprint);
      return { slot, timestamp, target: String(data.target), fingerprint, kind: recurring ? "recurring" as const : "new" as const };
    });
  });
  const observations = slots.flatMap(({ target, id, report, early }) => {
    if (!report?.sonar && !early?.sonar) return [];
    const observation = report?.sonar?.observation ?? early?.sonar ?? null;
    return [{ target, slot: id, observation, influence: report?.sonar?.influence ?? null, findings: observation?.findings.map(({ key, correlation }) => {
      const scoped = JSON.stringify([target, observation.scope, observation.branch, key]);
      const recurring = sonarSeen.has(scoped);
      sonarSeen.add(scoped);
      return { key, correlation, kind: recurring ? "recurring" : "new" };
    }) ?? [] }];
  });
  const reports = slots.flatMap((slot) => slot.report ? [{ target: slot.target, slot: slot.id, dueAt: time(slot.due), startedAt: time(slot.started),
    finishedAt: time(slot.ended), report: slot.report }] : []);
  const repairs = reports.filter(({ report }) => report.repair?.attempts.length || report.verification);
  const requests = store.requestCount(session.id);
  const reservations = events.filter(({ event }) => event === "repair.request_reserved").map(({ slot, timestamp, data }) => ({
    slot, timestamp, attempt: Number(data.attempt), recorded: repairs.some((entry) => entry.slot === slot &&
      entry.report.repair?.attempts.some(({ attempt }) => attempt === data.attempt)),
  }));
  const missed = events.filter(({ event }) => event === "slot.missed");
  const failures = events.filter(({ event }) => event === "investigation.failed");
  const recovery = events.filter(({ event }) => ["session.resumed", "session.paused", "investigation.resumed", "investigation.reconciled", "slot.duplicate", "repair.decision", "repair.skipped"].includes(event));
  const asOf = session.ended ?? now;
  return { schemaVersion: 1, sessionId: session.id, sessionKey: session.key, mode: config.mode,
    status: session.ended === null ? "paused" as const : "ended" as const,
    startedAt: time(session.start), plannedEndAt: time(session.deadline), endedAt: time(session.ended), reportedAt: time(asOf), elapsedMs: Math.max(0, asOf - session.start),
    intervalMs: config.intervalMs,
    packages: config.targets.map(({ name, packageDir }) => ({ name, packageDir, planned: Math.ceil(config.durationMs / config.intervalMs),
      attempted: slots.filter((s) => s.target === name && s.started !== null && s.failure !== "interrupted_before_source_pin").length,
      completed: slots.filter((s) => s.target === name && (s.report?.diagnostic.before ?? s.early?.evidence.outcome)).length,
      missed: missed.filter(({ data }) => data.target === name).reduce((sum, { data }) => sum + Number(data.count), 0) })),
    investigations: slots.flatMap(({ report, early, id, target, due, started, ended, failure }) => report || early ? [{
      slot: id, target, dueAt: time(due), startedAt: time(started), finishedAt: time(ended), outcome: report?.diagnostic.before ?? early?.evidence.outcome ?? null,
      locations: report?.investigation.locations ?? early?.evidence.races.flatMap(({ test, accesses }) => accesses.flatMap(({ frames }) =>
        frames.map(({ file, line }) => ({ file, line, test })))) ?? [],
      investigationId: report?.investigationId ?? early?.runId ?? null,
      report: report?.artifacts.json ?? null, disposition: report?.failure?.code ?? failure ?? (early ? "workflow_interrupted" : null),
    }] : []),
    findings, repairs: repairs.map(({ target, slot, report }) => ({ target, slot, attempts: report.repair?.attempts ?? [],
      verification: report.verification, patch: report.repair?.patchArtifact ?? null })),
    sonar: observations, failures, missed, recovery,
    modelUsage: { budget: config.requestBudget, reserved: requests, reservations,
      scriptedInvestigations: slots.reduce((sum, { report, early }) => sum + (report?.recovery?.metrics.investigationModelRequests ?? Number(!!early)), 0),
      liveAttemptsRecorded: repairs.reduce((sum, { report }) => sum + (report.recovery?.metrics.liveRepairRequests ?? 0), 0),
      reportedTokens: reports.flatMap(({ report }) => report.recovery?.metrics.totalTokensReported ?? []).reduce<number | null>((sum, n) => (sum ?? 0) + n, null) },
    recommendedActions: [
      ...(missed.length || failures.length ? ["Review missed or failed checks and local runtime availability before relying on session coverage."] : []),
      ...(findings.length ? ["Investigate reproduced races using linked per-check evidence; a clean later check does not prove a fix."] : []),
      ...(repairs.some(({ report }) => report.verification?.outcome === "VERIFIED") ? ["Review locally verified candidates and tests before applying any patch manually."] : []),
      ...(observations.length ? ["Review advisory SonarQube findings separately; confirmation requires a subsequent analysis of the intended change."] : []),
      "Continue monitoring; no checkout or remote repository was modified by Night Shift.",
    ], artifacts: { markdown: `runs/${session.id}/morning-report.md`, json: `runs/${session.id}/report.json`, events: `runs/${session.id}/events.jsonl` },
  };
}

export type OvernightReport = ReturnType<typeof assembleSessionReport>;
const text = (value: unknown) => String(value ?? "unavailable").replace(/\s+/g, " ").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)
  .replace(/[\\`*_{}\[\]|!]/g, "\\$&");

function markdown(report: OvernightReport) {
  const section = (title: string, lines: string[]) => ["", `## ${title}`, "", ...(lines.length ? lines.map((line) => `- ${line}`) : ["- None recorded."])];
  return [`# Night Shift overnight report — ${report.status}`, "", `- Session: ${text(report.sessionKey)} (${text(report.mode)})`,
    `- Started: ${report.startedAt}; planned end: ${report.plannedEndAt}; actual end: ${text(report.endedAt)}; elapsed at report: ${report.elapsedMs} ms.`,
    ...section("Packages monitored", report.packages.map((pkg) => `${text(pkg.name)} (${text(pkg.packageDir)}): ${pkg.completed} observed diagnostic(s), ${pkg.attempted} started, ${pkg.missed} missed, ${pkg.planned} planned.`)),
    ...section("Investigations performed", report.investigations.map((i) => `${text(i.target)} at ${text(i.startedAt)} (due ${i.dueAt}): ${text(i.outcome)}${i.disposition ? `; ${text(i.disposition)}` : ""}. ${text(i.report)}`)),
    ...section("New and recurring local findings", report.findings.map((f) => `${text(f.target)} at ${f.timestamp}: ${f.kind} reproduced race evidence (${f.fingerprint.slice(0, 12)}).`)),
    ...section("Repairs attempted and locally verified", [
      ...report.repairs.map((r) => `${text(r.target)}: ${r.attempts.length} reserved attempt(s), verification ${text(r.verification?.outcome)}, patch ${text(r.patch)}.`),
      ...report.modelUsage.reservations.filter(({ recorded }) => !recorded).map(({ slot, timestamp, attempt }) =>
        `Attempt ${attempt} reserved at ${timestamp} for slot ${text(slot)}; no finished workflow report recorded it.`),
    ]),
    ...section("SonarQube observations", report.sonar.map((s) => `${text(s.target)}: ${text(s.observation?.availability)}, retrieved ${text(s.observation?.retrievedAt)}, analyzed ${text(s.observation?.analysisAt)}, gate ${text(s.observation?.qualityGate)}, Git revision ${text(s.observation?.revision.status)}. ${s.findings.map((f) => `${text(f.key)} (${f.kind}, ${text(f.correlation)})`).join(", ") || "No findings recorded."}`)),
    ...section("Failures, missed checks, and recovery", [...report.failures, ...report.missed, ...report.recovery].sort((a, b) => a.sequence - b.sequence)
      .map((event) => event.data.failure === "interrupted_before_source_pin" ?
        `${event.timestamp}: ${text(event.data.target)} did not run. The earlier start was interrupted before its source was pinned; the check was not replayed against the current checkout.` :
        `${event.timestamp}: ${text(event.event)} ${text(JSON.stringify(event.data))}`)),
    ...section("Model usage", [`Session request reservations: ${report.modelUsage.reserved}/${report.modelUsage.budget}; scripted Investigator calls: ${report.modelUsage.scriptedInvestigations}; live attempts recorded in child reports: ${report.modelUsage.liveAttemptsRecorded}; provider-reported tokens: ${text(report.modelUsage.reportedTokens)}.`]),
    ...section("Recommended developer actions", report.recommendedActions.map(text)), "", `JSONL: ${text(report.artifacts.events)}`, "",
  ].join("\n");
}
