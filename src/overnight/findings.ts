import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { digest } from "../config.js";
import type { LocalSnapshot } from "../tools/local-snapshot.js";
import { localRace } from "../tools/package-telemetry.js";
import type { ProcessCapture } from "../tools/process.js";
import { SafeDirectory, UnsafeSourceError } from "../tools/safe-directory.js";
import { compareCodeUnits } from "../tools/string-order.js";
import type { InvestigationReport, RaceFinding, RaceFrame } from "../types.js";

// Only normalize an entire single-statement method on a simple receiver, with a literal or its
// by-value int parameter as the RHS. In particular, do not group two expressions on the same line.
const singleUpdate = /^\s*func\s+\(([A-Za-z_]\w*)\s+\*([A-Za-z_]\w*)\)\s+([A-Za-z_]\w*)\(([A-Za-z_]\w*)\s+int\)\s*\{\s*\1\.([A-Za-z_]\w*)\s*\+=\s*(\4|[0-9]+)\s*\}\s*$/;

export function conflictFingerprints(report: InvestigationReport, snapshot: LocalSnapshot, races: RaceFinding[]) {
  const { evidence } = report;
  const implementation = new Set(evidence.localPackage?.implementation);
  const sourceLines = new Map(snapshot.files.filter(({ name }) => implementation.has(name))
    .map(({ name, contents }) => [name, contents.toString("utf8").split(/\r?\n/)]));
  function update(frame: RaceFrame) {
    const match = singleUpdate.exec(sourceLines.get(frame.file)?.[frame.line - 1] ?? "");
    if (match && frame.function === `${evidence.localPackage?.importPath}.(*${match[2]}).${match[3]}()`) return match[5];
    return undefined;
  }
  return [...new Set(races.map(({ accesses }) => {
    const sites = accesses.map(({ frames }) => frames.find(({ file }) => implementation.has(file)) ?? frames[0]);
    const [first] = sites;
    const field = first && sites.length === 2 && sites.every((site) => site?.file === first.file && site.line === first.line && site.function === first.function)
      ? update(first) : undefined;
    const signature = field && first ? ["single-update", first.file, first.line, first.function, field] : accesses.map(({ operation, frames }, index) => {
      const site = sites[index];
      // Preserve the operation and the relative PC to distinguish separate accesses on the same line.
      // Inlined frames can lack offsets; use an enclosing frame with an offset as additional context.
      const enclosing = site && !site.offset ? frames.slice(frames.indexOf(site) + 1).find(({ offset }) => !!offset) : undefined;
      return JSON.stringify([operation, site?.file, site?.line, site?.function, site?.offset ?? null,
        enclosing ? [enclosing.file, enclosing.line, enclosing.function, enclosing.offset] : site?.offset ? null : report.runId]);
    }).sort(compareCodeUnits);
    return digest(["overnight-conflict-v2", evidence.issue.sourceDigest, signature]);
  }))].sort(compareCodeUnits);
}

export function investigationFingerprints(report: InvestigationReport, snapshot: LocalSnapshot, runsDir: string) {
  const { evidence } = report;
  let races = evidence.races;
  if (evidence.localPackage) try {
    const directory = SafeDirectory.open(join(runsDir, report.runId));
    try {
      const artifact = JSON.parse(directory.read(evidence.artifact, 8 * 1024 * 1024).toString("utf8")) as ProcessCapture & { evidence: unknown };
      if (isDeepStrictEqual(artifact.evidence, evidence)) {
        const detailed = localRace(artifact, evidence.localPackage, true);
        const withoutOffsets = detailed.races.map((race) => ({ ...race, accesses: race.accesses.map((access) => ({ ...access,
          frames: access.frames.map(({ offset: _offset, ...frame }) => frame),
        })) }));
        if (detailed.outcome === evidence.outcome && isDeepStrictEqual(withoutOffsets, evidence.races)) races = detailed.races;
      }
    } finally { directory.close(); }
  } catch (error) {
    // Missing or malformed bytes cannot justify coalescing otherwise ambiguous accesses.
    if (!(error instanceof SyntaxError) && !(error instanceof UnsafeSourceError) && (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  return conflictFingerprints(report, snapshot, races);
}
