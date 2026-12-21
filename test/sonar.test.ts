import assert from "node:assert/strict";
import { test } from "node:test";
import { configureSonar } from "../src/sonar/client.js";
import { correlateSonar, revisionId, sonarRepairContext, type SonarIssue } from "../src/sonar/evidence.js";
import type { RaceEvidence } from "../src/types.js";

const token = "squ_test_token_not_a_credential";
const config = { NIGHT_SHIFT_SONAR_ENABLED: "1", NIGHT_SHIFT_SONAR_PROJECT_KEY: "team:go", NIGHT_SHIFT_SONAR_TOKEN: token };
const analyzed = "a".repeat(40);
const checkout = "b".repeat(40);
const at = "2025-01-02T13:00:00+0100";
const file = "internal/stats/window.go";
const testFile = "internal/stats/window_test.go";
const pkg = { name: "stats", importPath: "example.org/go/internal/stats", modulePath: "example.org/go", implementation: [file], tests: [testFile] };
const baseline: RaceEvidence = { issue: { kind: "go-data-race", sourceDigest: "snapshot", local: { repository: "repo", packageDir: "internal/stats" } },
  outcome: "RACE_DETECTED", failure: null, artifact: "go-race-test.json", command: [], startedAt: at, endedAt: at,
  durationMs: 1, exitCode: 1, signal: null, localPackage: pkg, races: [{ package: pkg.importPath, test: "TestRace", accesses: [
    { operation: "read", goroutine: "goroutine 1", frames: [{ file, function: "Read", line: 5 }] },
    { operation: "write", goroutine: "goroutine 2", frames: [{ file, function: "Write", line: 6 }] },
  ] }] };
const branches = (branch = "main", analysisDate: string | null = at, gate: string | null = "ERROR") => ({ branches: [
  { name: branch, isMain: true, type: "LONG", analysisDate, status: { qualityGateStatus: gate } },
] });
const history = (revision: unknown = analyzed, date = at) => ({ analyses: [{ key: "analysis-1", date, revision }] });
const issue = (key: string, path: string, extra: Record<string, unknown> = {}) => ({ key, component: `team:go:${path}`, project: "team:go",
  rule: "go:S123", issueStatus: "OPEN", impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }], ...extra });
const page = (issues: unknown[], p = 1, pageSize = 100, total = issues.length, components: unknown[] = []) =>
  ({ paging: { pageIndex: p, pageSize, total }, issues, components });
const transportOf = (fn: (url: URL, init: RequestInit) => unknown): typeof fetch => async (input, init) => {
  const value = await fn(new URL(String(input)), init!);
  return value instanceof Response ? value : Response.json(value);
};
const unexpected = () => assert.fail("Unexpected SonarQube request");
const signal = () => new AbortController().signal;

void test("SonarQube is opt-in and accepts only a scoped Cloud target and usable bearer credential", async () => {
  assert.equal(configureSonar({ NIGHT_SHIFT_SONAR_TOKEN: token }, transportOf(unexpected)), undefined);
  for (const changed of [{ NIGHT_SHIFT_SONAR_REGION: "https://evil.invalid" }, { NIGHT_SHIFT_SONAR_BRANCH: "branch name" },
    { NIGHT_SHIFT_SONAR_PATH_PREFIX: "modules/../x" }, { NIGHT_SHIFT_SONAR_PROJECT_KEY: "a,b" }, { NIGHT_SHIFT_SONAR_PROJECT_KEY: token }]) {
    const sonar = configureSonar({ ...config, ...changed }, transportOf(unexpected))!;
    assert.equal(sonar.scope, null);
    assert.equal((await sonar.observe(baseline, checkout, signal())).reason, "invalid_config");
  }
  for (const missing of ["", "a\ninvalid"]) {
    const sonar = configureSonar({ ...config, NIGHT_SHIFT_SONAR_TOKEN: missing }, transportOf(unexpected))!;
    const observation = await sonar.observe(baseline, checkout, signal());
    assert.equal(observation.reason, "missing_token");
    assert.equal(observation.revision.checkout, checkout);
  }
});

