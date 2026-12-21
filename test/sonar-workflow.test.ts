import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { functionModel } from "@future-agi/omega-core/testing";
import { repairInputPrefix } from "../src/agents/repair.js";
import { CheckpointStore } from "../src/persistence/checkpoints.js";
import { configureSonar } from "../src/sonar/client.js";
import { checkoutGitRevision } from "../src/sonar/revision.js";
import { runInvestigation } from "../src/workflow/investigate.js";
import { runNightShift } from "../src/workflow/night-shift.js";
import { fixedSource, localExecutor, localOptions, offlineRepair, prepareRepo, projects, reply } from "./helpers/local-go.js";

const project = projects[1];
const credential = "squ_offline_sonar_credential";
const storedDate = "2025-02-03T07:08:09Z";
const revision = "a".repeat(40);
const forbidden = () => assert.fail("Unexpected container, model, repair environment, or SonarQube access");

async function setup(t: TestContext) {
  const dir = await mkdtemp("/tmp/night-shift-sonar-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await prepareRepo(dir, project);
  return localOptions(dir, project);
}

function integration(options: { projects?: string; calls?: string[]; around?: (path: string) => void; fail?: boolean } = {}) {
  return configureSonar({ NIGHT_SHIFT_SONAR_ENABLED: "1", NIGHT_SHIFT_SONAR_PROJECT_KEY: options.projects ?? "team_go",
    NIGHT_SHIFT_SONAR_TOKEN: credential }, async (input, init) => {
    const path = new URL(String(input)).pathname;
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${credential}`);
    options.calls?.push(path);
    options.around?.(path);
    if (options.fail) return new Response(credential, { status: 403 });
    if (path === "/api/project_branches/list") return Response.json({ branches: [{
      name: "main", isMain: true, analysisDate: storedDate, status: { qualityGateStatus: "ERROR" },
    }] });
    if (path === "/api/project_analyses/search") return Response.json({ analyses: [{ date: storedDate, revision }] });
    assert.equal(path, "/api/issues/search");
    return Response.json({ paging: { pageIndex: 1, pageSize: 100, total: 3 }, issues: [
      { key: "SONAR-1", project: "team_go", component: `team_go:${project.file}`, rule: "go:S123", issueStatus: "OPEN", line: 5, message: credential },
      { key: "SONAR-2", project: "team_go", component: `team_go:${project.tests}`, rule: "go:S234", issueStatus: "OPEN", line: 31 },
      { key: credential, project: "team_go", component: `team_go:${project.file}`, issueStatus: "OPEN", line: 5 },
    ] });
  })!;
}

void test("enriched an external workflow without changing its repair or gate verdicts; checkpointed findings and credentials are separated", async (t) => {
  const options = await setup(t);
  const calls: string[] = [];
  const sonar = { integration: integration({ calls }), checkoutRevision: revision };
  const fixed = await fixedSource(project);
  let requests = 0;
  const report = await runNightShift({ ...options, sonar, executor: localExecutor(project), repairProvider: offlineRepair((request) => {
    requests++;
    const content = request.messages.findLast(({ role }) => role === "user")?.content;
    assert.equal(typeof content, "string");
    const input = JSON.parse((content as string).slice(repairInputPrefix.length));
    assert.equal(input.target.file, project.file);
    assert.equal(input.sonarAdvisory.revisionStatus, "match");
    assert.deepEqual(input.sonarAdvisory.findings.map(({ key }: { key: string }) => key), ["SONAR-1"]);
    assert.ok(!JSON.stringify(request.messages).includes(credential));
    return reply(fixed);
  }) });
  assert.equal(report.outcome, "VERIFIED", JSON.stringify(report.failure));
  assert.equal(report.schemaVersion, 4);
  assert.equal(report.diagnostic.before, "RACE_DETECTED");
  assert.equal(report.diagnostic.after, "CLEAN");
  assert.equal(report.verification?.outcome, "VERIFIED");
  assert.equal(report.sonar?.observation?.qualityGate, "ERROR");
  assert.equal(report.sonar?.observation?.revision.status, "match");
  assert.deepEqual(report.sonar?.observation?.findings.map(({ key, status, correlation }) => [key, status, correlation]), [
    ["SONAR-1", "OPEN", "race_line_overlap"], ["SONAR-2", "OPEN", "race_file_only"],
  ]);
  assert.match(report.investigation.summary!, /2 advisory package finding/);
  assert.match(report.sonar!.influence.repair, /1 target-file finding/);
  const markdown = await readFile(join(options.runsDir, report.orchestrationId, "morning-report.md"), "utf8");
  for (const text of ["Locally reproduced reliability problems", "SonarQube-reported reliability findings", "Correlated findings",
    "Current quality gate status", "Locally verified repairs", "Influence on investigation and repair", "No SonarQube resolution was verified", "SONAR-1", "ERROR"]) {
    assert.ok(markdown.includes(text), text);
  }
  using db = new DatabaseSync(options.database);
  const checkpoints = db.prepare("SELECT checkpoint_json FROM checkpoints").all();
  assert.ok(checkpoints.some((row) => String(row.checkpoint_json).includes("SONAR-1")));
  assert.ok(!JSON.stringify(checkpoints).includes(credential));
  const inStore = await readFile(options.database);
  assert.ok(!inStore.includes(credential));
  for (const run of [report.investigationId!, report.orchestrationId]) {
    const dir = join(options.runsDir, run);
    for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isFile()) {
      assert.ok(!(await readFile(join(dir, entry.name))).includes(credential), entry.name);
    }
  }
  assert.equal(requests, 1);
  assert.equal(calls.length, 4);
  const cached = await runNightShift({ ...options,
    sonar: { ...sonar, integration: { scope: sonar.integration.scope, observe: forbidden } },
    executor: { ...localExecutor(project), execute: forbidden }, repairProvider: offlineRepair(forbidden) });
  assert.deepEqual(cached, report);
});

void test("disabled and unavailable SonarQube preserve Go routing; mismatched revisions never reach Repair", async (t) => {
  for (const scenario of ["disabled", "clean-with-finding", "unavailable", "mismatch"] as const) await t.test(scenario, async (sub) => {
    const options = await setup(sub);
    const clean = scenario === "disabled" || scenario === "clean-with-finding";
    const sonar = scenario === "disabled" ? undefined : { integration: integration({ fail: scenario === "unavailable" }),
      checkoutRevision: scenario === "mismatch" ? "b".repeat(40) : null };
    const fixed = await fixedSource(project);
    let requests = 0;
    const report = await runNightShift({ ...options, ...(sonar ? { sonar } : {}),
      executor: localExecutor(project, { baseline: clean ? "pass" : "race" }), loadRepairEnvironment: forbidden,
      repairProvider: offlineRepair(clean ? forbidden : (request) => {
        requests++;
        assert.ok(!JSON.stringify(request.messages).includes("sonarAdvisory"));
        return reply(fixed);
      }) });
    assert.equal(report.outcome, clean ? "CLEAN" : "VERIFIED", JSON.stringify(report.failure));
    assert.equal(requests, clean ? 0 : 1);
    if (!sonar) {
      assert.equal(report.schemaVersion, 3);
      assert.ok(!Object.hasOwn(report, "sonar"));
    } else {
      assert.match(report.sonar!.influence.repair, /No influence/);
      if (scenario === "clean-with-finding") {
        assert.equal(report.sonar?.observation?.findings[0]?.correlation, "package_file_only");
        assert.match(report.sonar!.influence.investigation, /static-analysis context/);
      } else if (scenario === "unavailable") {
        assert.equal(report.sonar?.observation?.reason, "auth");
        assert.match(report.sonar!.influence.investigation, /No influence/);
      } else {
        assert.equal(report.sonar?.observation?.revision.status, "mismatch");
        assert.match(report.sonar!.influence.repair, /different|differs/);
      }
    }
  });
});

void test("resumes after either side of the SonarQube checkpoint without rerunning Go", async (t) => {
  for (const point of ["before", "after"] as const) await t.test(point, async (sub) => {
    const options = await setup(sub);
    const { local, investigationConfig, ...paths } = options;
    const controller = new AbortController();
    const onStart = () => controller.abort(new Error("test shutdown"));
    const provider = (respond: () => { content: string }) => functionModel({ id: "sonar-resume-test", billing: "free", respond });
    const calls: string[] = [];
    const stages: string[] = [];
    let firstId: string | undefined;
    const sonar = { integration: integration({ calls, around: () => { if (point === "before") onStart(); } }), checkoutRevision: revision };
    const executor = localExecutor(project, { seen: stages });
    const configuration = { runtime: executor.id };
    const config = { ...investigationConfig, maxStageAttempts: 3 };
    await assert.rejects(runInvestigation({ ...paths, config, signal: controller.signal,
      local: { snapshot: local, executor, configuration, sonar }, onIdentity: (id) => { firstId = id; },
      provider: provider(() => { assert.equal(point, "after"); onStart(); return { content: "Interrupted" }; }),
    }));
    assert.deepEqual(stages, ["discovery", "discovery", "isolation", "diagnose"]);
    assert.equal(calls.length, point === "before" ? 1 : 4);
    const store = new CheckpointStore(options.database);
    try {
      const completed = store.latest(firstId!)?.checkpoint.completedNodeIds;
      assert.ok(completed?.includes("diagnose"));
      assert.equal(completed?.includes("sonar"), point === "after");
    } finally { store.close(); }
    const result = await runInvestigation({ ...paths, config, local: {
      snapshot: local, executor: { ...executor, execute: forbidden }, configuration,
      sonar: { checkoutRevision: revision, integration: point === "before" ? integration({ calls }) : { ...sonar.integration, observe: forbidden } },
    }, provider: provider(() => ({ content: "Resumed with durable evidence." })) });
    assert.equal(result.runId, firstId);
    assert.equal(result.sonar?.findings[0]?.key, "SONAR-1");
    assert.ok(!Object.hasOwn(result.evidence, "sonar"));
    assert.equal(calls.length, point === "before" ? 5 : 4);
  });
});

void test("reads only the checkout HEAD, or reports unknown without Git metadata", async (t) => {
  const { repo } = await setup(t);
  const signal = new AbortController().signal;
  assert.equal(await checkoutGitRevision(repo, signal), null);
  const git = join(repo, ".git");
  await mkdir(join(git, "objects"), { recursive: true });
  await mkdir(join(git, "refs", "heads"), { recursive: true });
  await writeFile(join(git, "HEAD"), "ref: refs/heads/local\n");
  await writeFile(join(git, "refs", "heads", "local"), `${revision}\n`);
  assert.equal(await checkoutGitRevision(join(repo, project.packageDir), signal), revision);
});
