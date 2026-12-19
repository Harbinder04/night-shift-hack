import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validRunId } from "./repair/candidate.js";
import { loadVerifyConfig } from "./verify/config.js";
import { runVerification } from "./workflow/verify.js";

try {
  const args = process.argv.slice(2);
  const [flag, repairId] = args;
  if (args.length !== 2 || flag !== "--repair-id" || !repairId || !validRunId(repairId)) {
    throw new Error("Usage: npm run verify -- --repair-id <repair-id>");
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const report = await runVerification({
    repairId, fixtureDir: join(root, "fixtures", "racy-counter"), database: join(root, ".omega", "night-shift", "checkpoints.sqlite"),
    runsDir: join(root, "runs"), config: loadVerifyConfig(process.env),
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.outcome === "VERIFIED" ? 0 : report.outcome === "REJECTED" ? 2 : 3;
} catch (error) {
  console.error(error instanceof Error ? error.message : "Verification did not complete.");
  process.exitCode = 1;
}
