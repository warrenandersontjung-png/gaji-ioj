import { requireMonth, validMonth, PeriodError } from './payroll-month.js';
import { auditWriter } from './audit-log.js';
import { getEffectiveWorkerConfig, normalizeRule, resolveLoan } from './payroll-utils.js';

const key = name => name.trim().replace(/\s+/g, ' ').normalize('NFC').toLowerCase();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const wageKeys = ['defaultGajiPokok', 'insentif', 'uangMakan', 'kasbonLama', 'potonganKasbon'];

// Match the historical sources used by getRecordWorkerConfig and recordSettings.
export function hasFrozenConfig(record) {
  const config = record?.legacyDisplay?.config;
  return Array.isArray(record?.appliedRules) ||
    (Boolean(record?.snapshotStatus) && config !== null && typeof config === 'object' &&
      !Array.isArray(config) && Array.isArray(config.rules));
}

export function hasFrozenWage(record, key) {
  return record?.[key] !== undefined ||
    (Boolean(record?.snapshotStatus) && Number.isFinite(record.legacyDisplay?.amounts?.[key]));
}

export function requireSnapshots(records, configChanged, changedWages = []) {
  const missing = new Map();
  for (const record of records) {
    const fields = changedWages.filter(key => !hasFrozenWage(record, key));
    if (!hasFrozenConfig(record) && configChanged(record)) fields.unshift('appliedRules');
    if (!fields.length) continue;
    const month = validMonth(record.recordMonth) ? record.recordMonth : 'unknown month';
    if (!missing.has(month)) missing.set(month, new Set());
    for (const field of fields) missing.get(month).add(field);
  }
  if (missing.size) {
    const details = [...missing.keys()].sort().map(month => month + ' (' + [...missing.get(month)].join(', ') + ')');
    throw new Error('Legacy payroll needs these snapshots before editing: ' + details.join('; ') + '.');
  }
}

// Both guards compare only payroll fields. Entry visibility (inactive) is not a pay rule.
function payrollConfigChanged(before, after, name, nextName = name) {
  return !same(getEffectiveWorkerConfig(before, name), getEffectiveWorkerConfig(after, nextName));
}

export function hasCompleteWages(wage) {
  return wageKeys.every(key => Number.isSafeInteger(wage?.[key]) && wage[key] >= 0);
}

export function requireWages(wage) {
  if (!hasCompleteWages(wage)) {
    throw new Error('Payroll blocked. Complete and save wage and kasbon settings in Worker Roster, then reload to retry.');
  }
  return wage;
}

export function validateName(name) {
  if (!name.trim() || name.length > 100 || /[/\x00-\x1f]|^\.{1,2}$|^__.*__$/.test(name) ||
      Object.hasOwn(Object.prototype, name)) throw new Error('Use a valid employee name (1–100 characters, no slash).');
}

export function editValues(wage = {}, override = {}) {
  return {
    ...Object.fromEntries(wageKeys.map(k => [k, wage[k] ?? 0])),
    inheritCategoryRules: override.inheritCategoryRules !== false,
    isLombok: !!override.isLombok,
    excludeKerajinan: !!override.excludeKerajinan,
    excludeBaseSalary: !!override.excludeBaseSalary,
    excludeInsentif: !!override.excludeInsentif,
    rules: (override.rules || []).map(normalizeRule)
  };
}

// A changed field conflicts only if it also changed remotely to a different value.
export function mergeDraft(original, draft, current) {
  const merged = { ...current };
  for (const [field, value] of Object.entries(draft)) {
    if (same(original[field], value)) continue;
    if (!same(original[field], current[field]) && !same(value, current[field])) {
      throw new Error('Another session changed ' + field + '. Reopen the employee and review the latest values.');
    }
    merged[field] = value;
  }
  return merged;
}

export function validateRules(roster) {
  for (const name of roster.workers) {
    const { rules } = getEffectiveWorkerConfig(roster, name);
    if (rules.length > 30) throw new Error(name + ' exceeds 30 combined payroll rules.');
    if (rules.some(r => !Number.isFinite(r.rate) || r.rate < 0 || !r.id || /^__.*__$/.test(r.id))) {
      throw new Error('Invalid payroll rule for ' + name + '.');
    }
  }
}

