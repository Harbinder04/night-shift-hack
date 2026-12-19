import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { ProcessFailure } from "../types.js";

export type ProcessCapture = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  failure: ProcessFailure | null;
  spawnError: string | null;
};

type Options = {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  outputLimit: number;
  signal?: AbortSignal;
};

export function processUnavailable(): ProcessCapture {
  return { stdout: "", stderr: "", exitCode: null, signal: null, failure: "spawn-error", spawnError: "ENOENT" };
}

export function captureProcess(file: string, args: readonly string[], options: Options): Promise<ProcessCapture> {
  const { timeoutMs, outputLimit, signal } = options;
  signal?.throwIfAborted();
  if (!isAbsolute(file)) return Promise.resolve(processUnavailable());
  return new Promise((done) => {
    const group = process.platform !== "win32";
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, detached: group, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let remaining = outputLimit;
    let failure: ProcessFailure | null = null;
    let spawnError: string | null = null;
    let killDeadline: NodeJS.Timeout | undefined;
    let finished = false;
    function finish(exitCode: number | null, signalCode: NodeJS.Signals | null) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killDeadline);
      signal?.removeEventListener("abort", abort);
      done({
        stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: spawnError ? null : exitCode, signal: signalCode, failure: failure ?? (signalCode ? "signal" : null), spawnError,
      });
    }
    function stop(reason: ProcessFailure) {
      if (failure) return;
      failure = reason;
      if (child.pid === undefined) return;
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH") spawnError = code ?? "kill-error";
      }
      // A descendant retaining a pipe must not make an interrupted capture wait indefinitely.
      killDeadline = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(null, null);
      }, 1_000);
    }
    const abort = () => stop("signal");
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
    child.once("close", finish);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
