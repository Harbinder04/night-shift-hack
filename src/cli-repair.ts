import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validRunId } from "./repair/candidate.js";
import { loadRepairEnvironment } from "./repair/environment.js";
import { runRepair } from "./workflow/repair.js";

try {
  const args = process.argv.slice(2);
  const [flag, runId] = args;
  if (args.length !== 2 || flag !== "--run-id" || !runId || !validRunId(runId)) {
    throw new Error("Usage: npm run repair -- --run-id <investigation-run-id>");
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const report = await runRepair({
    investigationRunId: runId,
    fixtureDir: join(root, "fixtures", "racy-counter"),
    database: join(root, ".omega", "night-shift", "checkpoints.sqlite"),
    runsDir: join(root, "runs"),
    loadEnvironment: () => loadRepairEnvironment(root),
  });
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Repair did not complete.");
  process.exitCode = 1;
}
