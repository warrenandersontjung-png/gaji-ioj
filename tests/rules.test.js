import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  getDocs,
  Timestamp, writeBatch, serverTimestamp
} from 'firebase/firestore';

const PROJECT_ID = 'payroll-tracker-55409';
const OWNER_UID = 'ownerUid';
const OTHER_OWNER_UID = 'owner2Uid';
const ADMIN_UID = 'adminUid';
const OTHER_ADMIN_UID = 'otherAdminUid';
const NO_CATS_ADMIN_UID = 'noCatsAdminUid';
const NOROLE_UID = 'noRoleUid';

const ALLOWED_CAT = 'Admin GPS';
const OTHER_CAT = 'Admin HPZ';

let testEnv;

function validInputPayload(overrides = {}) {
  return {
    workerName: 'Test Worker 1',
    workerType: ALLOWED_CAT,
    recordMonth: '2026-10',
    hasKerajinanBonus: true,
    kasbonKantor: 0,
    metrics: { insentifOverride: 100000 },
    status: 'pending',
    submittedByUid: ADMIN_UID,
    submittedByName: 'Test Admin',
    timestamp: Timestamp.now(),
    ...overrides
  };
}

function validRecordPayload(overrides = {}) {
  return {
    workerName: 'Test Worker 1',
    workerType: ALLOWED_CAT,
    recordMonth: '2026-10',
    defaultGajiPokok: 2000000,
    uangMakan: 500000,
    insentif: 250000,
    hasKerajinanBonus: true,
    kasbonLama: 0,
    potonganKasbon: 0,
    kasbonKantor: 0,
    isLombok: false,
    metrics: { unitCount: 5 },
    submittedBy: 'Test Owner',
    timestamp: Timestamp.now(),
    ...overrides
  };
}

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: '127.0.0.1',
      port: 8080
    }
  });
});

test.after(async () => {
  if (testEnv) await testEnv.cleanup();
});

test.beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'roles', OWNER_UID), {
      role: 'owner',
      displayName: 'Test Owner'
    });
    await setDoc(doc(db, 'roles', OTHER_OWNER_UID), {
      role: 'owner',
      displayName: 'Other Owner'
    });
    await setDoc(doc(db, 'roles', ADMIN_UID), {
      role: 'admin',
      displayName: 'Test Admin',
      allowedCategories: [ALLOWED_CAT]
    });
    await setDoc(doc(db, 'roles', OTHER_ADMIN_UID), {
      role: 'admin',
      displayName: 'Other Admin',
      allowedCategories: [OTHER_CAT]
    });
    await setDoc(doc(db, 'roles', NO_CATS_ADMIN_UID), {
      role: 'admin',
      displayName: 'NoCats'
    });

    await setDoc(doc(db, 'worker_roster', ALLOWED_CAT), {
      category: ALLOWED_CAT,
      workers: ['Test Worker 1']
    });
    await setDoc(doc(db, 'worker_roster', OTHER_CAT), {
      category: OTHER_CAT,
      workers: ['Test Worker 2']
    });
    await setDoc(doc(db, 'default_wages', 'Test Worker 1'), {
      workerName: 'Test Worker 1',
      defaultGajiPokok: 2000000,
      uangMakan: 500000,
      insentif: 250000,
      kasbonLama: 100000,
      potonganKasbon: 50000,
      kasbonKantor: 0
    });
    await setDoc(doc(db, 'payroll_records', 'Test Worker 1__2026-09'), validRecordPayload({
      recordMonth: '2026-09'
    }));
  });
});

