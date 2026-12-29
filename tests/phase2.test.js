import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMetricFields } from '../payroll-fields.js';
import { splitCategories, loadTeam, measureTeam } from '../team-access.js';
import { loadExportLibrary } from '../export-libraries.js';

test('authoritative categories drop obsolete selections and identify them for existing roles', () => {
  assert.deepEqual(splitCategories(['Removed', 'Warehouse'], ['Driver', 'Warehouse']), {
    active: ['Warehouse'], obsolete: ['Removed']
  });
  assert.deepEqual(splitCategories(['Removed'], []).active, []);
});

test('Team timing failures preserve authorization results and the original error', async () => {
  const unsupported = () => { throw new Error('Timing unsupported'); };
  const denied = new Error('Access denied');
  for (const timing of [null, { now: unsupported }, { now: () => 0, measure: unsupported }]) {
    let calls = 0;
    const result = await measureTeam('authorization', async () => { calls++; return false; }, timing);
    assert.equal(result, false);
    await assert.rejects(measureTeam('roles', async () => { calls++; throw denied; }, timing),
      error => error === denied);
    assert.equal(calls, 2);
  }
});

test('Team renders a read-only preview before slow categories and never grants access on failure', async () => {
  const views = [];
  const roster = Promise.withResolvers();
  const preview = Promise.withResolvers();
  const result = loadTeam(() => roster.promise, async () => {}, pending => {
    views.push(pending);
    preview.resolve();
  });
  await preview.promise;
  assert.deepEqual(views, [true]);
  roster.resolve();
  await result;
  assert.deepEqual(views, [true, false]);
  const missing = await loadTeam(async () => {}, async () => { throw new Error('offline'); }, assert.fail);
  assert.equal(missing[1].status, 'rejected');
  const failedViews = [];
  const unavailable = await loadTeam(async () => { throw new Error('offline'); }, async () => {}, pending => failedViews.push(pending));
  assert.equal(failedViews.at(-1), true);
  assert.equal(unavailable[0].status, 'rejected');
});

function fakeDocument(t) {
  const element = () => ({
    children: [],
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    appendChild(child) { this.append(child); },
    remove() { this.removed = true; }
  });
  globalThis.document = { head: element(), createElement: element, createDocumentFragment: element };
  t.after(() => { delete globalThis.document; });
  return element();
}

test('metrics keep their DOM node on unrelated updates and values across compatible rule changes', t => {
  const container = fakeDocument(t);
  const fields = createMetricFields(container, '', String);
  const rule = { id: 'units', type: 'per_unit', rate: 10, label: 'Units' };
  const show = (worker, month, config = rule) => {
    fields.render(worker, month, { rules: [config] });
    return container.children[0].children[0].children[1];
  };
  const first = show('Alice', '2026-12');
  first.value = '25';
  assert.equal(show('Alice', '2026-12', { ...rule }), first);
  assert.equal(show('Alice', '2026-12', { ...rule, rate: 12 }).value, '25');
  assert.equal(show('Bob', '2026-12').value, '0');
  assert.equal(show('Alice', '2027-01').value, '0');
  assert.equal(show('Alice', '2026-12').value, '25');
  fields.submitted('Alice', '2026-12');
  const fresh = show('Alice', '2026-12');
  assert.equal(fresh.value, '0');
  fresh.value = '300';
  assert.notEqual(show('Alice', '2026-12', { ...rule, type: 'percentage' }).value, '300');
});

test('owner export libraries load independently, share in-flight requests and retry after failure', async t => {
  fakeDocument(t);
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  const scripts = document.head.children;
  const zip = loadExportLibrary('JSZip');
  assert.equal(loadExportLibrary('JSZip'), zip);
  assert.equal(scripts.length, 1);
  assert.match(scripts[0].src, /jszip/);
  window.JSZip = class {};
  scripts[0].onload();
  assert.equal(await zip, window.JSZip);
  await loadExportLibrary('JSZip');
  assert.equal(scripts.length, 1);
  const excel = loadExportLibrary('XLSX');
  scripts[1].onerror();
  await assert.rejects(excel, /retry/);
  assert.ok(scripts[1].removed);
  const retry = loadExportLibrary('XLSX');
  window.XLSX = { utils: { book_new() {} } };
  scripts[2].onload();
  assert.equal(await retry, window.XLSX);
});

test('static pages reference compiled styles and avoid eager export scripts', () => {
  for (const page of ['index', 'payroll', 'team', 'worker-detail']) {
    const html = readFileSync(new URL('../' + page + '.html', import.meta.url), 'utf8');
    assert.match(html, /href="tailwind.css"/);
    assert.doesNotMatch(html, /cdn\.tailwindcss|tailwind\.config|jszip\.min\.js|xlsx\.full\.min\.js|seedStarterRulesBtn/);
  }
});
