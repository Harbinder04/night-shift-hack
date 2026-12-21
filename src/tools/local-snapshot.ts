import { lstatSync, opendirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { digest } from "../config.js";
import { SafeDirectory, UnsafeSourceError } from "./safe-directory.js";
import { compareCodeUnits } from "./string-order.js";

export const localPolicy = "local-go-v1";
export const localLimits = { entries: 8192, files: 128, fileBytes: 512 * 1024, snapshotBytes: 4 * 1024 * 1024 } as const;
const fileName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.go$/;
const pathComponent = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const hash = /^[a-f0-9]{64}$/;

export type SnapshotFile = { name: string; contents: Buffer };
export type LocalSnapshot = { id: string; repository: string; packageDir: string; files: SnapshotFile[] };

export function packageDirectory(value: string) {
  if (value !== "." && (value.length > 240 || value.split("/").some((part) => !pathComponent.test(part)))) {
    throw new Error("--package must be '.' or a module-relative directory without traversal (example: internal/stats).");
  }
  return value;
}

function within(root: string, candidate: string) {
  const rel = relative(root, candidate);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function effectivePath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Night Shift state or staging contains a dangling symlink.");
    return join(effectivePath(dirname(path)), posix.basename(path));
  }
}

function text(contents: Buffer) {
  const source = contents.toString("utf8");
  if (!contents.equals(Buffer.from(source)) || source.includes("\0")) throw new UnsafeSourceError("Snapshot inputs must be UTF-8 text.");
  return source;
}

function snapshot(repository: string, packageDir: string, files: SnapshotFile[]): LocalSnapshot {
  const fileIds = files.map(({ name, contents }) => [name, contents.toString("base64")]);
  return { id: digest([localPolicy, repository, packageDir, fileIds]), repository, packageDir, files };
}

function directoryEntries(dir: SafeDirectory) {
  const entries = [];
  const scan = opendirSync(dir.path);
  try {
    for (let item = scan.readSync(); item; item = scan.readSync()) {
      if (entries.length >= localLimits.entries) throw new Error("The selected module or package exceeds the directory entry limit.");
      entries.push(item.name);
    }
  } finally { scan.closeSync(); }
  return entries;
}

function capture(root: SafeDirectory, packageDir: string, repo: string) {
  const rootEntries = new Set(directoryEntries(root));
  if (!rootEntries.has("go.mod")) throw new Error("No go.mod at --repo. Select the Go module root, not a parent checkout or package directory.");
  if (rootEntries.has("go.work") || rootEntries.has("vendor")) {
    throw new Error("Workspace and vendor layouts are not supported. Select a standalone module and use a pinned image with its module dependencies already prepared.");
  }
  const opened: SafeDirectory[] = [root];
  const identities = [root.identity];
  try {
    let current = root;
    for (const component of packageDir === "." ? [] : packageDir.split("/")) {
      current = current.child(component);
      opened.push(current);
      identities.push(current.identity);
      if (lstatSync(join(current.path, "go.mod"), { throwIfNoEntry: false })) throw new Error("--package crosses a nested module. Select that module with --repo instead.");
    }
    const names = current === root ? [...rootEntries] : directoryEntries(current);
    if (names.includes("testdata")) throw new Error("Package testdata is not supported in this milestone. Select a self-contained package without testdata.");
    if (names.some((name) => !/^[._]/.test(name) && /\.(?:c|cc|cpp|cxx|m|h|hh|hpp|hxx|f|F|for|f90|s|S|swig|swigcxx|syso)$/.test(name))) {
      throw new Error("Native package sources are not supported. Select a pure Go package.");
    }
    const sources = names.filter((name) => name.endsWith(".go") && !/^[._]/.test(name));
    if (!sources.every((name) => fileName.test(name))) throw new Error("The package contains an unsupported Go source filename.");
    if (!sources.some((name) => !name.endsWith("_test.go"))) throw new Error("No Go implementation files in --package.");
    if (sources.length > localLimits.files) throw new Error("The selected package has too many Go files.");
    const files: SnapshotFile[] = [];
    let size = 0;
    const add = (dir: SafeDirectory, entry: string, name: string) => {
      const contents = dir.read(entry, Math.min(localLimits.fileBytes, localLimits.snapshotBytes - size));
      size += contents.length;
      text(contents);
      files.push({ name, contents });
    };
    add(root, "go.mod", "go.mod");
    if (rootEntries.has("go.sum")) add(root, "go.sum", "go.sum");
    for (const name of sources) add(current, name, posix.join(packageDir, name));
    const again = SafeDirectory.open(join(repo, packageDir));
    try {
      if (again.identity !== current.identity || opened.some((dir, i) => dir.identity !== identities[i])) {
        throw new Error("The module or package changed during capture; retry with the checkout idle.");
      }
    } finally { again.close(); }
    // Also catch in-place changes that do not alter a directory's metadata.
    for (const { name, contents } of files) {
      const dir = name === "go.mod" || name === "go.sum" ? root : current;
      if (!dir.read(posix.basename(name), contents.length).equals(contents)) throw new Error("Source changed during capture; retry with the checkout idle.");
    }
    return files.sort((a, b) => compareCodeUnits(a.name, b.name));
  } finally { for (const directory of opened.slice(1).reverse()) directory.close(); }
}