test('anonymous user cannot read or write any collection', async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
  await assertFails(getDoc(doc(db, 'default_wages', 'Test Worker 1')));
  await assertFails(getDoc(doc(db, 'payroll_records', 'Test Worker 1__2026-09')));
  await assertFails(getDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10')));
  await assertFails(getDoc(doc(db, 'roles', OWNER_UID)));
  await assertFails(setDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'), validInputPayload()));
});

test('signed-in user with no role doc cannot read anything', async () => {
  const db = testEnv.authenticatedContext(NOROLE_UID).firestore();
  await assertFails(getDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
  await assertFails(getDoc(doc(db, 'default_wages', 'Test Worker 1')));
  await assertFails(getDoc(doc(db, 'payroll_records', 'Test Worker 1__2026-09')));
  await assertFails(getDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10')));
  await assertFails(getDoc(doc(db, 'roles', OWNER_UID)));
});

test('admin cannot read or write default_wages, payroll_records, or write worker_roster', async () => {
  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  await assertFails(getDoc(doc(db, 'default_wages', 'Test Worker 1')));
  await assertFails(getDoc(doc(db, 'payroll_records', 'Test Worker 1__2026-09')));
  await assertFails(setDoc(doc(db, 'default_wages', 'Test Worker 1'), { kasbonLama: 0 }));
  await assertFails(setDoc(doc(db, 'payroll_records', 'Test Worker 1__2026-10'), validRecordPayload()));
  await assertFails(setDoc(doc(db, 'worker_roster', ALLOWED_CAT), {
    category: ALLOWED_CAT,
    workers: ['Test Worker 1', 'New Worker']
  }));
  await assertFails(deleteDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
});

test('admin can read worker_roster in allowedCategories and is denied outside allowedCategories', async () => {
  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  await assertSucceeds(getDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
  await assertFails(getDoc(doc(db, 'worker_roster', OTHER_CAT)));
});

test('admin with no allowedCategories field is denied roster read and input create', async () => {
  const db = testEnv.authenticatedContext(NO_CATS_ADMIN_UID).firestore();
  await assertFails(getDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
  await assertFails(setDoc(
    doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'),
    validInputPayload({ submittedByUid: NO_CATS_ADMIN_UID })
  ));
});

test('admin can get non-existent own-prefixed payroll_inputs doc but cannot get another admin existing input', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(
      doc(ctx.firestore(), 'payroll_inputs', 'Test Worker 2__2026-10'),
      validInputPayload({
        workerName: 'Test Worker 2',
        workerType: OTHER_CAT,
        submittedByUid: OTHER_ADMIN_UID,
        submittedByName: 'Other Admin'
      })
    );
  });

  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  await assertSucceeds(getDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10')));
  await assertFails(getDoc(doc(db, 'payroll_inputs', 'Test Worker 2__2026-10')));
});

test('admin list query on payroll_inputs requires submittedByUid == own uid', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(
      doc(ctx.firestore(), 'payroll_inputs', 'Test Worker 1__2026-10'),
      validInputPayload()
    );
  });

  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  const validQ = query(
    collection(db, 'payroll_inputs'),
    where('recordMonth', '==', '2026-10'),
    where('submittedByUid', '==', ADMIN_UID)
  );
  const invalidQ = query(
    collection(db, 'payroll_inputs'),
    where('recordMonth', '==', '2026-10')
  );

  await assertSucceeds(getDocs(validQ));
  await assertFails(getDocs(invalidQ));
});

test('admin can create valid payroll_inputs in allowedCategories, and is denied for bad ID, wrong uid, finalized, or outside allowedCategories', async () => {
  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  const submit = (inputId, data) => {
    const batch = writeBatch(db);
    batch.set(doc(db, 'payroll_activity', data.workerName), { inputId, updatedAt: serverTimestamp() });
    batch.set(doc(db, 'payroll_inputs', inputId), data);
    return batch.commit();
  };
  const id = 'Test Worker 1__2026-10';
  await assertFails(submit('WRONG_ID', validInputPayload()));
  await assertFails(submit(id, validInputPayload({ submittedByUid: OTHER_ADMIN_UID })));
  await assertFails(submit(id, validInputPayload({ status: 'finalized' })));
  await assertFails(submit('Test Worker 2__2026-10',
    validInputPayload({ workerName: 'Test Worker 2', workerType: OTHER_CAT })));
  await assertSucceeds(submit(id, validInputPayload()));
});

test('admin can update/delete own pending input, cannot change workerName/recordMonth, and cannot update/delete finalized input', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'), validInputPayload());
    await setDoc(doc(db, 'payroll_inputs', 'Test Worker 3__2026-10'), validInputPayload({
      workerName: 'Test Worker 3',
      status: 'finalized'
    }));
  });

  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  await assertSucceeds(updateDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'), {
    kasbonKantor: 50000
  }));
  await assertFails(updateDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'), {
    workerName: 'Changed Name'
  }));
  await assertFails(updateDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'), {
    recordMonth: '2026-11'
  }));
  await assertFails(updateDoc(doc(db, 'payroll_inputs', 'Test Worker 3__2026-10'), {
    kasbonKantor: 10000
  }));
  await assertFails(deleteDoc(doc(db, 'payroll_inputs', 'Test Worker 3__2026-10')));
  await assertSucceeds(deleteDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10')));
});

