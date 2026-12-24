import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot, publishArchive } from '../scripts/export-firestore.js';

const host = '127.0.0.1:8080', project = 'demo-restore-' + randomUUID().slice(0, 8);
const root = 'projects/' + project + '/databases/(default)/documents';
const origin = 'http://' + host;
const execute = promisify(execFile);
const importer = 'scripts/import-firestore-emulator.js';

function fixture(t) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'restore-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.enc'), recipient = join(dir, 'recipient.pem'), key = join(dir, 'test.pem');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(recipient, publicKey.export({ format: 'pem', type: 'spki' }), { mode: 0o600 });
  fs.writeFileSync(key, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const run = async (options = {}) => {
    // No filesystem writes granted, even to a system temporary directory.
    const flags = ['--permission', '--allow-fs-read=*'];
    if (process.allowedNodeEnvironmentFlags.has('--allow-net')) flags.push('--allow-net');
    try {
      const result = await execute(process.execPath, [...flags, importer,
        '--project', options.project ?? project, '--archive', options.file ?? file, '--private-key', options.key ?? key,
        ...(options.extra ?? [])], { timeout: 15000, env: { ...process.env, FIRESTORE_EMULATOR_HOST: options.host ?? host } });
      return JSON.parse(result.stdout);
    } catch (error) {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      const message = error.stderr.split('\n').find(line => line.startsWith('Restore refused.'));
      assert.ok(message, 'Expected a sanitized importer failure');
      throw new Error(message);
    }
  };
  return { run, file, key, recipient, publicKey, dir };
}

async function emulator(path, method = 'GET', body) {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, host);
  const response = await fetch(origin + path, { method, redirect: 'error',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body) });
  assert.ok(response.ok, 'Unexpected synthetic emulator response ' + response.status);
  return response.json();
}
const clear = () => emulator('/emulator/v1/' + root, 'DELETE');
const list = () => emulator('/v1/' + root + ':listCollectionIds', 'POST', {});

test('restore rejects unsafe hosts, projects, duplicate or unknown arguments and missing files', async t => {
  const { run } = fixture(t);
  for (const address of ['', '127.0.0.2:8080', 'localhost.example:8080', 'localhost:8080@other',
    '[::2]:8080', '0.0.0.0:8080', '127.0.0.1', '127.0.0.1:0', 'localhost:65536', 'https://localhost:8080']) {
    await assert.rejects(run({ host: address }), /Expected a loopback/);
  }
  for (const id of ['synthetic', 'demo-', 'demo-x/other', 'demo-x?']) {
    await assert.rejects(run({ project: id }), /Expected a loopback/);
  }
  for (const extra of [['--project', project], ['--remote'], ['--unknown'], ['extra']]) {
    await assert.rejects(run({ extra }), /Expected a loopback/);
  }
  for (const address of [host, 'localhost:8080', '[::1]:8080']) {
    await assert.rejects(run({ host: address }), /verification failed/);
  }
});

const readTime = '2002-03-04T05:06:07.123456Z';
const name = root + '/items/sample';
const sample = { root, readTime, collections: [{ name: root + '/items',
  documents: [{ name, createTime: readTime, updateTime: readTime, fields: {} }] }] };

test('restore refuses redirects and uses create-only writes if the target changes after preflight', async t => {
  const { file, publicKey, run } = fixture(t);
  publishArchive(file, sample, publicKey);
  let redirect = true;
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push({ url: req.url, body: JSON.parse(raw || '{}') });
    if (redirect) res.writeHead(307, { Location: '/unexpected' });
    else if (req.url.endsWith(':commit')) res.writeHead(409);
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const options = { host: 'localhost:' + server.address().port };
  await assert.rejects(run(options), /Could not verify/);
  assert.equal(calls.length, 1);
  redirect = false;
  await assert.rejects(run(options), /Commit failed/);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].url.endsWith(':commit'));
  assert.deepEqual(calls[2].body.writes[0].currentDocument, { exists: false });
});

test('restore rejects authenticated malformed payloads before any emulator request', async t => {
  const { file, publicKey, run } = fixture(t);
  const doc = sample.collections[0].documents[0];
  for (const documents of [[doc, doc], [{ ...doc, name: name + '/nested' }], [{ ...doc, name: root + '/other/id' }],
    [{ ...doc, fields: { bad: { integerValue: 'x' } } }], [{ ...doc, fields: { bad: { mapValue: { fields: null } } } }],
    [{ ...doc, fields: { bad: { stringValue: 'x', booleanValue: true } } }]]) {
    publishArchive(file, { ...sample, collections: [{ ...sample.collections[0], documents }] }, publicKey);
    await assert.rejects(run(), /Invalid backup data/);
    fs.unlinkSync(file);
    fs.unlinkSync(file + '.manifest.json');
  }
});

