import type { AgentActivity, CheckDetail, CheckRow, Diagnostic, SessionDetail, SonarObservation, Verification } from "./contract.js";
import type { EvidenceDatabase } from "./database.js";
import { type Data, EvidenceFiles, code, count, dateMs, file, id, list, object, oneOf, parse, record, signature, text, timestamp } from "./evidence.js";

export const diagnostic = (value: unknown): Diagnostic | null => oneOf(value, ["CLEAN", "RACE_DETECTED", "TEST_FAILURE", "BUILD_FAILURE", "TIMEOUT", "TOOL_ERROR"]);
export const verdict = (value: unknown) => oneOf(value, ["VERIFIED", "REJECTED", "INCONCLUSIVE"]);
export const fresh = (value: unknown, now: number) => (dateMs(value) ?? 0) > now;
export const checkState = (result: Diagnostic | null, fallback: CheckRow["state"]): CheckRow["state"] =>
  result === "CLEAN" ? "clean" : result === "RACE_DETECTED" ? "race" : result ? "failed" : fallback;

export function sonar(target: string, input: unknown, disabled = false): SonarObservation {
  const value = object(input);
  return { target, state: oneOf(value.availability, ["complete", "partial", "unavailable"]) ?? (disabled ? "disabled" : "not-recorded"),
    gate: oneOf(value.qualityGate, ["OK", "WARN", "ERROR", "NONE"]), analysisAt: timestamp(value.analysisAt), retrievedAt: timestamp(value.retrievedAt),
    reason: code(value.reason), revision: oneOf(record(value.revision).status, ["match", "mismatch", "unknown"]),
    findings: list(value.findings).slice(0, 24).flatMap((finding) => {
      const row = record(finding);
      const key = code(row.key);
      const name = file(row.file);
      return key && name ? [{ key, file: name, line: count(row.startLine), severity: code(row.severity), correlation: code(row.correlation) }] : [];
    }) };
}

export function tokenTotal(value: unknown) {
  const usage = object(value);
  const tokens = [usage.inputTokens, usage.outputTokens, usage.reasoningTokens].map(count);
  return count(usage.totalTokens) ?? (tokens.some((part) => part !== null) ? tokens.reduce<number>((sum, part) => sum + (part ?? 0), 0) : null);
}

function sum(values: (number | null)[]) {
  return values.some((value) => value !== null) ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : null;
}

export function standaloneUsage(data: ReturnType<typeof loadCheck>): SessionDetail["usage"] {
  const history = record(record(data.report.recovery).metrics);
  const investigation = record(data.report.investigation);
  const scripted = investigatorMode(data, false) === "scripted";
  const live = data.attempts.filter(({ mode }) => mode === "live");
  return {
    scripted: scripted ? count(history.investigationModelRequests) ?? count(data.investigation.investigate_attempts) : null,
    liveReserved: data.attempts.some(({ mode }) => mode === "unknown") ? null : live.length,
    liveRecorded: data.attempts.some(({ mode }) => mode === "unknown") ? null : live.filter(({ tokens, model, status }) => tokens !== null || model !== null || status === "succeeded").length,
    tokens: count(history.totalTokensReported) ?? sum([tokenTotal(investigation.usage), ...data.attempts.map(({ tokens }) => tokens)]), budget: null,
  };
}

function attempt(row: Data, persisted: boolean): CheckDetail["attempts"][number][] {
  const number = count(row.attempt);
  if (!number) return [];
  return [{ attempt: number, status: code(row.status) ?? "unknown", mode: oneOf(persisted ? row.inference_mode : row.mode, ["live", "offline"]) ?? "unknown",
    startedAt: timestamp(persisted ? row.started_at : row.startedAt), endedAt: timestamp(persisted ? row.ended_at : row.endedAt),
    model: text(persisted ? row.actual_model : row.actualModel, 160), tokens: tokenTotal(persisted ? row.usage_json : row.usage),
    candidateId: id(persisted ? row.candidate_id : row.candidateId) }];
}

export function loadCheck(db: EvidenceDatabase, files: EvidenceFiles, orchestrationId: string | null, investigationId: string | null, saved?: unknown) {
  const orchestration = orchestrationId ? db.orchestration(orchestrationId) : undefined;
  const report = object(saved ?? orchestration?.report);
  const investigationKey = id(orchestration?.investigation_id) ?? investigationId ?? id(report.investigationId);
  const investigation = investigationKey ? db.investigation(investigationKey) ?? {} : {};
  const progress = investigationKey ? db.investigationProgress(investigationKey) ?? {} : {};
  const investigationReport = object(investigation.report);
  const evidence = investigationReport.evidence ? record(investigationReport.evidence) : object(progress.diagnostic);
  const repair = investigationKey ? db.repair(investigationKey) ?? {} : {};
  const repairId = id(repair.repair_id) ?? id(orchestration?.repair_id);
  const storedAttempts = repairId ? db.attempts(repairId) : [];
  const attempts = storedAttempts.length ? storedAttempts.flatMap((row) => attempt(row, true)) : list(record(report.repair).attempts).flatMap((row) => attempt(record(row), false));
  return { orchestrationId, orchestration, report, investigationKey, investigation, progress, investigationReport, evidence, repair, repairId,
    attempts, verificationRows: repairId ? db.verifications(repairId) : [], files,
    selectedVerificationId: id(report.verificationId) ?? id(orchestration?.verification_id) };
}

