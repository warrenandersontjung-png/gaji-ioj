// No SDK project discovery, credentials, proxy, redirects, or remote hosts.
// The emulator must already contain a matching copy. This tool never seeds it.
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { validate } from './phase3c-reconcile.js';
import { fields, missingSnapshot } from './phase3c-dry-run.js';
import { calculateRuleBreakdown, displayAmounts, getRecordWorkerConfig } from '../payroll-utils.js';

const root = 'projects/demo-phase3c-rehearsal/databases/(default)/documents';
const journal = '_rehearsals/identityV1';
const sources = ['worker_roster','workers','default_wages','payroll_inputs','payroll_records'];
function requireOk(ok, message = 'Conflict: emulator differs from expected image') {
  if (!ok) throw new Error(message);
}
function localClient() {
  const match = /^(?:localhost|127\.0\.0\.1):([1-9]\d{0,4})$/.exec(process.env.FIRESTORE_EMULATOR_HOST || '');
  requireOk(match && Number(match[1]) <= 65535, 'Local FIRESTORE_EMULATOR_HOST required');
  return (suffix, body) => new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: Number(match[1]), agent: false,
      path: '/v1/' + root + suffix, method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.setEncoding('utf8');
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Emulator conflict or HTTP ' + res.statusCode));
        try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid emulator response')); }
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

function encode(value) {
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === 'object') return { mapValue: { fields: encodeMap(value) } };
  if (typeof value === 'number') return Number.isSafeInteger(value)
    ? { integerValue: String(value) } : { doubleValue: value };
  return typeof value === 'boolean' ? { booleanValue: value } : { stringValue: value };
}
function encodeMap(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k,v]) => [k, encode(v)]));
}

function finances(rows) {
  const roster = Object.fromEntries([...rows].filter(([p]) => p.startsWith('worker_roster/'))
    .map(([p,r]) => [p.split('/')[1], r]));
  const payroll = {}, loans = {};
  let total = 0, balance = 0;
  for (const [path, row] of rows) {
    if (path.startsWith('default_wages/')) {
      loans[path] = [row.kasbonLama, row.potonganKasbon, row.kasbonKantor];
      balance += row.kasbonLama ?? 0;
    }
    if (path.startsWith('payroll_records/')) {
      const result = calculateRuleBreakdown(row, rows.get('default_wages/' + row.workerName),
        getRecordWorkerConfig(row, roster));
      requireOk(Number.isFinite(result.netPay), 'Invalid payroll');
      payroll[path] = result;
      total += result.netPay;
    }
  }
  return { payroll, loans, total, balance };
}

function plan(backup, manifest) {
  const before = new Map(), additions = new Map();
  for (const c of backup.collections) {
    const source = c.name.slice(backup.root.length + 1);
    if (!sources.includes(source)) continue;
    for (const doc of c.documents) before.set(source + '/' + doc.name.split('/').at(-1), fields(doc.fields));
  }
  const baseline = finances(before);
  for (const entry of manifest.entries) {
    for (const {source,id} of entry.sourceRefs) {
      const path = source + '/' + id;
      const row = before.get(path);
      const patch = additions.get(path) ?? {identitySchemaVersion: 1};
      if (source === 'worker_roster') {
        patch.employeeIdsByName ??= Object.create(null);
        patch.employeeIdsByName[entry.displayName] = entry.employeeId;
      } else patch.employeeId = entry.employeeId;
      if (source === 'payroll_records') {
        const incomplete = missingSnapshot(row).some(k => k !== 'employeeId');
        patch.snapshotVersion = 1;
        patch.snapshotStatus = incomplete ? 'legacy_snapshot_incomplete' : 'complete';
        if (incomplete) {
          const amounts = {};
          for (const key of displayAmounts) {
            if (row[key] !== undefined) continue;
            const value = before.get('default_wages/' + row.workerName)?.[key];
            requireOk(Number.isFinite(value), 'Missing historical display amount requires review');
            amounts[key] = value;
          }
          patch.legacyDisplay = { amounts, config: baseline.payroll[path].config };
        }
      }
      additions.set(path, patch);
    }
  }
  const after = new Map(before);
  for (const [path, patch] of additions) {
    const row = before.get(path);
    for (const key of Object.keys(patch)) {
      if (Object.hasOwn(row, key)) {
        requireOk(isDeepStrictEqual(row[key], patch[key]));
        delete patch[key];
      }
    }
    if (!Object.keys(patch).length) additions.delete(path);
    after.set(path, {...row, ...fields(encodeMap(patch))});
  }
  requireOk(isDeepStrictEqual(finances(after), baseline), 'Financial parity failed');
  return { before, after, additions, baseline };
}

