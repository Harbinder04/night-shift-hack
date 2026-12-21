import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { runLabel, type OrchestrationOutcome } from "./orchestration-types.js";
import { WorkflowBusyError } from "./persistence/checkpoints.js";
import { loadRepairEnvironment } from "./repair/environment.js";
import { retryInitialDelay } from "./repair/config.js";
import { configureSonar } from "./sonar/client.js";
import { checkoutGitRevision } from "./sonar/revision.js";
import { readFixture } from "./tools/go-race.js";
import { readLocalSnapshot } from "./tools/local-snapshot.js";
import { loadVerifyConfig } from "./verify/config.js";
import { runNightShift } from "./workflow/night-shift.js";

const exitCode: Record<OrchestrationOutcome, number> = { CLEAN: 0, VERIFIED: 0, REJECTED: 2, INCONCLUSIVE: 3, INCOMPLETE: 4 };

try {
  const args = process.argv.slice(2);
  const usage = "Usage: npm run night-shift -- --run-key <label> [--repo <local-module-root> --package <relative-go-package>]";
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (!["--run-key", "--repo", "--package"].includes(flag) || flags.has(flag) || !value || value.startsWith("--")) throw new Error(usage);
    flags.set(flag, value);
  }
  const runKey = flags.get("--run-key");
  const repo = flags.get("--repo");
  const packageDir = flags.get("--package");
  if (!runKey || !runLabel.test(runKey) || (repo === undefined) !== (packageDir === undefined)) throw new Error(usage);
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const state = join(root, ".omega", "night-shift");
  const fixtureDir = join(root, "fixtures", "racy-counter");
  const investigationConfig = loadConfig(process.env);
  const verifyConfig = loadVerifyConfig(process.env);
  const retryInitialMs = retryInitialDelay(process.env);
  const runsDir = join(root, "runs");
  const database = join(state, "checkpoints.sqlite");
  if (repo && !verifyConfig.image) throw new Error("External runs require NIGHT_SHIFT_VERIFY_IMAGE to name a pinned local Go image (including for investigation).");
  if (repo && investigationConfig.model.kind !== "scripted") throw new Error("Set NIGHT_SHIFT_PROVIDER=scripted for external Go packages.");
  const scope = repo ? { local: readLocalSnapshot(repo, packageDir!, [state, database, `${database}-wal`, `${database}-shm`, runsDir]) } : { fixture: await readFixture(fixtureDir) };
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("Night Shift received a shutdown signal."));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const integration = repo ? configureSonar(process.env) : undefined;
    const report = await runNightShift({ runKey, ...scope, fixtureDir, investigationConfig, verifyConfig,
      ...(integration && repo ? { sonar: { integration, checkoutRevision: await checkoutGitRevision(repo, controller.signal) } } : {}),
      retryInitialMs, signal: controller.signal, allowExternalSourceUpload: process.env.NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD === "1",
      database, runsDir, cacheDir: join(state, "go-cache"),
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
