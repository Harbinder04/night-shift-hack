export const verificationLimits = {
  outputBytes: 1024 * 1024,
  cpu: "2",
  memory: "1g",
  processes: "128",
  tmpfsMiB: 512,
  runtimeControlTimeoutMs: 5_000,
  // The first rootless keep-id mount may need to prepare mapped image layers.
  containerCreateTimeoutMs: 60_000,
  raceRepetitions: 10,
} as const;

export type ContainerRuntime = "podman" | "docker";
export type VerifyConfig = { runtime: ContainerRuntime; image: string | null; timeoutMs: number; raceTimeoutMs: number };

export const imageId = /^sha256:[a-f0-9]{64}$/;
const pinnedImageName = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+|localhost)(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+@sha256:[a-f0-9]{64}$/;
export const isPinnedImage = (value: string) => imageId.test(value) || pinnedImageName.test(value);

function timeout(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const text = env[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1_000 || value > 600_000) {
    throw new Error(`${name} must be an integer between 1000 and 600000.`);
  }
  return value;
}

export function loadVerifyConfig(env: NodeJS.ProcessEnv): VerifyConfig {
  const runtime = env.NIGHT_SHIFT_CONTAINER_RUNTIME ?? "podman";
  if (runtime !== "podman" && runtime !== "docker") {
    throw new Error("NIGHT_SHIFT_CONTAINER_RUNTIME must be podman or docker.");
  }
  const image = env.NIGHT_SHIFT_VERIFY_IMAGE || null;
  if (image !== null && !isPinnedImage(image)) {
    throw new Error("NIGHT_SHIFT_VERIFY_IMAGE must be a full sha256 ID or a fully qualified image name pinned by digest.");
  }
  const timeoutMs = timeout(env, "NIGHT_SHIFT_VERIFY_TIMEOUT_MS", 120_000);
  return { runtime, image, timeoutMs, raceTimeoutMs: timeout(env, "NIGHT_SHIFT_VERIFY_RACE_TIMEOUT_MS", Math.max(180_000, timeoutMs)) };
}
