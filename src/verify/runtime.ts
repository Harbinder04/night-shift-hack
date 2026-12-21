import { captureProcess, type ProcessCapture } from "../tools/process.js";
import { resolveTrustedExecutable } from "../tools/trusted-executable.js";
import { unavailable, type ExecutionRequest, type ExecutionResult, type VerificationExecutor } from "./checks.js";
import { imageId, isPinnedImage, verificationLimits as limits, type VerifyConfig } from "./config.js";
import { containerArgs, runtimePolicies, succeeded } from "./runtime-policy.js";

const label = "io.night-shift.repair";
const fullId = /^[a-f0-9]{64}$/;

export function containerExecutor(config: VerifyConfig): VerificationExecutor {
  return { id: `local-${config.runtime}`, execute: (request) => executeContainer(config, request) };
}

async function executeContainer(config: VerifyConfig, request: ExecutionRequest): Promise<ExecutionResult> {
  const { runtime, image } = config;
  const policy = runtimePolicies[runtime];
  if (process.platform !== "linux" || !policy || !image || !isPinnedImage(image)) {
    return unavailable(`A pinned local Go image and a Linux ${runtime} host are required; no host execution was attempted.`);
  }
  const binary = resolveTrustedExecutable(runtime);
  const { workspace, signal, renew, repairId, timeoutMs } = request;
  if (!binary) return unavailable(`The trusted local ${runtime} executable was not found.`);
  if (!/^\/[\w./-]+$/.test(workspace.input)) return unavailable("The verification workspace is not safe to bind-mount.");
  const environment = policy.environment();
  if (!environment) return unavailable("Run the verifier as an unprivileged user to use rootless Podman.");

  const call = (args: readonly string[], timeout: number = limits.runtimeControlTimeoutMs, abort?: AbortSignal,
    outputLimit: number = 64 * 1024) => captureProcess(binary, [...policy.globalArgs(workspace), ...args], {
    env: environment, timeoutMs: timeout, outputLimit, ...(abort ? { signal: abort } : {}),
  });
  const control = (args: readonly string[]) => call(args, limits.runtimeControlTimeoutMs, signal);
  const name = `night-shift-verify-${repairId}`;
  const remove = async (id: string) => {
    const result = await call(["container", "rm", "--force", id]);
    return succeeded(result) || policy.missing(result);
  };
  const cleanupOld = async (inspect: typeof control) => {
    const prior = await inspect(["container", "inspect", "--format", `{{.Id}} {{index .Config.Labels "${label}"}}`, name]);
    if (policy.missing(prior)) return true;
    const [id, owner] = prior.stdout.trim().split(" ");
    if (!succeeded(prior) || !id || !fullId.test(id) || owner !== repairId) return false;
    return remove(id);
  };

  renew();
  const info = await control(policy.infoArgs);
  const restrictions = succeeded(info) && policy.restrictions(info.stdout, workspace);
  if (!restrictions) return unavailable(policy.unsupported);
  // Resolve once to an immutable local image ID and reject implicit image volumes.
  const inspected = await control(["image", "inspect", "--format", "{{.Id}}\n{{json .Config.Volumes}}", image]);
  const [rawId, volumes] = inspected.stdout.trim().split("\n");
  const pinned = rawId?.startsWith("sha256:") ? rawId : `sha256:${rawId}`;
  if (!succeeded(inspected) || !imageId.test(pinned) || (imageId.test(image) && pinned !== image) || !["null", "{}"].includes(volumes ?? "")) {
    return unavailable(`The pinned local ${runtime} image is missing or declares implicit volumes.`);
  }
  if (!await cleanupOld(control)) return unavailable("Could not confirm removal of the previous verification container.");

  renew();
  const created = await call([
    "container", "create", "--name", name, "--label", `${label}=${repairId}`,
    ...containerArgs(request, restrictions, runtime, pinned),
  ], limits.containerCreateTimeoutMs, signal);
  const id = created.stdout.trim();
  if (!succeeded(created) || !fullId.test(id)) {
    const cleaned = await cleanupOld(call);
    if (!cleaned) return unavailable("Could not confirm removal of the verification container.", created);
    if (created.failure === "timeout") return unavailable(`${runtime} timed out creating the restricted verification container.`, created);
    return unavailable(`${runtime} could not create the restricted verification container.`, created);
  }
  let result: ExecutionResult;
  let cleaned = false;
  try {
    const settings = await control(["container", "inspect", "--format", "{{json .}}", id]);
    if (!succeeded(settings) || !policy.restricted(settings.stdout, workspace.input)) {
      result = unavailable("The created container did not match the required isolation settings.");
    } else {
      renew();
      const capture = await call(["container", "start", "--attach", id], timeoutMs + 1500, signal, limits.outputBytes);
      if (capture.failure) result = capture;
      else {
        // attach may close before Podman has persisted the final state. Keep all exit/OOM checks.
        const waited = runtime === "podman" ? await control(["container", "wait", "--interval=100ms", id]) : undefined;
        if (waited && (!succeeded(waited) || capture.exitCode === null || waited.stdout.trim() !== String(capture.exitCode))) {
          result = unavailable("The container runtime could not confirm the diagnostic process exit status.", capture);
        } else {
          const state = await control(["container", "inspect", "--format", "{{json .State}}", id]);
          result = readExitState(state, capture);
        }
      }
    }
  } finally {
    cleaned = await remove(id);
  }
  return cleaned ? result : unavailable("Could not confirm removal of the verification container.", result);
}

function readExitState(state: ProcessCapture, capture: ProcessCapture): ExecutionResult {
  try {
    const value = JSON.parse(state.stdout);
    if (!succeeded(state) || value?.Status !== "exited" || value.Error || value.ExitCode !== capture.exitCode) {
      return unavailable("The container runtime could not confirm the diagnostic process exit status.", capture);
    }
    if (value.OOMKilled) return unavailable("The container exhausted its memory limit.", capture);
    if (value.ExitCode === 124) return { ...capture, failure: "timeout" };
    if (value.ExitCode >= 125) return unavailable("The container isolation check or toolchain did not complete normally.", capture);
    return capture;
  } catch { return unavailable("Container state was unavailable.", capture); }
}