export function trustedPayroll(roster, name, category, lombok, submitted) {
  if (roster?.category !== category || !roster.workers?.includes(name)) {
    throw new Error('Employee no longer belongs to this category.');
  }
  const { rules, ...ruleFlags } = getEffectiveWorkerConfig(roster, name);
  if (ruleFlags.isLombok !== lombok) throw new Error('Employee payroll eligibility changed. Check the roster.');
  validateRules({ ...roster, workers: [name] });
  const values = new Map();
  for (const [id, value] of Object.entries(submitted)) {
    const rule = rules.find(r => r.id === id);
    if (!rule) throw new Error('Unknown payroll metric. Review this submission.');
    if (rule.type === 'fixed') continue;
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER ||
        Math.abs(value * rule.rate / (rule.type === 'percentage' ? 100 : 1)) > Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid payroll metric for ' + rule.label);
    }
    values.set(id, value);
  }
  for (const rule of rules) {
    if (rule.type === 'fixed') values.set(rule.id, rule.rate);
  }
  return { appliedRules: rules, ruleFlags, metrics: Object.fromEntries(values) };
}

// SDK injection lets the emulator tests run the same transactions as the browser.
export function payrollStore(db, sdk, actor) {
  const audit = auditWriter(db, sdk, actor);
  const { doc, collection, query, where, getDocsFromServer, runTransaction, serverTimestamp } = sdk;
  const ref = (path, id) => doc(db, path, id);
  const byName = async (path, name) =>
    (await getDocsFromServer(query(collection(db, path), where('workerName', '==', name)))).docs.map(s => s.data());

  // Web transactions cannot query a collection. Serialize name allocations with
  // a shared revision, then scan existing (including pre-index) roster entries.
  async function checkNames(tx, names, source) {
    const revision = ref('roster_changes', 'names');
    await tx.get(revision);
    const roster = await getDocsFromServer(collection(db, 'worker_roster'));
    const used = new Set();
    for (const snap of roster.docs) {
      for (const name of snap.data().workers) {
        if (source?.cat === snap.id && source.name === name) continue;
        used.add(key(name));
      }
    }
    for (const name of names) {
      validateName(name);
      if (used.has(key(name))) throw new Error(name + ' already exists in the roster.');
      used.add(key(name));
    }
    return () => tx.set(revision, { updatedAt: serverTimestamp() });
  }

  async function editEmployee({ cat, name, newCat, newName, original, draft }) {
    validateName(newName);
    return runTransaction(db, async tx => {
      const from = ref('worker_roster', cat);
      const to = ref('worker_roster', newCat);
      const move = cat !== newCat, rename = name !== newName;
      const source = (await tx.get(from)).data();
      const target = move ? (await tx.get(to)).data() : source;
      if (!source?.workers.includes(name) || !target) throw new Error('Roster changed. Reopen the employee.');
      const markNames = await checkNames(tx, [newName], { cat, name });
      const oldRef = ref('default_wages', name);
      const newRef = ref('default_wages', newName);
      const wage = (await tx.get(oldRef)).data();
      if ((rename || move) && (wage?.employeeId || source.employeeIdsByName?.[name])) {
        throw new Error('Linked employee names and categories are locked until identity cutover.');
      }
      if (rename && (await tx.get(newRef)).exists()) throw new Error('Destination wage settings already exist.');
      const previous = source.workerRules?.[name] || {};
      const latest = editValues(wage, previous);
      const merged = mergeDraft(original, draft, latest);
      const nextWage = { ...wage, workerName: newName, workerType: newCat, updatedAt: serverTimestamp() };
      for (const k of wageKeys) {
        if (!Number.isSafeInteger(merged[k]) || merged[k] < 0) throw new Error('Use whole, non-negative rupiah amounts.');
        nextWage[k] = merged[k];
        delete merged[k];
      }
      nextWage.isLombok = merged.isLombok;

      // Every new admin submission touches this document atomically. A submission
      // racing the queries forces a retry, even when no inputs existed at first.
      await tx.get(ref('payroll_activity', name));
      const [records, inputs] = await Promise.all([byName('payroll_records', name), byName('payroll_inputs', name)]);
      if (rename && (records.length || inputs.length ||
          (await byName('payroll_records', newName)).length || (await byName('payroll_inputs', newName)).length)) {
        throw new Error('Cannot rename an employee with payroll records or inputs under either name.');
      }
      if ((move || merged.isLombok !== latest.isLombok) && inputs.some(i => i.status === 'pending')) {
        throw new Error('Resolve pending payroll inputs before moving or changing Lombok eligibility.');
      }
      const workerRules = { ...source.workerRules };
      delete workerRules[name];
      const updated = {
        ...target, updatedAt: serverTimestamp(),
        workers: move ? [...target.workers, newName] : source.workers.map(w => w === name ? newName : w),
        workerRules: { ...(move ? target.workerRules : workerRules), [newName]: { ...previous, ...merged } }
      };
      validateRules(updated);
      const changedConfig = move || payrollConfigChanged(source, updated, name, newName);
      requireSnapshots(records, () => changedConfig, wageKeys.filter(k => latest[k] !== nextWage[k]));
      audit(tx, 'employee.edit', 'default_wages', newName,
        { ...wage, ...latest, workerName: name, workerType: cat },
        { ...nextWage, ...merged });
      if (rename) markNames();
      if (move) tx.update(from, { workers: source.workers.filter(w => w !== name), workerRules, updatedAt: serverTimestamp() });
      tx.set(to, updated);
      tx.set(newRef, nextWage);
      if (rename && wage) tx.delete(oldRef);
    });
  }

  // Visibility only: preserve membership, identity links, pay settings and pending inputs.
  function setWorkerInactive(category, name, inactive) {
    if (actor.role !== 'owner') throw new Error('Only the owner can change roster visibility.');
    return runTransaction(db, async tx => {
      const roster = ref('worker_roster', category);
      const current = (await tx.get(roster)).data();
      if (!current?.workers?.includes(name)) throw new Error('Roster changed. Refresh and try again.');
      const previous = current.workerRules?.[name] || {};
      if ((previous.inactive === true) === inactive) return;
      const workerRules = { ...current.workerRules, [name]: { ...previous, inactive } };
      audit(tx, 'category.edit', 'worker_roster', category, current, { workerRules });
      tx.update(roster, { workerRules, updatedAt: serverTimestamp() });
    });
  }

  // Only records without frozen rules depend on their category.
  async function checkRosterChange(tx, before, after) {
    if (after) validateRules(after);
    if (!before && !after) return;
    const removed = (before?.workers || []).filter(name => !after?.workers.includes(name));
    for (const name of removed) {
      await tx.get(ref('payroll_activity', name));
      if ((await byName('payroll_inputs', name)).some(i => i.status === 'pending')) {
        throw new Error('Resolve pending payroll before removing ' + name + '.');
      }
    }
    if (same(before?.rules, after?.rules) && same(before?.workerRules, after?.workerRules)) return;
    const category = before?.category || after.category;
    const history = await getDocsFromServer(query(collection(db, 'payroll_records'), where('workerType', '==', category)));
    requireSnapshots(history.docs.map(row => row.data()), record => payrollConfigChanged(before, after, record.workerName));
  }

  async function submitLombok({ workerName, month, category, metrics, original, draft, enteredKasbonKantor, submittedBy, verifyOpening }) {
    requireMonth(month);
    const recordId = `${workerName}__${month}`;

    return runTransaction(db, async (transaction) => {
      const recordRef = ref('payroll_records', recordId);
      const wageRef = ref('default_wages', workerName);
      const recordSnap = await transaction.get(recordRef);
      const wageSnap = await transaction.get(wageRef);

      if (recordSnap.exists()) {
        const dupErr = new Error('DUPLICATE_RECORD');
        dupErr.code = 'duplicate-record';
        throw dupErr;
      }

      const pending = await transaction.get(ref('payroll_inputs', recordId));
      if (pending.exists() && pending.data().status !== 'pending') throw new PeriodError('This month already has a payroll input. Review it before filing.');
      if (pending.data()?.status === 'pending') throw new Error('Resolve the pending input before filing Lombok payroll.');
      const roster = await transaction.get(ref('worker_roster', category));
      const snapshot = trustedPayroll(roster.data(), workerName, category, true, metrics);
      const wage = requireWages(wageSnap.data());
      if (verifyOpening) await verifyOpening(transaction, wage);
      const cfg = mergeDraft(original, draft, editValues(wage));
      const { kasbonLama, potonganKasbon, sisaKasbon } = resolveLoan({}, cfg);

      audit(transaction, 'payroll.lombok', 'payroll_records', recordId);
      transaction.set(recordRef, {
        workerName, workerType: category, recordMonth: month,
        hasKerajinanBonus: false, isLombok: true, kasbonKantor: enteredKasbonKantor,
        potonganKasbon, kasbonLama, defaultGajiPokok: cfg.defaultGajiPokok || 0, uangMakan: cfg.uangMakan,
        insentif: cfg.insentif, ...snapshot, submittedBy, timestamp: serverTimestamp()
      });

      transaction.set(wageRef, {
        uangMakan: cfg.uangMakan, insentif: cfg.insentif, potonganKasbon: cfg.potonganKasbon,
        kasbonLama: sisaKasbon, kasbonKantor: 0, updatedAt: serverTimestamp()
      }, { merge: true });
    });
  }

  async function finalize(inputId) {
    return runTransaction(db, async tx => {
      const inputRef = ref('payroll_inputs', inputId);
      const input = (await tx.get(inputRef)).data();
      if (input?.status !== 'pending') throw Object.assign(new Error('Input is no longer pending.'), { code: 'input-not-pending' });
      const { workerName, workerType, recordMonth, hasKerajinanBonus, kasbonKantor } = input;
      validateName(workerName);
      requireMonth(recordMonth);
      if (inputId !== workerName + '__' + recordMonth) throw new Error('Invalid input identity.');
      const recordRef = ref('payroll_records', inputId);
      const wageRef = ref('default_wages', workerName);
      const [record, wage, roster, role] = await Promise.all([
        tx.get(recordRef), tx.get(wageRef), tx.get(ref('worker_roster', workerType)), tx.get(ref('roles', input.submittedByUid))
      ]);
      if (record.exists()) throw Object.assign(new Error('Duplicate payroll record.'), { code: 'duplicate-record' });
      if ((await byName('payroll_records', workerName)).some(r => r.recordMonth === recordMonth)) {
        throw Object.assign(new Error('Duplicate legacy payroll record.'), { code: 'duplicate-record' });
      }
      const author = role.data();
      if (author?.role !== 'owner' && !(author?.role === 'admin' && author.allowedCategories?.includes(workerType))) {
        throw new Error('Submitter no longer has access to this category.');
      }
      const snapshot = trustedPayroll(roster.data(), workerName, workerType, false, input.metrics);
      const cfg = requireWages(wage.data());
      const { kasbonLama, potonganKasbon, sisaKasbon } = resolveLoan({}, cfg);
      audit(tx, 'payroll.finalize', 'payroll_records', inputId);
      tx.set(recordRef, {
        workerName, workerType, recordMonth, hasKerajinanBonus, kasbonKantor, isLombok: false,
        kasbonLama, potonganKasbon, defaultGajiPokok: cfg.defaultGajiPokok || 0,
        uangMakan: cfg.uangMakan || 0, insentif: cfg.insentif || 0, ...snapshot,
        submittedBy: author.displayName || 'Admin', timestamp: serverTimestamp()
      });
      tx.set(wageRef, { kasbonLama: sisaKasbon, kasbonKantor: 0, updatedAt: serverTimestamp() }, { merge: true });
      tx.update(inputRef, { status: 'finalized', finalizedAt: serverTimestamp(), finalizedRecordId: inputId });
      return workerName;
    });
  }
  function deleteEmptyCategory(category) {
    return runTransaction(db, async tx => {
      const categoryRef = ref('worker_roster', category);
      const roster = (await tx.get(categoryRef)).data();
      if (!roster || !Array.isArray(roster.workers)) throw new Error('Cannot verify this category. Refresh the roster.');
      if (roster.workers.length) throw new Error('Move or remove the employees before deleting this category.');
      await checkRosterChange(tx, roster, null);
      audit(tx, 'category.delete', 'worker_roster', category);
      tx.delete(categoryRef);
    });
  }

  async function submitInput({ workerName, workerType, recordMonth, hasKerajinanBonus, kasbonKantor, metrics, submittedByName }) {
    requireMonth(recordMonth);
    const inputId = `${workerName}__${recordMonth}`;
    return runTransaction(db, async tx => {
      const input = ref('payroll_inputs', inputId);
      if ((await tx.get(input)).exists()) {
        throw Object.assign(new Error('DUPLICATE_INPUT'), { code: 'duplicate-input' });
      }
      tx.set(ref('payroll_activity', workerName), { inputId, updatedAt: serverTimestamp() });
      tx.set(input, {
        workerName, workerType, recordMonth, hasKerajinanBonus, kasbonKantor, metrics,
        status: 'pending', submittedByUid: actor.user.uid, submittedByName, timestamp: serverTimestamp()
      });
      audit(tx, 'input.create', 'payroll_inputs', inputId);
      return inputId;
    });
  }

  function removePending(inputId) {
    return runTransaction(db, async tx => {
      const input = ref('payroll_inputs', inputId);
      const current = (await tx.get(input)).data();
      if (current?.status !== 'pending') {
        throw new Error('Input is no longer pending. Refresh and try again.');
      }
      requireMonth(current.recordMonth);
      if (inputId !== current.workerName + '__' + current.recordMonth) throw new PeriodError('Invalid input identity.');
      audit(tx, 'input.delete', 'payroll_inputs', inputId);
      tx.delete(input);
    });
  }

  return { audit, setWorkerInactive, submitInput, removePending, checkNames, checkRosterChange, deleteEmptyCategory, editEmployee, submitLombok, finalize };
}
