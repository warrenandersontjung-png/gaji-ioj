// Local files only. Never include source values in console messages.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { analyzeBackup } from './phase3c-dry-run.js';

class ReviewError extends Error {}
function check(ok, message) {
  if (!ok) throw new ReviewError(message);
}

function decisionFor(issues, rows) {
  if (!issues.length) return 'none';
  if (issues.every(i => i.code === 'orphan') &&
      rows.every(r => ['default_wages', 'payroll_records'].includes(r.source)) &&
      rows.some(r => r.source === 'payroll_records')) return 'confirm_inactive';
  if (issues.every(i => i.code === 'categoryMismatch' && i.source === 'payroll_records'))
    return 'confirm_transfer';
  if (issues.length === 1 && issues[0].code === 'missing_workers') return 'confirm_missing_profile';
  return 'blocked';
}

export function prepare(raw) {
  const backup = JSON.parse(raw);
  const candidates = [];
  const { summary, problems } = analyzeBackup(backup, c => candidates.push(c));
  const counts = Object.fromEntries(backup.collections.map(c =>
    [c.name.slice(backup.root.length + 1), c.documents.length]).sort(([a], [b]) => a.localeCompare(b)));
  const report = [
    'PRIVATE — check each identity against independent employment records.',
    'Review all entries in mapping.json. Set approvalStatus to "approved" individually.',
    'For each verified hold replace its resolution "pending" with the decision below.',
    'If evidence disagrees, leave pending. Never change IDs, history or references.',
    'Confirm inactive status and check outstanding loans separately before approval.',
    'Confirm transfers against the original paid categories. Missing profiles require proof of active employment.',
    'No profile creation, merge, deletion or balance changes are performed.'
  ];
  const remaining = new Set(problems);
  const entries = candidates.sort((a,b) => a.handle.localeCompare(b.handle)).map(c => {
    const handles = new Set([c.handle, ...c.rows.map(r => r.handle)]);
    const issues = problems.filter(i => handles.has(i.handle));
    issues.forEach(i => remaining.delete(i));
    check(c.rows.every(r => [r.category, r.month, r.status].every(value =>
      value == null || typeof value === 'string')), 'Invalid identity evidence.');
    const required = decisionFor(issues, c.rows);
    const currentCategory = c.rows.find(r => r.source === 'worker_roster')?.category ?? null;
    const sourceRefs = c.rows.map(({source, id, slot, category, month, status}) => ({
      source, id, slot, category: category ?? null, month: month ?? null, inputStatus: status ?? null
    })).sort((a,b) => (a.month ?? '').localeCompare(b.month ?? ''));
    const historicalCategoryExceptions = sourceRefs.filter(r =>
      r.source === 'payroll_records' && currentCategory && r.category !== currentCategory)
      .map(({id, month, category}) => ({id, month, category}));
    const aliases = [...new Set(c.rows.map(r => r.name))].sort();
    if (c.held) {
      report.push('', c.handle.slice(0,8) + ' ' + JSON.stringify(aliases),
        'Roster category: ' + JSON.stringify(currentCategory) +
        ' | workers profile: ' + (sourceRefs.some(r => r.source === 'workers') ? 'present' : 'missing'),
        'Issues: ' + [...new Set(issues.map(i => i.source + '.' + i.code))].join(', '),
        'Required resolution: ' + required, ...sourceRefs.map(r => JSON.stringify(r)));
    }
    return {
      handle: c.handle, employeeId: c.proposed, displayName: aliases[0], normalizedName: c.key,
      aliases, status: currentCategory ? 'active' : 'inactive', currentCategory,
      historicalCategoryExceptions, sourceRefs, requiredResolution: required,
      resolution: c.held ? 'pending' : 'none', approvalStatus: 'pending'
    };
  });
  const manifest = {
    schemaVersion: 1, root: backup.root, backupSha256: createHash('sha256').update(raw).digest('hex'),
    counts, documentCount: summary.documentCount, identityCount: entries.length,
    heldCount: summary.heldIdentities, missingCollections: summary.absentCollections,
    unassignedIssues: [...remaining], entries
  };
  report.push('', 'Unassigned issues: ' + remaining.size, 'Missing collections: ' + summary.absentCollections.join(', '));
  return { manifest, report: report.join('\n') + '\n' };
}

// Reconstruct every approved field from the original bytes. Only the two
// explicit decisions may differ. A hold outside these cases needs separate review.
export function validate(raw, edited) {
  const { manifest } = prepare(raw);
  check(!manifest.missingCollections.length && !manifest.unassignedIssues.length &&
    manifest.identityCount > 0, 'Incomplete backup or unassigned anomalies.');
  check(Array.isArray(edited?.entries) && edited.entries.length === manifest.identityCount,
    'Identity count mismatch.');
  check(new Set(edited.entries.map(e => e.employeeId)).size === manifest.identityCount, 'Duplicate employee ID.');
  for (const [index, expected] of manifest.entries.entries()) {
    const entry = edited.entries[index];
    const tag = expected.handle.slice(0,8);
    check(expected.requiredResolution !== 'blocked' && entry.resolution === expected.requiredResolution,
      tag + ' unresolved hold or invalid resolution.');
    check(entry.approvalStatus === 'approved', tag + ' missing approval.');
    expected.resolution = expected.requiredResolution;
    expected.approvalStatus = 'approved';
  }
  check(isDeepStrictEqual(edited, manifest), 'Backup, counts, schema, identity or evidence mismatch.');
  return manifest;
}

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
function privateDir(out, create) {
  const dir = resolve(out);
  const parent = realpathSync(create ? dirname(dir) : dir);
  for (let p = parent; ; p = dirname(p)) {
    check(p !== repo && !existsSync(join(p, '.git')), 'Output must be outside Git.');
    if (p === dirname(p)) break;
  }
  if (create) mkdirSync(dir, { mode: 0o700 });
  const stat = lstatSync(dir);
  check(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700,
    'Use a private 0700 directory without symlinks.');
  return dir;
}

function main() {
  const { values, positionals } = parseArgs({allowPositionals: true,
    options: {backup: {type:'string'}, out: {type:'string'}}});
  const [action] = positionals;
  check(positionals.length === 1 && ['prepare','finalize'].includes(action) && values.backup && values.out,
    'Usage: prepare|finalize --backup FILE --out DIRECTORY');
  const raw = readFileSync(values.backup, 'utf8');
  const write = (name, data) => writeFileSync(join(dir, name), data, {mode: 0o600, flag: 'wx'});
  const json = value => JSON.stringify(value, null, 2) + '\n';
  let dir;
  if (action === 'prepare') {
    const { manifest, report } = prepare(raw);
    dir = privateDir(values.out, true);
    write('review.txt', report);
    write('mapping.json', json(manifest));
    console.log(manifest.documentCount, 'documents,', manifest.identityCount, 'pending identities,',
      manifest.heldCount, 'holds', manifest.entries.filter(e => e.resolution === 'pending').map(e => e.handle.slice(0,8)).join(' '));
  } else {
    dir = privateDir(values.out, false);
    const input = join(dir, 'mapping.json');
    const stat = lstatSync(input);
    check(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600,
      'Expected private 0600 mapping.json.');
    const approved = validate(raw, JSON.parse(readFileSync(input, 'utf8')));
    write('approved.json', json(approved));
    console.log('Validated', approved.identityCount, 'identities. Wrote approved.json offline.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    console.error(error instanceof ReviewError ? error.message :
      'Check local JSON and paths. Prepare needs a new directory under an existing parent. No overwrites.');
    process.exitCode = 1;
  }
}
