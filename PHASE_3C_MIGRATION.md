# Phase 3C migration plan

Planning only. This revision contains no production writer, rules changes, new
indexes or app switch. The only rehearsal writer lives in a test bound to
127.0.0.1 and the synthetic demo-phase3c project. Never supply real data to it.

## Offline inventory

From the repository root, use a private terminal. The default input is the
December checkpoint below. The CLI reads local REST JSON only. It prints
aggregates by default and has no apply, restore, network or output-file mode.

```sh
B="$HOME/Backups/gaji-ioj/firestore-2026-12-18T05-18-54-081Z.json"
shasum -a 256 "$B"
node scripts/phase3c-dry-run.js --backup "$B"
node scripts/phase3c-dry-run.js --backup "$B" --plan | shasum -a 256
```

For private review omit the final pipe. Do not commit, host, log or circulate
the plan. Opaque hashes are pseudonyms and can be guessed from a name list.
An exit code of zero means analysis succeeded, not approval to migrate.
Invalid input, missing collections, conflicts and uncertain history must be
resolved before changing affected documents. Independently verify export
completeness. A local file cannot establish which remote documents were omitted.

Input has root, readTime and collections. Each collection has a full name and
documents with full name, typed REST fields, createTime and updateTime.
The analyzer inventories the five legacy identity collections, uses categories
to resolve categoryId, and counts other documents without copying their fields.
It is meant for the legacy and additive layouts, before path replacement.
It cannot establish identity from an already renamed historical display name.

The mapping groups NFKC-normalized, trimmed, whitespace-collapsed lowercase
names. Differing raw spellings, repeated master rows and duplicate membership
require manual review. Two people who used exactly the same name at different
times still require personnel records to distinguish. An unmatched historical
worker may be a former employee. Verify employment dates, category history,
aliases, wage keys and finalized input links. Never silently merge, discard or
reactivate a person. Resolve holds in a private, owner-approved manifest.
An ID proposal does not settle the separate question of historical accuracy.

Each handle is the first 32 hex digits of SHA-256 of UTF-8 JSON.stringify of
the array ["phase3c-v1", root, ...parts]. An identity uses ["identity", key]
as parts. A document uses ["doc", collection, legacyDocumentId, null], with
the zero-based array slot instead of null for a roster member. An orphan
override uses ["override", categoryDocumentId, overrideName]. Recompute these
locally to join the private backup to the plan. Snapshot rows give missing or
invalid fields, proposed ID and disposition. A held identity takes precedence
over missing evidence. Preserve the original order of membership arrays.

## Target schema and invariants

Use a single project-wide immutable ID. For existing records the deterministic
bootstrap candidate is emp_ plus the handle for ["bootstrap", key]. Preserve
validated existing IDs. Freeze the approved map of source paths, aliases and
IDs before any backfill. Never run the name generator for a rename or rehire.
After cutover use fresh random 128-bit IDs for new employees, verify uniqueness
transactionally and never recycle IDs. Retain an inactive employee for history.
Use a private, versioned crosswalk for legacy keys and the approved ID.
Limit the crosswalk to owners and the migration operator.

| Path | Additive stage and final design |
| --- | --- |
| worker_roster/{category} | Retain workers and workerRules temporarily. Add employeeIdsByName for legacy matches, then employeeIds and workerRulesById. Keep scoped display labels for admin lookup. A move atomically updates both memberships and the employee category. |
| workers/{employeeId} | Canonical profile with immutable employeeId, displayName, normalizedName, categoryId, status and schemaVersion. Preserve the old directory document and legacy category mapping. Copy only reviewed profile fields. Keep wages in the owner-only collection. |
| default_wages/{employeeId} | One authoritative settings and outstanding loan document. Add employeeId to legacy rows first. Copy balances once under a version precondition, never deduct a second time. |
| payroll_inputs/{employeeId}__{YYYY-MM} | Immutable employeeId and recordMonth, name/category at submission, metrics, submitter UID, status and stable finalizedRecordId. Resolve pending inputs before moving. |
| payroll_records/{employeeId}__{YYYY-MM} | Immutable employeeId and period, name/category as paid, typed timestamp, author, complete financial snapshot, metrics, flags, rules, calculation version, provenance and reviewed net amount. Renames never rewrite historical labels. |
| audit_logs/{eventId} | Retain immutable random event IDs. New employee-related events include employeeId and stable target keys, plus existing actor and timestamp validation. Preserve all old entries byte-for-field. Use an external crosswalk for legacy references. |

Never populate two copies of a period in the same live query collection.
Use separate owner-only shadow collections during rehearsal. At the final
switch, move old paths to an owner-only archive and replace with the verified
ID paths under a write freeze. If this requires multiple batches, block all
app access until verification finishes. Keep a manifest of source, destination,
archive path, expected preimage and postimage hashes and operation state.
No automatic cleanup of legacy IDs or aliases.

## Evidence and validation gates

1. Resolve identity conflicts, orphan wages, duplicate employee-month pairs,
   missing profiles, missing wage keys, orphan overrides and broken links.
   Review category mismatches as possible historical moves. Reject ambiguous
   ID delimiters or invalid months and validate every destination is vacant
   or matches a previously verified migration result.
2. Preserve complete existing snapshots. For each missing value use only
   dated, approved evidence such as issued payslips, historical policy versions,
   signed exports and loan ledgers. Today's settings and roster are not proof.
   Do not substitute zero, current time or document creation time for missing
   facts. Keep unknowns unresolved. Never replace a valid false, zero or [].
