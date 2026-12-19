import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { backup, fixture } from './phase3c-fixture.js';
import { prepare, validate } from '../scripts/phase3c-reconcile.js';

const encode = data => JSON.stringify(backup(data));
function approved(raw) {
  const { manifest } = prepare(raw);
  for (const entry of manifest.entries) {
    entry.approvalStatus = 'approved';
    entry.resolution = entry.requiredResolution;
  }
  return manifest;
}

test('pending approvals and unresolved missing profiles cannot pass', () => {
  const data = fixture();
  delete data.workers.opaque;
  const raw = encode(data);
  const { manifest, report } = prepare(raw);
  assert.match(report, /workers profile: missing/);
  const [entry] = manifest.entries;
  assert.equal(entry.status, 'active');
  assert.throws(() => validate(raw, manifest), /unresolved/);
  entry.resolution = 'confirm_missing_profile';
  assert.throws(() => validate(raw, manifest), /missing approval/);
  entry.approvalStatus = 'approved';
  assert.deepEqual(validate(raw, manifest), manifest);
});

test('transfer evidence remains bound to original record and period', () => {
  const data = fixture();
  data.payroll_records.legacy.workerType = 'Warehouse';
  const raw = encode(data);
  const manifest = approved(raw);
  const [entry] = validate(raw, manifest).entries;
  assert.equal(entry.currentCategory, 'Sales');
  assert.equal(entry.resolution, 'confirm_transfer');
  assert.deepEqual(entry.historicalCategoryExceptions, [{id:'legacy', month:'2026-10', category:'Warehouse'}]);
  manifest.entries[0].historicalCategoryExceptions.length = 0;
  assert.throws(() => validate(raw, manifest), /mismatch/);
});

test('former employee retains wages and history, duplicate IDs and parity failures rejected', () => {
  const data = fixture();
  data.default_wages.Former = {kasbonLama: 7777777};
  data.payroll_records.old = {workerName:'Former', workerType:'Sales', recordMonth:'2025-01'};
  const raw = encode(data);
  const manifest = approved(raw);
  const former = validate(raw, manifest).entries.find(e => e.status === 'inactive');
  assert.equal(former.resolution, 'confirm_inactive');
  assert.equal(former.currentCategory, null);
  assert.equal(former.sourceRefs.length, 2);
  assert.doesNotMatch(JSON.stringify(prepare(raw)), /7777777|kasbonLama|1234567/);
  for (const change of [
    m => m.entries.pop(), m => m.counts.workers++, m => m.entries[0].sourceRefs.pop(),
    m => m.entries[0].employeeId = m.entries[1].employeeId,
    m => m.entries[0].aliases.push('Other'), m => m.schemaVersion++
  ]) {
    const edited = structuredClone(manifest);
    change(edited);
    assert.throws(() => validate(raw, edited), /mismatch|Duplicate/);
  }
  data.default_wages.Former.kasbonLama++;
  assert.throws(() => validate(encode(data), manifest), /mismatch/);
});

test('collisions and unassigned documents cannot be approved by editing decisions', () => {
  const data = fixture();
  data.worker_roster.Sales.workers.push(' sample PERSON ');
  let raw = encode(data);
  assert.throws(() => validate(raw, approved(raw)), /unresolved/);
  data.worker_roster.Sales.workers.pop();
  delete data.payroll_records.current.workerName;
  raw = encode(data);
  assert.throws(() => validate(raw, approved(raw)), /anomalies/);
});

test('CLI output is private, deterministic, exclusive, and refuses repository paths', t => {
  const temp = mkdtempSync(join(tmpdir(), 'identity-test-'));
  t.after(() => rmSync(temp, {recursive:true, force:true}));
  const raw = encode(fixture());
  const file = join(temp,'fixture.json');
  writeFileSync(file, raw);
  const run = (action, out, status) => {
    const result = spawnSync(process.execPath, ['scripts/phase3c-reconcile.js', action,
      '--backup', file, '--out', out], {encoding:'utf8'});
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /Sample Person|1234567/);
  };
  const dir = join(temp,'review');
  const copy = join(temp,'copy');
  symlinkSync(process.cwd(), join(temp,'repo'));
  run('prepare', join(temp,'repo','tests','blocked-review'), 1);
  run('prepare', dir, 0);
  run('prepare', dir, 1);
  run('prepare', copy, 0);
  for (const name of ['mapping.json','review.txt']) {
    assert.equal(statSync(join(dir,name)).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(join(dir,name)), readFileSync(join(copy,name)));
  }
  run('finalize', dir, 1);
  const mapping = join(dir,'mapping.json');
  writeFileSync(mapping, JSON.stringify(approved(raw)));
  chmodSync(mapping, 0o644);
  run('finalize', dir, 1);
  chmodSync(mapping, 0o600);
  run('finalize', dir, 0);
  run('finalize', dir, 1);
  assert.equal(statSync(join(dir,'approved.json')).mode & 0o777, 0o600);
  assert.equal(readFileSync(file,'utf8'), raw);
});
