import { invalidWages, zeroWages } from './wage-cases.js';
import { calculateTotalWage, calculateRuleBreakdown, getEffectiveWorkerConfig, payslipPayload } from '../payroll-utils.js';
import { changeAdmin } from '../team-access.js';
import * as firestore from 'firebase/firestore';
import { payrollStore, editValues, wageKeys } from '../payroll-transactions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} from '@firebase/rules-unit-testing';
import {
  createUserWithEmailAndPassword,
  connectAuthEmulator,
  deleteUser,
  getAuth,
  signInWithEmailAndPassword,
  signOut
} from 'firebase/auth';
import { deleteApp, getApp, getApps, initializeApp } from 'firebase/app';
import {
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where
} from 'firebase/firestore';

const PROJECT_ID = 'demo-overnight';
const HOST = '127.0.0.1';
const AUTH_PORT = 9099;
const FIRESTORE_PORT = 8080;
const FIREBASE_CONFIG = {
  apiKey: 'emulator-test-api-key',
  authDomain: `${PROJECT_ID}.firebaseapp.com`,
  projectId: PROJECT_ID,
  appId: '1:1234567890:web:flow-tests'
};
const TEST_MONTH = '2026-11';
const WAGE_WORKER = 'ZZ Test Worker';
const NO_WAGE_WORKER = 'ZZ No Wage Worker';
const DRIVER_WORKER = 'ZZ Driver Worker';
const OUTSIDE_WORKER = 'ZZ Outside Worker';

let testEnv;
let apps = [];
let fixture;
const ownerActor = () => ({ user: fixture.owner.auth.currentUser, role: 'owner' });

function generatedPassword() {
  return randomBytes(32).toString('base64url');
}

function createClient(name = '[DEFAULT]') {
  const app = name === '[DEFAULT]'
    ? initializeApp(FIREBASE_CONFIG)
    : initializeApp(FIREBASE_CONFIG, name);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${HOST}:${AUTH_PORT}`, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, HOST, FIRESTORE_PORT);
  apps.push(app);
  return { app, auth, db };
}

async function createFixture() {
  await testEnv.clearFirestore();
  const owner = createClient();
  const ownerEmail = `owner-${randomUUID()}@example.test`;
  const ownerPassword = generatedPassword();
  const ownerCredential = await createUserWithEmailAndPassword(owner.auth, ownerEmail, ownerPassword);
  const ownerUid = ownerCredential.user.uid;
  await signOut(owner.auth);

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'roles', ownerUid), {
      role: 'owner',
      displayName: 'Owner'
    });
    await setDoc(doc(db, 'default_wages', WAGE_WORKER), {
      workerName: WAGE_WORKER,
      defaultGajiPokok: 1000000,
      insentif: 300000,
      uangMakan: 200000,
      kasbonLama: 100000,
      potonganKasbon: 40000,
      kasbonKantor: 0,
      updatedAt: serverTimestamp()
    });
    await setDoc(doc(db, 'worker_roster', 'Gudang'), {
      category: 'Gudang',
      workers: [WAGE_WORKER, NO_WAGE_WORKER]
    });
    await setDoc(doc(db, 'worker_roster', 'Driver'), {
      category: 'Driver',
      workers: [DRIVER_WORKER]
    });
  });

  await signInWithEmailAndPassword(owner.auth, ownerEmail, ownerPassword);
  return { owner, ownerEmail, ownerPassword, ownerUid };
}

async function createAdmin({ email = `admin-${randomUUID()}@example.test`, displayName = 'Flow Admin', allowedCategories = ['Gudang'] } = {}) {
  const secondaryAuth = getUserCreatorAuth();
  const password = generatedPassword();
  let newUser;

  try {
    const credential = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    newUser = credential.user;
    await changeAdmin(fixture.owner.db, firestore, newUser.uid, null, {
      role: 'admin',
      displayName,
      email,
      allowedCategories,
      createdAt: serverTimestamp(),
      createdByUid: fixture.ownerUid
    }, ownerActor());
  } catch (error) {
    if (newUser) await deleteUser(newUser);
    throw error;
  } finally {
    await signOut(secondaryAuth);
  }

  return { uid: newUser.uid, email, password, displayName };
}

function getUserCreatorAuth() {
  const creatorApp = getApps().some((app) => app.name === 'user-creator')
    ? getApp('user-creator')
    : initializeApp(FIREBASE_CONFIG, 'user-creator');
  if (!apps.includes(creatorApp)) {
    apps.push(creatorApp);
    connectAuthEmulator(getAuth(creatorApp), `http://${HOST}:${AUTH_PORT}`, { disableWarnings: true });
  }
  return getAuth(creatorApp);
}

