import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { performance } from "node:perf_hooks";
import type { LocalPackage, RaceEvidence, RaceIssue } from "../types.js";
import type { ExecutionResult, VerificationExecutor } from "../verify/checks.js";
import { makeVerificationWorkspace, raceSmokeCommand } from "../verify/harness.js";
import type { LocalSnapshot } from "./local-snapshot.js";
import { localRace, sourceMount } from "./package-telemetry.js";
import { compareCodeUnits } from "./string-order.js";

const moduleCommand = ["go", "mod", "edit", "-json"] as const;
const listFields = "Dir,ImportPath,Name,Standard,ForTest,GoFiles,CgoFiles,TestGoFiles,XTestGoFiles,EmbedPatterns,TestEmbedPatterns,XTestEmbedPatterns";
export const packageArg = (dir: string) => dir === "." ? "." : `./${dir}`;
export const localTest = (pkg: string, repetitions: number, race: boolean) =>
  ["go", "test", "-mod=readonly", "-vet=off", "-json", `-count=${repetitions}`, ...(race ? ["-race"] : []), packageArg(pkg)];
export const localIssue = ({ id, repository, packageDir }: LocalSnapshot): RaceIssue =>
  ({ kind: "go-data-race", sourceDigest: id, local: { repository, packageDir } });

const importPath = /^[A-Za-z0-9][A-Za-z0-9._~+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~+-]*)*$/;
const validImport = (value: unknown): value is string => typeof value === "string" && value.length <= 240 && importPath.test(value);
const failed = (capture: ExecutionResult) => capture.failure || capture.infrastructureFailure || capture.exitCode !== 0;

type Listed = {
  ImportPath?: string; Dir?: string; Standard?: boolean; ForTest?: string; Name?: string;
  GoFiles?: string[]; TestGoFiles?: string[]; XTestGoFiles?: string[]; CgoFiles?: string[];
  EmbedPatterns?: string[]; TestEmbedPatterns?: string[]; XTestEmbedPatterns?: string[];
};

function readPackage(stdout: string, snapshot: LocalSnapshot, modulePath: string): LocalPackage {
  // go list -json emits consecutive pretty-printed objects, each ending with a non-indented brace.
  const listed = stdout.trim().split(/(?<=\n})\r?\n(?={)/).map((entry) => JSON.parse(entry) as Listed);
  const expected = snapshot.packageDir === "." ? modulePath : `${modulePath}/${snapshot.packageDir}`;
  const dir = posix.join(sourceMount, snapshot.packageDir);
  const primary = listed.find((pkg) => pkg.ImportPath === expected && pkg.Dir === dir && !pkg.ForTest);
  if (!primary?.Name || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(primary.Name)) throw new Error("Could not identify the selected Go package in discovery output.");
  if (primary.CgoFiles?.length || primary.EmbedPatterns?.length || primary.TestEmbedPatterns?.length || primary.XTestEmbedPatterns?.length) {
    throw new Error("This package needs cgo sources or embedded files. Select a self-contained pure Go package.");
  }
  const external = listed.find((pkg) => !pkg.Standard && !(pkg.Dir === dir &&
    (pkg.ImportPath === expected || pkg.ImportPath === `${expected}.test` || pkg.ForTest === expected)) &&
    !pkg.Dir?.startsWith("/opt/night-shift/modcache/"));
  if (external) throw new Error("Only dependencies already in the pinned image's module cache are supported; sibling packages are not copied.");
  const files = new Set(snapshot.files.map(({ name }) => name));
  const eligible = (names: string[], test: boolean) => [...new Set(names.map((filename) => {
    const name = posix.join(snapshot.packageDir, filename);
    if (filename !== posix.basename(filename) || !files.has(name) || filename.endsWith("_test.go") !== test) {
      throw new Error("Go reported source files outside the approved package snapshot.");
    }
    return name;
  }))].sort(compareCodeUnits);
  const implementation = eligible(primary.GoFiles ?? [], false);
  if (!implementation.length) throw new Error("No eligible Go implementation files in the selected Linux package.");
  return { modulePath, importPath: expected, name: primary.Name, implementation,
    tests: eligible([...(primary.TestGoFiles ?? []), ...(primary.XTestGoFiles ?? [])], true) };
}