export function preview(raw, approved) {
  const {after} = plan(JSON.parse(raw), validate(raw, approved));
  const records = [...after].filter(([path]) => path.startsWith('payroll_records/'));
  return { records: records.length, incomplete: records.filter(([,r]) =>
    r.snapshotStatus === 'legacy_snapshot_incomplete').length, parity: true };
}

export async function rehearse(action, raw, approved, checksum) {
  const api = localClient();
  const manifest = validate(raw, approved);
  requireOk(checksum === manifest.backupSha256 && ['apply','rollback','verify'].includes(action), 'Invalid checksum or action');
  const {before, after, additions, baseline} = plan(JSON.parse(raw), manifest);
  requireOk(additions.size < 500, 'Single atomic rehearsal limit exceeded');
  // All changed fields were absent before. The journal records their exact
  // inverse masks, bound to the immutable backup and the atomic commit time.
  const masks = [...additions].map(([path,patch]) => [path,Object.keys(patch)]);
  const marker = {checksum, masks: JSON.stringify(masks)};
  async function inspect() {
    const docs = new Map();
    for (const source of [...sources, '_rehearsals']) {
      let token = '';
      do {
        const page = await api('/' + source + '?pageSize=300' + token);
        for (const doc of page.documents ?? []) docs.set(doc.name.slice(root.length+1), doc);
        token = page.nextPageToken ? '&pageToken=' + encodeURIComponent(page.nextPageToken) : '';
      } while (token);
    }
    const log = docs.get(journal);
    docs.delete(journal);
    if (log) requireOk(isDeepStrictEqual(fields(log.fields), marker));
    const actual = new Map([...docs].map(([path,d]) => [path,fields(d.fields)]));
    requireOk(isDeepStrictEqual(actual, log ? after : before));
    if (log) for (const path of additions.keys()) requireOk(docs.get(path).updateTime === log.updateTime);
    requireOk(isDeepStrictEqual(finances(actual), baseline), 'Financial parity failed');
    return {docs, log};
  }
  const {docs,log} = await inspect();
  const applying = action === 'apply';
  const changed = action !== 'verify' && applying !== Boolean(log);
  if (changed) {
    const writes = masks.map(([path,fieldPaths]) => ({
      update: {name: root + '/' + path, fields: applying ? encodeMap(additions.get(path)) : {}},
      updateMask: {fieldPaths}, currentDocument: {updateTime: docs.get(path).updateTime}
    }));
    writes.push(applying
      ? {update:{name:root+'/'+journal,fields:encodeMap(marker)},currentDocument:{exists:false}}
      : {delete:root+'/'+journal,currentDocument:{updateTime:log.updateTime}});
    await api(':commit', {writes});
    requireOk(Boolean((await inspect()).log) === applying);
  }
  return {changed, applied: changed ? applying : Boolean(log), parity: true,
    records: Object.keys(baseline.payroll).length, wages: Object.keys(baseline.loans).length};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    localClient();
    const {values, positionals} = parseArgs({allowPositionals:true, options:{
      backup:{type:'string'}, manifest:{type:'string'}, sha256:{type:'string'}
    }});
    requireOk(positionals.length === 1);
    console.log(await rehearse(positionals[0], readFileSync(values.backup,'utf8'),
      JSON.parse(readFileSync(values.manifest,'utf8')), values.sha256));
  } catch {
    console.error('Rehearsal stopped. Check local emulator, approved backup, display evidence and document versions.');
    process.exitCode = 1;
  }
}