function signInAdmin(admin, appName = `admin-${randomUUID()}`) {
  const client = createClient(appName);
  return signInWithEmailAndPassword(client.auth, admin.email, admin.password)
    .then((credential) => ({ ...client, user: credential.user }));
}

function makeInputPayload({ workerName, workerType, submittedByUid, submittedByName, kasbonKantor = 0 }) {
  return {
    workerName,
    workerType,
    recordMonth: TEST_MONTH,
    hasKerajinanBonus: true,
    kasbonKantor,
    metrics: {},
    status: 'pending',
    submittedByUid,
    submittedByName,
    timestamp: serverTimestamp()
  };
}

async function submitAdminInput(db, { workerName, workerType, admin }) {
  const store = payrollStore(db, firestore, { user: getAuth(db.app).currentUser, role: 'admin' });
  return store.submitInput(makeInputPayload({
    workerName, workerType, submittedByUid: admin.uid,
    submittedByName: admin.displayName, kasbonKantor: 25000
  }));
}

function finalizePendingInput(db, id) {
  return payrollStore(db, firestore, ownerActor()).finalize(id);
}

async function deletePayrollRecord(db, recordId, workerName) {
  await runTransaction(db, async (transaction) => {
    const recordRef = doc(db, 'payroll_records', recordId);
    const wageRef = doc(db, 'default_wages', workerName);
    const inputRef = doc(db, 'payroll_inputs', recordId);
    const recordSnap = await transaction.get(recordRef);
    const wageSnap = await transaction.get(wageRef);
    const inputSnap = await transaction.get(inputRef);
    if (!recordSnap.exists()) return;

    const record = recordSnap.data();
    transaction.delete(recordRef);
    if (inputSnap.exists()) transaction.delete(inputRef);
    if (record.potonganKasbon > 0) {
      const wageCfg = wageSnap.exists() ? wageSnap.data() : {};
      const currentLama = wageCfg.kasbonLama || 0;
      transaction.set(wageRef, {
        kasbonLama: currentLama + record.potonganKasbon,
        updatedAt: serverTimestamp()
      }, { merge: true });
    }
  });
}

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: HOST,
      port: FIRESTORE_PORT
    }
  });
});

test.after(async () => {
  if (testEnv) await testEnv.cleanup();
});

test.beforeEach(async () => {
  fixture = await createFixture();
});

test.afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => deleteApp(app)));
});

test('Team create: owner remains signed in and admin reads only assigned category and own role', async () => {
  const admin = await createAdmin();
  assert.equal(fixture.owner.auth.currentUser.uid, fixture.ownerUid);

  const roleSnapshot = await getDoc(doc(fixture.owner.db, 'roles', admin.uid));
  assert.deepEqual(Object.keys(roleSnapshot.data()).sort(), [
    'allowedCategories',
    'createdAt',
    'createdByUid',
    'displayName',
    'email',
    'role'
  ]);
  assert.ok(roleSnapshot.data().createdAt instanceof Timestamp);
  assert.equal(roleSnapshot.data().createdByUid, fixture.ownerUid);

  const adminClient = await signInAdmin(admin);
  const ownRole = await assertSucceeds(getDoc(doc(adminClient.db, 'roles', admin.uid)));
  assert.equal(ownRole.data().role, 'admin');
  assert.deepEqual(ownRole.data().allowedCategories, ['Gudang']);
  await assertSucceeds(getDoc(doc(adminClient.db, 'worker_roster', 'Gudang')));
  await assertFails(getDoc(doc(adminClient.db, 'worker_roster', 'Driver')));
  await assertFails(getDocs(collection(adminClient.db, 'worker_roster')));
  await assertFails(getDoc(doc(adminClient.db, 'default_wages', WAGE_WORKER)));
  await assertFails(getDocs(collection(adminClient.db, 'default_wages')));
  await assertFails(getDoc(doc(adminClient.db, 'payroll_records', `${WAGE_WORKER}__${TEST_MONTH}`)));
  await assertFails(getDocs(collection(adminClient.db, 'payroll_records')));
});

test('Team rollback: rejected role write removes the new Auth account', async () => {
  const secondaryAuth = getUserCreatorAuth();
  const email = `rollback-${randomUUID()}@example.test`;
  const password = generatedPassword();
  const credential = await createUserWithEmailAndPassword(secondaryAuth, email, password);

  await assertFails(setDoc(doc(fixture.owner.db, 'roles', credential.user.uid), {
    role: 'owner',
    displayName: 'Rejected owner',
    email,
    allowedCategories: ['Gudang'],
    createdAt: serverTimestamp(),
    createdByUid: fixture.ownerUid
  }));
  await deleteUser(credential.user);
  await signOut(secondaryAuth);

  const thirdApp = createClient(`rollback-check-${randomUUID()}`);
  await assert.rejects(signInWithEmailAndPassword(thirdApp.auth, email, password));
});

