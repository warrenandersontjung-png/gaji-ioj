import { parseYm } from '../payroll-month.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BONUS_KERAJINAN, formatMoney, parseMoney, rupiah, remainingLoan, payslipPayload,
  payrollLocked, calculateRuleBreakdown, getEffectiveWorkerConfig, resolveLoan } from '../payroll-utils.js';
import { hasFrozenConfig, hasFrozenWage, requireWages, wageKeys, editValues, mergeDraft, payrollStore, trustedPayroll, validateName, validateRules } from '../payroll-transactions.js';

test('protected history hides destructive actions even for partial metadata', () => {
  assert.equal(payrollLocked({}), false);
  for (const row of [{ employeeId: 'synthetic' }, { snapshotStatus: 'complete' }, { snapshotStatus: null },
    { employeeId: null }, { employeeId: 'synthetic', snapshotStatus: 'complete' }]) {
    assert.ok(payrollLocked(row));
  }
});

test('characterize mixed earnings, rounding, snapshot fallback and loan caps', () => {
  const appliedRules = [
    { id: 'piece', type: 'per_unit', rate: 2 },
    { id: 'share', type: 'percentage', rate: 50 },
    { id: 'fixed', type: 'fixed', rate: 1 },
    { id: 'special', type: 'insentif_override' }
  ];
  for (const [balance, requested, expected] of [[0, 1, 0], [2, 5, 2], [5, 2, 2], [3, 3, 3]]) {
    const row = {
      ...wage, insentif: 0, uangMakan: 0, appliedRules, ruleFlags:{}, metrics:{piece:3,share:3,special:4},
      kasbonLama:balance, potonganKasbon:requested, kasbonKantor:1
    };
    const result = calculateRuleBreakdown(row);
    assert.deepEqual(result.ruleItems.map(item => item.amount), [6, 2, 1]);
    assert.equal(result.totalEarnings, wage.defaultGajiPokok + 13);
    assert.equal(result.netPay, wage.defaultGajiPokok + 12 - expected);
    assert.equal(result.loan.sisaKasbon, balance - expected);
    const frozen = { ...row, snapshotStatus:'legacy_snapshot_incomplete',
      legacyDisplay:{ amounts:{defaultGajiPokok:row.defaultGajiPokok}, config:result.config } };
    delete frozen.defaultGajiPokok;
    assert.deepEqual(calculateRuleBreakdown(frozen, {defaultGajiPokok:0}), result);
  }
});

const fixed = { id: 'allowance', type: 'fixed', rate: 100 };
const roster = { category: 'A', workers: ['Alice'], rules: [fixed] };
const wage = { kasbonLama: 500, potonganKasbon: 100, defaultGajiPokok: 1000 };
Object.assign(wage, { insentif: 0, uangMakan: 0 });

test('owner payroll requires explicit settings, including intentional zeros', () => {
  const complete = Object.fromEntries(wageKeys.map(key => [key, 0]));
  assert.equal(requireWages(complete), complete);
  assert.throws(() => requireWages(), /Payroll blocked/);
  for (const key of wageKeys) {
    for (const value of [undefined, null, '', '0', -1, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => requireWages({ ...complete, [key]: value }), /Payroll blocked/);
    }
  }
});

test('fixed allowance uses the configured snapshot and incentive exclusion wins', () => {
  const result = calculateRuleBreakdown({
    metrics: { allowance: 999, incentive: 600 }, insentif: 500,
    appliedRules: [fixed, { id: 'incentive', type: 'insentif_override' }],
    ruleFlags: { excludeInsentif: true }
  });
  assert.equal(result.insentif, 0);
  assert.equal(result.netPay, 100);
});

test('non-Lombok Kerajinan exclusion and Lombok eligibility are independent', () => {
  for (const flags of [{ isLombok: true }, { excludeKerajinan: true }]) {
    const cfg = getEffectiveWorkerConfig({ workerRules: { Alice: flags } }, 'Alice');
    assert.equal(calculateRuleBreakdown({ hasKerajinanBonus: true }, {}, cfg).bonusKerajinan, 0);
  }
});

test('merged rule count respects inheritance and deliberate overrides', () => {
  const rules = Array.from({ length: 30 }, (_, i) => ({ ...fixed, id: String(i) }));
  const Alice = { rules: [fixed] };
  const data = { ...roster, rules, workerRules: { Alice } };
  assert.throws(() => validateRules(data), /30/);
  Alice.inheritCategoryRules = false;
  validateRules(data);
  Alice.inheritCategoryRules = true;
  Alice.rules = [rules[0]];
  validateRules(data);
});

