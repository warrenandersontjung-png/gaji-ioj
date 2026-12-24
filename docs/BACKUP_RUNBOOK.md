# Encrypted Firestore backup and recovery drill

> **Production backups and production restores are NOT approved or automated by this runbook.**
> Every live run requires separate, explicit owner approval. The importer is emulator-only.
> Use synthetic records and disposable drill keys throughout this guide.

## What the tools produce

- [export-firestore.js](../scripts/export-firestore.js) reads documents from the default database, follows paginated collections and subcollections through missing parents, encrypts in memory and publishes a pair of files. It prints the manifest on success. It does not export Authentication accounts, rules, indexes or other services.
- [backup-crypto.js](../scripts/backup-crypto.js) is a library. `encryptArchive` generates a fresh 32-byte key and 12-byte IV per archive. `decryptArchive` authenticates the envelope and returns plaintext bytes in memory.
- [import-firestore-emulator.js](../scripts/import-firestore-emulator.js) checks the pair, decrypts it, validates paths and typed fields, checks for an empty local target and issues a single create-only commit for nonempty input. It never clears the destination.

The binary `FSC1` archive uses `RSA-OAEP-SHA256+AES-256-GCM`. The authenticated header holds the magic, two-byte big-endian wrapped-key length, wrapped key and IV. Ciphertext and a 16-byte tag follow. The plain JSON sidecar appends `.manifest.json` to the **entire** archive path, including `.enc`. Keep both files private and together. The sidecar reveals time, size and counts.

## Prepare keys and storage

1. Generate an RSA keypair of at least 2048 bits on an isolated recovery device outside Git using an approved key tool. Export the public half as SPKI PEM. Verify it with the key custodian through an independent channel before installing it. Store only the public key on the backup machine.
2. Keep the private half offline, off the backup device and separate from archives. Never put keys in Git, a backup repository, logs, tickets or synchronized storage alongside archives. Arrange a second controlled offline recovery copy. The importer reads an RSA private key file directly and has no passphrase option. For drills use a disposable matching PKCS#8 PEM on protected storage. Never weaken a live key to run a drill.
3. Record which key generation covers each archive in a restricted inventory. Rotate on schedule or suspected exposure. Test a fresh pair, verify the new recipient, then switch future exports. Retain older decryption keys until all dependent copies expire and retention holds are cleared. Rotation cannot protect already exposed copies.
4. Use a new, owner-controlled physical directory outside all Git repositories, worktrees and bare repositories. Require mode `0700`, no symlink components and a filesystem supporting hard links. Use `0600` for both output files. Reserve a unique unused archive path ending in `.enc`. Never replace an existing archive or manifest.

## Run the automated drill first

Rehearse monthly and after tool, key or environment changes. Use a disposable environment with the [local prerequisites](../handbook/LOCAL_DEVELOPMENT.md) installed. Run from the repository root with the Firestore port free. Replace all angle-bracket placeholders before running commands. Use a short lowercase alphanumeric suffix for each `demo-` project.

```sh
./node_modules/.bin/firebase emulators:exec --only firestore --project 'demo-<DRILL>' 'node --test --test-concurrency=1 tests/export-firestore.test.js tests/import-firestore.test.js'
```

The tests create disposable keys, seed synthetic records, export, clear their own emulator fixtures, restore and read back. Require exit status zero, no failed or skipped tests and a passing round trip. The tests check typed values, nested paths, absent parents, tampering and refusal of a populated target. They also run under `npm run test:emulators`. Record the tool revision, date, duration and outcome privately.

## Manual drill with a synthetic pair

Use this to rehearse operator handoffs. Keep the source idle and use a different, fresh target. Confirm the local emulator owns the port. Never connect a live client or feed real data to this exercise.

1. Start a disposable source emulator in one terminal. Use its local emulator UI to seed a small synthetic set with nested documents and a timestamp. Record expected paths, types, values and counts privately.

```sh
./node_modules/.bin/firebase emulators:start --only firestore --project 'demo-<SOURCE>'
```

2. In another terminal, use the prepared private directory and a disposable public key. The exporter requires exactly `127.0.0.1:8080` in emulator mode. Supply each flag once.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/export-firestore.js \
  --project 'demo-<SOURCE>' \
  --recipient '<PUBLIC_KEY_PATH>' \
  --out '<BACKUP_DIR>/<UNIQUE_LABEL>.enc'
