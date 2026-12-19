import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { captureProcess } from "../../src/tools/process.js";
import { resolveTrustedExecutable, systemPath } from "../../src/tools/trusted-executable.js";
import type { ExecutionRequest, ExecutionResult, VerificationExecutor } from "../../src/verify/checks.js";
import { verificationLimits } from "../../src/verify/config.js";
import { functionalTest } from "../../src/verify/harness.js";
import { fixturePackage, originalTest } from "../../src/verify/integrity.js";
import { trustedCandidates } from "./verify-fixtures.js";

export function fixtureExecutor(cacheDir: string): VerificationExecutor {
  return {
    id: "test-fixture-trusted-local-go",
    async execute({ workspace, command, timeoutMs, signal }) {
      // This host runner deliberately refuses anything other than the exact handwritten test bodies.
      const source = await readFile(join(workspace.cwd, "counter.go"), "utf8");
      if (!Object.values(trustedCandidates).includes(source)) throw new Error("Untrusted candidate in test runner.");
      await mkdir(cacheDir, { recursive: true });
      const go = resolveTrustedExecutable("go");
      if (!go) throw new Error("Trusted Go toolchain unavailable in test runner.");
      return captureProcess(command[0] === "go" ? go : command[0]!, command.slice(1), {
        cwd: workspace.cwd, timeoutMs, signal, outputLimit: verificationLimits.outputBytes,
        env: { PATH: `${dirname(go)}:${systemPath}`, HOME: workspace.root, GOCACHE: cacheDir, GOMODCACHE: join(workspace.root, "mod"),
          CGO_ENABLED: "1", GOENV: "off", GOWORK: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOSUMDB: "off", GOMAXPROCS: "2" },
      });
    },
  };
}

export function syntheticCapture(request: ExecutionRequest, testMode?: "skip" | "absent" | "incomplete" | "short"): ExecutionResult {
  const { stage } = request;
  let stdout = "";
  if (stage === "isolation") stdout = "NIGHT_SHIFT_SOURCE_ALLOWED\nok\tcommand-line-arguments\t1.004s\n";
  if (stage === "test" || stage === "race") {
    const lines: Record<string, string>[] = [{ Action: "start" }];
    if (testMode !== "absent") for (let i = 0; i < (stage === "race" && testMode !== "short" ? 10 : 1); i++) {
      for (const Test of [originalTest, functionalTest]) lines.push({ Action: "run", Test }, { Action: testMode === "skip" ? "skip" : "pass", Test });
    }
    if (testMode !== "incomplete") lines.push({ Action: "pass" });
    stdout = lines.map((line) => JSON.stringify({ ...line, Package: fixturePackage })).join("\n") + "\n";
  }
  return { stdout, stderr: "", exitCode: 0, signal: null, failure: null, spawnError: null };
}

export function syntheticExecutor(execute: (request: ExecutionRequest) => Promise<ExecutionResult> = async (r) => syntheticCapture(r)): VerificationExecutor {
  return { id: "test-fixture-synthetic", execute };
}