test('payroll rejects unknown metrics, invalid values and stale category or eligibility', () => {
  const data = { ...roster, rules: [fixed, { id: 'units', type: 'per_unit', rate: 2 }] };
  const read = metrics => trustedPayroll(data, 'Alice', 'A', false, metrics);
  for (const units of [-1, NaN, Infinity, '2', {}, null]) assert.throws(() => read({ units }));
  assert.throws(() => read({ missing: 1 }));
  assert.throws(() => trustedPayroll(data, 'Alice', 'B', false, {}));
  assert.throws(() => trustedPayroll(data, 'Alice', 'A', true, {}));
  assert.deepEqual(read({ allowance: 999, units: 3 }).metrics, { allowance: 100, units: 3 });
});

test('dirty fields retain concurrent deductions and detect conflicts, including rules', () => {
  const original = editValues(wage);
  const current = editValues({ ...wage, kasbonLama: 70 }, { rules: [fixed] });
  const result = mergeDraft(original, { ...original, insentif: 20 }, current);
  assert.equal(result.insentif, 20);
  assert.equal(result.rules.length, 1);
  assert.equal(resolveLoan({}, result).potonganKasbon, 70);
  assert.throws(() => mergeDraft(original, { kasbonLama: 700 }, current), /kasbonLama/);
  assert.throws(() => mergeDraft(original, { rules: [fixed, fixed] }, current), /rules/);
});

test('invalid employee identifiers are refused', () => {
  for (const name of [' ', '.', '..', 'A/B', '__proto__', 'constructor', 'a'.repeat(101)]) {
    assert.throws(() => validateName(name));
  }
});

// Offline transaction harness checks read/write order and application semantics.
// Firestore authorization and contention are covered separately by emulator tests.
function setup(extra = {}) {
  const data = new Map(Object.entries({
    'worker_roster/A': roster, 'worker_roster/B': { category: 'B', workers: ['Bob'] },
    'default_wages/Alice': wage, ...extra
  }));
  const snapshot = path => ({ id: path.split('/')[1], data: () => data.get(path), exists: () => data.has(path) });
  const sdk = {
    doc: (_, path, id) => path ? path + '/' + id : 'audit_logs/test', collection: (_, path) => ({ path }),
    query: (q, filter) => ({ ...q, filter }), where: (k, op, v) => row => row[k] === v,
    getDocsFromServer: async ({ path, filter }) => ({ docs: [...data.keys()]
      .filter(k => k.startsWith(path + '/') && (!filter || filter(data.get(k)))).map(snapshot) }),
    serverTimestamp: () => 123,
    runTransaction: async (_, callback) => {
      const writes = new Map();
      const set = (path, value, options) => writes.set(path, options?.merge ? { ...data.get(path), ...value } : value);
      const result = await callback({
        get: async path => { assert.equal(writes.size, 0); return snapshot(path); },
        set, update: (path, value) => set(path, value, { merge: true }), delete: path => writes.set(path, null)
      });
      for (const [path, value] of writes) value ? data.set(path, value) : data.delete(path);
      return result;
    }
  };
  const store = payrollStore(null, sdk, { user: { uid: "owner", email: "owner@example.test" }, role: "owner" });
  const edit = changes => store.editEmployee({ cat: 'A', name: 'Alice', newCat: 'A', newName: 'Alice',
    original: editValues(wage), draft: editValues(wage), ...changes });
  return { data, edit, store };
}

test('rename/move preserves current wage data and transfers personal rules', async () => {
  const { data, edit } = setup({
    'worker_roster/A': { ...roster, workerRules: { Alice: { excludeKerajinan: true } } },
    'default_wages/Alice': { ...wage, kasbonLama: 400, kasbonKantor: 10 }
  });
  await assert.rejects(edit({ newName: 'bOB' }), /already exists/);
  await edit({ newName: 'Carol', newCat: 'B' });
  assert.equal(data.get('default_wages/Carol').kasbonLama, 400);
  assert.equal(data.get('default_wages/Carol').kasbonKantor, 10);
  assert.equal(data.has('default_wages/Alice'), false);
  assert.deepEqual(data.get('worker_roster/A').workers, []);
  assert.equal(data.get('worker_roster/B').workerRules.Carol.excludeKerajinan, true);
});

