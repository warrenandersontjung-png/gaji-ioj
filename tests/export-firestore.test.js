import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { decryptArchive, encryptArchive, readRecipient } from '../scripts/backup-crypto.js';
import { publishArchive, snapshot } from '../scripts/export-firestore.js';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, writeBatch, Timestamp } from 'firebase/firestore';

test('export refuses Git roots, shared directories, symlinks and ambiguous options privately', t => {
  const host = '127.0.0.1:8080';
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, host);
  const { root, recipient } = fixture(t);
  const project = 'demo-export-check';
  const directory = name => {
    const dir = join(root, name);
    fs.mkdirSync(dir, {mode: 0o700});
    return dir;
  };
  const repo = directory('repo');
  fs.mkdirSync(join(repo, '.git'));
  const linked = directory('linked');
  fs.writeFileSync(join(linked, '.git'), 'gitdir: ../repo/.git');
  const bare = directory('bare');
  fs.writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main');
  for (const part of ['objects', 'refs']) fs.mkdirSync(join(bare, part));
  const shared = directory('shared');
  fs.chmodSync(shared, 0o755);
  const safe = directory('private');
  const alias = join(root, 'alias');
  fs.symlinkSync(safe, alias, 'dir');
  function denied(folder, extra = []) {
    const file = join(folder, 'synthetic.enc');
    const result = spawnSync(process.execPath,
      ['scripts/export-firestore.js', '--recipient', recipient, '--project', project, '--out', file, ...extra],
      {encoding: 'utf8', env: {...process.env, FIRESTORE_EMULATOR_HOST: host}, timeout: 10000});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Export failed\./);
    assert.ok(!result.stderr.includes(root) && !result.stderr.includes(project));
    assert.equal(fs.existsSync(file), false);
  }
  for (const folder of [repo, linked, bare, directory('repo/nested'), shared, alias]) denied(folder);
  denied(safe, ['--project', project]);
  denied(safe, ['--out', join(safe, 'other.enc')]);
  assert.deepEqual(fs.readdirSync(safe), []);
});

test('private export traverses paged collections, subcollections and missing parents', async t => {
  const { recipient, privateKey } = fixture(t);
  const projectId = 'demo-export-check';
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'synthetic-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.enc');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const event = Timestamp.fromMillis(Date.UTC(2001, 0, 1, 0, 0, 0, 123));
  const env = await initializeTestEnvironment({ projectId, firestore: {host:'127.0.0.1',port:8080} });
  t.after(() => env.cleanup());
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore(), batch = writeBatch(db);
    for (let i = 0; i < 101; i++) batch.set(doc(db, 'items', String(i)), { count:i });
    for (let i = 0; i < 101; i++) batch.set(doc(db, 'group' + i, 'sample'), { count:i });
    batch.set(doc(db, 'items/0/detail/with space'), { event });
    batch.set(doc(db, 'items/missing/detail/child'), { flag:true });
    batch.set(doc(db, 'audit_logs/event'), { flag:false });
    await batch.commit();
  });
  const run = (extra = [], host = '127.0.0.1:8080') => spawnSync(process.execPath,
    ['scripts/export-firestore.js', '--recipient', recipient, '--project',projectId,'--out',file,...extra],
    { encoding:'utf8',env:{...process.env,FIRESTORE_EMULATOR_HOST:host}, timeout:30000 });
  assert.equal(run(['--remote']).status, 1);
  assert.equal(run([], 'localhost:1234').status, 1);
  assert.equal(fs.existsSync(file),false);
  const result = run();
  assert.equal(result.status,0,result.stderr);
  const raw = fs.readFileSync(file);
  const data = JSON.parse(decryptArchive(raw, privateKey));
  assert.ok(!raw.includes(data.root));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['fixture.enc', 'fixture.enc.manifest.json']);
  const manifest = file + '.manifest.json';
  assert.equal(fs.statSync(manifest).mode & 0o777, 0o600);
  const summary = JSON.parse(result.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest)), summary);
  assert.deepEqual(summary, {
    formatVersion: 1, readTime: data.readTime, collectionCount: 105, documentCount: 205,
    ciphertextSha256: createHash('sha256').update(raw).digest('hex'),
    algorithm: 'RSA-OAEP-SHA256+AES-256-GCM', byteLength: raw.length
  });
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal(summary.collectionCount, data.collections.length);
  const docs = data.collections.flatMap(c => c.documents);
  assert.equal(new Set(docs.map(d => d.name)).size,205);
  assert.ok(docs.every(d => d.createTime && d.updateTime));
  assert.ok(docs.some(d => d.name.endsWith('/missing/detail/child')));

  assert.equal(docs.filter(d => d.name.startsWith(data.root + '/group')).length, 101);
  assert.equal(docs.filter(d => d.name.startsWith(data.root + '/items/') && d.fields.count).length, 101);
  assert.ok(!docs.some(d => d.name.endsWith('/items/missing')));
  const nested = docs.find(d => d.name.endsWith('/items/0/detail/with space'));
  assert.equal(nested.fields.event.timestampValue, event.toDate().toISOString());
  assert.equal(run().status,1);
  assert.ok(fs.readFileSync(file).equals(raw));
});

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'archive-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const recipient = join(root, 'recipient.pem');
  fs.writeFileSync(recipient, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
  return { root, privateKey, recipient, key: readRecipient(recipient) };
}

