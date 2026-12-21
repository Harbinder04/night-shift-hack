import { setTimeout as wait } from "node:timers/promises";
import { runDueOmegaDurableTaskSchedules } from "@future-agi/omega-core";
import { digest } from "../config.js";
import { runLabel, type OrchestrationReport } from "../orchestration-types.js";
import { CheckpointStore } from "../persistence/checkpoints.js";
import { RepairError } from "../repair/config.js";
import { selectLocalTarget } from "../repair/local-target.js";
import { checkoutGitRevision } from "../sonar/revision.js";
import type { SonarIntegration } from "../sonar/client.js";
import { readLocalSnapshot } from "../tools/local-snapshot.js";
import { runNightShift } from "../workflow/night-shift.js";
import type { SessionConfig, Target } from "./config.js";
import { investigationFingerprints } from "./findings.js";
import { sessionPublisher, type OvernightReport } from "./report.js";
import { OvernightStore, type Slot } from "./store.js";

export type SessionClock = { now(): number; wait(ms: number, signal: AbortSignal): Promise<void> };
const systemClock: SessionClock = { now: Date.now, wait: (ms, signal) => wait(ms, undefined, { signal }) };
const iso = (ms: number) => new Date(ms).toISOString();

type ChildOptions = Pick<Parameters<typeof runNightShift>[0], "database" | "runsDir" | "cacheDir" | "fixtureDir" | "investigationConfig" | "verifyConfig"
  | "executor" | "repairProvider" | "repairTransport" | "loadRepairEnvironment" | "retryInitialMs" | "allowExternalSourceUpload" | "onBoundary">;
type Options = ChildOptions & { key: string; config: SessionConfig; signal?: AbortSignal; clock?: SessionClock;
  sonarFor?: (target: Target) => SonarIntegration | undefined; statePaths: string[]; beforeSlotStart?: () => void };