type CheckData = ReturnType<typeof loadCheck>;

function locations(data: CheckData) {
  const locations = list(record(data.report.investigation).locations);
  const frames = locations.length ? locations : list(data.evidence.races).flatMap((race) => list(record(race).accesses).flatMap((access) =>
    list(record(access).frames).map((frame) => ({ ...record(frame), test: record(race).test }))));
  const distinct = new Map<string, CheckDetail["locations"][number]>();
  for (const item of frames.slice(0, 400)) {
    const frame = record(item);
    const path = file(frame.file);
    const line = count(frame.line);
    if (path && line) distinct.set(`${path}:${line}`, { file: path, line, test: code(frame.test) });
  }
  return [...distinct.values()];
}

function stage(value: unknown): Verification["stages"][number][] {
  const row = record(value);
  const name = oneOf(row.stage, ["integrity", "isolation", "build", "test", "race", "vet"]);
  return name ? [{ stage: name, outcome: oneOf(row.outcome, ["PASSED", "REJECTED", "INCONCLUSIVE"]), startedAt: timestamp(row.startedAt), endedAt: timestamp(row.endedAt),
    durationMs: count(row.durationMs), tests: Object.entries(record(row.testPasses)).slice(0, 200).flatMap(([key, value]) => {
      const passes = count(value);
      const name = text(key, 240);
      return name && passes !== null ? [{ name, passes }] : [];
    }) }] : [];
}

function verification(db: EvidenceDatabase, data: CheckData, row: Data): Verification[] {
  const verificationId = id(row.verification_id);
  if (!verificationId) return [];
  const artifact = object(data.files.read(verificationId, "verification.json", 8 * 1024 * 1024));
  const committed = object(row.report);
  const published = artifact.verificationId === verificationId && artifact.repairId === data.repairId && artifact.outcome === row.outcome ? artifact : {};
  const historical = data.selectedVerificationId === verificationId ? record(data.report.verification) : {};
  const result = { ...historical, ...published, ...committed };
  const stages = list(result.stages).flatMap(stage);
  return [{ id: verificationId, outcome: verdict(row.outcome ?? result.outcome), execution: code(result.execution), repetitions: count(result.raceTestRepetitions),
    checksNotRun: list(result.checksNotRun).flatMap((item) => code(item) ?? []), stages: stages.length ? stages : db.stages(verificationId).flatMap((entry) => stage(object(entry.result))) }];
}

export function checkDetail(db: EvidenceDatabase, data: CheckData, row: CheckRow, signatures: CheckDetail["signatures"]): CheckDetail {
  const verificationResults = data.verificationRows.flatMap((entry) => verification(db, data, entry));
  const historical = record(data.report.repair);
  const published = object(data.repair.report);
  const candidateRows = data.repairId ? db.candidates(data.repairId) : [];
  const legacyFingerprint = signature(published.candidateSourceFingerprint);
  if (data.repairId && legacyFingerprint && !candidateRows.some(({ fingerprint }) => fingerprint === legacyFingerprint)) {
    candidateRows.push({ candidate_id: id(published.candidateId) ?? data.repairId, fingerprint: legacyFingerprint, attempt: published.attempt,
      report: published, validation: "valid" });
  }
  const candidates = candidateRows.flatMap((entry) => {
    const candidateId = id(entry.candidate_id);
    if (!candidateId) return [];
    const candidate = object(entry.report);
    const fingerprint = signature(entry.fingerprint);
    const selected = historical.candidateId === candidateId || Boolean(fingerprint && historical.candidateFingerprint === fingerprint);
    const linked = new Set(data.verificationRows.filter((item) => item.candidate_id === candidateId ||
      (item.candidate_id == null && Boolean(fingerprint && item.candidate_fingerprint === fingerprint))).map((item) => item.verification_id));
    const patch = entry.validation === "valid" && (Object.keys(candidate).length || selected) ?
      data.files.patch(data.orchestrationId, candidateId, selected, candidate.unifiedPatch) : null;
    return [{ id: candidateId, attempt: count(entry.attempt) ?? data.attempts.find((item) => item.candidateId === candidateId)?.attempt ?? null,
      file: file(candidate.targetFile ?? (selected ? historical.targetFile : null)) ?? file(/^--- a\/([^\r\n]+)\r?\n/.exec(patch ?? "")?.[1]),
      rootCause: text(selected ? historical.rootCause ?? candidate.rootCause : candidate.rootCause),
      strategy: text(selected ? historical.strategy ?? candidate.repairStrategy : candidate.repairStrategy),
      patch, verification: verificationResults.filter((item) => linked.has(item.id)) }];
  });
  const savedDecisions = data.orchestrationId ? db.decisions(data.orchestrationId) : [];
  const retries = savedDecisions.flatMap(({ created_at, decision_json }) => {
    const value = object(decision_json);
    const decision = oneOf(value.decision, ["regenerate", "wait", "ready", "stop", "manual"]);
    return decision ? [{ at: timestamp(created_at), attempt: count(value.attempt), decision, classification: code(value.classification), retryAt: timestamp(record(value.window).retryAt) }] : [];
  });
  const history: CheckDetail["retries"] = retries;
  if (!history.length && data.orchestrationId) {
    for (const event of data.files.events(data.orchestrationId)) if (event.event === "orchestration.resumed") {
      history.push({ at: timestamp(event.timestamp), attempt: null, decision: "resumed", classification: null, retryAt: null });
    }
  }
  return { ...row, summary: text(record(data.report.investigation).summary ?? data.investigationReport.summary), locations: locations(data),
    signatures, attempts: data.attempts, retries: history, candidates, verification: verificationResults };
}

