import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureProcess } from "../src/tools/process.js";
import { resolveTrustedExecutable, trustedSystemFile } from "../src/tools/trusted-executable.js";
import { runtimePolicies } from "../src/verify/runtime-policy.js";

void test("host tool lookup does not accept a PATH-selected executable", async (t) => {
  const fakeBin = await mkdtemp(join(tmpdir(), "night-shift-untrusted-bin-"));
  t.after(() => rm(fakeBin, { recursive: true, force: true }));
  const path = process.env.PATH;
  try {
    process.env.PATH = fakeBin;
    for (const name of ["go", "gofmt", "podman", "docker"] as const) {
      const fake = join(fakeBin, name);
      await writeFile(fake, "#!/bin/sh\nprintf spoofed\n", { mode: 0o755 });
      assert.equal(trustedSystemFile(fake, true), undefined);
      assert.notEqual(resolveTrustedExecutable(name), fake);
    }
    const capture = await captureProcess("go", [], { env: { PATH: fakeBin }, timeoutMs: 1000, outputLimit: 1024 });
    assert.equal(capture.failure, "spawn-error");
    assert.equal(capture.stdout, "");
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  }
});

const input = "/tmp/night-shift-test/input";
const host = {
  NetworkMode: "none", IpcMode: "none", ReadonlyRootfs: true, Privileged: false, LogConfig: { Type: "none" },
  Memory: 1024 ** 3, MemorySwap: 1024 ** 3, PidsLimit: 128, CapAdd: [],
  SecurityOpt: ["no-new-privileges"], Tmpfs: { "/scratch": "rw,exec,nosuid,nodev,mode=1777,size=512m" },
};
const config = { User: "65532:65532" };
const podmanMount = { Type: "bind", Source: input, Destination: "/input", RW: false };
const dockerMount = { Type: "bind", Source: input, Target: "/input", ReadOnly: true };

void test("both container policies reject missing isolation settings and unexpected mounts", () => {
  const dockerHost = {
    ...host, NanoCpus: 2_000_000_000, Runtime: "runc", PidMode: "", UTSMode: "", CapDrop: ["ALL"],
    Mounts: [dockerMount],
  };
  const podmanHost = { ...host, CpuPeriod: 100_000, CpuQuota: 200_000, CgroupMode: "private", PidMode: "private", UTSMode: "private", UsernsMode: "private" };
  const docker = (changes = {}, user = config.User) => runtimePolicies.docker.restricted(JSON.stringify({
    Config: { User: user }, HostConfig: { ...dockerHost, ...changes },
  }), input);
  const podman = (changes = {}, mounts = [podmanMount], user = config.User) => runtimePolicies.podman.restricted(JSON.stringify({
    Config: { User: user }, HostConfig: { ...podmanHost, ...changes }, Mounts: mounts,
  }), input);
  assert.equal(docker(), true);
  assert.equal(podman(), true);
  for (const changes of [{ NetworkMode: "host" }, { Memory: 0 }, { MemorySwap: 0 }, { PidsLimit: 0 }, { Privileged: true }, { CapAdd: ["SYS_ADMIN"] }]) {
    assert.equal(docker(changes), false);
    assert.equal(podman(changes), false);
  }
  assert.equal(docker({ SecurityOpt: [] }), false);
  assert.equal(docker({ NanoCpus: 0 }), false);
  assert.equal(podman({ CpuQuota: 0 }), false);
  assert.equal(docker({ Mounts: [{ ...dockerMount, ReadOnly: false }] }), false);
  assert.equal(podman({}, [{ ...podmanMount, RW: true }]), false);
  assert.equal(docker({ Binds: ["/var/run/docker.sock:/var/run/docker.sock"] }), false);
  assert.equal(podman({}, [podmanMount, { ...podmanMount, Destination: "/var/run/podman.sock" }]), false);
  assert.equal(docker({}, "0:0"), false);
  assert.equal(podman({}, [podmanMount], "0:0"), false);
});
