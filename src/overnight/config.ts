import { openSync, closeSync, constants, fstatSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { runLabel } from "../orchestration-types.js";
import { relativeSonarPath, cloudHosts, type SonarScope } from "../sonar/evidence.js";
import { packageDirectory } from "../tools/local-snapshot.js";

export type Target = { name: string; repo: string; packageDir: string; sonar?: SonarScope };
export type SessionConfig = { intervalMs: number; durationMs: number; mode: "monitor" | "live-repair"; requestBudget: number; targets: Target[] };
const record = (value: unknown, keys: string[]) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error("Invalid overnight configuration fields. Credentials belong in the shell, not the config file.");
  }
  return value as Record<string, unknown>;
};

function integer(value: unknown, name: string, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function parseSessionConfig(value: unknown, secrets: readonly string[] = []): SessionConfig {
  if (secrets.some((secret) => secret && JSON.stringify(value)?.includes(secret))) throw new Error("Credentials are not permitted in overnight configuration.");
  const raw = record(value, ["intervalMinutes", "durationMinutes", "mode", "requestBudget", "targets"]);
  const interval = integer(raw.intervalMinutes ?? 15, "intervalMinutes", 1, 1_440);
  const duration = integer(raw.durationMinutes ?? 360, "durationMinutes", 2, 10_080);
  if (interval >= duration) throw new Error("Set an interval shorter than the overnight session so checks can recur.");
  const mode = raw.mode ?? "monitor";
  if (mode !== "monitor" && mode !== "live-repair") throw new Error("Overnight mode must be monitor or live-repair.");
  const requestBudget = integer(raw.requestBudget ?? 0, "requestBudget", mode === "monitor" ? 0 : 1, mode === "monitor" ? 0 : 100);
  if (!Array.isArray(raw.targets) || raw.targets.length < 1 || raw.targets.length > 16 || Math.ceil(duration / interval) * raw.targets.length > 10_000) {
    throw new Error("Configure 1–16 overnight targets and at most 10,000 package slots per session.");
  }
  const names = new Set<string>();
  const paths = new Set<string>();
  const targets = raw.targets.map((value): Target => {
    const { name, repo, package: pkg, sonar } = record(value, ["name", "repo", "package", "sonar"]);
    if (typeof name !== "string" || !runLabel.test(name) || names.has(name) ||
      typeof repo !== "string" || !isAbsolute(repo) || repo.length > 4096 || /[\u0000-\u001f\u007f]/.test(repo) || typeof pkg !== "string") {
      throw new Error("Each overnight target needs a unique name, an absolute local module root and a package path.");
    }
    const packageDir = packageDirectory(pkg);
    const key = JSON.stringify([repo, packageDir]);
    if (paths.has(key)) throw new Error("An overnight package can only be configured once.");
    paths.add(key);
    names.add(name);
    if (sonar === undefined) return { name, repo, packageDir };
    const input = record(sonar, ["region", "project", "branch", "pathPrefix"]);
    const { region = "eu", project, branch = null, pathPrefix = "" } = input;
    if (typeof region !== "string" || !Object.hasOwn(cloudHosts, region) || typeof project !== "string" || !/^[\w.:-]{1,160}$/.test(project) ||
      (branch !== null && (typeof branch !== "string" || !/^[\w.+/@-]{1,240}$/.test(branch))) ||
      typeof pathPrefix !== "string" || (pathPrefix && !relativeSonarPath(pathPrefix))) throw new Error("Invalid overnight SonarQube scope.");
    return { name, repo, packageDir, sonar: { region: region as SonarScope["region"], project, branch, pathPrefix } };
  });
  return { intervalMs: interval * 60_000, durationMs: duration * 60_000, mode, requestBudget, targets };
}

export function readSessionConfig(path: string, secrets: readonly string[]) {
  let bytes: Buffer;
  try { bytes = readConfigFile(path); }
  catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    switch (error.code) {
      case "ENOENT":
      case "ENOTDIR":
        throw new Error("Overnight config not found. Pass --config with the path to an existing JSON file.");
      case "EACCES":
      case "EPERM":
        throw new Error("Cannot read the overnight config. Check the file and directory permissions for --config.");
      case "ELOOP":
        throw new Error("Overnight config cannot be opened through a symlink loop or a symlink file. Pass --config with a regular JSON file.");
      case "ENAMETOOLONG":
        throw new Error("The --config path is too long. Use a shorter path to the overnight JSON file.");
      default:
        throw new Error("Could not read the overnight JSON file. Check the file supplied with --config.");
    }
  }
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("Overnight configuration must be valid JSON."); }
  return parseSessionConfig(value, secrets);
}

function readConfigFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32_768) throw new Error("Use a regular overnight config file no larger than 32 KiB.");
    const buffer = Buffer.alloc(32_769);
    let bytes = 0;
    while (bytes < buffer.length) {
      const length = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!length) break;
      bytes += length;
    }
    if (bytes > 32_768) throw new Error("Overnight configuration exceeds 32 KiB.");
    return buffer.subarray(0, bytes);
  } finally { closeSync(fd); }
}