test('Team edit and remove: category access changes and role removal revoke access', async () => {
  const admin = await createAdmin();
  const adminClient = await signInAdmin(admin);

  await updateDoc(doc(fixture.owner.db, 'roles', admin.uid), {
    allowedCategories: ['Driver']
  });
  const editedRole = await getDoc(doc(adminClient.db, 'roles', admin.uid));
  assert.deepEqual(editedRole.data().allowedCategories, ['Driver']);
  await assertSucceeds(getDoc(doc(adminClient.db, 'worker_roster', 'Driver')));
  await assertFails(getDoc(doc(adminClient.db, 'worker_roster', 'Gudang')));

  await deleteDoc(doc(fixture.owner.db, 'roles', admin.uid));
  await assertFails(getDoc(doc(adminClient.db, 'worker_roster', 'Driver')));
  await assertFails(getDoc(doc(adminClient.db, 'default_wages', WAGE_WORKER)));
});

test('Owner limits: cannot create owner roles or edit/delete own role', async () => {
  await assertFails(setDoc(doc(fixture.owner.db, 'roles', `new-owner-${randomUUID()}`), {
    role: 'owner',
    displayName: 'Rejected owner',
    allowedCategories: []
  }));
  await assertFails(updateDoc(doc(fixture.owner.db, 'roles', fixture.ownerUid), {
    displayName: 'Changed Owner'
  }));
  await assertFails(deleteDoc(doc(fixture.owner.db, 'roles', fixture.ownerUid)));
});

test('Admin submit: creates pending input once, queries own inputs, and cannot access another admin input or category', async () => {
  const admin = await createAdmin({ allowedCategories: ['Gudang'] });
  const otherAdmin = await createAdmin({ allowedCategories: ['Driver'], displayName: 'Other Admin' });
  const adminClient = await signInAdmin(admin);
  const otherClient = await signInAdmin(otherAdmin, `other-admin-${randomUUID()}`);

  const inputId = await submitAdminInput(adminClient.db, {
    workerName: WAGE_WORKER,
    workerType: 'Gudang',
    admin
  });
  await assert.rejects(
    submitAdminInput(adminClient.db, { workerName: WAGE_WORKER, workerType: 'Gudang', admin }),
    (error) => error.code === 'duplicate-input'
  );
  const otherInputId = await submitAdminInput(otherClient.db, {
    workerName: DRIVER_WORKER,
    workerType: 'Driver',
    admin: otherAdmin
  });

  const ownInputs = query(
    collection(adminClient.db, 'payroll_inputs'),
    where('recordMonth', '==', TEST_MONTH),
    where('submittedByUid', '==', admin.uid)
  );
  const result = await assertSucceeds(getDocs(ownInputs));
  assert.deepEqual(result.docs.map((snapshot) => snapshot.id), [inputId]);
  await assertFails(getDoc(doc(adminClient.db, 'payroll_inputs', otherInputId)));
  await assertFails(submitAdminInput(adminClient.db, {
    workerName: OUTSIDE_WORKER,
    workerType: 'Driver',
    admin
  }));
  await assertSucceeds(deleteDoc(doc(adminClient.db, 'payroll_inputs', inputId)));
  const deletedInput = await getDoc(doc(adminClient.db, 'payroll_inputs', inputId));
  assert.equal(deletedInput.exists(), false);
});

