import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { RaceEvidence, RaceIssue } from "../types.js";
import { classifyGoRace } from "./go-race-output.js";
import { captureProcess, processUnavailable } from "./process.js";
import { resolveTrustedExecutable, systemPath } from "./trusted-executable.js";

const fixtureFiles = ["go.mod", "counter.go", "counter_test.go"] as const;
const args = ["test", "-race", "-count=1", "./..."] as const;
const outputLimit = 1024 * 1024;

export function fixtureFingerprint(files: readonly { name: string; contents: Buffer }[]) {
  const hash = createHash("sha256");
  for (const { name, contents } of files) hash.update(`${name}:${contents.length}:`).update(contents);
  return hash.digest("hex");
}

export async function readFixture(dir: string) {
  const files = await Promise.all(fixtureFiles.map(async (name) => ({ name, contents: await readFile(join(dir, name)) })));
  const issue: RaceIssue = { kind: "go-data-race", fixture: "racy-counter", sourceDigest: fixtureFingerprint(files) };
  return { files, issue };
}

export type Fixture = Awaited<ReturnType<typeof readFixture>>;

async function execute(cwd: string, cacheDir: string, timeoutMs: number, signal?: AbortSignal) {
  const go = resolveTrustedExecutable("go");
  if (!go) return processUnavailable();
  return captureProcess(go, args, {
    cwd, timeoutMs, outputLimit, ...(signal ? { signal } : {}),
    env: {
      PATH: systemPath,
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
}

export async function diagnoseRace(
  fixture: Fixture,
  options: { runDir: string; cacheDir: string; timeoutMs: number; signal?: AbortSignal },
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
    const capture = await execute(cwd, cacheDir, options.timeoutMs, options.signal);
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
