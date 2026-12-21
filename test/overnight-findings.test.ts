import assert from "node:assert/strict";
import { test } from "node:test";
import { conflictFingerprints } from "../src/overnight/findings.js";
import type { LocalSnapshot } from "../src/tools/local-snapshot.js";
import { localRace } from "../src/tools/package-telemetry.js";
import type { InvestigationReport, RaceAccess, RaceFinding } from "../src/types.js";
import { projects, testEvents } from "./helpers/local-go.js";

const pkg = projects[0];
const fn = `${pkg.importPath}.(*Accumulator).Add()`;
function report() {
  const localPackage = { modulePath: pkg.importPath, importPath: pkg.importPath, name: pkg.pkg, implementation: [pkg.file], tests: [pkg.tests] };
  return { runId: "run-1", summary: "Race reproduced", evidence: {
    issue: { kind: "go-data-race", sourceDigest: "snapshot", local: { repository: "repo", packageDir: "." } }, localPackage,
  } } as InvestigationReport;
}
function source(line: string): LocalSnapshot {
  return { id: "snapshot", repository: "repo", packageDir: ".", files: [{ name: pkg.file, contents: Buffer.from(`\n\n\n\n${line}\n`) }] };
}
function access(operation: RaceAccess["operation"], offset: string, goroutine = "goroutine 8"): RaceAccess {
  return { operation, goroutine, frames: [{ file: pkg.file, line: 5, function: fn, offset }] };
}
function conflict(...accesses: RaceAccess[]): RaceFinding { return { package: pkg.importPath, test: pkg.test, accesses }; }

void test("counts tally's read/write and write/write observations of one compound update as one finding", () => {
  const snapshot = source("func (a *Accumulator) Add(n int) { a.total += n }");
  const read = access("read", "+0xbc");
  const write = access("write", "+0xce");
  const mixed = conflict(read, write);
  const both = conflict(write, { ...write, goroutine: "goroutine 9" });
  const keys = conflictFingerprints(report(), snapshot, [mixed, both]);
  assert.deepEqual(keys, ["9dcdc263714e6bb56c7cb8949fb87106bde149460c48296ba99eeb74ed6bca3c"]);
  assert.deepEqual(conflictFingerprints(report(), snapshot, [mixed]), keys);
  assert.deepEqual(conflictFingerprints(report(), snapshot, [both]), keys);
  assert.deepEqual(conflictFingerprints(report(), snapshot, [{ ...mixed, test: null, accesses: [write, read] }, mixed]), keys);
  const other = report();
  other.evidence.issue.sourceDigest = "different-source";
  assert.notDeepEqual(conflictFingerprints(other, snapshot, [mixed]), keys);
});

void test("keeps distinct pairings, offsets and operations separate when a source line has multiple accesses", () => {
  const snapshot = source("func (a *Accumulator) Add(n int) { a.total += n; a.other += n }");
  const a = conflict(access("read", "+0xbc"), access("write", "+0xce"));
  const b = conflict(access("read", "+0x100"), access("write", "+0x120"));
  const c = conflict(access("write", "+0xce"), access("write", "+0xce"));
  const keys = [a, b, c].map((race) => conflictFingerprints(report(), snapshot, [race])[0]);
  assert.equal(new Set(keys).size, 3);
  assert.deepEqual(conflictFingerprints(report(), snapshot, [b, { ...a, accesses: a.accesses.toReversed() }, c, a]), [
    "06f91fcd2bc115c6989923f95ec4c89b968421095a56786aead2273b479be02a",
    "4c6a146c388adeef8c60021d70c87ecfa1235af4eb2397d9bb84f8e56f029e2f",
    "bb410d47511b2d6c4096a781cd919c2a9b1a1c0c849b2dfcbc1a72a2817afdd4",
  ]);
  for (const line of ["func (a *Accumulator) Add(n int) { a.total += global }", "func (a *Accumulator) Add(n int) { a.total += a.other }"]) {
    assert.equal(conflictFingerprints(report(), source(line), [a, c]).length, 2);
  }
});

void test("replaying test2json can retain relative PC offsets without changing stored evidence", () => {
  const sample = testEvents(pkg, "race", 1);
  const parsed = localRace(sample, report().evidence.localPackage!, true);
  assert.equal(parsed.outcome, "RACE_DETECTED");
  assert.deepEqual(parsed.races[0]?.accesses.map(({ frames }) => frames[0]?.offset), ["+0x22", "+0x44"]);
  const plain = localRace(sample, report().evidence.localPackage!);
  assert.equal(plain.races[0]?.accesses[0]?.frames[0]?.offset, undefined);
  assert.equal(localRace({ ...sample, stdout: "" }, report().evidence.localPackage!, true).races.length, 0);
});