test('Owner finalize and delete: loan is deducted/restored and missing wage config is handled', async () => {
  const admin = await createAdmin();
  const adminClient = await signInAdmin(admin);
  const wageInputId = await submitAdminInput(adminClient.db, {
    workerName: WAGE_WORKER,
    workerType: 'Gudang',
    admin
  });

  await finalizePendingInput(fixture.owner.db, wageInputId);
  const recordSnapshot = await getDoc(doc(fixture.owner.db, 'payroll_records', wageInputId));
  assert.equal(recordSnapshot.data().workerName, WAGE_WORKER);
  assert.equal(recordSnapshot.data().potonganKasbon, 40000);
  assert.equal(recordSnapshot.data().kasbonLama, 100000);
  const reducedWage = await getDoc(doc(fixture.owner.db, 'default_wages', WAGE_WORKER));
  assert.equal(reducedWage.data().kasbonLama, 60000);
  assert.equal(reducedWage.data().kasbonKantor, 0);
  const finalizedInput = await getDoc(doc(fixture.owner.db, 'payroll_inputs', wageInputId));
  assert.equal(finalizedInput.data().status, 'finalized');
  assert.equal(finalizedInput.data().finalizedRecordId, wageInputId);
  await assert.rejects(
    finalizePendingInput(fixture.owner.db, wageInputId),
    (error) => error.code === 'input-not-pending'
  );

  await deletePayrollRecord(fixture.owner.db, wageInputId, WAGE_WORKER);
  const restoredWage = await getDoc(doc(fixture.owner.db, 'default_wages', WAGE_WORKER));
  assert.equal(restoredWage.data().kasbonLama, 100000);
  assert.equal((await getDoc(doc(fixture.owner.db, 'payroll_records', wageInputId))).exists(), false);
  assert.equal((await getDoc(doc(fixture.owner.db, 'payroll_inputs', wageInputId))).exists(), false);

  const noWageInputId = await submitAdminInput(adminClient.db, {
    workerName: NO_WAGE_WORKER,
    workerType: 'Gudang',
    admin
  });
  assert.equal((await getDoc(doc(fixture.owner.db, 'default_wages', NO_WAGE_WORKER))).exists(), false);
  const db = fixture.owner.db;
  const wageRef = doc(db, 'default_wages', NO_WAGE_WORKER);
  for (const partial of [false, true]) {
    if (partial) await setDoc(wageRef, { workerName: NO_WAGE_WORKER });
    await assert.rejects(finalizePendingInput(db, noWageInputId), /Payroll blocked/);
    assert.equal((await getDoc(doc(db, 'payroll_records', noWageInputId))).exists(), false);
    assert.equal((await getDoc(doc(db, 'payroll_inputs', noWageInputId))).data().status, 'pending');
    assert.equal((await getDoc(wageRef)).exists(), partial);
  }
});

function employeeEdit(overrides = {}) {
  return {
    cat: 'Gudang', name: WAGE_WORKER, newCat: 'Gudang', newName: WAGE_WORKER,
    original: editValues({ defaultGajiPokok: 1000000, insentif: 300000, uangMakan: 200000,
      kasbonLama: 100000, potonganKasbon: 40000 }), draft: {}, ...overrides
  };
}

test('employee edit preserves a concurrent deduction and rejects a stale balance edit', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const wage = doc(db, 'default_wages', WAGE_WORKER);
  await updateDoc(wage, { kasbonLama: 60000 });
  await store.editEmployee(employeeEdit({ draft: { insentif: 400000 } }));
  assert.equal((await getDoc(wage)).data().kasbonLama, 60000);
  await assert.rejects(store.editEmployee(employeeEdit({ draft: { kasbonLama: 200000 } })), /kasbonLama/);
  assert.equal((await getDoc(wage)).data().insentif, 400000);
});

test('rename and move transfer wages and independent flags and block global collisions', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  await updateDoc(doc(db, 'worker_roster', 'Gudang'), { workerRules: { [WAGE_WORKER]: { excludeKerajinan: true } } });
  await assert.rejects(store.editEmployee(employeeEdit({ newName: DRIVER_WORKER.toLowerCase() })), /already exists/);
  const newName = 'New Worker';
  await store.editEmployee(employeeEdit({ newName, newCat: 'Driver' }));
  assert.equal((await getDoc(doc(db, 'default_wages', WAGE_WORKER))).exists(), false);
  assert.equal((await getDoc(doc(db, 'default_wages', newName))).data().kasbonLama, 100000);
  assert.equal((await getDoc(doc(db, 'worker_roster', 'Driver'))).data().workerRules[newName].excludeKerajinan, true);
  assert.deepEqual((await getDoc(doc(db, 'worker_roster', 'Gudang'))).data().workers, [NO_WAGE_WORKER]);
});

test('pending inputs block moves and renames, standalone payroll history blocks renames', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const admin = await createAdmin();
  const client = await signInAdmin(admin);
  const id = await submitAdminInput(client.db, { workerName: WAGE_WORKER, workerType: 'Gudang', admin });
  const rename = () => store.editEmployee(employeeEdit({ newName: 'Another Name' }));
  await assert.rejects(rename(), /Cannot rename/);
  await assert.rejects(store.editEmployee(employeeEdit({ newCat: 'Driver' })), /pending/);
  await store.finalize(id);
  await deleteDoc(doc(db, 'payroll_inputs', id));
  await assert.rejects(rename(), /Cannot rename/);
});