export function readLocalSnapshot(repoArg: string, packageArg: string, writePaths: readonly string[] = []) {
  const repo = resolve(repoArg);
  const packageDir = packageDirectory(packageArg);
  for (const path of ["/tmp", ...writePaths]) {
    const absolute = resolve(path);
    if (within(repo, absolute) || within(repo, effectivePath(absolute))) throw new Error("Choose a module that does not contain Night Shift state or staging paths.");
  }
  try {
    const root = SafeDirectory.open(repo);
    try { return snapshot(digest(repo), packageDir, capture(root, packageDir, repo)); }
    finally { root.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      throw new Error("Module and package must exist as real directories; linked directories and linked source files are not supported.");
    }
    throw error;
  }
}

export function encodeSnapshot(value: LocalSnapshot) {
  return JSON.stringify([value.repository, value.packageDir, value.files.map(({ name, contents }) => [name, text(contents)])]);
}

export function decodeSnapshot(id: string, serialized: string): LocalSnapshot {
  const invalid = () => new UnsafeSourceError("Stored package snapshot is invalid or no longer matches its fingerprint.");
  if (Buffer.byteLength(serialized) > localLimits.snapshotBytes * 6 + 65536) throw invalid();
  const [repository, packageDir, entries] = JSON.parse(serialized) as [unknown, unknown, unknown];
  if (typeof repository !== "string" || !hash.test(repository) || typeof packageDir !== "string" ||
    packageDirectory(packageDir) !== packageDir || !Array.isArray(entries) || entries.length > localLimits.files + 2) throw invalid();
  let size = 0;
  const files: SnapshotFile[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") throw invalid();
    const [name, source] = entry as [string, string];
    const moduleFile = name === "go.mod" || name === "go.sum";
    if (!moduleFile && (posix.dirname(name) !== packageDir || !fileName.test(posix.basename(name)))) throw invalid();
    if (files.length && compareCodeUnits(files.at(-1)!.name, name) >= 0) throw invalid();
    const contents = Buffer.from(source);
    size += contents.length;
    if (contents.length > localLimits.fileBytes || size > localLimits.snapshotBytes || text(contents) !== source) throw invalid();
    files.push({ name, contents });
  }
  const pinned = snapshot(repository, packageDir, files);
  if (id !== pinned.id || !files.some(({ name }) => name === "go.mod")) throw invalid();
  return pinned;
}

/** Verify a candidate tree has exactly the pinned paths and bytes, including its chosen replacement. */
export function checkSnapshotTree(path: string, files: readonly SnapshotFile[]) {
  function compare(dir: SafeDirectory, entries: readonly SnapshotFile[]) {
    const groups = new Map<string, SnapshotFile[]>();
    for (const { name, contents } of entries) {
      const slash = name.indexOf("/");
      const key = slash === -1 ? name : name.slice(0, slash);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push({ name: slash === -1 ? "" : name.slice(slash + 1), contents });
    }
    const actual = readdirSync(dir.path);
    if (actual.length !== groups.size || actual.some((name) => !groups.has(name))) throw new UnsafeSourceError("Candidate file list differs from its pinned snapshot.");
    for (const [name, group] of groups) {
      if (group.length === 1 && group[0]!.name === "") {
        const bytes = group[0]!.contents;
        if (!dir.read(name, bytes.length).equals(bytes)) throw new UnsafeSourceError(`Candidate ${name} differs from its pinned contents.`);
      } else {
        const child = dir.child(name);
        try { compare(child, group); }
        finally { child.close(); }
      }
    }
  }
  const dir = SafeDirectory.open(path);
  try { compare(dir, files); }
  finally { dir.close(); }
}
