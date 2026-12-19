import { pipelineOptions, repairModel } from "./orchestration-fixtures.js";
import { RepairError } from "../../src/repair/config.js";
import { flushCoverageBeforeCrash } from "./coverage.js";
import { runNightShift } from "../../src/workflow/night-shift.js";

const [dir, kind, stage, mode] = process.argv.slice(2);
if (!dir || !kind || !stage) throw new Error("Expected worker directory and crash boundary.");
const options = await pipelineOptions(dir);
await runNightShift({ ...options,
  ...(mode === "rate-limit" ? { repairProvider: repairModel(() => { throw new RepairError("rate_limit", Date.now() + 60_000); }) } : {}),
  async onBoundary(boundary) {
    if (boundary.kind !== kind || boundary.stage !== stage) return;
    flushCoverageBeforeCrash();
    process.send?.(boundary);
    if (mode === "rate-limit") return;
    await new Promise<void>(() => { process.on("message", () => {}); });
  },
});