test('finalizer uses current eligibility and fixed rate, ignoring submitted identity and fixed value', async () => {
  const db = fixture.owner.db;
  const admin = await createAdmin();
  const client = await signInAdmin(admin);
  const id = await submitAdminInput(client.db, { workerName: WAGE_WORKER, workerType: 'Gudang', admin });
  await updateDoc(doc(client.db, 'payroll_inputs', id), { metrics: { fixed: 999 }, submittedByName: 'Wrong' });
  const roster = doc(db, 'worker_roster', 'Gudang');
  await updateDoc(roster, { workerRules: { [WAGE_WORKER]: { isLombok: true } } });
  await assert.rejects(finalizePendingInput(db, id), /eligibility/);
  await updateDoc(roster, { workers: [] });
  await assert.rejects(finalizePendingInput(db, id), /belongs/);
  await updateDoc(roster, { workers: [WAGE_WORKER], workerRules: {}, rules: [{ id: 'fixed', type: 'fixed', rate: 100 }] });
  await finalizePendingInput(db, id);
  const record = (await getDoc(doc(db, 'payroll_records', id))).data();
  assert.equal(record.metrics.fixed, 100);
  assert.equal(record.submittedBy, admin.displayName);
});

test('simultaneous case-insensitive renames in separate categories cannot both commit', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const results = await Promise.allSettled([
    store.editEmployee(employeeEdit({ newName: 'Duplicate' })),
    store.editEmployee(employeeEdit({ cat: 'Driver', newCat: 'Driver', name: DRIVER_WORKER,
      newName: 'DUPLICATE', original: editValues() }))
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const rows = await getDocs(collection(db, 'worker_roster'));
  const names = rows.docs.flatMap(row => row.data().workers);
  assert.equal(names.filter(name => name.toLowerCase() === 'duplicate').length, 1);
});

async function rejectInvalidWages(db, wage, record, submit, input) {
  const before = input && (await getDoc(input)).data();
  const audits = async () => (await getDocs(collection(db, 'audit_logs'))).size;
  const count = await audits();
  await testEnv.withSecurityRulesDisabled(async context => {
    const seed = doc(context.firestore(), wage.path);
    for (const settings of invalidWages()) {
      if (settings) await setDoc(seed, settings);
      await assert.rejects(submit(), /Payroll blocked/);
      assert.deepEqual((await getDoc(wage)).data(), settings);
      assert.equal((await getDoc(record)).exists(), false);
      if (input) assert.deepEqual((await getDoc(input)).data(), before);
    }
  });
  assert.equal(await audits(), count);
}

test('admin office loan stays pending without wages and finalizes unchanged after explicit zeros', async () => {
  const db = fixture.owner.db;
  const admin = await createAdmin();
  const client = await signInAdmin(admin);
  const store = payrollStore(client.db, firestore, { user: client.auth.currentUser, role: 'admin' });
  const officeLoan = TEST_MONTH.length;
  const id = await store.submitInput({
    workerName: NO_WAGE_WORKER, workerType: 'Gudang', recordMonth: TEST_MONTH,
    submittedByName: admin.displayName, hasKerajinanBonus: false, metrics: {}, kasbonKantor: officeLoan
  });
  const wage = doc(db, 'default_wages', NO_WAGE_WORKER);
  const input = doc(db, 'payroll_inputs', id);
  const record = doc(db, 'payroll_records', id);
  assert.equal((await getDoc(input)).data().status, 'pending');
  assert.equal((await getDoc(input)).data().kasbonKantor, officeLoan);
  await assertFails(getDoc(doc(client.db, wage.path)));
  const submit = () => finalizePendingInput(db, id);
  await rejectInvalidWages(db, wage, record, submit, input);
  await setDoc(wage, zeroWages);
  await submit();
  const posted = (await getDoc(record)).data();
  assert.equal((await getDoc(input)).data().status, 'finalized');
  assert.equal(posted.kasbonKantor, officeLoan);
  assert.equal(calculateTotalWage(posted), -officeLoan);
  for (const key of wageKeys) assert.equal(posted[key], 0);
});

test('a complete Lombok draft cannot replace missing saved wage settings', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const name = NO_WAGE_WORKER;
  const roster = doc(db, 'worker_roster', 'Gudang');
  await updateDoc(roster, { workerRules: { [name]: { isLombok: true } } });
  const wage = doc(db, 'default_wages', name);
  const record = doc(db, 'payroll_records', name + '__' + TEST_MONTH);
  const complete = zeroWages;
  const submit = () => store.submitLombok({
    workerName: name, month: TEST_MONTH, category: 'Gudang', metrics: {},
    original: editValues(complete), draft: complete, enteredKasbonKantor: 0, submittedBy: 'Owner'
  });
  await rejectInvalidWages(db, wage, record, submit);
  assert.equal((await getDocs(collection(db, 'audit_logs'))).size, 0);
  await setDoc(wage, complete);
  await submit();
  const posted = (await getDoc(record)).data();
  for (const key of wageKeys) assert.equal(posted[key], 0);
  assert.equal(calculateTotalWage(posted), 0);
  assert.equal((await getDocs(collection(db, 'audit_logs'))).size, 1);
});

