// Emulator-only FSC1 rehearsal. NOT approved for production restores.
// Requires FIRESTORE_EMULATOR_HOST, --project demo-..., --archive and --private-key.
// A single create-only commit avoids partial batches. Never clear the destination.
import { readFileSync } from 'node:fs';
import { createHash, createPrivateKey } from 'node:crypto';
import { request } from 'node:http';
import { parseArgs } from 'node:util';
import { algorithm, decryptArchive, formatVersion } from './backup-crypto.js';

function check(ok) {
  if (!ok) throw new Error();
}

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const shape = (v, names) => object(v) && Object.keys(v).every(k => names.includes(k));
const time = v => typeof v === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v) && Number.isFinite(Date.parse(v));
const json = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

function target() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    project: { type: 'string' }, archive: { type: 'string' }, 'private-key': { type: 'string' }
  } });
  check(tokens.length === 3 && Object.keys(values).length === 3 && Object.values(values).every(Boolean));
  check(/^demo-[a-z0-9-]{0,24}[a-z0-9]$/.test(values.project));
  const match = /^(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(process.env.FIRESTORE_EMULATOR_HOST);
  check(match && Number(match[2]) <= 65535);
  // Pin localhost to a numeric address. No DNS, proxy agent or redirect following.
  const host = match[1] === '[::1]' ? '::1' : '127.0.0.1';
  const root = 'projects/' + values.project + '/databases/(default)/documents';
  function post(method, body) {
    return new Promise((resolve, reject) => {
      const req = request({ host, port: Number(match[2]), agent: false, method: 'POST',
        path: '/v1/' + root + ':' + method, signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' } }, res => {
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new Error());
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve(text));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    }).then(JSON.parse);
  }
  return { values, root, post };
}

function unpack(values) {
  const manifest = json(readFileSync(values.archive + '.manifest.json'));
  check(shape(manifest, ['formatVersion', 'algorithm', 'readTime', 'byteLength', 'ciphertextSha256',
    'collectionCount', 'documentCount']) && manifest.algorithm === algorithm &&
    manifest.formatVersion === formatVersion && time(manifest.readTime));
  for (const n of [manifest.collectionCount, manifest.documentCount, manifest.byteLength]) {
    check(Number.isSafeInteger(n) && n >= 0);
  }
  const bytes = readFileSync(values.archive);
  check(bytes.length === manifest.byteLength &&
    createHash('sha256').update(bytes).digest('hex') === manifest.ciphertextSha256);
  const key = createPrivateKey(readFileSync(values['private-key']));
  check(key.asymmetricKeyType === 'rsa');
  const plaintext = decryptArchive(bytes, key);
  try {
    return { data: json(plaintext), manifest };
  } finally {
    plaintext.fill(0);
  }
}

// Keep Firestore REST values intact, including int64 strings and fractional timestamp precision.
function fields(map, depth = 0) {
  check(object(map) && depth <= 20);
  for (const value of Object.values(map)) validate(value, depth);
}

function validate(value, depth, inArray = false) {
  check(object(value) && Object.keys(value).length === 1 && depth <= 20);
  const [[type, v]] = Object.entries(value);
  switch (type) {
    case 'stringValue': case 'referenceValue': case 'bytesValue': return check(typeof v === 'string');
    case 'timestampValue': return check(time(v));
    case 'booleanValue': return check(typeof v === 'boolean');
    case 'nullValue': return check(v === null);
    case 'integerValue': return check(typeof v === 'string' && /^-?\d{1,19}$/.test(v) &&
      BigInt.asIntN(64, BigInt(v)) === BigInt(v));
    case 'doubleValue': return check(Number.isFinite(v) || ['Infinity', '-Infinity', 'NaN'].includes(v));
    case 'geoPointValue': return check(shape(v, ['latitude', 'longitude']) &&
      Number.isFinite(v.latitude) && Number.isFinite(v.longitude));
    case 'mapValue':
      check(shape(v, ['fields']));
      return fields(Object.hasOwn(v, 'fields') ? v.fields : {}, depth + 1);
    case 'arrayValue':
      check(!inArray && shape(v, ['values']) && (!Object.hasOwn(v, 'values') || Array.isArray(v.values)));
      for (const item of v.values ?? []) validate(item, depth + 1, true);
      return;
    default: throw new Error();
  }
}

function plan({ data, manifest }, root) {
  check(shape(data, ['root', 'readTime', 'collections']) && typeof data.root === 'string' &&
    /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/databases\/\(default\)\/documents$/.test(data.root) &&
    data.readTime === manifest.readTime && Array.isArray(data.collections) &&
    data.collections.length === manifest.collectionCount);
  const collections = new Set(), documents = new Set(), writes = [];
  for (const group of data.collections) {
    check(shape(group, ['name', 'documents']) && typeof group.name === 'string' &&
      group.name.startsWith(data.root + '/') && !collections.has(group.name) && Array.isArray(group.documents));
    const path = group.name.slice(data.root.length + 1).split('/');
    check(path.length % 2 === 1 && path.every(id => id && id !== '.' && id !== '..'));
    collections.add(group.name);
    for (const doc of group.documents) {
      check(shape(doc, ['name', 'fields', 'createTime', 'updateTime']) && time(doc.createTime) && time(doc.updateTime) &&
        typeof doc.name === 'string' && doc.name.startsWith(group.name + '/') && !documents.has(doc.name));
      const id = doc.name.slice(group.name.length + 1);
      check(id && id !== '.' && id !== '..' && !id.includes('/'));
      documents.add(doc.name);
      const map = Object.hasOwn(doc, 'fields') ? doc.fields : {};
      fields(map);
      // Only actual documents are written. Missing ancestors stay absent.
      writes.push({ update: { name: root + doc.name.slice(data.root.length), fields: map },
        currentDocument: { exists: false } });
    }
  }
  check(writes.length === manifest.documentCount);
  return writes;
}

let stage = 'Expected a loopback emulator, demo project, archive and private key.';
try {
  const { values, root, post } = target();
  stage = 'Archive, manifest or private key verification failed.';
  const backup = unpack(values);
  stage = 'Invalid backup data or manifest counts.';
  const writes = plan(backup, root);
  stage = 'Could not verify an empty emulator.';
  const page = await post('listCollectionIds', { pageSize: 1 });
  // The emulator returns {} for an empty database.
  check(shape(page, ['collectionIds', 'nextPageToken']));
  stage = 'Target is not empty or has an unexpected collection listing.';
  check(!Object.keys(page).length || (Array.isArray(page.collectionIds) &&
    page.collectionIds.length === 0 && !Object.hasOwn(page, 'nextPageToken')));
  if (writes.length) {
    stage = 'Commit failed or unconfirmed. Inspect the emulator before retrying.';
    const result = await post('commit', { writes });
    check(Array.isArray(result.writeResults) && result.writeResults.length === writes.length &&
      result.writeResults.every(r => time(r.updateTime)) && time(result.commitTime));
  }
  console.log(JSON.stringify({ restored: writes.length }));
} catch {
  console.error('Restore refused. ' + stage);
  process.exitCode = 1;
}
