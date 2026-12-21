import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { loadVerifyConfig } from "../src/verify/config.js";
import { runNightShift } from "../src/workflow/night-shift.js";
import { fixedSource, localOptions, offlineRepair, prepareRepo, projects, reply } from "./helpers/local-go.js";

void test("restricted containers reproduce and verify three different Go packages without live inference", { timeout: 600_000 }, async (t) => {
  const verifyConfig = loadVerifyConfig(process.env);
  assert.ok(verifyConfig.image, "Set NIGHT_SHIFT_VERIFY_IMAGE to a pinned local Go image; the smoke test never pulls or calls a model service.");
  for (const project of projects) await t.test(project.module, async (sub) => {
    const dir = await mkdtemp("/tmp/night-shift-local-smoke-");
    sub.after(() => rm(dir, { recursive: true, force: true }));
    await prepareRepo(dir, project);
    const options = localOptions(dir, project);
    const original = await readFile(join(options.repo, project.file));
    const fixed = await fixedSource(project);
    let requests = 0;
    const report = await runNightShift({ ...options, verifyConfig, repairProvider: offlineRepair(() => { requests++; return reply(fixed); }) });
    assert.equal(report.outcome, "VERIFIED", JSON.stringify(report, null, 2));
    assert.equal(report.repair?.targetFile, project.file);
    assert.equal(report.package?.importPath, project.importPath);
    assert.equal(report.verification?.stages.find(({ stage }) => stage === "race")?.testPasses?.[project.test], 10);
    assert.equal(requests, 1);
    assert.deepEqual(await readFile(join(options.repo, project.file)), original);
    if (project.module === "tally") {
      // Only change the disposable test copy, then run the same label against the changed baseline.
      await writeFile(join(options.repo, project.file), fixed);
      const clean = await runNightShift({ ...localOptions(dir, project), verifyConfig });
      assert.equal(clean.outcome, "CLEAN", JSON.stringify(clean));
      assert.notEqual(clean.orchestrationId, report.orchestrationId);
    }
  });
});