test('Lombok transaction reads current loan settings and refuses a pending input', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const admin = await createAdmin();
  const client = await signInAdmin(admin);
  const id = await submitAdminInput(client.db, { workerName: WAGE_WORKER, workerType: 'Gudang', admin });
  await updateDoc(doc(db, 'worker_roster', 'Gudang'), { workerRules: { [WAGE_WORKER]: { isLombok: true } } });
  const original = employeeEdit().original;
  const submit = () => store.submitLombok({ workerName: WAGE_WORKER, month: TEST_MONTH, category: 'Gudang',
    metrics: {}, original, draft: { kasbonLama: original.kasbonLama }, enteredKasbonKantor: 0, submittedBy: 'Owner' });
  await assert.rejects(submit(), /pending/);
  await deleteDoc(doc(db, 'payroll_inputs', id));
  await updateDoc(doc(db, 'default_wages', WAGE_WORKER), { kasbonLama: 30000 });
  await submit();
  assert.equal((await getDoc(doc(db, 'payroll_records', id))).data().potonganKasbon, 30000);
  assert.equal((await getDoc(doc(db, 'default_wages', WAGE_WORKER))).data().kasbonLama, 0);
});

test('Team prevents stale edits, stale removals, and assigning deleted categories', async () => {
  const db = fixture.owner.db;
  const admin = await createAdmin();
  const ref = doc(db, 'roles', admin.uid);
  const initial = (await getDoc(ref)).data();
  const update = (previous, patch) => changeAdmin(db, firestore, admin.uid, previous, patch, ownerActor());
  await update(initial, { displayName: 'New name', allowedCategories: ['Driver'] });
  await assert.rejects(update(initial, { displayName: 'Stale', allowedCategories: ['Gudang'] }), /another session/);
  await assert.rejects(update(initial, null), /another session/);
  const current = (await getDoc(ref)).data();
  assert.equal(current.displayName, 'New name');
  await assert.rejects(update(current, { allowedCategories: ['Deleted'] }), /current category/);
  await update(current, null);
  assert.equal((await getDoc(ref)).exists(), false);
});

test('category deletion checks live membership and refuses missing categories', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const ref = doc(db, 'worker_roster', 'Empty');
  await setDoc(ref, { category: 'Empty', workers: [] });
  await updateDoc(ref, { workers: ['New arrival'] });
  await assert.rejects(store.deleteEmptyCategory('Empty'), /Move or remove/);
  assert.deepEqual((await getDoc(ref)).data().workers, ['New arrival']);
  await updateDoc(ref, { workers: [] });
  await store.deleteEmptyCategory('Empty');
  assert.equal((await getDoc(ref)).exists(), false);
  await assert.rejects(store.deleteEmptyCategory('Empty'), /Cannot verify/);
});

test('audit trail commits once per successful operation, including admin submission and owner finalization', async () => {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const admin = await createAdmin();
  const client = await signInAdmin(admin);
  await store.editEmployee(employeeEdit({ draft: { insentif: 350000 } }));
  const input = { workerName: WAGE_WORKER, workerType: 'Gudang', admin };
  const id = await submitAdminInput(client.db, input);
  await assert.rejects(submitAdminInput(client.db, input), /DUPLICATE_INPUT/);
  await store.finalize(id);
  await assert.rejects(store.removePending(id), /no longer pending/);
  await setDoc(doc(db, 'worker_roster', 'Empty'), { category: 'Empty', workers: [] });
  await store.deleteEmptyCategory('Empty');
  const events = (await getDocs(collection(db, 'audit_logs'))).docs.map(d => d.data());
  assert.deepEqual(events.map(e => e.action).sort(),
    ['category.delete', 'employee.edit', 'input.create', 'payroll.finalize', 'role.create']);
  for (const e of events) {
    const actor = e.action === 'input.create' ? client.user : fixture.owner.auth.currentUser;
    assert.equal(e.actorUid, actor.uid);
    assert.equal(e.actorEmail, actor.email);
    assert.equal(e.actorRole, actor === client.user ? 'admin' : 'owner');
    assert.ok(e.timestamp instanceof Timestamp);
  }
  assert.deepEqual(events.find(e => e.action === 'employee.edit').changedFields, ['insentif']);
  assert.equal(events.find(e => e.action === 'payroll.finalize').entityId, id);
  assert.equal(events.find(e => e.action === 'role.create').entityId, admin.uid);
  assert.equal(events.find(e => e.action === 'category.delete').entityId, 'Empty');
  await assertFails(getDocs(collection(client.db, 'audit_logs')));
});

