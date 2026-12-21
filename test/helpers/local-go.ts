import assert from "node:assert/strict";
import { cp, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { functionModel } from "@future-agi/omega-core/testing";
import { loadConfig } from "../../src/config.js";
import { readLocalSnapshot } from "../../src/tools/local-snapshot.js";
import type { ExecutionRequest, VerificationExecutor } from "../../src/verify/checks.js";
import { loadVerifyConfig } from "../../src/verify/config.js";

const fixtures = fileURLToPath(new URL("../../../fixtures/local-go", import.meta.url));
export const projects = [
  { module: "tally", packageDir: ".", pkg: "tally", importPath: "nightshift.example/tally", file: "accumulator.go", tests: "parallel_test.go", test: "TestParallelAdd", method: "Add" },
  { module: "stats", packageDir: "internal/stats", pkg: "stats", importPath: "nightshift.example/collector/internal/stats", file: "internal/stats/sample_window.go", tests: "internal/stats/summary_test.go", test: "TestParallelObservations", method: "Observe" },
  { module: "tracker", packageDir: ".", pkg: "tracker", importPath: "nightshift.example/tracker", file: "registry.go", tests: "completion_test.go", test: "TestAllJobsRecorded", method: "RecordCompletion" },
] as const;
export type Project = (typeof projects)[number];
export const fixedSource = (project: Project) => readFile(join(fixtures, "fixes", basename(project.file, ".go") + ".txt"), "utf8");
export const prepareRepo = (dir: string, project: Project) => cp(join(fixtures, project.module), join(dir, "repo"), { recursive: true });

export const reply = (candidateSource: string) => ({ content: JSON.stringify({ candidateSource, rootCause: "Shared state is unprotected.",
  repairStrategy: "Synchronize the shared state.", explanation: "Protect each update and read.", potentialRisks: [] }) });
export const offlineRepair = (respond: Parameters<typeof functionModel>[0]["respond"], id = "external-offline-repair") =>
  functionModel({ id, billing: "free", respond });

export function localOptions(dir: string, project: Project) {
  const repo = join(dir, "repo");
  return { repo, runKey: "external", local: readLocalSnapshot(repo, project.packageDir), fixtureDir: join(dir, "unused-fixture"),
    database: join(dir, "db.sqlite"), runsDir: join(dir, "runs"), cacheDir: join(dir, "unused-host-cache"),
    investigationConfig: loadConfig({ NIGHT_SHIFT_MAX_ATTEMPTS: "1" }), verifyConfig: loadVerifyConfig({}) };
}

export const capture = (stdout = "", exitCode = 0, stderr = "") => ({ stdout, stderr, exitCode, signal: null, failure: null, spawnError: null });
export function testEvents(project: Project, mode: "pass" | "race" | "skip" | "no-tests" | "multi", count: number) {
  const { importPath, test, file, method, tests } = project;
  const events: { Action: string; Test?: string; Output?: string }[] = [{ Action: "start" }];
  if (mode !== "no-tests") for (let i = 0; i < count; i++) {
    events.push({ Action: "run", Test: test });
    if (mode === "race" || mode === "multi") {
      const race = ["==================", "WARNING: DATA RACE", "Read at 0xabcd by goroutine 6:",
        `  ${importPath}.(*Worker).${method}()`, `      /input/source/${file}:5 +0x22`,
        `  ${importPath}.${test}.func1()`, `      /input/source/${tests}:18 +0x22`, "", "Previous write at 0xabcd by goroutine 7:",
        `  ${importPath}.(*Worker).${method}()`, `      /input/source/${mode === "multi" ? "internal/stats/other.go" : file}:6 +0x44`, "=================="];
      events.push(...race.map((Output) => ({ Action: "output", Test: test, Output: Output + "\n" })));
      events.push({ Action: "fail", Test: test });
    } else events.push({ Action: mode, Test: test });
  }
  const failed = mode === "race" || mode === "multi";
  events.push({ Action: "output", Output: `${failed ? "FAIL" : "ok"}\t${importPath}\t0.1s\n` }, { Action: failed ? "fail" : "pass" });
  return capture(events.map((event) => JSON.stringify({ ...event, Package: importPath })).join("\n") + "\n", failed ? 1 : 0);
}

export function localExecutor(project: Project, options: { baseline?: "race" | "pass" | "no-tests" | "multi";
  missing?: "tests" | "dependency"; preparedDependency?: boolean; candidate?: "pass" | "skip"; seen?: string[] } = {}): VerificationExecutor {
  return { id: "external-test-executor", async execute(request: ExecutionRequest) {
    assert.equal(request.workspace.local, true);
    options.seen?.push(request.stage);
    const pkgArg = project.packageDir === "." ? "." : `./${project.packageDir}`;
    if (request.stage === "discovery") {
      if (request.command[1] === "mod") return capture(JSON.stringify({ Module: { Path: project.importPath.split("/internal/")[0] }, Go: "1.22" }));
      assert.equal(request.command.at(-1), pkgArg);
      if (options.missing === "dependency") return capture("", 1, "internal/stats/sample_window.go:3:7: missing go.sum entry for module providing package example.org/absent\n");
      const entries = [{ ImportPath: project.importPath, Name: project.pkg,
        Dir: `/input/source${project.packageDir === "." ? "" : `/${project.packageDir}`}`,
        GoFiles: [basename(project.file), ...(options.baseline === "multi" ? ["other.go"] : [])],
        ...(options.missing === "tests" ? {} : project.module === "tally" ? { XTestGoFiles: [project.tests] } : { TestGoFiles: [basename(project.tests)] }),
      }, ...(options.preparedDependency ? [{ ImportPath: "example.org/prepared", Dir: "/opt/night-shift/modcache/example.org/prepared@v1.0.0" }] : [])];
      return capture(entries.map((item) => JSON.stringify(item, null, "\t")).join("\n") + "\n");
    }
    if (request.stage === "isolation") {
      assert.equal(request.command.at(-1), "../control/smoke_test.go");
      return capture("ok\tcommand-line-arguments\t1.0s\n");
    }
    assert.equal(request.command.at(-1), pkgArg);
    assert.ok(request.command.includes("-mod=readonly"));
    if (request.stage === "diagnose") return testEvents(project, options.baseline ?? "race", 1);
    if (request.stage === "build") assert.deepEqual(request.command.slice(-3, -1), ["-o", "/scratch/compiled-package"]);
    if (request.stage === "build" || request.stage === "vet") return capture();
    const source = await readFile(join(request.workspace.cwd, project.file), "utf8");
    const mode = options.candidate ?? (request.stage === "race" && !source.includes("sync.Mutex") ? "race" : "pass");
    return testEvents(project, mode, mode === "race" || request.stage === "test" ? 1 : 10);
  } };
}
