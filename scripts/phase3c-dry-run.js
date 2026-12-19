// Offline only. No Firebase SDK, credentials, network, write mode or output files.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const defaultFile = join(homedir(), 'Backups/gaji-ioj/firestore-2026-12-18T05-18-54-081Z.json');
const sources = ['worker_roster', 'workers', 'default_wages', 'payroll_inputs', 'payroll_records'];
const flags = ['isLombok', 'excludeBaseSalary', 'excludeInsentif', 'excludeKerajinan'];
const money = ['defaultGajiPokok', 'uangMakan', 'insentif', 'kasbonLama', 'potonganKasbon', 'kasbonKantor'];
const canonical = value => typeof value === 'string'
  ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const map = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function requireShape(ok) {
  if (!ok) throw new Error('Invalid Firestore REST backup structure.');
}

// Interpret only the field types needed by the analyzer. Never reconstruct or
// serialize arbitrary document fields in the plan.
function unpack(value) {
  requireShape(map(value) && Object.keys(value).length === 1);
  if ('mapValue' in value) return fields(value.mapValue.fields ?? {});
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(unpack);
  if ('timestampValue' in value) return new Date(value.timestampValue);
  if ('integerValue' in value) return Number(value.integerValue);
  return value.stringValue ?? value.booleanValue ?? value.doubleValue ?? null;
}
export function fields(raw) {
  requireShape(map(raw));
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, unpack(value)]));
}

function loadCollections({ root, collections }) {
  requireShape(/^projects\/[^/]+\/databases\/[^/]+\/documents$/.test(root) && Array.isArray(collections));
  const tables = new Map();
  const paths = new Set();
  let documentCount = 0;
  for (const collection of collections) {
    requireShape(collection.name?.startsWith(root + '/') && Array.isArray(collection.documents));
    const key = collection.name.slice(root.length + 1);
    requireShape(key && !tables.has(key));
    const table = new Map();
    tables.set(key, table);
    for (const doc of collection.documents) {
      const id = doc.name?.split('/').at(-1);
      requireShape(id && doc.name === collection.name + '/' + id && !paths.has(doc.name));
      paths.add(doc.name);
      documentCount++;
      if (sources.includes(key) || key === 'categories') table.set(id, fields(doc.fields ?? {}));
    }
  }
  requireShape(tables.has('worker_roster') && tables.has('payroll_records'));
  return { table: key => tables.get(key) ?? new Map(), documentCount, tables };
}

export function missingSnapshot(data) {
  const missing = [];
  if (!Array.isArray(data.appliedRules) || data.appliedRules.some(rule =>
    !map(rule) || !canonical(rule.id) || !['fixed', 'percentage', 'per_unit', 'insentif_override'].includes(rule.type) ||
    !Number.isFinite(rule.rate) || rule.rate < 0)) missing.push('appliedRules');
  if (!flags.every(key => typeof data.ruleFlags?.[key] === 'boolean')) missing.push('ruleFlags');
  if (!(data.timestamp instanceof Date && Number.isFinite(data.timestamp.getTime()))) missing.push('timestamp');
  if (!canonical(data.employeeId)) missing.push('employeeId');
  for (const key of money) if (!Number.isFinite(data[key])) missing.push(key);
  return missing;
}

