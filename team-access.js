import { auditWriter, changedFields } from './audit-log.js';

// Time only named stages. Never put identity or query results into User Timing.
export async function measureTeam(stage, load, timing = globalThis.performance) {
  let start;
  try {
    start = timing.now();
  } catch {
    return load();
  }
  try {
    return await load();
  } finally {
    try {
      timing.measure('team:' + stage, { start });
    } catch {
      // Optional diagnostics must never replace an authorization or data result.
    }
  }
}

// Show a read-only preview while the independent roster query is outstanding.
// Only expose mutation controls when both server reads succeeded.
export async function loadTeam(categories, roles, render) {
  let waiting = true;
  const roster = measureTeam('categories', categories).finally(() => { waiting = false; });
  const accounts = measureTeam('roles', roles).then(() => {
    if (waiting) render(true);
  });
  const results = await Promise.allSettled([roster, accounts]);
  if (results[1].status === 'fulfilled') render(results[0].status !== 'fulfilled');
  return results;
}

export function splitCategories(selected, current) {
  const valid = new Set(current);
  return {
    active: selected.filter(name => valid.has(name)),
    obsolete: selected.filter(name => !valid.has(name))
  };
}

// Keep Auth creation/rollback outside this callback: Firestore can retry it.
export function changeAdmin(db, sdk, uid, original, changes, actor) {
  const { doc, runTransaction } = sdk;
  const audit = auditWriter(db, sdk, actor);
  return runTransaction(db, async tx => {
    const ref = doc(db, 'roles', uid);
    const current = (await tx.get(ref)).data();
    if (original) {
      if (current?.role !== 'admin' || current.displayName !== original.displayName ||
          current.email !== original.email ||
          JSON.stringify(current.allowedCategories) !== JSON.stringify(original.allowedCategories)) {
        throw new Error('Team access changed in another session. Reload Team to review it before continuing.');
      }
    } else if (current) {
      throw new Error('A role already exists for this account.');
    }

    if (!changes) {
      audit(tx, 'role.delete', 'roles', uid);
      tx.delete(ref);
      return;
    }
    const categories = await Promise.all(changes.allowedCategories.map(name => tx.get(doc(db, 'worker_roster', name))));
    if (!categories.length || categories.some(snap => !snap.exists())) {
      throw new Error('Select at least one current category. Reload Team if a category was deleted.');
    }
    if (original && !changedFields(current, changes).length) return;
    audit(tx, original ? 'role.edit' : 'role.create', 'roles', uid, current, changes);
    if (original) tx.update(ref, changes);
    else tx.set(ref, changes);
  });
}
