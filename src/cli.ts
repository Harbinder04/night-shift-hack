import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { readFixture } from "./tools/go-race.js";
import { runInvestigation } from "./workflow/investigate.js";

try {
  const args = process.argv.slice(2);
  const [flag, runKey] = args;
  if (args.length !== 0 && (args.length !== 2 || flag !== "--run-key" || !runKey || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(runKey))) {
    throw new Error("Usage: npm run investigate -- [--run-key <label>]");
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const state = join(root, ".omega", "night-shift");
  const config = loadConfig(process.env);
  const fixture = await readFixture(join(root, "fixtures", "racy-counter"));
  const report = await runInvestigation({
    fixture, config,
    ...(runKey ? { runKey } : {}),
    database: join(state, "checkpoints.sqlite"),
    cacheDir: join(state, "go-cache"),
    runsDir: join(root, "runs"),
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.evidence.outcome !== "RACE_DETECTED" && report.evidence.outcome !== "CLEAN") process.exitCode = 2;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
