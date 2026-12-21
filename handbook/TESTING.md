# Test map

- `npm run test:unit` checks calculation and editor logic, pagination, DOM helpers, exports and offline identity analysis.
- `npm run test:rules` checks anonymous, owner and admin operations against the local rules.
- `npm run test:flows` exercises Auth, submissions, loans, stale state, audits and synthetic migration rehearsals.
- `npm run test:browser` checks real Chromium pages using synthetic identities. The network and
  SDK setup differs from production. It cannot certify deployment, CDN availability or remote latency.
- `npm run test:emulators` runs the database and browser suites serially, including the synthetic migration rehearsals.
  Use this plus unit tests for a complete local pass. Never run suites sharing emulator ports concurrently.

Add positive and denied cases for permission changes. For financial changes compare original and
projected values per record and month, including balances. Simulate a conflicting update and assert
that failed writes leave related documents intact. Keep fixtures anonymous and generated.
