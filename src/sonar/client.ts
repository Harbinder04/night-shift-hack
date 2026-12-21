import type { RaceEvidence } from "../types.js";
import { cloudHosts, correlateSonar, maxSonarFindings, relativeSonarPath, revisionId,
  type SonarEvidence, type SonarGate, type SonarIssue, type SonarReason, type SonarScope } from "./evidence.js";

export type SonarIntegration = {
  scope: SonarScope | null;
  observe(evidence: RaceEvidence, checkoutRevision: string | null, signal: AbortSignal): Promise<SonarEvidence>;
};
export type SonarRun = { integration: SonarIntegration; checkoutRevision: string | null };

const limits = { timeoutMs: 6_000, responseBytes: 512 * 1024, pageSize: 100, pages: 4 } as const;
const branchName = /^[\w.+/@-]{1,240}$/;
const projectKey = /^[\w.:-]{1,160}$/;
const id = /^[\w.:-]{1,160}$/;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const line = (value: unknown) => count(value) && value > 0 && value <= 1_000_000 ? value : null;
const time = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:?\d\d)$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
class ReadFailure extends Error {
  constructor(readonly code: SonarReason) { super(code); }
}

export function configureSonar(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch): SonarIntegration | undefined {
  if (env.NIGHT_SHIFT_SONAR_ENABLED !== "1") return;
  const rawToken = env.NIGHT_SHIFT_SONAR_TOKEN?.trim();
  const token = rawToken && /^[A-Za-z\d._~+/-]{1,512}={0,2}$/.test(rawToken) ? rawToken : null;
  const otherCredential = env.OPENROUTER_API_KEY?.trim();
  // Nothing from the transport crosses the trust boundary before field-level validation.
  const safe = (value: unknown): value is string => typeof value === "string" &&
    !(rawToken && value.includes(rawToken)) && !(otherCredential && value.includes(otherCredential)) && !/\bsk-or-v1-[a-f\d]{64}\b/i.test(value);
  const region = env.NIGHT_SHIFT_SONAR_REGION ?? "eu";
  const project = env.NIGHT_SHIFT_SONAR_PROJECT_KEY;
  const branch = env.NIGHT_SHIFT_SONAR_BRANCH || null;
  const pathPrefix = env.NIGHT_SHIFT_SONAR_PATH_PREFIX || "";
  const scope: SonarScope | null = Object.hasOwn(cloudHosts, region) && safe(project) && projectKey.test(project) &&
    (branch === null || (safe(branch) && branchName.test(branch))) &&
    (!pathPrefix || (safe(pathPrefix) && relativeSonarPath(pathPrefix)))
    ? { region: region as SonarScope["region"], project, branch, pathPrefix } : null;
  return { scope, observe };

  async function observe(evidence: RaceEvidence, checkoutRevision: string | null, parent: AbortSignal): Promise<SonarEvidence> {
    parent.throwIfAborted();
    const checkout = safe(checkoutRevision) ? revisionId(checkoutRevision) : null;
    const result: SonarEvidence = { scope, branch: scope?.branch ?? null, analysisAt: null, retrievedAt: new Date().toISOString(),
      qualityGate: null, revision: { checkout, analyzed: null, status: "unknown" }, availability: "unavailable", reason: null,
      correlation: "issues_unavailable", projectIssueTotal: null, packageFindingCount: 0, findings: [] };
    if (!scope || !token) return { ...result, reason: scope ? "missing_token" : "invalid_config" };
    const target = scope;
    const authorization = `Bearer ${token}`;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(limits.timeoutMs)]);
    const cause = (error: unknown): SonarReason => {
      parent.throwIfAborted();
      return signal.aborted ? "timeout" : error instanceof ReadFailure ? error.code : "network";
    };
    async function read(path: "/api/project_branches/list" | "/api/project_analyses/search" | "/api/issues/search", params: Record<string, string>) {
      const url = new URL(path, cloudHosts[target.region]);
      url.search = new URLSearchParams(params).toString();
      signal.throwIfAborted();
      const response = await transport(url, { method: "GET", redirect: "error", signal, headers: { Authorization: authorization, Accept: "application/json" } });
      if (!response.ok || response.redirected) {
        void response.body?.cancel().catch(() => {});
        throw new ReadFailure(response.status === 401 || response.status === 403 ? "auth" : response.status === 404 ? "not_found"
          : response.status === 429 ? "rate_limit" : "network");
      }
      return readBody(response, signal);
    }
    async function readBranch() {
      const value = await read("/api/project_branches/list", { project: target.project });
      if (!Array.isArray(value.branches)) throw new ReadFailure("invalid_response");
      const matches = value.branches.map(record).filter((item) => target.branch === null ? item.isMain === true : item.name === target.branch);
      if (!matches.length) return null;
      const item = matches[0]!;
      if (matches.length !== 1 || !safe(item.name) || !branchName.test(item.name)) throw new ReadFailure("invalid_response");
      const gate = record(item.status).qualityGateStatus;
      const qualityGate: SonarGate | null = gate === "OK" || gate === "WARN" || gate === "ERROR" || gate === "NONE" ? gate : null;
      return { branch: item.name, analysisAt: time(item.analysisDate), short: item.type === "SHORT", qualityGate };
    }
    let before: Awaited<ReturnType<typeof readBranch>>;
    try { before = await readBranch(); }
    catch (error) { return { ...result, reason: cause(error) }; }
    if (!before) return { ...result, reason: "not_found" };
    const { branch: actual, analysisAt, qualityGate } = before;
    Object.assign(result, { branch: actual, analysisAt, qualityGate });
    if (!analysisAt) return { ...result, reason: "no_analysis" };
    const shortBranch = before.short;
    async function addRevision() {
      if (shortBranch) return;
      try {
        const response = await read("/api/project_analyses/search", { project: target.project, ...(target.branch ? { branch: actual } : {}), p: "1", ps: "2" });
        const matching = Array.isArray(response.analyses) ? response.analyses.slice(0, 2).map(record).filter((item) => time(item.date) === analysisAt) : [];
        const revision = matching.length === 1 ? matching[0]!.revision : null;
        const analyzed = safe(revision) ? revisionId(revision) : null;
        result.revision = { checkout, analyzed, status: checkout && analyzed ? checkout === analyzed ? "match" : "mismatch" : "unknown" };
      } catch (error) { cause(error); /* Revision metadata is optional. */ }
    }

    const issues: SonarIssue[] = [];
    const seen = new Set<string>();
    let pageSize: number | undefined;
    let reason: SonarReason | null = null;
    let malformed = false;
    for (let p = 1; p <= limits.pages; p++) {
      let value: Record<string, unknown>;
      try {
        value = await read("/api/issues/search", { componentKeys: target.project, branch: actual, languages: "go",
          impactSoftwareQualities: "RELIABILITY", issueStatuses: "OPEN,CONFIRMED", p: String(p), ps: String(limits.pageSize), s: "FILE_LINE" });
      } catch (error) { reason = cause(error); break; }
      const paging = record(value.paging);
      const { total, pageIndex, pageSize: size } = paging;
      if (pageIndex !== p || !count(total) || !count(size) || !size || size > limits.pageSize || !Array.isArray(value.issues) ||
          (pageSize !== undefined && (size !== pageSize || total !== result.projectIssueTotal))) { reason = "invalid_response"; break; }
      result.projectIssueTotal = total;
      pageSize = size;
      const expected = Math.min(size, Math.max(0, total - (p - 1) * size));
      if (value.issues.length !== expected) malformed = true;
      const components = new Map((Array.isArray(value.components) ? value.components : []).map(record).map((item) => [item.key, item.path]));
      for (const row of value.issues.slice(0, expected)) {
        const entry = record(row);
        if (!safe(entry.key) || !id.test(entry.key) || seen.has(entry.key)) { malformed = true; continue; }
        seen.add(entry.key);
        const issue = projectIssue(entry, components.get(entry.component), target, safe);
        if (issue) issues.push(issue);
      }
      if (p * size >= total) break;
      if (p === limits.pages) reason = "result_limit";
    }
    if (result.projectIssueTotal === null) {
      if (reason !== "rate_limit" && reason !== "timeout") await addRevision();
      return { ...result, reason };
    }
    try {
      const after = await readBranch();
      if (!after || after.analysisAt !== analysisAt || after.branch !== actual) {
        return { ...result, branch: after?.branch ?? actual, analysisAt: after?.analysisAt ?? null, qualityGate: after?.qualityGate ?? null,
          availability: "partial", reason: "analysis_changed", correlation: "analysis_unconfirmed", projectIssueTotal: null };
      }
      result.qualityGate = after.qualityGate;
    } catch (error) {
      cause(error); // A shutdown is not an availability result to checkpoint.
      return { ...result, availability: "partial", reason: "analysis_unconfirmed", correlation: "analysis_unconfirmed", projectIssueTotal: null };
    }
    if (reason !== "rate_limit") await addRevision();
    const findings = correlateSonar(issues, evidence);
    reason ??= malformed ? "invalid_response" : findings.length > maxSonarFindings ? "result_limit" : null;
    parent.throwIfAborted();
    return { ...result, retrievedAt: new Date().toISOString(), availability: reason ? "partial" : "complete", reason,
      correlation: evidence.localPackage ? "compared" : "package_unknown", packageFindingCount: findings.length, findings: findings.slice(0, maxSonarFindings) };
  }
}