test('admin cannot write to roles or read another user role doc', async () => {
  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  await assertSucceeds(getDoc(doc(db, 'roles', ADMIN_UID)));
  await assertFails(getDoc(doc(db, 'roles', OWNER_UID)));
  await assertFails(setDoc(doc(db, 'roles', 'newUid'), {
    role: 'admin',
    displayName: 'New',
    allowedCategories: [ALLOWED_CAT]
  }));
});

test('owner can read all collections and set default_wages with merge on non-existent worker', async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  await assertSucceeds(getDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
  await assertSucceeds(getDoc(doc(db, 'default_wages', 'Test Worker 1')));
  await assertSucceeds(getDoc(doc(db, 'payroll_records', 'Test Worker 1__2026-09')));
  await assertSucceeds(getDoc(doc(db, 'roles', ADMIN_UID)));
  await assertSucceeds(getDocs(collection(db, 'payroll_inputs')));

  await assertSucceeds(setDoc(doc(db, 'default_wages', 'Brand New Worker'), {
    kasbonLama: 0,
    kasbonKantor: 0,
    updatedAt: Timestamp.now()
  }, { merge: true }));
});

test('owner payroll_records create/update/delete and worker_roster delete rules', async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  await assertSucceeds(setDoc(
    doc(db, 'payroll_records', 'Test Worker 1__2026-10'),
    validRecordPayload()
  ));
  await assertFails(setDoc(
    doc(db, 'payroll_records', 'NON_MATCHING_ID'),
    validRecordPayload()
  ));
  await assertFails(setDoc(
    doc(db, 'payroll_records', 'Test Worker 3__2026-10'),
    validRecordPayload({ workerName: 'Test Worker 3', kasbonKantor: -10 })
  ));
  await assertFails(setDoc(
    doc(db, 'payroll_records', 'Test Worker 3__2026-10'),
    validRecordPayload({ workerName: 'Test Worker 3', extraField: 123 })
  ));
  await assertFails(setDoc(
    doc(db, 'payroll_records', 'Test Worker 3__2026-10'),
    validRecordPayload({ workerName: 'Test Worker 3', recordMonth: '2026-13' })
  ));
  await assertSucceeds(deleteDoc(doc(db, 'worker_roster', ALLOWED_CAT)));
});