test('failed audit validation rolls back a wage edit and an admin can withdraw their own audited input', async () => {
  const db = fixture.owner.db;
  const invalid = payrollStore(db, firestore, { ...ownerActor(), role: 'admin' });
  await assertFails(invalid.editEmployee(employeeEdit({ draft: { insentif: 555000 } })));
  assert.equal((await getDoc(doc(db, 'default_wages', WAGE_WORKER))).data().insentif, 300000);
  assert.equal((await getDocs(collection(db, 'audit_logs'))).size, 0);
  const admin = await createAdmin();
  const client = await signInAdmin(admin);
  const id = await submitAdminInput(client.db, { workerName: WAGE_WORKER, workerType: 'Gudang', admin });
  await payrollStore(client.db, firestore, { user: client.user, role: 'admin' }).removePending(id);
  const logs = await getDocs(query(collection(db, 'audit_logs'), where('action', '==', 'input.delete')));
  assert.equal(logs.size, 1);
  assert.equal(logs.docs[0].data().actorUid, admin.uid);
});

test('owner payroll pages use stable Firestore cursors, cover an exact multiple and exclude other months', { timeout: 15000 }, async () => {
  const { monthlyPayroll, readHistory, payrollSummary, matchesPayroll } = await import('../payroll-pages.js');
  await testEnv.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    const batch = firestore.writeBatch(db);
    for (let i = 0; i < 53; i++) {
      const recordMonth = i < 50 ? '2026-11' : '2026-10';
      batch.set(doc(db, 'payroll_records', 'row-' + i), {
        workerName: 'Demo ' + i, workerType: i < 32 ? 'Sales' : 'Driver',
        defaultGajiPokok: 1000, recordMonth, appliedRules: [],
        ...(i ? { timestamp: Timestamp.fromMillis(1) } : {})
      });
    }
    await batch.commit();
  });
  const db = fixture.owner.db;
  let resolve, reject;
  const feed = monthlyPayroll(db, firestore, result => {
    if (result.error) reject(result.error);
    if (result.rows) resolve(result.rows);
  });
  function select(month) {
    return new Promise((ok, fail) => { resolve = ok; reject = fail; feed.select(month); });
  }
  try {
    const rows = await select('2026-11');
    assert.equal(new Set(rows.map(row => row.id)).size, 50);
    assert.equal(payrollSummary(rows, {}, {}).netPayroll, 50000);
    assert.equal(matchesPayroll(rows, { category: 'Sales', search: 'demo' }, {}).length, 32);
    assert.equal((await select('2026-10')).length, 3);
    const history = await readHistory(db, firestore, new AbortController().signal, 25);
    assert.equal(history.length, 53);
    assert.equal(new Set(history.map(row => row.id)).size, 53);
  } finally {
    feed.stop();
  }
});

// Run the actual browser transaction without bootstrapping the dashboard DOM.
async function saveLinkedRoster(patch, action) {
  const db = fixture.owner.db;
  const category = 'Linked';
  const initial = {
    category, workers: ['DemoOne', 'DemoTwo'],
    employeeIdsByName: { DemoOne: 'emp_1', DemoTwo: 'emp_2' },
    identitySchemaVersion: 1, workerRules: { DemoOne: { excludeInsentif: true } },
    rules: [{ id: 'units', label: 'Units', type: 'per_unit', rate: 10 }]
  };
  await testEnv.withSecurityRulesDisabled(ctx =>
    setDoc(doc(ctx.firestore(), 'worker_roster', category), initial));

  const source = fs.readFileSync('script.js', 'utf8');
  const transaction = source.match(/^async function saveRosterDoc\([\s\S]*?^\}/m);
  assert.ok(transaction, 'Expected the app roster save handler');
  const save = new Function('db', 'store', 'doc', 'runTransaction', 'serverTimestamp', 'toast',
    '"use strict"; return ' + transaction[0])(
    db, payrollStore(db, firestore, ownerActor()), doc, runTransaction, serverTimestamp, assert.fail
  );
  const result = await save(category, patch);
  assert.equal(result.ok, true);
  const ref = doc(db, 'worker_roster', category);
  const saved = (await firestore.getDocFromServer(ref)).data();
  assert.deepEqual(saved.employeeIdsByName, initial.employeeIdsByName);
  assert.equal(saved.identitySchemaVersion, initial.identitySchemaVersion);
  assert.deepEqual(saved.workerRules, initial.workerRules);
  const logs = await getDocs(collection(db, 'audit_logs'));
  assert.deepEqual(logs.docs.map(d => d.data().action), [action]);
  return { initial, saved };
}