```

3. Stop on a nonzero exit. Verify the pair below. Transfer both files to the isolated drill recovery environment. Verify them again there. Stop the disposable source before reusing the port. Start a fresh emulator without imported state.

```sh
./node_modules/.bin/firebase emulators:start --only firestore --project 'demo-<TARGET>'
```

4. In another terminal on the recovery device, provide the archive path. The importer finds the adjacent manifest automatically. It requires a `demo-` target and an explicit loopback host with a valid port. It also accepts `localhost` (pinned to IPv4 loopback) and `[::1]`. It rejects redirects and has no remote mode.

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/import-firestore-emulator.js \
  --project 'demo-<TARGET>' \
  --archive '<BACKUP_DIR>/<UNIQUE_LABEL>.enc' \
  --private-key '<PRIVATE_KEY_PATH>'
```

5. Require exit status zero and compare `restored` to `documentCount`. Independently read back the target in the local emulator UI. Compare every relative document path, collection count, field type, value and timestamp against the source inventory. Confirm missing parents are still missing. Stop the disposable emulator and retire drill artifacts under the agreed retention policy.

## Verify the pair and handle failures

- Treat either file alone, temporary files or a mismatched pair as incomplete. Never manufacture a replacement manifest. Each file is staged privately, synced, reread and linked without overwrite. Publication is atomic per file only. The manifest appears last. Interruption can leave an orphan archive or temporary files.
- Require `formatVersion` equal to `1` and the exact `algorithm` above. Independently compute SHA-256 over the entire encrypted file and compare its lowercase hex digest and size in bytes to `ciphertextSha256` and `byteLength`. Compare `readTime`, `collectionCount` and `documentCount` with the expected snapshot. Missing parent placeholders do not count as documents.
- The importer checks size and digest before decryption, then compares time and counts with the authenticated payload. A matching checksum alone cannot establish provenance. Check a separately protected inventory, chain of custody and successful read-back before relying on a copy.
- On recipient, destination or export failure, verify public key format, ownership, path, free space, connectivity and project selection. Use a new unused label for a fresh attempt. Both scripts reject unknown or repeated options.
- On authentication, schema or count failure, quarantine the pair and check the original transfer and key generation. Never bypass validation. If the target is populated or its state is uncertain, stop and inspect it. For `Commit failed or unconfirmed. Inspect the emulator before retrying.` check target contents before any retry. Never clear an existing target to bypass a refusal.

## Limits and live-read approval gate

Both tools buffer data in memory. The importer uses one commit with no chunking. Rehearse representative sizes against available RAM, request limits and the 30-second request timeout. Keep other writers out throughout the drill. The empty check is separate from the commit. Create-only preconditions protect existing paths. Field timestamps are preserved, while Firestore regenerates document `createTime` and `updateTime`. Stored reference values are not rewritten to a different project.

The exporter defaults to emulator mode. Its separate `--remote` mode requires an explicit non-demo project, an unset `FIRESTORE_EMULATOR_HOST` and a token on non-interactive standard input. It does not verify token privileges. Require separately reviewed least-privilege read access. Never place tokens in command arguments or logs.

Remote requests bind collection and document pages to the server `readTime` after the initial probe. This has only been tested with a synthetic HTTP fixture. Remote empty-list responses and snapshot duration still need validation. Unexpected page shapes fail closed. Emulator document listing omits `readTime`, so keep fixtures idle. There is no automatic retry or fallback to current remote data.

## Choose a backup strategy

- **Managed schedules plus an encrypted local copy.** If paid billing is separately approved, consider daily or weekly managed backups alongside an independently held encrypted pair. Review retention, restore costs and access before enabling anything. See [managed backups](https://firebase.google.com/docs/firestore/backups) and [billing](https://firebase.google.com/docs/firestore/pricing).
- **Encrypted local copies only.** Assign a primary and a backup operator. Agree on frequency, missed-run alerts, retention and an independent offline copy in another location. Budget for reads, transfer and storage. These scripts provide no scheduler, retention cleanup or monitoring.

For either choice, record maximum acceptable data loss and recovery time, test the retained copies and review access periodically. Never expire the last verified recovery point.

## Incident checklist

1. Notify the owner. Record the incident window, affected scope and last known good point. Preserve evidence and current state. Coordinate an authorized write freeze if needed.
2. Verify the independent inventory, source, key custody, pair integrity and recovery point. Identify legitimate changes after the snapshot that must be reconciled.
3. Review drill evidence, capacity, timing and dependencies outside the archive. Require separate authorization and a protected environment for any handling of live data.
4. Prepare an independent recovery plan with a separate destination, reconciliation checks, rollback criteria, responsibilities and sign-off. Verify permissions, record links, totals and application behavior before any cutover.
5. Stop for explicit owner approval. This guide supplies no live restore procedure.