test('rename fails closed with history, inputs, or destination wages, leaving source intact', async () => {
  for (const path of ['payroll_records/legacy', 'payroll_inputs/id', 'default_wages/Carol']) {
    const { data, edit } = setup({ [path]: { workerName: 'Alice' } });
    await assert.rejects(edit({ newName: 'Carol' }), /rename|wage settings/);
    assert.deepEqual(data.get('worker_roster/A'), roster);
    assert.deepEqual(data.get('default_wages/Alice'), wage);
  }
});

test('legacy records block edits to payroll fallback settings', async () => {
  const { edit } = setup({ 'payroll_records/legacy': { workerName: 'Alice' } });
  await assert.rejects(edit({ draft: { defaultGajiPokok: 2000 } }), /Legacy/);
});

test('pending payroll blocks moves and finalizes exactly once from authoritative data', async () => {
  const id = 'Alice__2026-12';
  const { store, data, edit } = setup({
    ['payroll_inputs/' + id]: { workerName: 'Alice', workerType: 'A', recordMonth: '2026-12',
      submittedByUid: 'uid', status: 'pending', metrics: { allowance: 999 }, kasbonKantor: 0, hasKerajinanBonus: false },
    'roles/uid': { role: 'admin', allowedCategories: ['A'], displayName: 'Staff' }
  });
  await assert.rejects(edit({ newCat: 'B' }), /pending/);
  await store.finalize(id);
  assert.equal(data.get('payroll_records/' + id).metrics.allowance, 100);
  assert.equal(data.get('default_wages/Alice').kasbonLama, 400);
  await assert.rejects(store.finalize(id), /pending/);
  await edit({ draft: { insentif: 100 } });
  assert.equal(data.get('default_wages/Alice').kasbonLama, 400);
});

test('Lombok blocks pending inputs and caps the deduction at the latest balance', async () => {
  const { data, store } = setup({
    'worker_roster/A': { ...roster, workerRules: { Alice: { isLombok: true } } },
    'default_wages/Alice': { ...wage, kasbonLama: 40 },
    'payroll_inputs/Alice__2026-12': { status: 'pending' }
  });
  const fields = { category: 'A', workerName: 'Alice', month: '2026-12', original: editValues(wage),
    draft: { kasbonLama: 500, potonganKasbon: 100 }, submittedBy: 'Owner', enteredKasbonKantor: 0, metrics: {} };
  await assert.rejects(store.submitLombok(fields), /pending/);
  assert.equal(data.has('payroll_records/Alice__2026-12'), false);
  data.delete('payroll_inputs/Alice__2026-12');
  await assert.rejects(store.submitLombok({ ...fields, draft: { kasbonLama: 800 } }), /kasbonLama/);
  await store.submitLombok(fields);
  const record = data.get('payroll_records/Alice__2026-12');
  assert.equal(record.kasbonLama, 40);
  assert.equal(record.potonganKasbon, 40);
  assert.equal(record.ruleFlags.excludeKerajinan, true);
  assert.equal(data.get('default_wages/Alice').kasbonLama, 0);
});

test('category rule changes cannot change legacy fallback rules', async () => {
  const { store } = setup({ 'payroll_records/legacy': { workerType: 'A', workerName: 'Alice' } });
  await assert.rejects(store.checkRosterChange(null, roster, { ...roster, rules: [] }), /Legacy/);
});

test('audit logs only approved changed field names and actor identity, never raw values or credentials', async () => {
  const { auditWriter } = await import('../audit-log.js');
  const user = { uid: 'owner', email: 'owner@example.test', accessToken: 'secret', password: 'secret' };
  const sdk = { doc: path => path, collection: (_, name) => name, serverTimestamp: () => 42 };
  let event;
  const tx = { set: (path, value) => { assert.equal(path, 'audit_logs'); event = value; } };
  auditWriter(null, sdk, { user, role: 'owner' })(tx, 'role.edit', 'roles', 'admin',
    { displayName: 'Same', allowedCategories: ['old'] },
    { displayName: 'Same', allowedCategories: ['new'], password: 'secret', refreshToken: 'secret' });
  assert.deepEqual(event, {
    actorUid: 'owner', actorEmail: 'owner@example.test', actorRole: 'owner',
    action: 'role.edit', entityType: 'roles', entityId: 'admin',
    changedFields: ['allowedCategories'], timestamp: 42
  });
});

