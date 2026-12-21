// Export completed monitor-only evidence; never copy the database, environment files, or checkout source.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const artifactName = /^go-race-[a-f0-9-]{36}\.json$/;
const [id, ...extra] = process.argv.slice(2);
const archive = `runs/${id}-submission.tar.gz`;
const files = new Map();
let totalBytes = 0;

function select(path) {
  if (files.has(path)) return files.get(path);
  if (!lstatSync(dirname(path)).isDirectory()) throw new Error('Unsafe evidence directory.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 8 * 1024 * 1024) throw new Error('Evidence must be a bounded regular file.');
    const contents = readFileSync(fd);
    if (contents.length !== info.size) throw new Error('Evidence changed during selection.');
    totalBytes += contents.length;
    if (totalBytes > 128 * 1024 * 1024) throw new Error('Selected evidence exceeds the 128 MiB export limit.');
    files.set(path, contents);
    return contents;
  } finally { closeSync(fd); }
}

function main() {
  if (extra.length || !uuid.test(id ?? '')) throw new Error('Usage: node scripts/archive-overnight.mjs <completed-session-id>');
  process.chdir(fileURLToPath(new URL('../', import.meta.url)));
  if (!lstatSync('runs').isDirectory()) throw new Error('Unsafe runs directory.');
  const session = JSON.parse(select(`runs/${id}/report.json`));
  if (session.sessionId !== id || session.status !== 'ended' || session.mode !== 'monitor' || session.modelUsage?.reserved !== 0 ||
      session.sonar?.length !== 0 || !Array.isArray(session.investigations)) {
    throw new Error('Export requires a completed monitor-only session with zero requests and no SonarQube observations.');
  }
  select(`runs/${id}/morning-report.md`);
  select(`runs/${id}/events.jsonl`);
  for (const check of session.investigations) {
    let raw;
    if (check.report !== null) {
      const parentId = /^runs\/([a-f0-9-]+)\/report\.json$/.exec(check.report)?.[1];
      if (!uuid.test(parentId ?? '')) throw new Error('Unexpected orchestration report path.');
      const parent = JSON.parse(select(check.report));
      if (parent.orchestrationId !== parentId || (parent.investigationId ?? null) !== check.investigationId) throw new Error('Mismatched orchestration evidence.');
      select(`runs/${parentId}/events.jsonl`);
      select(`runs/${parentId}/morning-report.md`);
      raw = parent.investigation?.artifact;
    }
    if (check.investigationId !== null) {
      const child = check.investigationId;
      if (!uuid.test(child)) throw new Error('Unexpected investigation identifier.');
      const dir = `runs/${child}`;
      select(`${dir}/events.jsonl`);
      if (raw && (!raw.startsWith(`${dir}/`) || !artifactName.test(raw.slice(dir.length + 1)))) throw new Error('Unexpected race artifact path.');
      const rawFiles = readdirSync(dir).filter((name) => artifactName.test(name));
      if (raw && !rawFiles.includes(raw.slice(dir.length + 1))) throw new Error('Referenced raw diagnostic is missing.');
      for (const name of rawFiles) select(`${dir}/${name}`);
    }
  }
  // Recover linked attempts even when a failure prevented a child from appearing in the report.
  const db = new DatabaseSync('.omega/night-shift/checkpoints.sqlite', { readOnly: true });
  let linked;
  try {
    linked = db.prepare(`SELECT s.orchestration_id AS parent, COALESCE(s.investigation_id, o.investigation_id) AS child
      FROM overnight_slots s LEFT JOIN orchestrations o ON o.orchestration_id = s.orchestration_id WHERE s.session_id = ?`).all(id);
  } finally { db.close(); }
  for (const { parent, child } of linked) for (const [kind, run] of [['orchestration', parent], ['investigation', child]]) {
    if (run === null) continue;
    if (!uuid.test(run)) throw new Error('Unexpected run identifier in SQLite links.');
    const dir = `runs/${run}`;
    // A hard interruption can leave an ID but no artifacts. Do not synthesize any files.
    let names;
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe linked evidence directory.');
      names = readdirSync(dir);
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const name of names) if (name === 'events.jsonl' || (kind === 'investigation' ? artifactName.test(name)
      : /^(?:report\.json|morning-report\.md|incomplete-\d+\.(?:json|md))$/.test(name))) select(`${dir}/${name}`);
  }
  let dotenv = {};
  try { dotenv = parseEnv(readFileSync('.env', 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('Could not check locally configured credentials.'); }
  const names = ['OPENROUTER_API_KEY', 'NIGHT_SHIFT_SONAR_TOKEN', 'SONAR_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'];
  const secrets = names.flatMap((name) => [process.env[name]?.trim(), dotenv[name]?.trim()]).filter(Boolean);
  for (const contents of files.values()) {
    if (secrets.some((secret) => contents.includes(secret)) || /\b(?:sk-or-v1-[a-f\d]{64}|(?:ghp|gho|ghu|ghs|ghr|sqa|squ|sqp)_[a-z\d_]{20,})\b/i.test(contents.toString('utf8'))) {
      throw new Error('Possible credential in evidence; no archive exported. Review it privately.');
    }
  }
  const temp = mkdtempSync(join(tmpdir(), 'night-shift-evidence-'));
  try {
    const manifest = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => {
      mkdirSync(join(temp, dirname(path)), { recursive: true, mode: 0o700 });
      writeFileSync(join(temp, path), bytes, { mode: 0o600, flag: 'wx' });
      return `${createHash('sha256').update(bytes).digest('hex')}  ${path}\n`;
    }).join('');
    writeFileSync(join(temp, 'SHA256SUMS'), manifest, { mode: 0o600, flag: 'wx' });
    const output = openSync(archive, 'wx', 0o600);
    try {
      const result = spawnSync('/usr/bin/tar', ['-czf', '-', '-C', temp, 'SHA256SUMS', 'runs'], { stdio: ['ignore', output, 'ignore'], env: { PATH: '/usr/bin:/bin' } });
      if (result.status !== 0) throw new Error('Could not create evidence archive.');
    } catch (error) { rmSync(archive, { force: true }); throw error; }
    finally { closeSync(output); }
    console.log(`${archive} (${files.size} original files plus SHA256SUMS). Review before sharing.`);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

try { main(); }
catch (error) {
  console.error(error.code === 'EEXIST' ? 'Evidence archive already exists; it was not changed.' : error.code ? 'Could not read or export the selected evidence.' : error.message);
  process.exitCode = 1;
}
