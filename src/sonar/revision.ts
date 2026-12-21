import { captureProcess } from "../tools/process.js";
import { resolveTrustedExecutable } from "../tools/trusted-executable.js";
import { revisionId } from "./evidence.js";

/** Read only HEAD; do not inspect the index, change the checkout, or use inherited Git configuration. */
export async function checkoutGitRevision(directory: string, signal: AbortSignal) {
  const git = resolveTrustedExecutable("git");
  if (!git) return null;
  const result = await captureProcess(git, ["--no-pager", "--no-optional-locks", "rev-parse", "--verify", "HEAD"], {
    cwd: directory, timeoutMs: 1_000, outputLimit: 4096, signal,
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: "/" },
  });
  signal.throwIfAborted();
  return !result.failure && result.exitCode === 0 ? revisionId(result.stdout.trim()) : null;
}
