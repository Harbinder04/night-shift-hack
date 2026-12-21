import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export class UnsafeSourceError extends Error {}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export class SafeDirectory {
  private constructor(private readonly fd: number) {}

  static open(dir: string) {
    if (process.platform !== "linux") throw new Error("Secure source reads require Linux.");
    let fd = openSync(sep, directoryFlags);
    try {
      for (const component of resolve(dir).split(sep).filter(Boolean)) {
        const next = openSync(`/proc/self/fd/${fd}/${component}`, directoryFlags);
        closeSync(fd);
        fd = next;
      }
      return new SafeDirectory(fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  get path() { return `/proc/self/fd/${this.fd}`; }
  get identity() {
    const { dev, ino, ctimeNs } = fstatSync(this.fd, { bigint: true });
    return `${dev}:${ino}:${ctimeNs}`;
  }
  close() { closeSync(this.fd); }

  child(name: string) {
    return new SafeDirectory(openSync(this.entry(name), directoryFlags));
  }

  private entry(name: string) {
    if (name === "." || name === ".." || !/^[\w.-]+$/.test(name)) throw new UnsafeSourceError("Unsafe evidence filename.");
    return join(this.path, name);
  }

  read(name: string, limit: number) {
    const path = this.entry(name);
    const entry = lstatSync(path, { bigint: true });
    if (!entry.isFile()) throw new UnsafeSourceError(`${name} must be a regular file, not a symlink.`);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit || stat.ino !== entry.ino || stat.dev !== entry.dev) {
        throw new UnsafeSourceError(`${name} is not a stable, bounded evidence file.`);
      }
      const bytes = Buffer.alloc(limit + 1);
      let total = 0;
      for (let count: number; total < bytes.length && (count = readSync(fd, bytes, total, bytes.length - total, null)) > 0;) total += count;
      const after = fstatSync(fd, { bigint: true });
      if (BigInt(total) !== stat.size || after.size !== stat.size || after.ctimeNs !== stat.ctimeNs) {
        throw new UnsafeSourceError(`${name} changed while reading evidence.`);
      }
      return bytes.subarray(0, total);
    } finally { closeSync(fd); }
  }
}
