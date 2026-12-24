// NOT approved for production backups yet. Full emulator restore verification
// (07C) and the operational runbook (07D) are still required.
// Read-only REST checkpoint. No project defaults, SDK discovery, writes or retries.
import { pathToFileURL } from 'node:url';
import { algorithm, formatVersion, encryptArchive, readRecipient, RecipientError } from './backup-crypto.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function privateFile(output) {
  const file = resolve(output);
  const folder = dirname(file);
  check(file.endsWith('.enc') && fs.realpathSync(folder) === folder, 'Use a physical directory');
  const stat = fs.statSync(folder);
  check(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700, 'Use private storage');
  for (let dir = folder; ; dir = dirname(dir)) {
    const has = entry => fs.lstatSync(join(dir, entry), { throwIfNoEntry: false });
    check(!has('.git') && !(has('HEAD') && has('objects') && has('refs')), 'Output must be outside Git');
    if (dirname(dir) === dir) break;
  }
  for (const path of [file, file + '.manifest.json']) {
    if (fs.lstatSync(path, { throwIfNoEntry: false })) throw Object.assign(new Error(), { code: 'EEXIST' });
  }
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

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const timestamp = value => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value));

export async function snapshot(options, { origin, token }) {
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
  const probe = root + '/checkpoint_clock/probe';
  const result = await read(root + ':batchGet', { documents: [probe] });
  check(Array.isArray(result) && result.length === 1 && object(result[0]), 'Invalid clock');
  const [clock] = result;
  check((clock.missing === probe && !('found' in clock)) ||
    (clock.found?.name === probe && !('missing' in clock)), 'Unexpected clock result');
  const readTime = clock.readTime;
  check(timestamp(readTime), 'Missing server time');
  async function* pages(field, get, emulatorLeaf = false) {
    const tokens = new Set();
    let pageToken;
    do {
      check(!tokens.has(pageToken), 'Repeated page token');
      tokens.add(pageToken);
      const page = await get(pageToken);
      check(object(page) && Object.keys(page).every(k => k === field || k === 'nextPageToken'), 'Malformed page');
      // The emulator encodes a leaf's empty collection list as {}.
      if (emulatorLeaf && !pageToken && !Object.keys(page).length) return;
      check(Array.isArray(page[field]), 'Missing list');
      check(!('nextPageToken' in page) || typeof page.nextPageToken === 'string', 'Invalid page token');
      yield page[field];
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  async function visit(parent, path) {
    for await (const ids of pages('collectionIds', pageToken =>
      read(path + ':listCollectionIds', { readTime, pageSize: 100, pageToken }), !options.remote && parent !== root)) {
      for (const id of ids) {
        const name = parent + '/' + id;
        const url = path + '/' + segment(id);
        check(!seen.has(name), 'Repeated collection');
        seen.add(name);
        const rows = [];
        collections.push({ name, documents: rows });
        for await (const batch of pages('documents', pageToken => {
          const params = new URLSearchParams({ pageSize: 100, showMissing: 'true' });
          // Emulator 1.19.8 rejects listDocuments readTime. Keep synthetic fixtures
          // idle. Never downgrade consistency on a remote request.
          if (options.remote) params.set('readTime', readTime);
          if (pageToken) params.set('pageToken', pageToken);
          return read(url + '?' + params);
        })) {
          for (const doc of batch) {
            check(object(doc) && typeof doc.name === 'string' &&
              Object.keys(doc).every(k => ['name', 'fields', 'createTime', 'updateTime'].includes(k)), 'Malformed document');
            const key = doc.name.slice(name.length + 1);
            check(doc.name === name + '/' + key && !documents.has(doc.name), 'Unexpected document');
            documents.add(doc.name);
            if (Object.keys(doc).length !== 1) {
              check(timestamp(doc.createTime) && timestamp(doc.updateTime) &&
                (!('fields' in doc) || object(doc.fields)), 'Incomplete version');
              rows.push(doc);
            }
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
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function publishArchive(output, data, recipient) {
  // Recheck after traversal, before writing anything to the destination.
  const file = privateFile(output);
  const temporary = [];
  function stage(bytes, sha256) {
    const path = join(dirname(file), '.' + randomUUID() + '.tmp');
    const fd = fs.openSync(path, 'wx', 0o600);
    temporary.push(path);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const disk = fs.readFileSync(path);
    check(digest(disk) === sha256, 'Checksum mismatch');
    return { path, disk };
  }

  const plaintext = Buffer.from(JSON.stringify(data));
  try {
    return encryptArchive(plaintext, recipient, (bytes, verify) => {
      const manifest = {
        formatVersion, readTime: data.readTime, collectionCount: data.collections.length,
        documentCount: data.collections.reduce((n, c) => n + c.documents.length, 0),
        ciphertextSha256: digest(bytes), algorithm, byteLength: bytes.length
      };
      const archive = stage(bytes, manifest.ciphertextSha256);
      verify(archive.disk);
      const json = Buffer.from(JSON.stringify(manifest) + '\n');
      const completion = stage(json, digest(json));
      // Hard links never replace a concurrent writer. The manifest is the completion marker.
      fs.linkSync(archive.path, file);
      try {
        fs.linkSync(completion.path, file + '.manifest.json');
      } catch (error) {
        try {
          const own = fs.lstatSync(archive.path);
          const current = fs.lstatSync(file);
          if (own.ino === current.ino && own.dev === current.dev) fs.unlinkSync(file);
        } catch { /* best effort */ }
        throw error;
      }
      return manifest;
    });
  } finally {
    plaintext.fill(0);
    for (const path of temporary) {
      try { fs.unlinkSync(path); } catch { /* best effort */ }
    }
  }
}

async function main() {
  process.umask(0o077);
  const { values, tokens } = parseArgs({ tokens: true, options: {
    out: { type: 'string' }, project: { type: 'string' }, remote: { type: 'boolean' }, recipient: { type: 'string' }
  } });
  check(tokens.length === new Set(tokens.map(t => t.name)).size, 'Duplicate flags');
  const recipient = readRecipient(values.recipient);
  const file = privateFile(values.out);
  const data = await snapshot(values, connection(values));
  console.log(JSON.stringify(publishArchive(file, data, recipient)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    if (error instanceof RecipientError) console.error(error.message);
    else if (error.code === 'EEXIST') console.error('Export failed. Archive or manifest already exists.');
    else console.error('Export failed. Check private destination (.enc), project, access and connectivity.');
    process.exitCode = 1;
  });
}
