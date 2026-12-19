import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { functionModel } from "@future-agi/omega-core/testing";
import { loadConfig } from "../../src/config.js";
import { readFixture } from "../../src/tools/go-race.js";
import { runInvestigation } from "../../src/workflow/investigate.js";
import { flushCoverageBeforeCrash } from "./coverage.js";

const [dir, mode] = process.argv.slice(2);
const send = process.send?.bind(process);
if (!dir || !send || !["crash", "resume", "cached"].includes(mode ?? "")) {
  throw new Error("This fixture worker requires a mode, a working directory, and an IPC parent.");
}
const fixture = await readFixture(fileURLToPath(new URL("../../../fixtures/racy-counter", import.meta.url)));
const neverDiagnose = async () => { throw new Error("Restart executed a checkpointed diagnostic."); };
const neverSummarize = () => { throw new Error("Restart called the model for a completed run."); };
const waitForCrash = () => {
  flushCoverageBeforeCrash();
  send({ type: "investigator-started" });
  setInterval(() => {}, 1000); // Keep the worker alive until the parent kills it.
  return new Promise<string>(() => {});
};
const report = await runInvestigation({
  fixture,
  config: loadConfig({}),
  database: join(dir, "checkpoints.sqlite"),
  cacheDir: join(dir, "go-cache"),
  runsDir: join(dir, "runs"),
  ...(mode !== "crash" ? { diagnostic: neverDiagnose } : {}),
  ...(mode === "resume" ? {} : {
    provider: functionModel({ id: "night-shift-scripted", respond: mode === "crash" ? waitForCrash : neverSummarize }),
  }),
});
await new Promise<void>((resolve, reject) => send({ type: "report", report }, (error) => error ? reject(error) : resolve()));
process.disconnect?.();
