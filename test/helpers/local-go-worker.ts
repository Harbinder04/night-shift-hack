import { flushCoverageBeforeCrash } from "./coverage.js";
import { fixedSource, localExecutor, localOptions, offlineRepair, projects, reply } from "./local-go.js";
import { runNightShift } from "../../src/workflow/night-shift.js";

const [dir, point] = process.argv.slice(2);
if (!dir || !process.send || !point) throw new Error("Expected a test directory, IPC, and a crash point.");
const project = projects[1];
const source = await fixedSource(project);
const pause = () => {
  flushCoverageBeforeCrash();
  process.send!(point);
  setInterval(() => {}, 1000);
  return new Promise<never>(() => {});
};
await runNightShift({ ...localOptions(dir, project), executor: localExecutor(project),
  repairProvider: offlineRepair(() => point === "reservation" ? pause() : reply(source)),
  onBoundary({ kind, stage }) {
    if (point === "investigation" && kind === "parent.checkpointed" && stage === "investigate") return pause();
    if (point === "publication" && kind === "child.finished" && stage === "repair") return pause();
  },
});
throw new Error("Did not hit the crash boundary.");