test('owner roles management rules (Phase 11)', async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  await assertSucceeds(setDoc(doc(db, 'roles', 'newAdminUid'), {
    role: 'admin',
    displayName: 'New Admin',
    allowedCategories: [ALLOWED_CAT],
    createdAt: Timestamp.now(),
    createdByUid: OWNER_UID
  }));
  await assertFails(setDoc(doc(db, 'roles', 'badRoleUid'), {
    role: 'owner',
    displayName: 'Fake Owner',
    allowedCategories: []
  }));
  await assertFails(setDoc(doc(db, 'roles', 'badFieldUid'), {
    role: 'admin',
    displayName: 'Bad Field',
    allowedCategories: [],
    unknownField: true
  }));
  await assertFails(updateDoc(doc(db, 'roles', OWNER_UID), { displayName: 'Self Edit' }));
  await assertFails(deleteDoc(doc(db, 'roles', OWNER_UID)));
  await assertFails(updateDoc(doc(db, 'roles', OTHER_OWNER_UID), { displayName: 'Edit Other Owner' }));
  await assertFails(deleteDoc(doc(db, 'roles', OTHER_OWNER_UID)));
  await assertSucceeds(deleteDoc(doc(db, 'roles', OTHER_ADMIN_UID)));
});

test('owner can update legacy payroll_records lacking optional fields and containing sales3Months, but cannot remove workerName or recordMonth', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'payroll_records', 'legacyAutoId1'), {
      workerName: 'Test Worker 4',
      workerType: 'Sales HPZ',
      recordMonth: '2026-09',
      hasKerajinanBonus: false,
      kasbonKantor: 0,
      metrics: { sales3Months: 15000000 },
      submittedBy: 'Test Owner',
      timestamp: Timestamp.now()
    });
  });

  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  await assertSucceeds(updateDoc(doc(db, 'payroll_records', 'legacyAutoId1'), {
    kasbonKantor: 25000
  }));

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'payroll_records', 'legacyAutoId2'), {
      workerName: 'Test Worker 5',
      workerType: 'Sales HPZ',
      recordMonth: '2026-09',
      hasKerajinanBonus: false,
      kasbonKantor: 0,
      metrics: { sales3Months: 5000000 },
      submittedBy: 'Test Owner',
      timestamp: Timestamp.now()
    });
  });

  await assertSucceeds(updateDoc(doc(db, 'payroll_records', 'legacyAutoId2'), {
    metrics: { sales3Months: 6000000 }
  }));

  // Attempting to remove workerName or recordMonth via setDoc without merge (full replacement) must fail
  await assertFails(setDoc(doc(db, 'payroll_records', 'legacyAutoId1'), {
    workerType: 'Sales HPZ',
    recordMonth: '2026-09',
    hasKerajinanBonus: false,
    kasbonKantor: 0,
    metrics: {},
    submittedBy: 'Test Owner',
    timestamp: Timestamp.now()
  }));
  await assertFails(setDoc(doc(db, 'payroll_records', 'legacyAutoId1'), {
    workerName: 'Test Worker 4',
    workerType: 'Sales HPZ',
    hasKerajinanBonus: false,
    kasbonKantor: 0,
    metrics: {},
    submittedBy: 'Test Owner',
    timestamp: Timestamp.now()
  }));
});

test('admin submissions require a matching activity marker and a regular roster member', async () => {
  const db = testEnv.authenticatedContext(ADMIN_UID).firestore();
  const owner = testEnv.authenticatedContext(OWNER_UID).firestore();
  await updateDoc(doc(owner, 'worker_roster', ALLOWED_CAT), {
    workers: ['Test Worker 1', 'Lombok'],
    workerRules: { Lombok: { isLombok: true } }
  });
  await assertFails(setDoc(doc(db, 'payroll_inputs', 'Test Worker 1__2026-10'), validInputPayload()));
  for (const workerName of ['Unknown', 'Lombok']) {
    const inputId = workerName + '__2026-10';
    const batch = writeBatch(db);
    batch.set(doc(db, 'payroll_activity', workerName), { inputId, updatedAt: serverTimestamp() });
    batch.set(doc(db, 'payroll_inputs', inputId), validInputPayload({ workerName }));
    await assertFails(batch.commit());
  }
});