async function readBody(response: Response, signal: AbortSignal) {
  let bytes = 0;
  const bounded = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > limits.responseBytes) throw new ReadFailure("response_limit");
      controller.enqueue(chunk);
    },
  }), { signal });
  try {
    const body: unknown = await new Response(bounded).json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ReadFailure("invalid_response");
    return record(body);
  } catch (error) {
    if (error instanceof ReadFailure) throw error;
    throw new ReadFailure("invalid_response");
  }
}

function projectIssue(entry: Record<string, unknown>, componentPath: unknown, scope: SonarScope,
  safe: (value: unknown) => value is string): SonarIssue | undefined {
  if ((entry.project !== undefined && entry.project !== scope.project) || !safe(entry.component) || !entry.component.startsWith(`${scope.project}:`)) return;
  const path = componentPath === undefined ? entry.component.slice(scope.project.length + 1) : componentPath;
  const prefix = scope.pathPrefix ? `${scope.pathPrefix}/` : "";
  if (!safe(path) || !relativeSonarPath(path) || !path.startsWith(prefix) || !path.endsWith(".go")) return;
  const status = entry.issueStatus ?? (entry.status === "REOPENED" ? "OPEN" : entry.status);
  if (status !== "OPEN" && status !== "CONFIRMED") return;
  const reliability = Array.isArray(entry.impacts) ? entry.impacts.map(record).find(({ softwareQuality }) => softwareQuality === "RELIABILITY") : undefined;
  if (Array.isArray(entry.impacts) && !reliability) return;
  const severity = reliability?.severity;
  const range = record(entry.textRange);
  const startLine = line(range.startLine) ?? line(entry.line);
  const endLine = line(range.endLine);
  return { key: entry.key as string, rule: safe(entry.rule) && id.test(entry.rule) ? entry.rule : null, status,
    severity: severity === "INFO" || severity === "LOW" || severity === "MEDIUM" || severity === "HIGH" || severity === "BLOCKER" ? severity : null,
    file: path.slice(prefix.length), startLine, endLine: startLine !== null && endLine !== null && endLine >= startLine ? endLine : startLine };
}