function investigatorMode(data: CheckData, overnight: boolean): AgentActivity["mode"] {
  if (overnight) return "scripted";
  const metrics = record(record(data.report.recovery).metrics);
  const model = record(data.report.investigation).model;
  if (metrics.investigatorMode === "local" || (typeof model === "string" && model.startsWith("local-chat"))) return "local inference";
  if (metrics.investigatorMode === "offline" || model === "night-shift-scripted" || model === "scripted") return "scripted";
  return null;
}

function afterStart(events: Data[], start: string, types: string[]) {
  return events.findLast((event) => typeof event.event === "string" && types.includes(event.event) && (timestamp(event.timestamp) ?? "") >= start);
}

export function agents(data: CheckData, target: string, now: number, overnight: boolean, active: boolean, skip: string | null): AgentActivity[] {
  const investigationEvents = data.files.events(data.investigationKey);
  const start = investigationEvents.findLast((event) => event.event === "investigator.started");
  const began = timestamp(start?.timestamp);
  const terminal = began ? afterStart(investigationEvents, began, ["run.finished", "run.failed"]) : undefined;
  const resumed = began ? afterStart(investigationEvents, began, ["run.resumed"]) : undefined;
  const checkpoint = list(objectArray(data.progress.completed_json)).includes("investigate");
  const done = data.investigation.status === "succeeded" || checkpoint || terminal?.event === "run.finished";
  const investigator: AgentActivity = { agent: "Investigator", mode: investigatorMode(data, overnight), target,
    state: done ? "completed" : terminal?.event === "run.failed" ? "failed" : began ?
      active && !resumed && fresh(data.investigation.lease_expires_ms, now) ? "running" : "interrupted" : "not-recorded",
    startedAt: began, endedAt: timestamp(terminal?.timestamp ?? (checkpoint ? data.progress.created_at : null)), note: null };

  const last = data.attempts.at(-1);
  const repairing = active && fresh(data.repair.lease_expires_ms, now);
  const hasResponse = last && (last.model !== null || last.tokens !== null);
  const repair: AgentActivity = { agent: "Repair", mode: last?.mode === "live" ? "live inference" : last?.mode === "offline" ? "scripted" : null, target,
    state: last ? last.status === "succeeded" ? "completed" : last.status === "running" ?
      repairing ? hasResponse ? "running" : "not-recorded" : "interrupted" : last.status === "interrupted" ? "interrupted" : "failed" : skip ? "skipped" : "not-recorded",
    startedAt: last?.startedAt ?? null, endedAt: last?.endedAt ?? null,
    note: last?.status === "running" && !hasResponse ? "Request reserved; response not recorded" : last?.status ?? skip };

  const row = data.verificationRows.at(-1);
  const verificationId = id(row?.verification_id);
  const verificationEvents = data.files.events(verificationId);
  const verdictValue = verdict(row?.outcome);
  const firstStage = verificationEvents.find((event) => event.event === "verification.stage.started");
  const lastStage = verificationEvents.findLast((event) => event.event === "verification.stage.started");
  const lastStageAt = timestamp(lastStage?.timestamp);
  const finished = verificationEvents.findLast((event) => event.event === "run.finished");
  const terminalStage = lastStageAt ? afterStart(verificationEvents, lastStageAt, ["verification.stage.checkpointed", "run.resumed", "run.finished", "run.interrupted"]) : undefined;
  const verifier: AgentActivity = { agent: "Verifier", mode: verificationId ? "deterministic" : null, target,
    state: verdictValue ? verdictValue === "VERIFIED" ? "completed" : "failed" : lastStageAt && !terminalStage && active && fresh(row?.lease_expires_ms, now) ? "running" :
      lastStageAt && !fresh(row?.lease_expires_ms, now) ? "interrupted" : "not-recorded",
    startedAt: timestamp(firstStage?.timestamp), endedAt: timestamp(finished?.timestamp ?? (verdictValue ? row?.updated_at : null)), note: verdictValue };
  return [investigator, repair, verifier];
}

function objectArray(input: unknown): unknown {
  return typeof input === "string" ? parse(input) : input;
}

export function emptyAgents(): AgentActivity[] {
  return (["Investigator", "Repair", "Verifier"] as const).map((agent) => ({ agent, state: "not-recorded", mode: null, startedAt: null, endedAt: null, target: null, note: null }));
}
