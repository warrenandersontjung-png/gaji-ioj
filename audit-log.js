// Keep the allowlist in sync with validAudit in firestore.rules. Only field
// names are recorded, never form values, Auth objects or arbitrary messages.
const fields = [
  'workerName', 'workerType', 'recordMonth', 'defaultGajiPokok', 'uangMakan',
  'insentif', 'kasbonLama', 'potonganKasbon', 'kasbonKantor', 'hasKerajinanBonus',
  'isLombok', 'excludeBaseSalary', 'excludeInsentif', 'excludeKerajinan',
  'inheritCategoryRules', 'metrics', 'rules', 'ruleFlags', 'appliedRules', 'workers', 'workerRules',
  'role', 'displayName', 'allowedCategories', 'status'
];

export function changedFields(before = {}, patch = {}) {
  return fields.filter(key => Object.hasOwn(patch, key) &&
    JSON.stringify(before[key]) !== JSON.stringify(patch[key]));
}

// Call after transaction reads. If validation or authorization fails, the
// entire business operation rolls back. Retries commit just one event.
export function auditWriter(db, { doc, collection, serverTimestamp }, { user, role }) {
  const actorUid = user.uid;
  const actorEmail = user.email;
  return (tx, action, entityType, entityId, before, patch) => {
    tx.set(doc(collection(db, 'audit_logs')), {
      actorUid, actorEmail, actorRole: role, action, entityType, entityId,
      changedFields: changedFields(before, patch), timestamp: serverTimestamp()
    });
  };
}