test('snapshot versions preserve frozen display and never substitute live settings', () => {
  const amounts = {...wage, uangMakan:10, insentif:20, kasbonKantor:5};
  const config = getEffectiveWorkerConfig(roster,'Alice');
  const baseline = calculateRuleBreakdown({},amounts,config);
  for (const snapshotStatus of ['review_required','legacy_snapshot_incomplete','legacy_snapshot_verified','complete']) {
    const row = {snapshotStatus, snapshotVersion:1, employeeId:'emp_example', identitySchemaVersion:1,
      legacyDisplay:{amounts,config}};
    assert.deepEqual(calculateRuleBreakdown(row,{defaultGajiPokok:999999},{rules:[]}),baseline);
    assert.throws(() => calculateRuleBreakdown({...row,legacyDisplay:undefined},amounts,config), /Historical/);
  }
});

test('canonical payroll months use local calendar dates and never roll over', () => {
  for (const value of ['2024-02', '2025-01', '2025-12', '0099-12']) {
    const date = parseYm(value);
    assert.equal(date.getFullYear(), Number(value.slice(0, 4)));
    assert.equal(date.getMonth() + 1, Number(value.slice(5)));
    assert.equal(date.getDate(), 1);
  }
  for (const value of ['', null, undefined, ['2025-02'], '2025-00', '2025-13', '2025-2',
    '2025-02-01', '0000-01', '10000-01', ' 2025-02']) {
    assert.equal(parseYm(value), null);
  }
});

test('invalid months cannot submit, finalize or withdraw an input or post Lombok payroll', async () => {
  const workerName = 'Synthetic';
  for (const recordMonth of ['', '2025-1', '2025-13', '0000-12', '10000-01']) {
    const id = workerName + '__' + recordMonth;
    const input = { workerName, recordMonth, status: 'pending' };
    const { store, data } = setup({ ['payroll_inputs/' + id]: input });
    const before = structuredClone(data);
    await assert.rejects(store.submitInput(input), /valid payroll month/);
    await assert.rejects(store.submitLombok({ workerName, month: recordMonth }), /valid payroll month/);
    await assert.rejects(store.finalize(id), /valid payroll month/);
    await assert.rejects(store.removePending(id), /valid payroll month/);
    assert.deepEqual(data, before);
  }
});

test('an existing finalized input prevents a second Lombok post for its period', async () => {
  const workerName = 'Synthetic', month = '2025-01';
  const id = workerName + '__' + month;
  const { store } = setup({ ['payroll_inputs/' + id]: { status: 'finalized', finalizedRecordId: id } });
  await assert.rejects(store.submitLombok({ workerName, month }), /already has a payroll input/);
});

test('money inputs strip non-digits while displayed amounts retain sign and round once', () => {
  for (const [value, formatted, parsed] of [
    [undefined, '', 0], [null, '', 0], ['', '', 0], ['invalid', '', 0], [0, '0', 0],
    ['001,234', '1,234', 1234], [-2.5, '25', 25], ['-7', '7', 7]
  ]) {
    assert.equal(formatMoney(value), formatted);
    assert.equal(parseMoney(value), parsed);
  }
  for (const [value, label] of [[undefined, '0'], ['invalid', '0'], [0, '0'], ['2.5', '3'],
    [-2.5, '-2'], [-0.5, '-0'], [1234.4, '1,234']]) assert.equal(rupiah(value), 'Rp ' + label);
});

test('remaining loan preserves subtraction, payoff, floor and caller coercion', () => {
  for (const [balance, deduction, expected] of [
    [7, 2, 5], [7, 7, 0], [7, 8, 0], [0, 0, 0], [-1, 1, 0], [2, -1, 3],
    ['3', '1', 2], [2.5, 1, 1.5], [undefined, 1, NaN]
  ]) assert.equal(remainingLoan(balance, deduction), expected);
});

