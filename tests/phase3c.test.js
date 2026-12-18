import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { analyzeBackup } from '../scripts/phase3c-dry-run.js';
import { fixture, backup } from './phase3c-fixture.js';

const analyze = data => analyzeBackup(backup(data));

test('dry run is deterministic, order-independent and redacted', () => {
  const input = backup(fixture());
  const copy = structuredClone(input);
  const plan = analyzeBackup(input);
  assert.deepEqual(input, copy);
  assert.deepEqual(analyzeBackup(input), plan);
  copy.collections.reverse().forEach(c => c.documents.reverse());
  assert.deepEqual(analyzeBackup(copy), plan);
  assert.match(plan.mapping[0].employeeId, /^emp_[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(plan), /Sample Person|1234567|Sales/);
  assert.equal(plan.summary.proposedIdentities, 1);
  assert.equal(plan.snapshots.filter(s => s.disposition === 'linkOnly').length, 1);
  assert.equal(plan.snapshots.filter(s => s.disposition === 'verifyHistory').length, 1);
});

test('case, spacing, duplicate roster membership and duplicate workers fail closed', () => {
  for (const name of ['sample person', ' Sample   Person ', 'Sample Person']) {
    const data = fixture();
    data.worker_roster.Other = { workers: [name] };
    const result = analyze(data);
    assert.equal(result.summary.collisionGroups, 1);
    assert.equal(result.mapping[0].employeeId, null);
  }
  const data = fixture();
  data.workers.another = { name: 'Sample Person' };
  assert.equal(analyze(data).summary.collisionGroups, 1);
});

test('detects orphan references, missing directory counterpart and stale finalized input', () => {
  const data = fixture();
  data.worker_roster.Sales.workerRules = { Unknown: {} };
  data.worker_roster.Sales.workers.push('Roster Only');
  data.workers.other = { name: 'Missing' };
  data.default_wages.Missing = {};
  data.payroll_inputs.submitted.workerName = 'Missing';
  data.payroll_records.legacy.workerName = 'Missing';
  const { anomalies } = analyze(data).summary;
  for (const source of ['workers', 'default_wages', 'payroll_inputs', 'payroll_records']) {
    assert.equal(anomalies[source + '.orphan'], 1);
  }
  assert.equal(anomalies['worker_roster.orphanOverride'], 1);
  assert.equal(anomalies['worker_roster.missing_workers'], 1);
  assert.equal(anomalies['worker_roster.missing_default_wages'], 1);
  assert.equal(anomalies['payroll_inputs.brokenFinalization'], 1);
});

test('snapshot detection respects zero, false and empty rules and rejects incomplete flags', () => {
  const data = fixture();
  delete data.payroll_records.legacy.timestamp;
  data.payroll_records.current.insentif = 0;
  const { missing } = analyze(data).summary;
  for (const key of ['appliedRules', 'ruleFlags', 'timestamp', 'insentif']) assert.equal(missing[key], 1);
  assert.equal(missing.employeeId, 2);
  data.payroll_records.current.ruleFlags = { isLombok: false };
  assert.equal(analyze(data).summary.missing.ruleFlags, 2);
});

test('existing IDs survive a coordinated rename; conflicting or reused IDs and duplicate months are held', () => {
  const data = fixture();
  const id = analyze(data).mapping[0].employeeId;
  data.workers.opaque.employeeId = id;
  data.workers.opaque.name = 'Renamed';
  data.worker_roster.Sales.workers = ['Renamed'];
  data.default_wages = { Renamed: {} };
  for (const row of [...Object.values(data.payroll_records), data.payroll_inputs.submitted]) row.workerName = 'Renamed';
  assert.equal(analyze(data).mapping[0].employeeId, id);
  data.payroll_records.current.employeeId = 'different';
  assert.equal(analyze(data).summary.anomalies['identity.idConflict'], 1);
  data.payroll_records.current.employeeId = id;
  data.workers.other = { name: 'Other', employeeId: id };
  assert.equal(analyze(data).summary.anomalies['identity.idConflict'], 2);
  data.payroll_records.copy = data.payroll_records.current;
  assert.equal(analyze(data).summary.anomalies['payroll_records.duplicatePeriod'], 1);
});

test('invalid paths, duplicate documents and requests for writes are rejected', () => {
  const input = backup(fixture());
  input.collections[0].documents.push(input.collections[0].documents[0]);
  assert.throws(() => analyzeBackup(input), /Invalid/);
  assert.throws(() => analyzeBackup({ collections: [] }), /Invalid/);
  const run = spawnSync(process.execPath, ['scripts/phase3c-dry-run.js', '--apply'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
});
