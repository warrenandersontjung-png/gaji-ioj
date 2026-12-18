export function splitCategories(selected, current) {
  const valid = new Set(current);
  return {
    active: selected.filter(name => valid.has(name)),
    obsolete: selected.filter(name => !valid.has(name))
  };
}

// Keep Auth creation/rollback outside this callback: Firestore can retry it.
export function changeAdmin(db, { doc, runTransaction }, uid, original, changes) {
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
      tx.delete(ref);
      return;
    }
    const categories = await Promise.all(changes.allowedCategories.map(name => tx.get(doc(db, 'worker_roster', name))));
    if (!categories.length || categories.some(snap => !snap.exists())) {
      throw new Error('Select at least one current category. Reload Team if a category was deleted.');
    }
    if (original) tx.update(ref, changes);
    else tx.set(ref, changes);
  });
}
