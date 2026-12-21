import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { readSessionConfig } from "./overnight/config.js";
import { runOvernight } from "./overnight/run.js";
import { retryInitialDelay } from "./repair/config.js";
import { configureSonar } from "./sonar/client.js";
import { loadVerifyConfig } from "./verify/config.js";

const usage = "Usage: npm run night-shift:overnight -- --session-key <label> --config <file>";
const args = process.argv.slice(2);
const controller = new AbortController();
const stop = () => controller.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (!['--session-key', '--config'].includes(flag) || flags.has(flag) || !value || value.startsWith("--")) throw new Error(usage);
    flags.set(flag, value);
  }
  const key = flags.get("--session-key");
  const file = flags.get("--config");
  if (!key || !file) throw new Error(usage);
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const state = join(root, ".omega", "night-shift");
  const database = join(state, "checkpoints.sqlite");
  const runsDir = join(root, "runs");
  const env = process.env;
  const credentials = [env.NIGHT_SHIFT_SONAR_TOKEN?.trim() ?? "", env.OPENROUTER_API_KEY?.trim() ?? ""];
  if (credentials.some((value) => value && key.includes(value))) throw new Error("Credentials are not permitted in overnight session keys.");
  const config = readSessionConfig(file, credentials);
  if (env.NIGHT_SHIFT_PROVIDER !== undefined && env.NIGHT_SHIFT_PROVIDER !== "scripted") {
    throw new Error("Set NIGHT_SHIFT_PROVIDER=scripted for overnight monitoring and repair.");
  }
  const investigationConfig = loadConfig(env);
  const verifyConfig = loadVerifyConfig(env);
  if (verifyConfig.runtime !== "podman") throw new Error("Set NIGHT_SHIFT_CONTAINER_RUNTIME=podman for rootless overnight checks.");
  if (!verifyConfig.image) throw new Error("Set NIGHT_SHIFT_VERIFY_IMAGE to an existing digest-pinned image in your rootless Podman store. Overnight mode reads the shell environment, not .env.");
  if (config.mode === "live-repair" && !credentials[1]) throw new Error("Export OPENROUTER_API_KEY before starting or resuming live overnight repair.");
  const report = await runOvernight({ key, config, database, runsDir, investigationConfig, verifyConfig, signal: controller.signal,
    cacheDir: join(state, "go-cache"), fixtureDir: join(root, "fixtures", "racy-counter"),
    statePaths: [state, database, `${database}-wal`, `${database}-shm`, runsDir],
    retryInitialMs: retryInitialDelay(env), allowExternalSourceUpload: env.NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD === "1",
    loadRepairEnvironment: () => env,
    sonarFor: ({ sonar }) => sonar ? configureSonar({
      NIGHT_SHIFT_SONAR_ENABLED: "1", NIGHT_SHIFT_SONAR_REGION: sonar.region, NIGHT_SHIFT_SONAR_PROJECT_KEY: sonar.project,
      NIGHT_SHIFT_SONAR_PATH_PREFIX: sonar.pathPrefix, ...(sonar.branch ? { NIGHT_SHIFT_SONAR_BRANCH: sonar.branch } : {}),
      ...(env.NIGHT_SHIFT_SONAR_TOKEN ? { NIGHT_SHIFT_SONAR_TOKEN: env.NIGHT_SHIFT_SONAR_TOKEN } : {}),
      ...(env.OPENROUTER_API_KEY ? { OPENROUTER_API_KEY: env.OPENROUTER_API_KEY } : {}),
    }) : undefined,
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.status === "paused") process.exitCode = 130;
  else if (!report.investigations.some(({ outcome }) => outcome === "CLEAN" || outcome === "RACE_DETECTED")) process.exitCode = 2;
} catch (error) {
  // Never print raw system/SQLite errors: they can contain user paths or untrusted values.
  if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR") {
    console.error("Cannot access Night Shift's SQLite state. Check permissions, available disk space, and whether another process holds a database lock. Do not delete checkpoints.");
  } else if (error instanceof Error && !("path" in error) && !("code" in error)) {
    console.error(error.message);
  } else {
    console.error("Cannot open or continue the overnight session. Check that .omega/night-shift and runs are writable by your user.");
  }
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
