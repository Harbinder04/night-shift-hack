import { readFile } from "node:fs/promises";
import { runVerification } from "../../src/workflow/verify.js";
import { flushCoverageBeforeCrash } from "./coverage.js";
import { syntheticCapture, syntheticExecutor } from "./verify-executors.js";

const [optionsFile] = process.argv.slice(2);
const options = JSON.parse(await readFile(optionsFile!, "utf8")) as Parameters<typeof runVerification>[0];
await runVerification(options, syntheticExecutor(async (request) => {
  if (request.stage === "test") {
    flushCoverageBeforeCrash();
    process.send?.({ event: "build-checkpointed", workspace: request.workspace.root });
    await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
  }
  return syntheticCapture(request);
}));