test('saveRosterDoc adds an employee without losing existing identity links', async () => {
  const { initial, saved } = await saveLinkedRoster(
    row => ({ workers: [...row.workers, 'DemoThree'] }), 'roster.add'
  );
  assert.deepEqual(saved.workers, [...initial.workers, 'DemoThree']);
  assert.deepEqual(saved.rules, initial.rules);
});

test('saveRosterDoc changes category rules without losing existing identity links', async () => {
  const bonus = { id: 'bonus', label: 'Bonus', type: 'fixed', rate: 150 };
  const { initial, saved } = await saveLinkedRoster(
    row => ({ rules: [...row.rules, bonus] }), 'category.edit'
  );
  assert.deepEqual(saved.rules, [...initial.rules, bonus]);
  assert.deepEqual(saved.workers, initial.workers);
});

function snapshotScenario() {
  const db = fixture.owner.db;
  const store = payrollStore(db, firestore, ownerActor());
  const { cat, name, original } = employeeEdit();
  const roster = doc(db, 'worker_roster', cat);
  const wage = doc(db, 'default_wages', name);
  const rule = { id: 'synthetic', label: 'Synthetic', type: 'fixed', rate: 1 };
  const frozen = {
    snapshotStatus: 'legacy_snapshot_incomplete',
    legacyDisplay: {
      config: getEffectiveWorkerConfig({ rules: [rule] }, name),
      amounts: { ...zeroWages, kasbonKantor: 0 }
    }
  };
  const seed = (recordMonth, fields) => testEnv.withSecurityRulesDisabled(ctx =>
    setDoc(doc(ctx.firestore(), 'payroll_records', recordMonth), {
      workerName: name, workerType: cat, recordMonth, metrics: {}, ...fields
    }));
  const changeCategory = () => firestore.runTransaction(db, async tx => {
    const before = (await tx.get(roster)).data();
    const after = { ...before, rules: [{ ...rule, id: 'category' }] };
    await store.checkRosterChange(tx, before, after);
    tx.set(roster, after);
  });
  const changeWorker = draft => store.editEmployee(employeeEdit({ draft }));
  const render = async month => {
    const record = (await getDoc(doc(db, 'payroll_records', month))).data();
    const wages = { [name]: (await getDoc(wage)).data() };
    const docs = { [cat]: (await getDoc(roster)).data() };
    const payload = payslipPayload(record, wages, docs);
    return JSON.stringify({ payload, breakdown: calculateRuleBreakdown(payload) });
  };
  return { seed, frozen, changeCategory, changeWorker, render, rule, original, wage, roster, name };
}

test('frozen historical payslip stays byte-identical across worker, wage and category edits', async () => {
  const s = snapshotScenario();
  const month = '2030-12';
  await s.seed(month, s.frozen);
  const before = await s.render(month);
  await s.changeWorker({ rules: [{ ...s.rule, rate: 2 }], insentif: s.original.insentif + 1 });
  assert.equal((await getDoc(s.wage)).data().insentif, s.original.insentif + 1);
  assert.equal((await getDoc(s.roster)).data().workerRules[s.name].rules[0].rate, 2);
  assert.equal(await s.render(month), before);
  await s.changeCategory();
  assert.equal((await getDoc(s.roster)).data().rules.length, 1);
  assert.equal(await s.render(month), before);
});

test('partial and live history block only affected edits with month and field diagnostics', async () => {
  const s = snapshotScenario();
  const { config, amounts } = s.frozen.legacyDisplay;
  await s.seed('2030-11', { ...s.frozen, legacyDisplay: { amounts } });
  await s.seed('2030-12', { ...s.frozen, legacyDisplay: { config, amounts: { ...amounts, insentif: NaN } } });
  const rules = { rules: [s.rule] };
  const wage = { insentif: s.original.insentif + 1 };
  const blocked = details => ({ message: 'Legacy payroll needs these snapshots before editing: ' + details + '.' });
  await assert.rejects(s.changeWorker(rules), blocked('2030-11 (appliedRules)'));
  await assert.rejects(s.changeCategory(), blocked('2030-11 (appliedRules)'));
  await assert.rejects(s.changeWorker(wage), blocked('2030-12 (insentif)'));
  await s.seed('2031-01', {});
  await assert.rejects(s.changeWorker({ ...rules, ...wage }),
    blocked('2030-11 (appliedRules); 2030-12 (insentif); 2031-01 (appliedRules, insentif)'));
  await assert.rejects(s.changeCategory(), blocked('2030-11 (appliedRules); 2031-01 (appliedRules)'));
});
