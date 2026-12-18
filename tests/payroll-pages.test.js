import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyPayroll, readHistory, matchesPayroll, payrollSummary, tablePager } from '../payroll-pages.js';

const docs = Array.from({ length: 56 }, (_, i) => ({
  id: 'id' + i,
  data: () => ({
    workerName: 'Employee ' + i, recordMonth: '2026-11', workerType: i % 2 ? 'A' : 'B',
    defaultGajiPokok: 1000, kasbonLama: 500, potonganKasbon: 100,
    isLombok: i === 55, appliedRules: []
  })
}));
function fake() {
  const calls = [];
  const sdk = {
    collection: (_, path) => path, query: (...parts) => parts,
    where: (...args) => args, orderBy: key => key, documentId: () => 'id',
    limit: n => n, startAfter: cursor => ({ after: cursor.id }),
    onSnapshot(query, options, next, error) {
      const call = { query, error, emit(rows, metadata = {}) {
        next({ docs: rows, size: rows.length, metadata });
      }};
      calls.push(call);
      return () => { call.closed = true; };
    }
  };
  const results = [];
  const feed = monthlyPayroll(null, sdk, result => results.push(result));
  return { sdk, feed, calls, results };
}

test('month queries scope every cursor, skip partial/cache totals and detach obsolete pages', () => {
  const { feed, calls, results } = fake();
  feed.select('2026-11');
  feed.select('2026-11');
  assert.equal(calls.length, 1);
  calls[0].emit([], { fromCache: true });
  calls[0].emit([], { hasPendingWrites: true });
  assert.deepEqual(results, [{ loading: true }]);
  calls[0].emit(docs.slice(0, 25));
  calls[1].emit(docs.slice(25, 50));
  assert.ok(results.every(r => r.loading));
  calls[2].emit(docs.slice(50));
  assert.deepEqual(calls[2].query, ['payroll_records', ['recordMonth', '==', '2026-11'], 'id', { after: 'id49' }, 25]);
  assert.equal(results.at(-1).rows.length, 56);
  calls[0].emit(docs.slice(0, 25));
  assert.equal(calls.length, 3);
  calls[0].emit(docs.slice(1, 26));
  assert.ok(calls[1].closed && calls[2].closed);
  assert.deepEqual(calls[3].query.at(-2), { after: 'id25' });
  calls[2].emit([]);
  assert.ok(results.at(-1).loading);
  calls[3].emit(docs.slice(26, 30));
  assert.equal(results.at(-1).rows.length, 29);
  feed.stop();
  assert.ok(calls.every(c => c.closed));
});

test('rapid month changes ignore late rows and errors, including switching back', () => {
  const { feed, calls, results } = fake();
  for (const m of ['2026-11', '2026-12', '2026-11']) feed.select(m);
  calls[2].emit([]);
  calls[0].emit(docs);
  calls[1].error(new Error('obsolete'));
  assert.deepEqual(results.at(-1), { rows: [] });
  calls[2].error(new Error('offline'));
  assert.equal(results.at(-1).error.message, 'offline');
  feed.select('2026-11');
  assert.equal(calls.length, 4);
  feed.stop();
  assert.throws(() => feed.select(''), /valid payroll month/);
});

test('search, month, category and sort reset paging; totals and export selection span all pages', () => {
  const rows = docs.map(d => d.data());
  const pager = tablePager();
  const filters = ['2026-11', 'ALL', '', null];
  for (const [index, key] of ['2026-12', 'A', 'employee', 'totalWage'].entries()) {
    assert.equal(pager.view(rows, filters).index, 0);
    pager.move(1);
    assert.equal(pager.view(rows, filters).index, 1);
    filters[index] = key;
    assert.equal(pager.view(rows, filters).index, 0);
  }
  const matches = matchesPayroll(rows, { category: 'A', search: ' EMPLOYEE ' }, {});
  assert.equal(matches.length, 28);
  const first = pager.view(matches, ['A']);
  pager.move(1);
  const second = pager.view(matches, ['A']);
  assert.equal(second.rows.length, 3);
  assert.deepEqual([...first.rows, ...second.rows], matches);
  assert.equal(matchesPayroll(rows, { category: 'LOMBOK', search: '' }, {})[0].workerName, 'Employee 55');
  assert.equal(matchesPayroll(rows, { category: 'ALL', search: 'employee 52' }, {}).length, 1);
  assert.equal(payrollSummary(rows, {}, {}).netPayroll, 56 * 900);
  assert.equal(payrollSummary(matches, {}, {}).netPayroll, 28 * 900);
  assert.equal(pager.view([], ['A']).index, 0);
});

test('historical request reads all cursor pages only on demand and stops after cancellation', async () => {
  const { sdk } = fake();
  const calls = [];
  sdk.getDocsFromServer = async q => {
    const offset = calls.length * 25;
    calls.push(q);
    const rows = docs.slice(offset, offset + 25);
    return { docs: rows, size: rows.length };
  };
  const controller = new AbortController();
  const rows = await readHistory(null, sdk, controller.signal, 25);
  assert.equal(rows.length, 56);
  assert.deepEqual(calls[1], ['payroll_records', 'id', { after: 'id24' }, 25]);
  assert.equal(new Set(rows.map(row => row.id)).size, 56);
  calls.length = 0;
  const pending = readHistory(null, sdk, controller.signal, 25);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls.length, 1);
});
