import { takeCoverage } from "node:v8";

export function flushCoverageBeforeCrash(): void {
  // SIGKILL skips Node's usual exit-time coverage write.
  if (process.env.NODE_V8_COVERAGE) takeCoverage();
}
