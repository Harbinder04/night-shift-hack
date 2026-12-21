import { userInfo } from "node:os";
import type { ProcessCapture } from "../tools/process.js";
import { systemPath, trustedSystemFile } from "../tools/trusted-executable.js";
import type { ExecutionRequest } from "./checks.js";
import { verificationLimits as limits, type ContainerRuntime } from "./config.js";
import type { VerificationWorkspace } from "./harness.js";

const uid = 65532;
const user = `${uid}:${uid}`;
const memoryBytes = 1024 ** 3;
const cpuPeriod = 100_000;
const cpuQuota = Number(limits.cpu) * cpuPeriod;
const scratchOptions = ["rw", "exec", "nosuid", "nodev", "mode=1777", `size=${limits.tmpfsMiB}m`];
const goEnvironment = [
  "PATH=/usr/local/go/bin:/usr/bin:/bin", "HOME=/scratch", "TMPDIR=/scratch", "GOCACHE=/scratch/cache",
  "GOENV=off", "GOWORK=off", "GOPROXY=off", "GOSUMDB=off",
  "GOTOOLCHAIN=local", "CGO_ENABLED=1", "CC=/usr/bin/gcc", `GOMAXPROCS=${limits.cpu}`, "LC_ALL=C",
];
const hostEnvironment = { PATH: systemPath, LC_ALL: "C" };
export const succeeded = (result: ProcessCapture) => !result.failure && result.exitCode === 0;
type Restrictions = { args: string[] };
type Policy = {
  environment: () => NodeJS.ProcessEnv | undefined;
  globalArgs: (workspace: VerificationWorkspace) => string[];
  infoArgs: string[];
  restrictions: (info: string, workspace: VerificationWorkspace) => Restrictions | false;
  restricted: (inspection: string, input: string) => boolean;
  missing: (result: ProcessCapture) => boolean;
  unsupported: string;
};

