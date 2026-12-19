import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { runRepair } from "../../src/workflow/repair.js";
import { flushCoverageBeforeCrash } from "./coverage.js";

const [dir, investigationRunId] = process.argv.slice(2);
if (!dir || !investigationRunId || !process.send) throw new Error("Repair crash worker needs a parent and an investigation ID.");

await runRepair({
  investigationRunId,
  fixtureDir: join(dir, "fixture"),
  database: join(dir, "checkpoints.sqlite"),
  runsDir: join(dir, "runs"),
  provider: functionModel({
    id: "scripted-repair",
    respond() {
      flushCoverageBeforeCrash();
      process.send?.("inference reserved");
      setInterval(() => {}, 1000);
      return new Promise(() => {});
    },
  }),
});
