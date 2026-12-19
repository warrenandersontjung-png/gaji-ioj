import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDocs, runTransaction } from 'firebase/firestore';
import { calculateTotalWage, getRecordWorkerConfig } from '../payroll-utils.js';
import { analyzeBackup } from '../scripts/phase3c-dry-run.js';
import { fixture, backup, flags, rule, wages } from './phase3c-fixture.js';

// No file input, project override, live credentials or production writer.
// Simulate a future privileged importer only in this isolated demo namespace.
test('synthetic ID and evidence backfill is repeatable and reversible to exact payroll preimages', async () => {
  const env = await initializeTestEnvironment({
    projectId: 'demo-phase3c', firestore: { host: '127.0.0.1', port: 8080 }
  });
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      const seed = fixture();
      const read = async () => {
        const result = {};
        for (const key of Object.keys(seed)) {
          const rows = await getDocs(collection(db, key));
          result[key] = Object.fromEntries(rows.docs.map(row => [row.id, row.data()]));
        }
        return result;
      };
      const replace = (next, expected) => runTransaction(db, async tx => {
        const writes = [];
        for (const [key, rows] of Object.entries(next)) {
          for (const [id, row] of Object.entries(rows)) {
            const ref = doc(db, key, id);
            const current = (await tx.get(ref)).data();
            assert.deepEqual(current, expected?.[key]?.[id]);
            writes.push([ref, row]);
          }
        }
        for (const [ref, row] of writes) tx.set(ref, row);
      });
      const totals = data => Object.values(data.payroll_records).map(row =>
        calculateTotalWage(row, data.default_wages[row.workerName], getRecordWorkerConfig(row, data.worker_roster)));
      await replace(seed);
      const before = await read();
      const plan = analyzeBackup(backup(before));
      assert.deepEqual(await read(), before);
      assert.equal(plan.summary.heldIdentities, 0);
      assert.deepEqual(totals(before), [1534257, 1535257]);
      const employeeId = plan.mapping[0].employeeId;
      assert.ok(employeeId);
      const after = await read();
      after.worker_roster.Sales.employeeIdsByName = { 'Sample Person': employeeId };
      for (const key of ['workers', 'default_wages', 'payroll_inputs', 'payroll_records']) {
        for (const row of Object.values(after[key])) row.employeeId = employeeId;
      }
      // Independent fixture evidence, never inferred from the live roster.
      Object.assign(after.payroll_records.legacy, wages, { appliedRules: [rule], ruleFlags: flags });
      await replace(after, before);
      const migrated = await read();
      const rerun = analyzeBackup(backup(migrated));
      assert.equal(rerun.mapping[0].employeeId, employeeId);
      assert.ok(rerun.snapshots.every(s => s.disposition === 'unchanged'));
      assert.deepEqual(totals(migrated), totals(before));
      assert.deepEqual(totals({ ...migrated, default_wages: {}, worker_roster: {} }), totals(before));
      await assert.rejects(replace(after, before), { name: 'AssertionError' });
      await replace(before, migrated);
      const restored = await read();
      assert.deepEqual(restored, before);
      assert.deepEqual(totals(restored), totals(before));
      assert.deepEqual(analyzeBackup(backup(restored)), plan);
    });
  } finally {
    await env.clearFirestore();
    await env.cleanup();
  }
});

import { getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { prepare } from '../scripts/phase3c-reconcile.js';
import { rehearse } from '../scripts/phase3c-apply-emulator.js';

test('approved additive rehearsal preserves history and loans, rolls back, rejects stale versions', async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  try {
    for (const bad of ['', 'localhost.example:8080', '127.0.0.1:8080@remote']) {
      process.env.FIRESTORE_EMULATOR_HOST = bad;
      await assert.rejects(rehearse('apply'), /Local FIRESTORE/);
    }
  } finally { process.env.FIRESTORE_EMULATOR_HOST = host; }
  assert.match(host, /^(127\.0\.0\.1|localhost):8080$/);
  const env = await initializeTestEnvironment({projectId:'demo-phase3c-rehearsal',firestore:{host:'127.0.0.1',port:8080}});
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async ctx => {
      const db = ctx.firestore();
      const seed = fixture();
      seed.payroll_records.legacy.workerType = 'Previous';
      seed.worker_roster.Sales.workers.push('Missing');
      seed.default_wages.Missing = {...wages};
      seed.default_wages.Former = {...wages};
      seed.payroll_records.old = {...seed.payroll_records.legacy, workerName:'Former'};
      const raw = JSON.stringify(backup(seed));
      const {manifest} = prepare(raw);
      assert.deepEqual(manifest.entries.map(e => e.requiredResolution).sort(),
        ['confirm_inactive','confirm_missing_profile','confirm_transfer']);
      for (const e of manifest.entries) {
        e.approvalStatus = 'approved';
        e.resolution = e.requiredResolution;
      }
      for (const [key,rows] of Object.entries(seed)) {
        for (const [id,row] of Object.entries(rows)) await setDoc(doc(db,key,id),row);
      }
      const run = action => rehearse(action,raw,manifest,manifest.backupSha256);
      await assert.rejects(rehearse('apply',raw,manifest,'bad'), /checksum/);
      assert.deepEqual(await run('apply'), {changed:true,applied:true,parity:true,records:3,wages:3});
      const ref = doc(db,'payroll_records/legacy');
      const frozen = (await getDoc(ref)).data();
      assert.equal(frozen.snapshotStatus,'legacy_snapshot_incomplete');
      assert.equal(frozen.workerType,'Previous');
      assert.equal(calculateTotalWage(frozen,{defaultGajiPokok:999}, {rules:[]}),
        calculateTotalWage(seed.payroll_records.legacy,wages));
      assert.equal((await run('verify')).parity,true);
      assert.equal((await run('apply')).changed,false);
      assert.equal((await run('rollback')).applied,false);
      assert.equal((await run('verify')).applied,false);
      assert.equal((await getDoc(ref)).data().employeeId,undefined);
      await run('apply');
      await updateDoc(ref,{workerType:'Changed'});
      await assert.rejects(run('rollback'), /Conflict/);
      await updateDoc(ref,{workerType:'Previous'});
      await assert.rejects(run('rollback'), /Conflict/);
      assert.ok((await getDoc(ref)).data().employeeId);
    });
  } finally { await env.clearFirestore(); await env.cleanup(); }
});