export const runtimePolicies: Record<ContainerRuntime, Policy> = {
  docker: {
    environment: () => hostEnvironment,
    globalArgs: ({ runtimeConfig }) => ["--config", runtimeConfig, "--host", "unix:///var/run/docker.sock"],
    infoArgs: ["info", "--format", "{{.OSType}} {{.MemoryLimit}} {{.SwapLimit}} {{.CPUCfsQuota}} {{.PidsLimit}}\n{{json .SecurityOptions}}"],
    restrictions(info, { input }) {
      const [capabilities, security] = info.trim().split("\n");
      if (capabilities !== "linux true true true true" || !security?.includes("name=seccomp,profile=builtin")) return false;
      return { args: ["--runtime=runc", `--cpus=${limits.cpu}`, `--mount=type=bind,src=${input},dst=/input,readonly`] };
    },
    restricted: (inspection, input) => restricted(inspection, input, "docker"),
    missing: (r) => !r.failure && r.exitCode === 1 && /no such (object|container):/i.test(r.stderr),
    unsupported: "Docker is unavailable or did not confirm Linux CPU, memory, swap, PID, and default seccomp enforcement.",
  },
  podman: {
    environment() {
      const { uid, homedir } = userInfo();
      if (uid <= 0) return;
      const runtime = `/run/user/${uid}`;
      return { ...hostEnvironment, HOME: homedir, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
    },
    globalArgs: ({ runtimeConfig }) => ["--remote=false", `--hooks-dir=${runtimeConfig}`],
    infoArgs: ["info", "--format", "{{json .Host}}"],
    restrictions(info, { input }) {
      try {
        const host = JSON.parse(info);
        if (host?.os !== "linux" || host.serviceIsRemote !== false || host.security?.rootless !== true ||
            host.cgroupVersion !== "v2" || host.security.seccompEnabled !== true) return false;
        const seccomp = trustedSystemFile(host.security.seccompProfilePath);
        if (!seccomp) return false;
        const relabel = host.security.selinuxEnabled === true ? ",relabel=private" : "";
        return { args: [
          `--userns=keep-id:uid=${uid},gid=${uid}`, "--cgroupns=private", "--cgroups=enabled", "--pid=private", "--uts=private",
          `--cpu-period=${cpuPeriod}`, `--cpu-quota=${cpuQuota}`, `--security-opt=seccomp=${seccomp}`,
          "--read-only-tmpfs=false", "--image-volume=ignore", "--http-proxy=false", "--unsetenv-all", "--systemd=false",
          `--mount=type=bind,src=${input},dst=/input,ro${relabel}`,
        ] };
      } catch { return false; }
    },
    restricted: (inspection, input) => restricted(inspection, input, "podman"),
    missing: (r) => !r.failure && (r.exitCode === 1 || r.exitCode === 125) && /\bno such container\b/i.test(r.stderr),
    unsupported: "Podman is unavailable or did not confirm local rootless Linux, cgroup v2, and system seccomp.",
  },
};

export function containerArgs(request: ExecutionRequest, restrictions: Restrictions, runtime: ContainerRuntime, pinned: string) {
  return [
    "--pull=never", "--network=none", "--ipc=none", "--read-only", `--user=${user}`,
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--no-healthcheck", "--log-driver=none", "--stop-timeout=1",
    `--memory=${limits.memory}`, `--memory-swap=${limits.memory}`, `--pids-limit=${limits.processes}`,
    "--ulimit=core=0:0", "--ulimit=nofile=256:256", `--tmpfs=/scratch:${scratchOptions.join(",")}`,
    ...restrictions.args, "--workdir=/input/source", "--entrypoint=/usr/bin/env",
    // Podman reports image IDs without the sha256 prefix and accepts the raw local ID.
    runtime === "podman" ? pinned.slice(7) : pinned, "-i", ...goEnvironment,
    `GOMODCACHE=${request.workspace.local ? "/opt/night-shift/modcache" : "/scratch/mod"}`,
    "/usr/bin/timeout", "-k", "1s", `${request.timeoutMs / 1000}s`,
    ...(runtime === "podman" ? ["/bin/sh", "-ec", podmanIsolationProbe, "night-shift-isolation"] : []), ...request.command,
  ];
}

function restricted(inspection: string, input: string, runtime: ContainerRuntime): boolean {
  try {
    const settings = JSON.parse(inspection);
    const h = settings?.HostConfig;
    if (!h || settings.Config?.User !== user || h.NetworkMode !== "none" || h.IpcMode !== "none" ||
        h.ReadonlyRootfs !== true || h.Privileged !== false || h.LogConfig?.Type !== "none" ||
        h.Memory !== memoryBytes || h.MemorySwap !== memoryBytes || h.PidsLimit !== Number(limits.processes) ||
        h.CapAdd?.length || h.Devices?.length || h.DeviceRequests?.length || h.VolumesFrom?.length ||
        !h.SecurityOpt?.some(noNewPrivileges) || !h.Tmpfs || Object.keys(h.Tmpfs).length !== 1 ||
        !scratchOptions.every((option) => h.Tmpfs["/scratch"]?.split(",").includes(option))) return false;
    if (runtime === "docker") {
      const source = h.Mounts?.[0];
      return h.NanoCpus === Number(limits.cpu) * 1e9 && h.Runtime === "runc" && !h.Binds?.length &&
        ["", "private"].includes(h.PidMode) && ["", "private"].includes(h.UTSMode) &&
        h.CapDrop?.includes("ALL") && h.SecurityOpt.length === 1 &&
        h.Mounts?.length === 1 && source?.Type === "bind" && source.Source === input &&
        source.Target === "/input" && source.ReadOnly === true;
    }
    // Podman's compatibility view does not report all OCI settings. The trusted entrypoint
    // independently checks actual process, mount, and cgroup restrictions before running Go.
    if (h.CpuPeriod !== cpuPeriod || h.CpuQuota !== cpuQuota || !Array.isArray(settings.Mounts) ||
        h.CgroupMode !== "private" || h.PidMode !== "private" || h.UTSMode !== "private" || h.UsernsMode !== "private") return false;
    const source = settings.Mounts.filter((mount: { Type?: string }) => mount.Type === "bind");
    return source.length === 1 && source[0]?.Source === input && source[0]?.Destination === "/input" && source[0]?.RW === false &&
      settings.Mounts.every((mount: { Type?: string; Destination?: string }) =>
        mount.Type === "bind" || (mount.Type === "tmpfs" && mount.Destination === "/scratch"));
  } catch { return false; }
}

const noNewPrivileges = (value: string) => /^no-new-privileges(?::true|=true)?$/.test(value);

// Measured before every stage; the kernel must confirm that this rootless cgroup really
// got its limits, rather than merely trusting the create flags or compatibility JSON.
const podmanIsolationProbe = String.raw`
  fail() { echo 'Required Podman isolation not enforced:' "$1" >&2; exit 125; }
  awk '
    /^Uid:/ { uid = $2 == ${uid} && $3 == ${uid} && $4 == ${uid} && $5 == ${uid} }
    /^Gid:/ { gid = $2 == ${uid} && $3 == ${uid} && $4 == ${uid} && $5 == ${uid} }
    /^Cap(Inh|Prm|Eff|Bnd|Amb):/ { caps++; if ($2 !~ /^0+$/) bad = 1 }
    /^NoNewPrivs:/ { nnp = $2 == 1 }
    /^Seccomp:/ { seccomp = $2 == 2 }
    END { exit !(uid && gid && caps == 5 && !bad && nnp && seccomp) }
  ' /proc/self/status || fail process
  awk '
    function option(name) { return index("," $6 ",", "," name ",") }
    { for (i = 7; i <= NF && $i != "-"; i++); fs = $(i + 1) }
    $5 == "/" { root = option("ro"); next }
    $5 == "/input" { input = option("ro"); next }
    $5 == "/scratch" { scratch = fs == "tmpfs" && option("rw") && option("nosuid") && option("nodev") && !option("noexec"); next }
    $5 == "/sys/fs/cgroup" { cgroup = fs == "cgroup2" && option("ro"); next }
    $5 == "/proc" && fs == "proc" { next }
    $5 == "/sys" && fs == "sysfs" && option("ro") { next }
    $5 == "/dev" && fs == "tmpfs" && option("ro") { next }
    $5 == "/dev/pts" && fs == "devpts" { next }
    $5 == "/dev/mqueue" && fs == "mqueue" { next }
    $5 == "/dev/shm" && fs == "tmpfs" && option("ro") { next }
    $5 ~ /^\/dev\/(null|zero|full|tty|random|urandom)$/ && fs == "devtmpfs" { next }
    $5 ~ /^\/proc\/(acpi|asound|bus|fs|interrupts|irq|kcore|keys|latency_stats|sched_debug|scsi|sys|sysrq-trigger|timer_list)$/ &&
      option("ro") && fs ~ /^(tmpfs|devtmpfs|proc)$/ { next }
    $5 ~ /^\/sys\/(firmware|devices\/virtual\/powercap|devices\/system\/cpu\/cpu[0-9]+\/thermal_throttle)$/ &&
      fs == "tmpfs" && option("ro") { next }
    $5 == "/sys/fs/selinux" && fs == "selinuxfs" && option("ro") { next }
    $5 ~ /^\/etc\/(hostname|hosts|resolv\.conf|passwd|group)$|^\/run\/\.containerenv$/ &&
      option("ro") && option("nosuid") && option("nodev") && option("noexec") { next }
    { bad = 1 }
    END { exit !(root && input && scratch && cgroup && !bad) }
  ' /proc/self/mountinfo || fail mounts
  [ "$(cat /sys/fs/cgroup/cpu.max)" = '${cpuQuota} ${cpuPeriod}' ] || fail cpu
  [ "$(cat /sys/fs/cgroup/memory.max)" = '${memoryBytes}' ] || fail memory
  [ "$(cat /sys/fs/cgroup/memory.swap.max)" = '0' ] || fail swap
  [ "$(cat /sys/fs/cgroup/pids.max)" = '${limits.processes}' ] || fail pids
  [ "$(stat -c %a /scratch)" = 1777 ] || fail scratch-mode
  stat -f -c '%S %b' /scratch | awk '{exit !($1 * $2 == ${limits.tmpfsMiB * 1024 ** 2})}' || fail scratch-size
  exec "$@"
`;