export async function diagnoseLocal(snapshot: LocalSnapshot, options: { runDir: string; runId: string; timeoutMs: number;
  signal: AbortSignal; renew: () => void; executor: VerificationExecutor }): Promise<RaceEvidence> {
  const { executor, runId, runDir, signal, timeoutMs, renew } = options;
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const artifact = `go-race-${randomUUID()}.json`;
  let command: readonly string[] = [];
  let capture: ExecutionResult = { stdout: "", stderr: "", exitCode: null, signal: null, failure: null, spawnError: null };
  let workspace: Awaited<ReturnType<typeof makeVerificationWorkspace>> | undefined;
  let pkg: LocalPackage | undefined;
  const finish = async (verdict: ReturnType<typeof localRace>, detail?: string): Promise<RaceEvidence> => {
    signal.throwIfAborted();
    const evidence: RaceEvidence = { issue: localIssue(snapshot), ...verdict, command: [...command], startedAt,
      endedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - start), exitCode: capture.exitCode,
      signal: capture.signal, artifact, ...(pkg ? { localPackage: pkg } : {}), ...(detail ? { detail } : {}) };
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await writeFile(join(runDir, artifact), JSON.stringify({ evidence, ...capture }) + "\n", { mode: 0o600, flag: "wx" });
    return evidence;
  };
  const stop = (failure: NonNullable<RaceEvidence["failure"]>, detail: string) =>
    finish({ outcome: failure === "timeout" ? "TIMEOUT" : "TOOL_ERROR", failure, races: [] }, detail);
  const toolFailure = () => capture.infrastructureFailure ? stop("isolation-unavailable", capture.infrastructureFailure)
    : capture.failure ? stop(capture.failure, "The restricted Go command could not complete within its execution limits.") : undefined;
  try {
    for (const { name, contents } of snapshot.files) {
      if (name.endsWith(".go") && /^(?:\s*\/\/\s*(?:go:(?:build|embed|linkname)\b|\+build\b|line\s)|\s*func\s+TestMain\s*\()|\/\*line\s/m.test(contents.toString("utf8"))) {
        return await stop("unsupported-package", "Select a package without explicit build tags, embedded files, source remapping, linkname directives or TestMain hooks.");
      }
    }
    workspace = await makeVerificationWorkspace(snapshot.files, true);
    const run = async (stage: "discovery" | "isolation" | "diagnose", args: readonly string[]) => {
      command = args;
      capture = await executor.execute({ stage, command, workspace: workspace!, repairId: runId, timeoutMs, signal, renew });
      signal.throwIfAborted();
    };
    await run("discovery", moduleCommand);
    if (failed(capture)) return await (toolFailure() ?? stop("unsupported-package", "go.mod could not be parsed by the pinned toolchain; check its module and Go version directives."));
    let modulePath: string;
    try {
      const metadata = JSON.parse(capture.stdout);
      if (!validImport(metadata?.Module?.Path)) return await stop("unsupported-package", "go.mod needs a valid module directive.");
      if (metadata.Replace?.length) return await stop("unsupported-dependencies", "go.mod replace directives are not supported. Use a standalone module with pinned dependencies present in the image.");
      modulePath = metadata.Module.Path;
    } catch { return await stop("unsupported-package", "The pinned toolchain did not return valid go.mod metadata."); }
    await run("discovery", ["go", "list", "-mod=readonly", "-race", "-deps", "-test", `-json=${listFields}`, packageArg(snapshot.packageDir)]);
    if (failed(capture)) {
      const tool = toolFailure();
      if (tool) return await tool;
      const output = `${capture.stderr}\n${capture.stdout}`;
      if (/GOTOOLCHAIN|requires go >=/i.test(output)) return await stop("unsupported-package", "The pinned image's Go toolchain is too old for go.mod. Pin a compatible local image.");
      const dependency = /(?:no required module provides package|cannot find module providing package|missing go.sum entry for module providing package)\s+([^\s:;]+)/.exec(output)?.[1];
      if (dependency || /GOPROXY=off|GOMODCACHE|go.mod.*updates|go.sum|module lookup/.test(output)) {
        return await stop("unsupported-dependencies", `Cannot resolve ${validImport(dependency) ? dependency : "a Go dependency"} offline. Check go.mod/go.sum and prepare a pinned image with the dependency cached; sibling packages are not supported.`);
      }
      return await stop("unsupported-package", "go list could not load the selected package. Check the local diagnostic artifact for Go errors and confirm the package is self-contained.");
    }
    try { pkg = readPackage(capture.stdout, snapshot, modulePath); }
    catch (error) { return await stop("unsupported-package", error instanceof SyntaxError ? "Could not parse Go package inventory." : (error as Error).message); }
    if (!pkg.tests.length) return await stop("no-tests", "The selected package has no eligible Go test files in the pinned Linux toolchain.");
    await run("isolation", raceSmokeCommand);
    if (failed(capture) || !/^ok\s+command-line-arguments\s+/m.test(capture.stdout)) {
      return await (toolFailure() ?? stop("isolation-unavailable", "The pinned image did not pass the Go race toolchain smoke test. Check its Go version, cgo and C compiler."));
    }
    await run("diagnose", localTest(snapshot.packageDir, 1, true));
    const tool = toolFailure();
    if (tool) return await tool;
    const verdict = localRace(capture, pkg);
    return await finish(verdict, verdict.failure === "no-tests" ? "No Go Test function ran and passed; skipped tests, examples, and benchmarks alone are insufficient." : undefined);
  } finally { await workspace?.close(); }
}
