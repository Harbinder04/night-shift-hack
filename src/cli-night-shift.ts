import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { runLabel, type OrchestrationOutcome } from "./orchestration-types.js";
import { WorkflowBusyError } from "./persistence/checkpoints.js";
import { loadRepairEnvironment } from "./repair/environment.js";
import { retryInitialDelay } from "./repair/config.js";
import { readFixture } from "./tools/go-race.js";
import { loadVerifyConfig } from "./verify/config.js";
import { runNightShift } from "./workflow/night-shift.js";

const exitCode: Record<OrchestrationOutcome, number> = { CLEAN: 0, VERIFIED: 0, REJECTED: 2, INCONCLUSIVE: 3, INCOMPLETE: 4 };

try {
  const args = process.argv.slice(2);
  const [flag, runKey] = args;
  if (args.length !== 2 || flag !== "--run-key" || !runKey || !runLabel.test(runKey)) {
    throw new Error("Usage: npm run night-shift -- --run-key <label>");
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const state = join(root, ".omega", "night-shift");
  const fixtureDir = join(root, "fixtures", "racy-counter");
  const investigationConfig = loadConfig(process.env);
  const verifyConfig = loadVerifyConfig(process.env);
  const retryInitialMs = retryInitialDelay(process.env);
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("Night Shift received a shutdown signal."));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const report = await runNightShift({ runKey, fixture: await readFixture(fixtureDir), fixtureDir, investigationConfig, verifyConfig,
      retryInitialMs, signal: controller.signal,
      database: join(state, "checkpoints.sqlite"), runsDir: join(root, "runs"), cacheDir: join(state, "go-cache"),
      loadRepairEnvironment: () => loadRepairEnvironment(root),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = exitCode[report.outcome];
  } catch (error) {
    console.error(error instanceof WorkflowBusyError ? error.message : "Night Shift was interrupted. Check local state and retry the same run key.");
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid Night Shift invocation.");
  process.exitCode = 1;
}