test('restore round trip preserves all paths, typed fields and missing parents with filesystem writes denied', async t => {
  const { run, file, key, recipient, dir } = fixture(t);
  const wrong = fixture(t);
  await clear();
  t.after(clear);
  const input = [
    ['items/sample', { nested: { mapValue: { fields: {
      flag: { booleanValue: false }, text: { stringValue: 'synthetic' }, empty: { nullValue: null },
      list: { arrayValue: { values: [{ integerValue: '9007199254740993' }, { doubleValue: 1.5 },
        { mapValue: { fields: { event: { timestampValue: readTime } } } }] } }
    } } } }],
    ['items/sample/detail/with space', { event: { timestampValue: readTime } }],
    ['items/missing/detail/child', { bytes: { bytesValue: 'AQID' } }],
    ['other/empty', {}]
  ];
  const names = input.map(([path]) => root + '/' + path);
  await emulator('/v1/' + root + ':commit', 'POST', { writes: input.map(([, fields], i) =>
    ({ update: { name: names[i], fields }, currentDocument: { exists: false } })) });
  async function readBack() {
    const data = await snapshot({ project }, { origin, token: 'owner' });
    const docs = data.collections.flatMap(c => c.documents);
    assert.equal(docs.length, input.length);
    assert.equal(data.collections.length, 4);
    assert.ok(isDeepStrictEqual(data.collections.map(c => c.name).sort(),
      names.map(n => n.slice(0, n.lastIndexOf('/'))).sort()));
    for (const [i, [, fields]] of input.entries()) {
      const doc = docs.find(d => d.name === names[i]);
      assert.ok(doc && isDeepStrictEqual(doc.fields ?? {}, fields), 'Typed fields must match the original fixture');
    }
    const missing = root + '/items/missing';
    const [result] = await emulator('/v1/' + root + ':batchGet', 'POST', { documents: [missing] });
    assert.ok(result.missing === missing);
  }
  await readBack();
  await execute(process.execPath, ['scripts/export-firestore.js', '--project', project,
    '--recipient', recipient, '--out', file], { timeout: 15000 });
  const sidecar = file + '.manifest.json';
  const bytes = fs.readFileSync(file);
  assert.ok(bytes.subarray(0, 4).equals(Buffer.from('FSC1')));
  const manifest = JSON.parse(fs.readFileSync(sidecar));
  const save = patch => fs.writeFileSync(sidecar, JSON.stringify({ ...manifest, ...patch }), { mode: 0o600 });
  await assert.rejects(run(), /Target is not empty/);
  await readBack();
  await clear();
  // A non-overlapping child alone must still make the entire target ineligible.
  const sentinel = root + '/unrelated/absent/children/only';
  await emulator('/v1/' + root + ':commit', 'POST', {
    writes: [{ update: { name: sentinel, fields: {} }, currentDocument: { exists: false } }]
  });
  await assert.rejects(run(), /Target is not empty/);
  assert.deepEqual((await list()).collectionIds, ['unrelated']);
  await clear();
  await assert.rejects(run({ key: wrong.key }), /verification failed/);
  await assert.rejects(run({ key: recipient }), /verification failed/);
  await assert.rejects(run({ key: key + '.absent' }), /verification failed/);
  fs.unlinkSync(sidecar);
  await assert.rejects(run(), /verification failed/);
  for (const patch of [{ algorithm: 'invalid' }, { byteLength: 0 }, { ciphertextSha256: 'invalid' }, { extra: true }]) {
    save(patch);
    await assert.rejects(run(), /verification failed/);
  }
  for (const patch of [{ documentCount: 0 }, { collectionCount: 0 }, { readTime }]) {
    save(patch);
    await assert.rejects(run(), /Invalid backup data/);
  }
  save({});
  const changed = Buffer.from(bytes);
  changed[changed.length - 1] ^= 1;
  fs.writeFileSync(file, changed);
  await assert.rejects(run(), /verification failed/);
  save({ ciphertextSha256: createHash('sha256').update(changed).digest('hex') });
  await assert.rejects(run(), /verification failed/);
  assert.equal((await list()).collectionIds?.length ?? 0, 0);
  fs.writeFileSync(file, bytes);
  save({});
  const before = fs.readdirSync(dir);
  assert.deepEqual(await run(), { restored: input.length });
  assert.deepEqual(fs.readdirSync(dir), before);
  await readBack();
  await assert.rejects(run(), /Target is not empty/);
});