test('individual and bulk payslip payload preserves overrides, rounding, bonuses and loan caps', () => {
  const workerName = 'Synthetic';
  const wages = { [workerName]: { defaultGajiPokok: 7, uangMakan: 2, insentif: 1,
    kasbonLama: 5, potonganKasbon: 2, kasbonKantor: 1 } };
  const record = { workerName, hasKerajinanBonus: true, metrics: { share: 3 },
    appliedRules: [{ id: 'share', type: 'percentage', rate: 50 }] };
  const normal = payslipPayload(record, wages, {});
  assert.equal(normal.totalWage, 9 + BONUS_KERAJINAN);
  assert.equal(normal.sisaKasbon, 3);
  assert.equal(normal.potonganKasbon, 2);
  assert.equal(normal.appliedRules[0].id, 'share');
  const lombok = payslipPayload({ ...record, isLombok: true, insentif: 0, potonganKasbon: 8 }, wages, {});
  assert.equal(lombok.totalWage, 5);
  assert.equal(lombok.potonganKasbon, 5);
  assert.equal(lombok.sisaKasbon, 0);
  assert.equal(lombok.ruleFlags.excludeKerajinan, true);
  assert.equal(payslipPayload({ workerName }, {}, {}).totalWage, 0);
  assert.throws(() => payslipPayload({ workerName, snapshotStatus: 'complete' }, wages, {}), /Historical amounts/);
});

test('snapshot guards trust top-level data or usable status-backed historical fields only', () => {
  const config = { rules: [] };
  const legacyDisplay = { config, amounts: Object.fromEntries(wageKeys.map(key => [key, 0])) };
  const frozen = { snapshotStatus: 'legacy_snapshot_incomplete', legacyDisplay };
  assert.equal(hasFrozenConfig({ appliedRules: [] }), true);
  assert.equal(hasFrozenConfig(frozen), true);
  assert.equal(hasFrozenConfig({ legacyDisplay }), false);
  for (const invalid of [undefined, null, false, 'bad', [], {}, { rules: null }]) {
    assert.equal(hasFrozenConfig({ ...frozen, legacyDisplay: { config: invalid } }), false);
  }
  for (const key of wageKeys) {
    assert.equal(hasFrozenWage({ [key]: 0 }, key), true);
    assert.equal(hasFrozenWage(frozen, key), true);
    assert.equal(hasFrozenWage({ legacyDisplay }, key), false);
    for (const value of [undefined, null, '0', NaN, Infinity, -Infinity]) {
      assert.equal(hasFrozenWage({ ...frozen, legacyDisplay: { amounts: { [key]: value } } }, key), false);
    }
  }
});

test('archive preserves linked legacy calculations and both guards still protect rule edits', async () => {
  const name = 'Synthetic';
  const path = 'worker_roster/A';
  const record = { workerName: name, workerType: 'A', recordMonth: '2030-12', metrics: {} };
  const override = { rules: [{ id: 'fixed', type: 'fixed', label: 'Synthetic', rate: 1 }] };
  const original = { category: 'A', workers: [name], workerRules: { [name]: override },
    employeeIdsByName: { [name]: 'synthetic' } };
  const { store, data } = setup({ [path]: original, 'payroll_records/history': record });
  const render = () => JSON.stringify(payslipPayload(record, {}, { A: data.get(path) }));
  const before = render();
  for (const inactive of [true, false]) {
    const previous = data.get(path);
    await store.setWorkerInactive('A', name, inactive);
    const current = data.get(path);
    assert.deepEqual(current.workerRules[name], { ...override, inactive });
    assert.deepEqual(current.workers, original.workers);
    assert.deepEqual(current.employeeIdsByName, original.employeeIdsByName);
    await store.checkRosterChange(null, previous, current);
    assert.equal(render(), before);
    await assert.rejects(store.checkRosterChange(null, current, { ...current, workerRules: {} }), /appliedRules/);
    await assert.rejects(store.editEmployee({ cat: 'A', newCat: 'A', name, newName: name,
      original: editValues({}, override), draft: { rules: [] } }), /appliedRules/);
  }
  const admin = payrollStore(null, {}, { user: {}, role: 'admin' });
  assert.throws(() => admin.setWorkerInactive('A', name, true), /owner/);
});

test('two consecutive loan snapshots carry only the regular balance forward', () => {
  const unit = 10 ** 6;
  const first = resolveLoan({ kasbonLama: 20 * unit, potonganKasbon: unit });
  assert.equal(first.sisaKasbon, 19 * unit);
  const next = { kasbonLama: first.sisaKasbon, potonganKasbon: 2 * unit };
  for (const kasbonKantor of [0, unit, 3 * unit]) {
    assert.equal(resolveLoan({ ...next, kasbonKantor }).sisaKasbon, 17 * unit);
  }
});
