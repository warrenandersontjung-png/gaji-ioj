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
