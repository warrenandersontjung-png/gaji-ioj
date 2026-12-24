import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { build } from 'esbuild';

const pages = ['index.html', 'payroll.html', 'team.html', 'worker-detail.html'];
const allowlist = new Set(readFileSync('.vercelignore', 'utf8').split(/\r?\n/)
  .map(line => line.trim()).filter(line => line.startsWith('!/')).map(line => line.slice(2)));

function checkFile(file, allowed) {
  assert.ok(statSync(file, { throwIfNoEntry: false })?.isFile(), 'Missing file: ' + file);
  assert.ok(allowed.has(file), 'Missing .vercelignore entry: !/' + file);
}

// Parse imports without running browser code or fetching external URLs.
async function imports(contents) {
  const paths = [];
  await build({
    stdin: { contents }, bundle: true, write: false, format: 'esm',
    plugins: [{
      name: 'collect-imports',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path }) => {
          paths.push(path);
          return { external: true };
        });
      }
    }]
  });
  return paths;
}

async function checkSite(allowed) {
  const files = new Set(pages);
  function add(ref, from) {
    if (!ref || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(ref)) return;
    const url = new URL(ref, 'https://site.invalid/' + from);
    files.add(decodeURIComponent(url.pathname.slice(1)));
  }

  // Set iteration visits newly discovered files once, including cyclic imports.
  for (const file of files) {
    checkFile(file, allowed);
    if (/\.[cm]?js$/i.test(file)) {
      for (const ref of await imports(readFileSync(file, 'utf8'))) add(ref, file);
    } else if (pages.includes(file)) {
      const html = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      const markup = html.replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/gi, '$1');
      for (const [, ref] of markup.matchAll(/\s(?:href|src)\s*=\s*["']([^"']+)["']/gi)) add(ref, file);
      for (const [, code] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (code.trim()) for (const ref of await imports(code)) add(ref, file);
      }
    }
  }
  return files;
}

test('Vercel allows every public page, local asset and transitive browser module', async () => {
  await checkSite(allowlist);
});

test('omitting a transitive module from the allowlist fails the check', async () => {
  const incomplete = new Set(allowlist);
  incomplete.delete('payroll-month.js');
  await assert.rejects(checkSite(incomplete), /Missing .vercelignore entry: !\/payroll-month\.js/);
});

test('import discovery includes named, side-effect and literal dynamic imports', async () => {
  const refs = await imports("import { x } from './a.js'; import './b.js'; import('./c.js');");
  assert.deepEqual(refs.sort(), ['./a.js', './b.js', './c.js']);
});
