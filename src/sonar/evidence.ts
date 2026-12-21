import type { RaceEvidence } from "../types.js";
import { compareCodeUnits } from "../tools/string-order.js";

export const sonarVersion = "sonar-cloud-v1";
export const cloudHosts = { eu: "https://sonarcloud.io", us: "https://sonarqube.us", au: "https://sonarqube.au" } as const;
export type SonarScope = { region: keyof typeof cloudHosts; project: string; branch: string | null; pathPrefix: string };
export type SonarGate = "OK" | "WARN" | "ERROR" | "NONE";
export type SonarReason = "invalid_config" | "missing_token" | "auth" | "rate_limit" | "not_found" | "network" | "timeout"
  | "invalid_response" | "response_limit" | "no_analysis" | "analysis_changed" | "analysis_unconfirmed" | "result_limit";
export type SonarIssue = {
  key: string; rule: string | null; status: "OPEN" | "CONFIRMED";
  severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "BLOCKER" | null;
  file: string; startLine: number | null; endLine: number | null;
};
export type SonarFinding = SonarIssue & {
  correlation: "race_line_overlap" | "race_file_only" | "package_file_only";
  raceLines: number[];
};
export type SonarEvidence = {
  scope: SonarScope | null;
  branch: string | null;
  analysisAt: string | null;
  retrievedAt: string;
  qualityGate: SonarGate | null;
  revision: { checkout: string | null; analyzed: string | null; status: "match" | "mismatch" | "unknown" };
  availability: "complete" | "partial" | "unavailable";
  reason: SonarReason | null;
  correlation: "compared" | "package_unknown" | "analysis_unconfirmed" | "issues_unavailable";
  projectIssueTotal: number | null;
  packageFindingCount: number;
  findings: SonarFinding[];
};

export const maxSonarFindings = 24;
export const maxSonarRepairFindings = 4;
export const revisionId = (value: unknown) => typeof value === "string" && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value) ? value.toLowerCase() : null;
export const relativeSonarPath = (value: string) => value.length <= 512 && value.split("/").every((part) => /^[\w][\w.-]*$/.test(part));

export function correlateSonar(issues: SonarIssue[], evidence: RaceEvidence) {
  const pkg = evidence.localPackage;
  if (!pkg) return [];
  const files = new Set([...pkg.implementation, ...pkg.tests]);
  const lines = new Map<string, Set<number>>();
  if (evidence.outcome === "RACE_DETECTED") for (const race of evidence.races) {
    if (race.package !== pkg.importPath) continue;
    for (const access of race.accesses) for (const { file, line } of access.frames) {
      if (!files.has(file)) continue;
      const observed = lines.get(file) ?? new Set<number>();
      observed.add(line);
      lines.set(file, observed);
    }
  }
  const priority = { race_line_overlap: 0, race_file_only: 1, package_file_only: 2 } as const;
  return issues.flatMap((issue): SonarFinding[] => {
    if (!files.has(issue.file)) return [];
    const observed = lines.get(issue.file);
    const raceLines = issue.startLine === null ? [] : [...(observed ?? [])]
      .filter((line) => line >= issue.startLine! && line <= (issue.endLine ?? issue.startLine!)).sort((a, b) => a - b).slice(0, 8);
    return [{ ...issue, raceLines, correlation: raceLines.length ? "race_line_overlap" : observed ? "race_file_only" : "package_file_only" }];
  }).sort((a, b) => priority[a.correlation] - priority[b.correlation] || compareCodeUnits(a.file, b.file)
    || (a.startLine ?? 0) - (b.startLine ?? 0) || compareCodeUnits(a.key, b.key));
}

export function sonarRepairContext(sonar: SonarEvidence | undefined, target: string) {
  if (!sonar || sonar.correlation !== "compared" || sonar.revision.status === "mismatch") return [];
  return sonar.findings.filter(({ file }) => file === target).slice(0, maxSonarRepairFindings);
}
