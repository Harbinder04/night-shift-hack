import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { ProcessFailure, RaceEvidence, RaceIssue } from "../types.js";
import { classifyGoRace } from "./go-race-output.js";

const fixtureFiles = ["go.mod", "counter.go", "counter_test.go"] as const;
const args = ["test", "-race", "-count=1", "./..."] as const;
const outputLimit = 1024 * 1024;

export async function readFixture(dir: string) {
  const hash = createHash("sha256");
  const files = await Promise.all(fixtureFiles.map(async (name) => ({ name, contents: await readFile(join(dir, name)) })));
  for (const { name, contents } of files) {
    hash.update(`${name}:${contents.length}:`).update(contents);
  }
  const issue: RaceIssue = { kind: "go-data-race", fixture: "racy-counter", sourceDigest: hash.digest("hex") };
  return { files, issue };
}

export type Fixture = Awaited<ReturnType<typeof readFixture>>;

type ProcessCapture = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  failure: ProcessFailure | null;
  spawnError: string | null;
};

function execute(cwd: string, cacheDir: string, timeoutMs: number): Promise<ProcessCapture> {
  return new Promise((done) => {
    // The Go driver invokes compiler and test subprocesses. Kill the whole group on POSIX.
    const group = process.platform !== "win32";
    const child = spawn("go", args, {
      cwd,
      detached: group,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        USERPROFILE: cwd,
        TMPDIR: join(cwd, ".tmp"),
        TEMP: join(cwd, ".tmp"),
        TMP: join(cwd, ".tmp"),
        GOCACHE: cacheDir,
        GOMODCACHE: join(cwd, ".modcache"),
        GOENV: "off",
        GOWORK: "off",
        GOPROXY: "off",
        GOSUMDB: "off",
        GOTOOLCHAIN: "local",
        CGO_ENABLED: "1",
      },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let remaining = outputLimit;
    let failure: ProcessFailure | null = null;
    let spawnError: string | null = null;
    function stop(reason: ProcessFailure) {
      if (failure) return;
      failure = reason;
      if (child.pid === undefined) return;
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    function collect(target: Buffer[], chunk: Buffer) {
      if (remaining > 0) target.push(chunk.subarray(0, remaining));
      remaining -= chunk.length;
      if (remaining < 0) stop("output-limit");
    }
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure ??= "spawn-error";
      spawnError = error.code ?? error.name;
    });
    child.once("close", (exitCode, signal) => {
      clearTimeout(timer);
      done({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: spawnError ? null : exitCode,
        signal,
        failure: failure ?? (signal ? "signal" : null),
        spawnError,
      });
    });
  });
}

export async function diagnoseRace(
  fixture: Fixture,
  options: { runDir: string; cacheDir: string; timeoutMs: number },
): Promise<RaceEvidence> {
  await mkdir(options.runDir, { recursive: true, mode: 0o700 });
  const cacheDir = resolve(options.cacheDir);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const cwd = await mkdtemp(join(tmpdir(), "night-shift-race-"));
  try {
    // Go ignores a go.mod at the root of its temp directory.
    await mkdir(join(cwd, ".tmp"));
    await Promise.all(fixture.files.map(({ name, contents }) => writeFile(join(cwd, name), contents, { flag: "wx" })));
    const startedAt = new Date().toISOString();
    const start = performance.now();
    const capture = await execute(cwd, cacheDir, options.timeoutMs);
    const artifact = `go-race-${randomUUID()}.json`;
    const evidence: RaceEvidence = {
      issue: fixture.issue,
      ...classifyGoRace(capture, cwd),
      command: ["go", ...args],
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - start),
      exitCode: capture.exitCode,
      signal: capture.signal,
      artifact,
    };
    await writeFile(join(options.runDir, artifact), JSON.stringify({ evidence, ...capture }) + "\n", { mode: 0o600, flag: "wx" });
    return evidence;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
