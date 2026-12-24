// NOT approved for production backups yet. Encryption and atomic publication
// (07B) and verified emulator restoration (07C) are still required.
// Read-only REST checkpoint. No project defaults, SDK discovery, writes or retries.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function privateFile(output) {
  const file = resolve(output);
  const folder = dirname(file);
  check(file.endsWith('.json') && fs.realpathSync(folder) === folder, 'Use a physical directory');
  const stat = fs.statSync(folder);
  check(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700, 'Use private storage');
  for (let dir = folder; ; dir = dirname(dir)) {
    const has = entry => fs.lstatSync(join(dir, entry), { throwIfNoEntry: false });
    check(!has('.git') && !(has('HEAD') && has('objects') && has('refs')), 'Output must be outside Git');
    if (dirname(dir) === dir) break;
  }
  check(!fs.lstatSync(file, { throwIfNoEntry: false }), 'Use a new filename');
  return file;
}

function connection({ project, remote }) {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  check(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project ?? ''), 'Explicit project required');
  if (!remote) {
    check(project.startsWith('demo-') && host === '127.0.0.1:8080', 'Local demo only');
    return { origin: 'http://' + host, token: 'owner' };
  }
  check(host === undefined && !project.startsWith('demo-') && !process.stdin.isTTY, 'Unsafe remote configuration');
  const token = fs.readFileSync(0, 'utf8').trim();
  check(token.length > 0 && !/\s/.test(token), 'Read-only OAuth token required on stdin');
  return { origin: 'https://firestore.googleapis.com', token };
}

function segment(id) {
  check(typeof id === 'string' && id && !id.includes('/') && id !== '.' && id !== '..', 'Invalid ID');
  return encodeURIComponent(id);
}

async function snapshot(options) {
  const { origin, token } = connection(options);
  const root = 'projects/' + options.project + '/databases/(default)/documents';
  const documents = new Set();
  const collections = [];
  const seen = new Set();
  async function read(path, body) {
    const response = await fetch(origin + '/v1/' + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    check(response.ok, 'Read failed');
    return response.json();
  }

  // A missing document also yields a server read time. Never write a clock document.
  const [clock] = await read(root + ':batchGet', { documents: [root + '/checkpoint_clock/probe'] });
  const readTime = clock.readTime;
  check(Number.isFinite(Date.parse(readTime)), 'Missing server time');
  async function* pages(get) {
    const tokens = new Set();
    let pageToken;
    do {
      check(!tokens.has(pageToken), 'Repeated page token');
      tokens.add(pageToken);
      const page = await get(pageToken);
      yield page;
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  async function visit(parent, path) {
    for await (const page of pages(pageToken =>
      read(path + ':listCollectionIds', { readTime, pageSize: 100, pageToken }))) {
      for (const id of page.collectionIds ?? []) {
        const name = parent + '/' + id;
        const url = path + '/' + segment(id);
        check(!seen.has(name), 'Repeated collection');
        seen.add(name);
        const rows = [];
        collections.push({ name, documents: rows });
        for await (const batch of pages(pageToken => {
          const params = new URLSearchParams({ pageSize: 100, showMissing: 'true' });
          // Emulator 1.19.8 rejects listDocuments readTime. Keep synthetic fixtures
          // idle. Never downgrade consistency on a remote request.
          if (options.remote) params.set('readTime', readTime);
          if (pageToken) params.set('pageToken', pageToken);
          return read(url + '?' + params);
        })) {
          for (const doc of batch.documents ?? []) {
            const key = doc.name.slice(name.length + 1);
            check(doc.name === name + '/' + key && !documents.has(doc.name), 'Unexpected document');
            documents.add(doc.name);
            if (doc.updateTime && doc.createTime) rows.push(doc);
            else check(!doc.fields && !doc.updateTime && !doc.createTime, 'Incomplete version');
            // Missing parent documents can still contain subcollections.
            await visit(doc.name, url + '/' + segment(key));
          }
        }
      }
    }
  }
  await visit(root, root);
  return { root, readTime, collections };
}

try {
  process.umask(0o077);
  const { values, tokens } = parseArgs({ tokens: true, options: {
    out: { type: 'string' }, project: { type: 'string' }, remote: { type: 'boolean' }
  } });
  check(tokens.length === new Set(tokens.map(t => t.name)).size, 'Duplicate flags');
  const file = privateFile(values.out);
  const data = await snapshot(values);
  const raw = JSON.stringify(data, null, 2) + '\n';
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const sha256 = digest(raw);
  fs.writeFileSync(file, raw, { flag: 'wx', flush: true, mode: 0o600 });
  check(digest(fs.readFileSync(file)) === sha256, 'Checksum mismatch');
  console.log(JSON.stringify({ readTime: data.readTime, sha256, collections: data.collections.length,
    documents: data.collections.reduce((n, c) => n + c.documents.length, 0) }));
} catch {
  // SDK messages, paths, document contents and parser arguments are sensitive.
  console.error('Export failed. Check local/private destination, project, access and connectivity. Do not use partial output.');
  process.exitCode = 1;
}