test('invalid wage migration rolls back every roster and wage write', async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  const roster = doc(db, 'worker_roster', ALLOWED_CAT);
  const oldWage = doc(db, 'default_wages', 'Test Worker 1');
  const destination = doc(db, 'default_wages', 'Renamed');
  const batch = writeBatch(db);
  batch.update(roster, { workers: ['Renamed'] });
  batch.set(destination, { workerName: 'Wrong Name', workerType: ALLOWED_CAT, kasbonLama: 100 });
  batch.delete(oldWage);
  await assertFails(batch.commit());
  assert.deepEqual((await getDoc(roster)).data().workers, ['Test Worker 1']);
  assert.equal((await getDoc(oldWage)).exists(), true);
  assert.equal((await getDoc(destination)).exists(), false);
});

test('payroll record identity cannot be changed by an in-place update', async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  const record = doc(db, 'payroll_records', 'Test Worker 1__2026-09');
  await assertFails(updateDoc(record, { workerName: 'Renamed' }));
  await assertFails(updateDoc(record, { workerType: OTHER_CAT }));
  await assertFails(updateDoc(record, { recordMonth: '2026-12' }));
});

function auditContext(uid) {
  return testEnv.authenticatedContext(uid, { email: uid + '@example.test' }).firestore();
}

function createAuditedCategory(db, patch = {}) {
  const batch = writeBatch(db);
  batch.set(doc(db, 'worker_roster', 'NewTeam'), { category: 'NewTeam', workers: [] });
  batch.set(doc(db, 'audit_logs', 'event'), {
    actorUid: OWNER_UID, actorEmail: OWNER_UID + '@example.test', actorRole: 'owner',
    entityType: 'worker_roster', entityId: 'NewTeam', action: 'category.create',
    changedFields: [], timestamp: serverTimestamp(), ...patch
  });
  return batch.commit();
}

test('audit: owner reads, anonymous/admin/unassigned cannot read, nobody can change history', async () => {
  const owner = auditContext(OWNER_UID);
  const anonymous = testEnv.unauthenticatedContext().firestore();
  const admin = auditContext(ADMIN_UID);
  await assertSucceeds(createAuditedCategory(owner));
  const event = doc(owner, 'audit_logs', 'event');
  const stored = (await assertSucceeds(getDoc(event))).data();
  assert.equal(stored.actorUid, OWNER_UID);
  await assertSucceeds(getDocs(collection(owner, 'audit_logs')));
  for (const db of [anonymous, admin, auditContext(NOROLE_UID)]) {
    await assertFails(getDoc(doc(db, 'audit_logs', 'event')));
    await assertFails(getDocs(collection(db, 'audit_logs')));
    await assertFails(setDoc(doc(db, 'audit_logs', 'fake'), stored));
  }
  for (const db of [anonymous, admin, owner, auditContext(OTHER_OWNER_UID)]) {
    const ref = doc(db, 'audit_logs', 'event');
    await assertFails(updateDoc(ref, { entityId: 'tampered' }));
    await assertFails(setDoc(ref, stored));
    await assertFails(deleteDoc(ref));
  }
});

test('audit: spoofed actors, unsafe fields and invalid transitions roll back the associated write', async () => {
  const db = auditContext(OWNER_UID);
  for (const patch of [
    { actorUid: ADMIN_UID }, { actorRole: 'admin' }, { actorEmail: 'other@example.test' },
    { timestamp: Timestamp.fromMillis(1) }, { changedFields: ['password'] }, { token: 'fake' },
    { action: 'category.delete' }, { entityType: 'roles' }, { entityId: 'unrelated' },
    { action: 'unknown' }, { changedFields: null }
  ]) await assertFails(createAuditedCategory(db, patch));
  assert.equal((await getDoc(doc(db, 'worker_roster', 'NewTeam'))).exists(), false);
  assert.equal((await getDocs(collection(db, 'audit_logs'))).empty, true);
});