export async function runOvernight(options: Options): Promise<OvernightReport> {
  const { key, config, clock = systemClock, database, verifyConfig, investigationConfig } = options;
  if (!runLabel.test(key)) throw new Error("Invalid overnight session key.");
  if (verifyConfig.runtime !== "podman" || !verifyConfig.image || investigationConfig.model.kind !== "scripted") {
    throw new Error("Overnight runs require a pinned rootless Podman image and the scripted Investigator.");
  }
  if (config.mode === "live-repair" && !options.allowExternalSourceUpload) {
    throw new Error("Live overnight repair requires NIGHT_SHIFT_ALLOW_EXTERNAL_SOURCE_UPLOAD=1 on every launch.");
  }
  options.signal?.throwIfAborted();
  const sonarByTarget = new Map(config.targets.map((target) => [target.name, options.sonarFor?.(target)]));
  const fingerprint = digest(["overnight-v1", config, verifyConfig, investigationConfig, options.executor?.id, options.retryInitialMs,
    options.repairProvider?.id, [...sonarByTarget].map(([name, sonar]) => [name, sonar ? sonar.scope : false])]);
  const checkpoints = new CheckpointStore(database);
  try {
    const store = new OvernightStore(database);
    try { return await drive(store); }
    finally { store.close(); }
  } finally { checkpoints.close(); }

  async function drive(store: OvernightStore) {
    const { intervalMs } = config;
    const session = store.claim(key, fingerprint, clock.now(), config.durationMs, config.requestBudget);
    const publisher = sessionPublisher(options.runsDir, store, session, config);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const names = config.targets.map(({ name }) => name);
    let leaseFault: unknown;
    const pulse = () => {
      try {
        const now = clock.now();
        store.renew(session, now);
        publisher.mirror();
        if (now >= session.deadline) controller.abort();
      } catch (error) { leaseFault = error; controller.abort(); }
    };
    const heartbeat = session.token ? setInterval(pulse, 2_000) : undefined;
    const hardStop = session.token ? setTimeout(() => controller.abort(), Math.max(0, session.deadline - clock.now())) : undefined;
    heartbeat?.unref();
    hardStop?.unref();
    try {
      if (!session.token) return publisher.publish(session.ended!);
      store.failUnpinned(session, clock.now());
      publisher.mirror();
      try {
        while (!signal.aborted && clock.now() < session.deadline) {
          const now = clock.now();
          store.renew(session, now);
          const round = Math.max(0, Math.floor((now - session.start) / intervalMs));
          const due = session.start + round * intervalMs;
          const offset = round % names.length;
          const ordered = [...names.slice(offset), ...names.slice(0, offset)];
          if (session.cursor <= due) {
            store.advance(session, now, due, intervalMs, names);
            await runDueOmegaDurableTaskSchedules({ now: iso(now), schedules: ordered.map((name) => ({
              scheduleId: `${session.id}/${name}`, taskId: "go-reliability", cadence: "interval", intervalMs, lastRunAt: iso(due - intervalMs),
            })), queue: { async queueDueTask(plan, context) {
              const target = plan.scheduleId.slice(session.id.length + 1);
              const dueAt = Date.parse(plan.dueState.nextRunAt ?? "");
              if (!names.includes(target) || dueAt !== due) throw new Error("Omega returned an unexpected overnight epoch.");
              signal.throwIfAborted();
              return store.queue(session, clock.now(), digest(context.scheduleRunKey), target, dueAt);
            } } });
            store.setQueuedThrough(session, clock.now(), due + intervalMs);
          }
          if (clock.now() >= Math.min(session.deadline, due + intervalMs)) continue;
          const slot = store.nextSlot(session.id, ordered);
          if (slot) {
            await processSlot(slot);
            continue;
          }
          publisher.mirror();
          const delay = Math.max(1, Math.min(2_000, Math.min(session.cursor, session.deadline) - clock.now()));
          await clock.wait(delay, signal);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      if (leaseFault) throw leaseFault;
      clearInterval(heartbeat);
      const now = clock.now();
      if (now >= session.deadline) {
        // A parent report committed just before a crash remains work done, even if the session missed its own commit.
        for (const slot of store.slots(session.id)) {
          if (slot.state !== "running" || !slot.orchestrationId) continue;
          const saved = checkpoints.finishedOrchestration(slot.orchestrationId);
          if (saved) {
            store.event(session, now, "investigation.reconciled", slot.id, { target: slot.target });
            completeSlot(slot, saved);
          }
        }
        const exclusive = session.start + Math.ceil(config.durationMs / intervalMs) * intervalMs;
        store.advance(session, now, exclusive, intervalMs, names);
      }
      store.stop(session, now, now >= session.deadline);
      return publisher.publish(now);
    } finally { clearInterval(heartbeat); clearTimeout(hardStop); publisher.close(); }

    async function processSlot(slot: Slot) {
      const target = config.targets.find(({ name }) => name === slot.target)!;
      const integration = sonarByTarget.get(slot.target);
      let revision = slot.revision;
      let snapshot;
      if (slot.snapshotId) {
        snapshot = store.snapshot(slot.snapshotId);
        store.resumePinned(session, clock.now(), slot);
      } else {
        try { snapshot = readLocalSnapshot(target.repo, target.packageDir, options.statePaths); }
        catch {
          store.failSnapshot(session, clock.now(), slot);
          return;
        }
        revision = integration ? await checkoutGitRevision(target.repo, signal) : null;
        options.beforeSlotStart?.();
        signal.throwIfAborted();
        const now = clock.now();
        if (now >= Math.min(session.deadline, slot.due + intervalMs)) return;
        store.pinAndStart(session, now, slot, snapshot, revision);
      }
      publisher.mirror();
      let conflicts: string[] | undefined;
      const report = await runNightShift({ local: snapshot, runKey: `overnight-${slot.id.slice(0, 52)}`, database,
        runsDir: options.runsDir, cacheDir: options.cacheDir, fixtureDir: options.fixtureDir, investigationConfig, verifyConfig, signal,
        ...(integration ? { sonar: { integration, checkoutRevision: revision } } : {}),
        ...(options.executor ? { executor: options.executor } : {}),
        ...(options.retryInitialMs === undefined ? {} : { retryInitialMs: options.retryInitialMs }),
        retryClock: { now: () => clock.now(), wait: (ms, parent) => clock.wait(ms, parent), random: options.clock ? () => 0.5 : Math.random },
        ...(config.mode === "live-repair" ? {
          allowExternalSourceUpload: true,
          ...(options.loadRepairEnvironment ? { loadRepairEnvironment: options.loadRepairEnvironment } : {}),
          ...(options.repairProvider ? { repairProvider: options.repairProvider } : {}),
          ...(options.repairTransport ? { repairTransport: options.repairTransport } : {}),
        } : {}),
        ...(options.onBoundary ? { onBoundary: options.onBoundary } : {}),
        onIdentity: (id) => store.link(session, clock.now(), slot, id),
        overnight: { budget: { sessionId: session.id, sessionToken: session.token!, slotId: slot.id }, observe(child) {
          conflicts = child.evidence.outcome === "RACE_DETECTED" ? investigationFingerprints(child, snapshot, options.runsDir) : [];
          store.observe(session, clock.now(), slot, child, conflicts);
          publisher.mirror();
        }, decideRepair(child) {
          if (config.mode === "monitor") {
            store.event(session, clock.now(), "repair.skipped", slot.id, { target: slot.target, reason: "monitor_only" });
            return "monitor_only";
          }
          try { selectLocalTarget(child.evidence, snapshot); }
          catch (error) {
            if (error instanceof RepairError) return null; // Let the existing workflow report why this cannot be repaired.
            throw error;
          }
          return store.decideRepair(session, clock.now(), slot, digest(conflicts ?? investigationFingerprints(child, snapshot, options.runsDir)));
        } },
      });
      completeSlot(slot, report);
      publisher.mirror();
    }

    function completeSlot(slot: Slot, report: OrchestrationReport) {
      const code = report.failure?.code;
      const failure = code && !["monitor_only", "duplicate_problem", "session_budget"].includes(code) ? code : null;
      store.complete(session, clock.now(), slot, report, failure);
    }
  }
}
