# Local development

Use a fresh checkout and a supported Node 22 release (22.13 or newer), npm and Java 21.
The Firebase CLI comes from the lockfile. Initial installation and emulator downloads need network access.
No Firebase login or cloud credentials are needed for these tests.

```sh
npm ci
npx --no-install playwright install chromium
npm run lint
npm run format:check
npm run check:css
npm run test:unit
npm run test:emulators
```

Auth and Firestore need free loopback ports 9099 and 8080. Identify an existing listener instead of
stopping it blindly. The test script explicitly targets a demo project. Do not rely on the repository
default Firebase alias. Set LOCAL_CHROME=1 for an installed Chrome instead of downloaded Chromium.

Use the test fixture in tests/browser-fixture.js for local UI work. It substitutes a local SDK bundle,
uses loopback emulators and limits outbound connections. The regular site does not automatically
switch to local services. Never use private fixtures.

After changing utility classes, run `npm run build:css`, inspect the generated diff and run
`npm run check:css`. The stylesheet build scans root JS and HTML files.

For optional secret scanning, install pre-commit and Go, then run
`pre-commit run gitleaks --all-files`. Review findings locally without copying matched values.
Use `pre-commit install` only if you want to enable the hook in your clone. Hooks can be shared
by linked worktrees. The configuration alone installs nothing. Ignore patterns do not remove
already tracked files or protect arbitrary filenames. Keep sensitive files outside all checkouts.
