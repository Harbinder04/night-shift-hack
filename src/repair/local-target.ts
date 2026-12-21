import { isDeepStrictEqual } from "node:util";
import { localIssue } from "../tools/local-diagnostic.js";
import type { LocalSnapshot } from "../tools/local-snapshot.js";
import { validTestName } from "../tools/package-telemetry.js";
import type { RaceEvidence } from "../types.js";
import { RepairError, repairLimits } from "./config.js";

export function selectLocalTarget(evidence: RaceEvidence, snapshot: LocalSnapshot) {
  const pkg = evidence.localPackage;
  if (!pkg || !isDeepStrictEqual(evidence.issue, localIssue(snapshot)) || evidence.outcome !== "RACE_DETECTED" ||
    !evidence.races.length || evidence.races.length > repairLimits.maxFindings || !pkg.implementation.length ||
    evidence.races.some((race) => race.package !== pkg.importPath)) throw new RepairError("input");
  const implementation = new Set(pkg.implementation);
  const targets = new Set<string>();
  let unresolved = false;
  for (const race of evidence.races) {
    const files = race.accesses.flatMap(({ frames }) => {
      const first = frames.find(({ file }) => implementation.has(file));
      return first ? [first.file] : [];
    });
    if (!files.length) unresolved = true;
    for (const file of files) targets.add(file);
  }
  if (targets.size > 1) throw new RepairError("multiple_targets");
  const file = [...targets][0];
  if (unresolved || !file || !snapshot.files.some((entry) => entry.name === file) || file.endsWith("_test.go")) {
    throw new RepairError("ambiguous_target");
  }
  const required = evidence.requiredTests;
  if (!required?.length || !required.every(validTestName) ||
    evidence.races.some(({ test }) => !validTestName(test) || !required.includes(test))) throw new RepairError("missing_reproducer");
  return { file, packageName: pkg.name, pkg, required };
}