void test("uses only GETs on the regional Cloud host and correlates exact package files and independent race lines", async () => {
  const called: string[] = [];
  const cloudBranch = "feature/log";
  const prefix = "modules/collector";
  const targetPath = `${prefix}/${file}`;
  const rows = [
    issue("range", targetPath, { textRange: { startLine: 4, endLine: 6 }, message: token }),
    issue("file-only", targetPath, { line: 30, issueStatus: "CONFIRMED" }),
    issue("package-only", `${prefix}/${testFile}`, { line: 5 }),
    issue("basename-collision", `${prefix}/other/window.go`, { line: 5 }),
    issue("prefix-collision", `${prefix}-other/${file}`, { line: 5 }),
    issue("traversal", `${prefix}/../${file}`, { line: 5 }),
    issue("fixed", targetPath, { issueStatus: "FIXED" }),
    issue("unrelated-impact", targetPath, { impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "HIGH" }] }),
    issue("other-project", targetPath, { project: "other" }),
    issue(token, targetPath),
    issue("no-line", targetPath, { rule: token, message: token }),
    issue("explicit-path", "opaque-component", { line: 6, status: "REOPENED", issueStatus: undefined }),
  ];
  const sonar = configureSonar({ ...config, NIGHT_SHIFT_SONAR_REGION: "us", NIGHT_SHIFT_SONAR_BRANCH: cloudBranch,
    NIGHT_SHIFT_SONAR_PATH_PREFIX: prefix }, transportOf((url, init) => {
    called.push(url.pathname);
    assert.equal(url.origin, "https://sonarqube.us");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${token}`);
    assert.ok(!url.href.includes(token));
    if (url.pathname === "/api/project_branches/list") {
      assert.equal(url.searchParams.get("project"), "team:go");
      return { branches: [...branches().branches, { ...branches(cloudBranch).branches[0], isMain: false }] };
    }
    assert.equal(url.searchParams.get("branch"), cloudBranch);
    if (url.pathname === "/api/project_analyses/search") return history();
    assert.deepEqual(Object.fromEntries(url.searchParams), { componentKeys: "team:go", branch: cloudBranch, languages: "go",
      impactSoftwareQualities: "RELIABILITY", issueStatuses: "OPEN,CONFIRMED", p: "1", ps: "100", s: "FILE_LINE" });
    return page(rows, 1, 100, rows.length, [{ key: "team:go:opaque-component", path: targetPath }]);
  }))!;
  const observation = await sonar.observe(baseline, analyzed.toUpperCase(), signal());
  assert.deepEqual(called, ["/api/project_branches/list", "/api/issues/search", "/api/project_branches/list", "/api/project_analyses/search"]);
  assert.equal(observation.analysisAt, "2025-01-02T12:00:00.000Z");
  assert.equal(observation.qualityGate, "ERROR");
  assert.deepEqual(observation.revision, { analyzed, checkout: analyzed, status: "match" });
  assert.equal(observation.availability, "partial"); // An unsafe issue key was discarded, rather than stored.
  assert.equal(observation.reason, "invalid_response");
  assert.equal(observation.packageFindingCount, 5);
  assert.deepEqual(observation.findings.map(({ key, correlation, raceLines }) => [key, correlation, raceLines]), [
    ["range", "race_line_overlap", [5, 6]], ["explicit-path", "race_line_overlap", [6]], ["no-line", "race_file_only", []],
    ["file-only", "race_file_only", []], ["package-only", "package_file_only", []],
  ]);
  assert.equal(observation.findings.find(({ key }) => key === "no-line")?.rule, null);
  assert.ok(!JSON.stringify(observation).includes(token));
});

void test("never guesses a package or uses non-reproduced frames, and withholds mismatched-revision repair context", async () => {
  const relevant: SonarIssue = { key: "key", rule: null, status: "OPEN", severity: null, file, startLine: 5, endLine: null };
  const { localPackage: _missing, ...unknownPackage } = baseline;
  assert.deepEqual(correlateSonar([relevant], unknownPackage), []);
  assert.equal(correlateSonar([relevant], { ...baseline, outcome: "CLEAN" })[0]?.correlation, "package_file_only");
  assert.equal(correlateSonar([relevant], { ...baseline, races: [{ ...baseline.races[0]!, package: "other" }] })[0]?.correlation, "package_file_only");
  const sonar = configureSonar(config, transportOf((url) => url.pathname.includes("/list") ? branches()
    : url.pathname.includes("project_analyses") ? history() : page([issue("overlap", file, { line: 5 })])))!;
  const mismatch = await sonar.observe(baseline, checkout, signal());
  assert.equal(mismatch.revision.status, "mismatch");
  assert.equal(mismatch.findings[0]?.correlation, "race_line_overlap");
  assert.deepEqual(sonarRepairContext(mismatch, file), []);
  assert.equal((await sonar.observe(unknownPackage, null, signal())).correlation, "package_unknown");
  assert.equal(revisionId("abc"), null);
  assert.equal(revisionId("a".repeat(64)), "a".repeat(64));
});

void test("bounds pagination and retained findings and preserves usable pages when a later page fails", async () => {
  for (const mode of ["complete", "paged-cap", "finding-cap", "failed-page", "inconsistent-page"] as const) {
    const pages: number[] = [];
    const sonar = configureSonar(config, transportOf((url) => {
      if (url.pathname.endsWith("/list")) return branches();
      if (url.pathname.includes("project_analyses")) return history();
      const p = Number(url.searchParams.get("p"));
      pages.push(p);
      if (mode === "failed-page" && p === 2) return new Response(token, { status: 429 });
      if (mode === "finding-cap") return page(Array.from({ length: 30 }, (_, i) => issue(`go-${i}`, file)));
      const total = mode === "paged-cap" ? 8 : mode === "inconsistent-page" && p === 2 ? 3 : 2;
      return page([issue(`go-${p}`, file)], p, 1, total);
    }))!;
    const evidence = await sonar.observe(baseline, null, signal());
    assert.equal(evidence.availability, mode === "complete" ? "complete" : "partial");
    assert.equal(evidence.revision.analyzed, mode === "failed-page" ? null : analyzed);
    assert.equal(evidence.revision.status, "unknown");
    assert.equal(evidence.reason, { complete: null, "paged-cap": "result_limit", "finding-cap": "result_limit",
      "failed-page": "rate_limit", "inconsistent-page": "invalid_response" }[mode]);
    assert.equal(evidence.findings.length, { complete: 2, "paged-cap": 4, "finding-cap": 24, "failed-page": 1, "inconsistent-page": 1 }[mode]);
    assert.deepEqual(pages, mode === "paged-cap" ? [1, 2, 3, 4] : mode === "finding-cap" ? [1] : [1, 2]);
    assert.ok(!JSON.stringify(evidence).includes(token));
  }
});

void test("reports unavailable API states without exposing upstream responses, errors or credentials", async () => {
  const cases: [string, () => unknown][] = [
    ["auth", () => new Response(token, { status: 401 })], ["auth", () => new Response(token, { status: 403 })],
    ["not_found", () => new Response(token, { status: 404 })], ["rate_limit", () => new Response(token, { status: 429 })],
    ["network", () => new Response(token, { status: 503 })], ["network", () => Response.redirect("https://example.invalid/")],
    ["network", () => { throw new Error(token); }], ["invalid_response", () => new Response(token)],
    ["invalid_response", () => []], ["invalid_response", () => ({ branches: [{ name: token, isMain: true }] })],
    ["invalid_response", () => ({ branches: [...branches().branches, ...branches().branches] })],
    ["response_limit", () => new Response("x".repeat(513 * 1024))], ["no_analysis", () => branches("main", null, null)],
  ];
  for (const [reason, response] of cases) {
    const sonar = configureSonar(config, transportOf(response))!;
    const evidence = await sonar.observe(baseline, null, signal());
    assert.equal(evidence.availability, "unavailable", reason);
    assert.equal(evidence.reason, reason);
    assert.equal(evidence.qualityGate, null);
    assert.ok(!JSON.stringify(evidence).includes(token));
  }
  const noBranch = configureSonar({ ...config, NIGHT_SHIFT_SONAR_BRANCH: "typo" }, transportOf((url) => {
    assert.equal(url.pathname, "/api/project_branches/list");
    return branches();
  }))!;
  assert.equal((await noBranch.observe(baseline, null, signal())).reason, "not_found");

  const abort = new AbortController();
  const canceled = configureSonar(config, transportOf(() => { abort.abort(new Error("shutdown")); throw new Error(token); }))!;
  await assert.rejects(canceled.observe(baseline, null, abort.signal), /^Error: shutdown$/);
});

void test("does not mix findings across changing analyses or stamp them with an unrelated revision", async () => {
  for (const mode of ["changed", "unconfirmed", "history-error", "old-history", "short", "ambiguous-history", "no-revision"] as const) {
    let branchCalls = 0;
    const sonar = configureSonar(config, transportOf((url) => {
      if (url.pathname.endsWith("/list")) {
        if (++branchCalls === 2 && mode === "changed") return branches("main", "2025-01-03T12:00:00Z", "OK");
        if (branchCalls === 2 && mode === "unconfirmed") return new Response(token, { status: 429 });
        if (mode === "short") return { branches: [{ ...branches().branches[0], type: "SHORT" }] };
        return branches();
      }
      if (url.pathname.includes("/issues/")) return page([issue("finding", file, { line: 5 })]);
      if (mode === "history-error") return new Response(token, { status: 403 });
      if (mode === "old-history") return history(analyzed, "2024-01-01T00:00:00Z");
      if (mode === "ambiguous-history") return { analyses: [...history().analyses, ...history(checkout).analyses] };
      if (mode === "no-revision") return history("not a Git revision");
      return unexpected();
    }))!;
    const result = await sonar.observe(baseline, checkout, signal());
    const uncertain = mode === "changed" || mode === "unconfirmed";
    assert.equal(result.revision.status, "unknown");
    assert.equal(result.findings.length, uncertain ? 0 : 1);
    assert.equal(result.correlation, uncertain ? "analysis_unconfirmed" : "compared");
    assert.equal(result.qualityGate, mode === "changed" ? "OK" : "ERROR");
    assert.equal(result.reason, mode === "changed" ? "analysis_changed" : mode === "unconfirmed" ? "analysis_unconfirmed" : null);
  }
});
