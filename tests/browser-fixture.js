import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';

const projectId = 'demo-overnight';
const host = '127.0.0.1';
const authURL = 'http://127.0.0.1:9099';

// Serve local modules only, never the checkout's Firebase web configuration.
async function serve(t) {
  const sdk = await build({
    stdin: {
      // Route every Auth instance, including Team's secondary account creator.
      contents: `
        export * from "firebase/app";
        export * from "firebase/auth";
        export * from "firebase/firestore";
        import { getAuth as sdkAuth, connectAuthEmulator } from "firebase/auth";
        export function getAuth(app) {
          const auth = sdkAuth(app);
          if (!auth.emulatorConfig) connectAuthEmulator(auth, "${authURL}", {disableWarnings:true});
          return auth;
        }
      `,
      resolveDir: process.cwd()
    },
    bundle: true, format: 'esm', write: false
  });
  const server = createServer((req, res) => {
    const name = req.url.split('?')[0].slice(1);
    const types = {js:'text/javascript', html:'text/html', css:'text/css', svg:'image/svg+xml'};
    if (!/^[\w-]+\.(js|html|css|svg)$/.test(name)) return res.writeHead(404).end();
    res.setHeader('Content-Type', types[name.split('.').pop()] + '; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:9099 http://127.0.0.1:8080");
    if (name === 'sdk.js') return res.end(sdk.outputFiles[0].text);
    let body;
    try { body = readFileSync(name, 'utf8'); } catch { return res.writeHead(404).end(); }
    body = body.replace(/<link[^>]+https:[^>]*>/g, '')
      .replace(/https:\/\/www\.gstatic\.com\/firebasejs\/[^"']+\.js/g, './sdk.js');
    if (name === 'firebase-init.js') {
      const start = body.indexOf('export const firebaseConfig');
      const end = body.indexOf('try {', start);
      if (start < 0 || end < start) return res.writeHead(500).end();
      body = body.slice(0, start) +
        "import { connectFirestoreEmulator } from './sdk.js';\n" +
        'export const firebaseConfig = ' + JSON.stringify({projectId, authDomain:'localhost', apiKey:'demo'}) + ';\n' +
        'export const app = initializeApp(firebaseConfig), auth = getAuth(app), db = getFirestore(app);\n' +
        "connectFirestoreEmulator(db, '127.0.0.1', 8080);\n" + body.slice(end);
    }
    res.end(body);
  });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://' + host + ':' + server.address().port;
}

export async function localApp(t) {
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, host + ':8080');
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, host + ':9099');
  const env = await initializeTestEnvironment({
    projectId, firestore: { host, port:8080, rules:readFileSync('firestore.rules','utf8') }
  });
  t.after(() => env.cleanup());
  await env.clearFirestore();
  const url = await serve(t);
  const browser = await chromium.launch({
    channel: process.env.LOCAL_CHROME === '1' ? 'chrome' : undefined,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  });
  t.after(() => browser.close());
  const errors = [];
  const seed = fn => env.withSecurityRulesDisabled(ctx => fn(ctx.firestore()));
  async function login(role, width) {
    const email = randomUUID() + '@example.test';
    const password = randomUUID();
    const res = await fetch(authURL + '/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email,password,returnSecureToken:true})
    });
    assert.equal(res.status, 200);
    const {localId} = await res.json();
    await seed(db => setDoc(doc(db,'roles',localId),{role,displayName:role,allowedCategories:['Synthetic']}));
    const page = await browser.newPage({serviceWorkers:'block',viewport:{width,height:844}});
    const allowed = new Set([url, authURL, 'http://127.0.0.1:8080']);
    await page.route('**/*', route => {
      if (allowed.has(new URL(route.request().url()).origin)) return route.continue();
      errors.push('Blocked a request outside the local test origins');
      return route.abort();
    });
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url + '/index.html');
    const toggle = page.locator('#themeToggleBtn');
    await expect(toggle).toBeInViewport();
    await expect(page.locator('html')).not.toHaveClass(/light/);
    await toggle.click();
    await expect(page.locator('html')).toHaveClass(/light/);
    if (role === 'admin') await toggle.click();
    await page.fill('#loginEmail', email);
    await page.fill('#password', password);
    await page.click('#signInBtn');
    await expect(page.locator('#activeUserBadge')).toContainText(role,{timeout:12000});
    return page;
  }
  return {url, login, errors, seed};
}
