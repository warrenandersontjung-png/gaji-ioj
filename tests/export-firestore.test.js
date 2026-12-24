import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, writeBatch, Timestamp } from 'firebase/firestore';

test('export refuses Git roots, shared directories, symlinks and ambiguous options privately', t => {
  const host = '127.0.0.1:8080';
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, host);
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'export-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
    const file = join(folder, 'synthetic.json');
    const result = spawnSync(process.execPath,
      ['scripts/export-firestore.js', '--project', project, '--out', file, ...extra],
      {encoding: 'utf8', env: {...process.env, FIRESTORE_EMULATOR_HOST: host}, timeout: 10000});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Export failed\./);
    assert.ok(!result.stderr.includes(root) && !result.stderr.includes(project));
    assert.equal(fs.existsSync(file), false);
  }
  for (const folder of [repo, linked, bare, directory('repo/nested'), shared, alias]) denied(folder);
  denied(safe, ['--project', project]);
  denied(safe, ['--out', join(safe, 'other.json')]);
  assert.deepEqual(fs.readdirSync(safe), []);
});

test('private export traverses paged collections, subcollections and missing parents', async t => {
  const projectId = 'demo-export-check';
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'synthetic-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.json');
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
    ['scripts/export-firestore.js','--project',projectId,'--out',file,...extra],
    { encoding:'utf8',env:{...process.env,FIRESTORE_EMULATOR_HOST:host}, timeout:30000 });
  assert.equal(run(['--remote']).status, 1);
  assert.equal(run([], 'localhost:1234').status, 1);
  assert.equal(fs.existsSync(file),false);
  const result = run();
  assert.equal(result.status,0,result.stderr);
  const raw = fs.readFileSync(file);
  const data = JSON.parse(raw);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.sha256,createHash('sha256').update(raw).digest('hex'));
  assert.equal(fs.statSync(file).mode & 0o777,0o600);
  assert.equal(summary.documents,205);
  assert.deepEqual(Object.keys(summary).sort(), ['collections', 'documents', 'readTime', 'sha256']);
  assert.equal(summary.readTime, data.readTime);
  assert.equal(summary.collections, data.collections.length);
  const docs = data.collections.flatMap(c => c.documents);
  assert.equal(new Set(docs.map(d => d.name)).size,205);
  assert.ok(docs.every(d => d.createTime && d.updateTime));
  assert.ok(docs.some(d => d.name.endsWith('/missing/detail/child')));
  assert.equal(summary.collections, 105);
  assert.equal(docs.filter(d => d.name.startsWith(data.root + '/group')).length, 101);
  assert.equal(docs.filter(d => d.name.startsWith(data.root + '/items/') && d.fields.count).length, 101);
  assert.ok(!docs.some(d => d.name.endsWith('/items/missing')));
  const nested = docs.find(d => d.name.endsWith('/items/0/detail/with space'));
  assert.equal(nested.fields.event.timestampValue, event.toDate().toISOString());
  assert.equal(run().status,1);
  assert.ok(fs.readFileSync(file).equals(raw));
});
