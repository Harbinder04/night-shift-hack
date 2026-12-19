import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadVerifyConfig } from "../src/verify/config.js";
import { functionalTest } from "../src/verify/harness.js";
import { originalTest } from "../src/verify/integrity.js";
import { runVerification } from "../src/workflow/verify.js";
import { fixtureProvider, seedVerification, trustedCandidates } from "./helpers/verify-fixtures.js";

void test("rootless Podman verifies the handwritten mutex repair and rejects the handwritten race", { timeout: 600_000 }, async (t) => {
  const config = loadVerifyConfig({ ...process.env, NIGHT_SHIFT_CONTAINER_RUNTIME: "podman" });
  assert.ok(config.image, "Set NIGHT_SHIFT_VERIFY_IMAGE to a pinned local Go image before running the Podman smoke tests.");
  const root = await mkdtemp(join(tmpdir(), "night-shift-podman-smoke-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["mutex", "racy"] as const) await t.test(name, async () => {
    const options = await seedVerification(join(root, name), trustedCandidates[name]);
    assert.equal(options.repair.provider, fixtureProvider);
    const report = await runVerification({ ...options, config });
    const diagnostic = JSON.stringify(report.stages.at(-1));
    assert.equal(report.execution, "local-podman");
    assert.deepEqual(report.stages.slice(0, 4).map(({ stage, outcome }) => [stage, outcome]),
      [["integrity", "PASSED"], ["isolation", "PASSED"], ["build", "PASSED"], ["test", "PASSED"]], diagnostic);
    if (name === "mutex") {
      assert.equal(report.outcome, "VERIFIED", diagnostic);
      assert.deepEqual(report.stages.find(({ stage }) => stage === "race")?.testPasses, { [originalTest]: 10, [functionalTest]: 10 });
      assert.equal(report.stages.at(-1)?.stage, "vet");
      assert.deepEqual(report.checksNotRun, []);
    } else {
      assert.equal(report.outcome, "REJECTED", diagnostic);
      assert.equal(report.stages.at(-1)?.stage, "race");
      assert.match(report.failure!, /reproduced a data race/);
      assert.deepEqual(report.checksNotRun, ["vet"]);
    }
  });
});