test('audit: admin may log only the matching pending input mutation', async () => {
  const db = auditContext(ADMIN_UID);
  const input = validInputPayload();
  const id = input.workerName + '__' + input.recordMonth;
  const entry = {
    actorUid: ADMIN_UID, actorEmail: ADMIN_UID + '@example.test', actorRole: 'admin',
    entityType: 'payroll_inputs', entityId: id, action: 'input.create',
    changedFields: [], timestamp: serverTimestamp()
  };
  const submit = patch => {
    const batch = writeBatch(db);
    batch.set(doc(db, 'payroll_activity', input.workerName), { inputId: id, updatedAt: serverTimestamp() });
    batch.set(doc(db, 'payroll_inputs', id), input);
    batch.set(doc(db, 'audit_logs', 'adminEvent'), { ...entry, ...patch });
    return batch.commit();
  };
  await assertFails(submit({ actorRole: 'owner' }));
  await assertFails(submit({ action: 'role.create', entityType: 'roles' }));
  await assertFails(submit({ actorUid: OTHER_ADMIN_UID }));
  await assertSucceeds(submit({}));
  await assertFails(setDoc(doc(db, 'audit_logs', 'replay'), entry));
});

test('audit: payslip edits and roster membership changes require the matching document update', async () => {
  const db = auditContext(OWNER_UID);
  const id = 'Test Worker 1__2026-10';
  await setDoc(doc(db, 'payroll_records', id), validRecordPayload());
  const change = (action, entityType, entityId, patch) => {
    const batch = writeBatch(db);
    batch.update(doc(db, entityType, entityId), patch);
    batch.set(doc(collection(db, 'audit_logs')), {
      actorUid: OWNER_UID, actorEmail: OWNER_UID + '@example.test', actorRole: 'owner',
      action, entityType, entityId, changedFields: Object.keys(patch), timestamp: serverTimestamp()
    });
    return batch.commit();
  };
  await assertFails(change('payroll.create', 'payroll_records', id, { insentif: 1 }));
  await assertSucceeds(change('payroll.edit', 'payroll_records', id, { insentif: 1 }));
  await assertSucceeds(change('roster.add', 'worker_roster', ALLOWED_CAT, { workers: ['Test Worker 1', 'New'] }));
  await assertSucceeds(change('roster.remove', 'worker_roster', ALLOWED_CAT, { workers: ['Test Worker 1'] }));
});

test('offline bindings survive normal edits and clients cannot forge snapshot provenance', async () => {
  const db = testEnv.authenticatedContext(OWNER_UID).firestore();
  const admin = testEnv.authenticatedContext(ADMIN_UID).firestore();
  const link = { employeeId: 'emp_demo', identitySchemaVersion: 1 };
  const path = 'payroll_records/linked';
  await testEnv.withSecurityRulesDisabled(async ctx => {
    const store = ctx.firestore();
    await setDoc(doc(store, path), validRecordPayload(link));
    await setDoc(doc(store, 'payroll_records/frozen'), validRecordPayload({
      ...link, snapshotStatus: 'legacy_snapshot_incomplete', snapshotVersion: 1
    }));
  });
  const ref = doc(db, path);
  await assertSucceeds(updateDoc(ref, { insentif: 42 }));
  await assertFails(updateDoc(doc(admin, path), { insentif: 42 }));
  await assertFails(updateDoc(ref, { employeeId: 'other' }));
  await assertFails(setDoc(ref, validRecordPayload()));
  await assertFails(deleteDoc(ref));
  for (const snapshotStatus of ['complete','legacy_snapshot_verified','review_required','fake']) {
    await assertFails(updateDoc(ref, { snapshotStatus, snapshotVersion: 1 }));
  }
  await assertSucceeds(getDoc(doc(db, 'payroll_records/frozen')));
  await assertFails(updateDoc(doc(db, 'payroll_records/frozen'), { insentif: 0 }));
  await assertFails(setDoc(doc(db, 'payroll_records/Test Worker 1__2026-10'), validRecordPayload(link)));
});