test('authenticated envelope round trips bytes and rejects wrong keys, header, payload and truncation', t => {
  const { key, privateKey } = fixture(t);
  const wrong = fixture(t).privateKey;
  const input = randomBytes(128);
  const bytes = encryptArchive(input, key);
  assert.ok(decryptArchive(bytes, privateKey).equals(input));
  assert.ok(!encryptArchive(input, key).equals(bytes));
  const failure = /Archive authentication failed/;
  assert.throws(() => decryptArchive(bytes, wrong), failure);
  for (const index of [0, 6, 6 + bytes.readUInt16BE(4), bytes.length - 17, bytes.length - 1]) {
    const changed = Buffer.from(bytes);
    changed[index] ^= 1;
    assert.throws(() => decryptArchive(changed, privateKey), failure);
  }
  assert.throws(() => decryptArchive(bytes.subarray(0, -1), privateKey), failure);
});

test('invalid, missing, non-RSA and private recipients fail before output', t => {
  const { root, privateKey } = fixture(t);
  const out = join(root, 'out');
  fs.mkdirSync(out, { mode: 0o700 });
  const path = join(root, 'bad.pem');
  const other = generateKeyPairSync('ed25519').publicKey;
  for (const value of [undefined, null, 'invalid', other.export({ type: 'spki', format: 'pem' }),
    privateKey.export({ type: 'pkcs8', format: 'pem' })]) {
    if (value) fs.writeFileSync(path, value, { mode: 0o600 });
    const result = spawnSync(process.execPath, ['scripts/export-firestore.js', '--project', 'demo-export-check',
      '--out', join(out, 'test.enc'), ...(value === undefined ? [] : ['--recipient', path])], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Provide --recipient/);
    assert.equal(result.stdout, '');
    assert.deepEqual(fs.readdirSync(out), []);
  }
});

test('write interruption, corrupt staging and concurrent archive or manifest conflicts leave no partial output', t => {
  const { root, key } = fixture(t);
  const dir = join(root, 'out');
  fs.mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, 'test.enc');
  const data = { readTime: new Date().toISOString(), collections: [], marker: randomBytes(32).toString('hex') };
  const write = fs.writeFileSync;
  const publish = () => publishArchive(file, data, key);
  fs.chmodSync(dir, 0o755);
  assert.throws(publish, /private storage/);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.chmodSync(dir, 0o700);
  for (const mode of ['interrupt', 'manifest', 'corrupt']) {
    let count = 0;
    const spy = t.mock.method(fs, 'writeFileSync', (fd, bytes) => {
      count++;
      assert.ok(!bytes.includes(data.marker));
      assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
      if (count === (mode === 'manifest' ? 2 : 1)) {
        write(fd, bytes.subarray(0, 8));
        if (mode !== 'corrupt') throw new Error('interrupted');
      } else write(fd, bytes);
    });
    try {
      assert.throws(publish, mode === 'corrupt' ? /Checksum mismatch/ : /interrupted/);
    } finally { spy.mock.restore(); }
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  for (const path of [file, file + '.manifest.json']) {
    const link = fs.linkSync;
    const race = t.mock.method(fs, 'linkSync', (source, target) => {
      if (target === path) write(path, 'existing', { mode: 0o600, flag: 'wx' });
      link(source, target);
    });
    try {
      assert.throws(publish, { code: 'EEXIST' });
    } finally { race.mock.restore(); }
    assert.equal(fs.readFileSync(path, 'utf8'), 'existing');
    assert.equal(fs.readdirSync(dir).length, 1);
    fs.unlinkSync(path);
  }
});

test('synthetic HTTP fixture binds remote pages to one readTime and never retries malformed or failed reads', async t => {
  const project = 'demo-fixture';
  const root = 'projects/' + project + '/databases/(default)/documents';
  const readTime = '2001-01-01T00:00:00.123456Z';
  const clock = [{ missing: root + '/checkpoint_clock/probe', readTime }];
  const list = { collectionIds: ['items'], nextPageToken: 'more' };
  const page = { documents: [{ name: root + '/items/item', createTime: readTime, updateTime: readTime }],
    nextPageToken: 'next' };
  let replies, requests;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://localhost');
    requests.push(body ? JSON.parse(body) : Object.fromEntries(url.searchParams));
    const reply = replies.shift();
    if (typeof reply === 'number') res.writeHead(reply, { Location: '/unexpected' });
    res.end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const run = (...responses) => {
    requests = [];
    replies = responses;
    return snapshot({ project, remote: true }, { origin: 'http://127.0.0.1:' + server.address().port, token: 'synthetic' });
  };
  await run(clock, list, page, { collectionIds: [] }, { documents: [] }, { collectionIds: [] });
  assert.equal(requests.length, 6);
  assert.ok(requests.slice(1).every(r => r.readTime === readTime));
  assert.equal(requests[4].pageToken, 'next');
  assert.equal(requests[5].pageToken, 'more');
  await assert.rejects(run([{ readTime }]));
  for (const invalid of [{}, { collectionIds: null }, { unexpected: [] }]) {
    await assert.rejects(run(clock, invalid));
    assert.equal(requests.length, 2);
  }
  for (const invalid of [400, 302, {}, { documents: null }, { documents: [], nextPageToken: 1 },
    { documents: [{ name: root + '/items/item', fields: {} }] }]) {
    await assert.rejects(run(clock, list, invalid));
    assert.equal(requests.length, 3);
    assert.ok(requests.slice(1).every(r => r.readTime === readTime));
  }
});
