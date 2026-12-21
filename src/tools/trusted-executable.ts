import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const systemPath = "/usr/bin:/bin";
const locations = {
  go: ["/usr/local/go/bin", "/usr/bin", "/usr/local/bin"],
  gofmt: ["/usr/local/go/bin", "/usr/bin", "/usr/local/bin"],
  git: ["/usr/bin", "/usr/local/bin"],
  podman: ["/usr/bin", "/usr/local/bin"],
  docker: ["/usr/bin", "/usr/local/bin"],
} as const;

// Return the canonical file, never a name to be resolved using the caller's PATH.
export function trustedSystemFile(path: string, executable = false): string | undefined {
  try {
    const file = realpathSync(path);
    const stat = statSync(file);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || (executable && !(stat.mode & 0o001))) return;
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      const parent = statSync(dir);
      if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022)) return;
      if (dir === dirname(dir)) return file;
    }
  } catch { return undefined; }
}

export function resolveTrustedExecutable(name: keyof typeof locations): string | undefined {
  for (const dir of locations[name]) {
    const resolved = trustedSystemFile(join(dir, name), true);
    if (resolved) return resolved;
  }
}