export function analyzeBackup(backup, onCandidate) {
  const { table, documentCount, tables } = loadCollections(backup);
  const ref = (...parts) => hash('phase3c-v1', backup.root, ...parts).slice(0, 32);
  const groups = new Map();
  const problems = [];
  const snapshots = [];
  const blocked = new Set();
  function issue(source, code, handle) {
    blocked.add(handle);
    problems.push({ source, code, handle });
  }
  const idOwners = new Map();
  function add(source, id, name, category, employeeId, slot = null) {
    const handle = ref('doc', source, id, slot);
    const key = canonical(name);
    if (!key) {
      issue(source, 'missingName', handle);
      return;
    }
    if (!groups.has(key)) groups.set(key, []);
    const row = { source, handle, name, category, employeeId, id, slot };
    groups.get(key).push(row);
    if (employeeId != null) {
      if (typeof employeeId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(employeeId)) {
        issue(source, 'invalidEmployeeId', handle);
      } else {
        if (!idOwners.has(employeeId)) idOwners.set(employeeId, new Set());
        idOwners.get(employeeId).add(key);
      }
    }
    return row;
  }

  for (const [id, data] of table('worker_roster')) {
    requireShape(Array.isArray(data.workers));
    const category = data.category ?? id;
    if (category !== id) issue('worker_roster', 'categoryKeyMismatch', ref('doc', 'worker_roster', id, null));
    data.workers.forEach((name, index) => {
      add('worker_roster', id, name, category, data.employeeIdsByName?.[name], index);
    });
    for (const name of Object.keys(data.workerRules ?? {})) {
      if (!data.workers.includes(name)) issue('worker_roster', 'orphanOverride', ref('override', id, name));
    }
  }
  for (const [id, data] of table('workers')) {
    const category = table('categories').get(data.categoryId)?.name ?? data.category ?? data.categoryId;
    add('workers', id, data.name ?? data.workerName ?? id, category, data.employeeId);
  }
  for (const [id, data] of table('default_wages')) {
    const row = add('default_wages', id, data.workerName ?? id, data.workerType, data.employeeId);
    if (row && row.name !== id && id !== data.employeeId) issue(row.source, 'wageKeyMismatch', row.handle);
  }
  for (const source of ['payroll_inputs', 'payroll_records']) {
    for (const [id, data] of table(source)) {
      const row = add(source, id, data.workerName, data.workerType, data.employeeId);
      if (source === 'payroll_records') {
        const missing = missingSnapshot(data);
        snapshots.push({ handle: ref('doc', source, id, null), missing });
      }
      if (!row) continue;
      row.month = data.recordMonth;
      if (source === 'payroll_inputs') row.status = data.status;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month)) issue(source, 'invalidMonth', row.handle);
      if (source === 'payroll_inputs' && data.status === 'finalized') {
        const target = table('payroll_records').get(data.finalizedRecordId);
        if (!target || target.workerName !== row.name || target.recordMonth !== row.month ||
            (target.employeeId && row.employeeId && target.employeeId !== row.employeeId)) {
          issue(source, 'brokenFinalization', row.handle);
        }
      }
    }
  }

  const mapping = [];
  let collisionGroups = 0;
  const byHandle = (a, b) => a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0;
  for (const key of [...groups.keys()].sort()) {
    const rows = groups.get(key);
    const inSource = source => rows.filter(row => row.source === source);
    const members = inSource('worker_roster');
    const handle = ref('identity', key);
    const ids = new Set(rows.map(row => row.employeeId).filter(id => id != null));
    const proposed = ids.size ? [...ids][0] : 'emp_' + ref('bootstrap', key);
    const collision = new Set(rows.map(row => row.name)).size > 1 ||
      ['worker_roster', 'workers', 'default_wages'].some(source => inSource(source).length > 1);
    if (collision) {
      collisionGroups++;
      issue('identity', 'nameCollision', handle);
    }
    if (ids.size > 1 || [...ids].some(id => idOwners.get(id)?.size > 1) ||
        (idOwners.has(proposed) && !idOwners.get(proposed).has(key))) {
      issue('identity', 'idConflict', handle);
    }
    if (members.length) {
      for (const source of ['workers', 'default_wages']) {
        if (!inSource(source).length) issue('worker_roster', 'missing_' + source, handle);
      }
    }
    const periods = new Set();
    for (const row of rows) {
      if (!members.length) issue(row.source, 'orphan', row.handle);
      else if (members.length === 1 && row.category && row.category !== members[0].category) {
        issue(row.source, 'categoryMismatch', row.handle);
      }
      if (row.month) {
        const period = row.source + '/' + row.month;
        if (periods.has(period)) issue(row.source, 'duplicatePeriod', handle);
        periods.add(period);
      }
    }
    const refs = rows.map(({ source, handle }) => ({ source, handle })).sort(byHandle);
    const held = blocked.has(handle) || refs.some(r => blocked.has(r.handle));
    // Private reconciliation can inspect evidence without exposing it in --plan.
    onCandidate?.({ handle, key, proposed, rows: rows.sort(byHandle), held });
    mapping.push({ handle, employeeId: held ? null : proposed, refs });
  }
  const anomalies = new Map();
  for (const { source, code } of problems) {
    const key = source + '.' + code;
    anomalies.set(key, (anomalies.get(key) || 0) + 1);
  }
  const missing = ['appliedRules', 'ruleFlags', 'timestamp', 'employeeId', ...money];
  const employeeFor = new Map();
  for (const entry of mapping) {
    for (const row of entry.refs) employeeFor.set(row.handle, entry.employeeId);
  }
  for (const row of snapshots) {
    row.employeeId = employeeFor.get(row.handle) ?? null;
    row.disposition = !row.employeeId ? 'reviewIdentity'
      : row.missing.some(k => k !== 'employeeId') ? 'verifyHistory'
      : row.missing.length ? 'linkOnly' : 'unchanged';
  }
  const summary = {
    documentCount, collectionCount: tables.size,
    absentCollections: sources.filter(source => !tables.has(source)),
    normalizedIdentities: mapping.length, collisionGroups,
    proposedIdentities: mapping.filter(m => m.employeeId).length,
    heldIdentities: mapping.filter(m => !m.employeeId).length,
    anomalies: Object.fromEntries([...anomalies].sort()),
    records: snapshots.length,
    missing: Object.fromEntries(missing.map(k => [k, snapshots.filter(r => r.missing.includes(k)).length])),
    needsHistoricalEvidence: snapshots.filter(r => r.missing.some(k => k !== 'employeeId')).length
  };
  return { version: 1, summary, mapping: mapping.sort(byHandle), snapshots: snapshots.sort(byHandle),
    problems: problems.sort((a, b) => byHandle(a, b) || a.code.localeCompare(b.code)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const plan = args.includes('--plan');
    const rest = args.filter(a => a !== '--plan');
    requireShape(!rest.length || (rest.length === 2 && rest[0] === '--backup' && !rest[1].startsWith('-')));
    const filename = rest[1] ?? defaultFile;
    requireShape(statSync(filename).isFile());
    const result = analyzeBackup(JSON.parse(readFileSync(filename, 'utf8')));
    console.log(JSON.stringify(plan ? result : result.summary, null, 2));
  } catch {
    console.error('Cannot analyze local backup. Expected Firestore REST JSON. Usage: node scripts/phase3c-dry-run.js [--backup FILE] [--plan]');
    process.exitCode = 1;
  }
}