3. Materialize approved appliedRules, all four ruleFlags, base, meal, incentive,
   opening loan, deduction and office loan snapshots. Also verify historical
   metrics, Lombok, bonus eligibility and actual historical bonus amount,
   rounding, calculation version and currency. Phase 3C's structural checks
   alone cannot prove these values. Preserve fixed-rate precedence, incentive
   exclusions and independent diligence flags. Validate the merged rule limit.
4. Compare integer rupiah per record and component, per category, month and
   grand total against preflight and independent evidence. Reconcile remaining
   loans, pending/finalized links and unique IDs. Any discrepancy stops the
   affected batch. Resolve corrections separately with owner approval and
   append-only evidence. Never alter payroll merely to force a match.

## Future rollout and rules review

1. **Checkpoint A.** Archive the actual deployed frontend, rules and indexes,
   operator permissions and release hashes. Take a new coherent readTime
   export of every collection including subcollections. Store protected copies,
   verify hashes, counts and totals, and rehearse recovery in a disposable
   isolated environment. Record the write boundary and approval. Do not rely
   on the December file as a current backup.
2. **Compatibility.** Prepare dual readers behind a reversible feature switch.
   Resolve employeeId first, then exact approved legacy aliases. If both
   representations disagree, block writes. Keep old paths authoritative and
   permit additive fields only after compatible rules and readers are tested.
   Reject stale clients before they can overwrite additive fields. Dry-run
   and owner-review mapping and evidence, then backfill under a write freeze
   or updateTime preconditions with a durable batch journal. Skip verified
   identical rows on retries. Freeze and reconcile again before any cutover.
3. **Checkpoint B.** Freeze application writes, drain pending operations, record
   pending IDs, stop clients and take a fresh verified export immediately before
   switching. Stage and compare ID-keyed shadow data. Switch paths, indexes,
   rules and clients together with access still gated. Confirm role boundaries,
   name uniqueness, duplicate submission guards, loans, monthly cursor paging,
   totals, full exports and concurrent edit behavior. Test both rollback paths.
4. **Checkpoint C.** Capture the verified switched state before reopening.
   Preserve an atomic reverse-compatible journal of every subsequent write,
   including new employees, deletions and loan effects. Keep new renames
   disabled while the old client cannot represent them safely. Enable ID-based
   renames only when reverse mapping is proven. Reopen in stages. Keep old
   readers and backups until reconciliation and explicit cleanup approval.
5. **Cleanup.** Take another verified checkpoint and repeat restore rehearsal
   before removing compatibility fields, archived copies or fallback readers.
   Keep immutable event history and retained rollback evidence.

Rules work for that future release only:

- Update strict key allowlists and validators for workers, roster membership,
  wages, payroll inputs, records and audit events. Reject changed employeeId,
  period, snapshot ownership and unauthorized historical edits. Require the
  key, employee, category membership and submitted data to agree. Do not
  expose the salary-bearing legacy workers directory to admins.
- Replace name-based ID checks, payroll_activity/{name} and finalized links
  with ID-based versions using getAfter for atomic consistency. Preserve
  roster_changes/names and global normalized uniqueness until a transactional
  name reservation registry is verified. Preserve admin scoped input rights,
  owner-only finance, audit reads and universal audit update/delete denial.
- Require an authorized matching event per mutation when cutover clients
  support it. Do not grant browser users a general migration bypass. Protect
  archives and shadow paths by default deny. Test access-call limits, mixed
  client versions and denied writes on emulators. Retain recordMonth queries
  and ID tie-breakers. Review actual query indexes before deployment.

## Rollback runbook for a future authorized migration

1. Stop the job, disable the feature switch and freeze client and privileged
   writes. Preserve logs and export the incident state for reconciliation.
   Identify the last successful batch and its actual deployment hashes.
2. Verify the selected checkpoint's root, readTime, counts and SHA-256 against
   its private manifest. The December 18, 2026 file above has root
   projects/payroll-tracker-55409/databases/(default)/documents, 208 documents
   across 8 collections and SHA-256
   `b0732b557c2aff927518e5448b4f265770c447b69a16e106b8a27b3a2dd77ade`.
   It predates subsequent writes. Use it as a baseline or restore rehearsal
   only unless every later change can be replayed and verified.
3. Restore the selected JSON in an isolated emulator first. This is REST JSON,
   not a managed gcloud export. A separately reviewed restore tool must map
   each relative document path to its typed fields, preserve nested paths,
   references, integer precision and timestamp precision, and exclude server
   metadata from writes. Firestore assigns new createTime/updateTime values.
   This file does not restore Auth users, indexes or rules. Never import a real
   backup into a public preview or the synthetic test suite.
4. Before switch, undo additive batches in reverse order using A or the
   immediate per-write preimages. After switch, restore B's compatible legacy
   layout. For each manifest entry compare the current document hash and
   updateTime with the expected postimage. Restore the full original fields
   at the previous path using a conditional replace. Recreate absent originals
   only with an exists-false precondition. Remove only migration-created copies
   whose contents and version still match the journal. Skip already restored
   rows. Halt on any other change. Never bulk-clear collections or overwrite
   newer business data. Do not remove or rewrite audit events.
5. If reopened, replay only verified post-C business changes once through the
   reverse mapping in commit order, including role updates and loan balances.
   Never rerun payroll finalization. If any new identity, alias or change is
   ambiguous, remain frozen and reconcile manually. Append a rollback event.
6. Restore the archived compatible rules, indexes and frontend under the
   freeze. Recheck path sets, typed fields, loan and payroll totals, period
   links, admin restrictions, audit integrity, pagination and exports against
   the expected checkpoint plus replay. Require owner sign-off before opening.
   No production restore command or migration writer is included in this phase.
