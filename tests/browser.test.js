import { invalidWages, zeroWages } from './wage-cases.js';
import test from 'node:test';
import { expect } from '@playwright/test';
import { localApp } from './browser-fixture.js';
import { randomUUID } from 'node:crypto';
import { collection, doc, setDoc, getDocFromServer, getDocs, Timestamp } from 'firebase/firestore';
import { calculateTotalWage } from '../payroll-utils.js';

test('Team creates and revokes synthetic access without replacing the owner session', async t => {
  const {seed, login, errors, url} = await localApp(t);
  const category = 'Synthetic';
  await seed(db => setDoc(doc(db, 'worker_roster', category), { category, workers: [] }));
  const owner = await login('owner', 1440);
  await owner.goto(url + '/team.html');
  const label = randomUUID(), password = randomUUID();
  await owner.fill('#newEmail', randomUUID() + '@example.test');
  await owner.fill('#newDisplayName', label);
  await owner.fill('#newPassword', password);
  await owner.fill('#confirmPassword', password);
  await owner.getByRole('checkbox', {name: category}).check();
  await owner.click('#createUserForm button[type=submit]');
  await expect(owner.locator('#teamMessage')).toContainText('Admin account and role created');
  const account = owner.locator('#rolesList article').filter({hasText:label});
  await expect(account).toContainText(category);
  await expect(owner.locator('#newPassword')).toHaveValue('');
  await owner.reload();
  await expect(owner.locator('#activeUserBadge')).toContainText('owner');
  owner.once('dialog', dialog => dialog.accept());
  await account.getByRole('button', {name: /Remove access/}).click();
  await expect(owner.locator('#teamMessage')).toContainText('Role access removed');
  await owner.reload();
  await expect(owner.locator('#rolesList')).toContainText('owner');
  await expect(account).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('mobile owner rejects missing or invalid saved settings and posts explicit zeros', async t => {
  const { seed, login, errors } = await localApp(t);
  const worker = randomUUID(), category = 'Synthetic';
  await seed(db => setDoc(doc(db, 'worker_roster', category), { category, workers: [worker] }));
  const owner = await login('owner', 390);
  await owner.evaluate(() => { location.hash = 'enter'; });
  await owner.selectOption('#workerType', category);
  await owner.selectOption('#workerName', worker);
  await owner.selectOption('#hasKerajinanBonus', 'false');
  const id = worker + '__' + await owner.inputValue('#recordMonth');
  const submit = owner.locator('#submitPayrollBtn');
  await seed(async db => {
    const wage = doc(db, 'default_wages', worker);
    const record = doc(db, 'payroll_records', id);
    for (const settings of invalidWages()) {
      if (settings) await setDoc(wage, settings);
      // Keyboard submission avoids stacking toasts intercepting mobile clicks.
      await submit.press('Enter');
      await expect(submit).toBeEnabled();
      const notice = owner.locator('#toastHost .toast').last();
      await expect(notice).toContainText('Payroll blocked');
      await notice.evaluate(el => el.remove());
      expect((await getDocFromServer(record)).exists()).toBe(false);
      expect((await getDocFromServer(wage)).data()).toEqual(settings);
    }
    expect((await getDocs(collection(db, 'audit_logs'))).size).toBe(0);
    await setDoc(wage, zeroWages);
    await submit.click();
    await expect(owner.locator('#toastHost')).toContainText('submitted successfully');
    const posted = (await getDocFromServer(record)).data();
    expect(posted).toMatchObject(zeroWages);
    expect(calculateTotalWage(posted)).toBe(0);
  });
  expect(errors).toEqual([]);
});

test('admin can send office loan input without seeing owner wage setup errors', async t => {
  const { seed, login, errors } = await localApp(t);
  const category = 'Synthetic', worker = randomUUID();
  await seed(db => setDoc(doc(db, 'worker_roster', category), { category, workers: [worker] }));
  const admin = await login('admin', 390);
  await admin.selectOption('#workerType', category);
  await admin.selectOption('#workerName', worker);
  await admin.selectOption('#hasKerajinanBonus', 'false');
  await admin.fill('#kasbonKantorInput', String(category.length));
  const id = worker + '__' + await admin.inputValue('#recordMonth');
  await admin.click('#submitPayrollBtn');
  await expect(admin.locator('#toastHost')).toContainText('submitted for review');
  const owner = await login('owner', 1440);
  await expect(owner.locator('#pendingInputsList')).toContainText('Payroll blocked');
  await expect(admin.locator('#workerRosterSection')).toHaveCount(0);
  await expect(admin.locator('body')).not.toContainText(/Wage setup incomplete|Payroll blocked/);
  await seed(async db => {
    const input = await getDocFromServer(doc(db, 'payroll_inputs', id));
    expect(input.data()).toMatchObject({ status: 'pending', kasbonKantor: category.length });
    expect((await getDocFromServer(doc(db, 'payroll_records', id))).exists()).toBe(false);
    expect((await getDocFromServer(doc(db, 'default_wages', worker))).exists()).toBe(false);
  });
  expect(errors).toEqual([]);
});

test('posting, correcting and deleting in the UI reconcile the running loan exactly', async t => {
  const { seed, login, errors } = await localApp(t);
  const category = 'Synthetic', worker = randomUUID();
  const base = worker.length, loan = category.length, installment = 2, correction = 3;
  await seed(db => setDoc(doc(db, 'worker_roster', category), { category, workers: [] }));
  const owner = await login('owner', 1440);
  const go = (page, section) => page.evaluate(hash => { location.hash = hash; }, section);
  await go(owner, 'roster');
  await owner.selectOption('#newWorkerCategory', category);
  await owner.fill('#newWorkerName', worker);
  await owner.click('#addWorkerForm button[type=submit]');
  await expect(owner.locator('.edit-worker-btn')).toBeVisible();
  async function submit(page) {
    await go(page, 'enter');
    await page.selectOption('#workerType', category);
    await page.selectOption('#workerName', worker);
    await page.selectOption('#hasKerajinanBonus', 'false');
    await page.click('#submitPayrollBtn');
  }
  const modal = owner.locator('#editWorkerModal');
  const badge = owner.getByText('Wage setup incomplete', { exact: true });
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('Employee added to the roster. Complete wage and loan settings before finalizing payroll.');
  const fields = modal.locator('[data-wage-field]');
  await expect(fields).toHaveCount(5);
  for (const field of await fields.all()) await expect(field).toHaveValue('');
  await owner.uncheck('#workerRuleInherit');
  await owner.click('#saveEditWorkerModalBtn');
  await expect(owner.locator('#editWorkerError')).toContainText('Enter a whole');
  await owner.click('#cancelEditWorkerModalBtn');
  await expect(badge).toBeVisible();
  await submit(owner);
  await expect(owner.locator('#toastHost')).toContainText('Payroll blocked');
  await seed(async db => {
    const wage = doc(db, 'default_wages', worker);
    expect((await getDocFromServer(wage)).exists()).toBe(false);
    await setDoc(wage, { insentif: 0 });
  });
  await go(owner, 'roster');
  await owner.click('.edit-worker-btn');
  await expect(owner.locator('#editWorkerInsentif')).toHaveValue('0');
  await expect(owner.locator('#editWorkerUangMakan')).toHaveValue('');
  await owner.fill('#editWorkerUangMakan', '0');
  await owner.fill('#editWorkerGajiPokok', String(base));
  await owner.fill('#editWorkerKasbonLama', String(loan));
  await owner.fill('#editWorkerPotonganKasbon', String(installment));
  await owner.click('#saveEditWorkerModalBtn');
  await expect(modal).toBeHidden();
  await expect(badge).toHaveCount(0);

  const month = await owner.inputValue('#recordMonth');
  const id = worker + '__' + month;
  const row = owner.locator('#payrollTableBody tr').filter({hasText: worker}).first();
  async function checkBalance(expected, deduction, inputStatus) {
    await seed(async db => {
      const read = async (collection, key) => (await getDocFromServer(doc(db, collection, key))).data();
      expect((await read('default_wages', worker)).kasbonLama).toBe(expected);
      const paid = await read('payroll_records', id);
      if (deduction === undefined) expect(paid).toBeUndefined();
      else {
        expect(paid.kasbonLama).toBe(loan);
        expect(paid.potonganKasbon).toBe(deduction);
        expect(calculateTotalWage(paid)).toBe(base - deduction);
      }
      const input = await read('payroll_inputs', id);
      expect(input?.status).toBe(inputStatus);
      if (inputStatus) expect(input.finalizedRecordId).toBe(id);
    });
  }
  await checkBalance(loan);
  await go(owner, 'table');
  const admin = await login('admin', 390);
  await submit(admin);
  await expect(row).toBeVisible({timeout:10000});
  await checkBalance(loan - installment, installment, 'finalized');

  await row.locator('.view-btn').click();
  await owner.click('#editRecordBtn');
  await owner.fill('#editPotonganKasbon', String(correction));
  await owner.click('#editForm button[type=submit]');
  await expect(owner.locator('#editModal')).toBeHidden();
  await checkBalance(loan - correction, correction, 'finalized');
  await owner.click('#returnBtn');
  owner.once('dialog', dialog => dialog.accept());
  await row.locator('.delete-btn').click();
  await expect(row).toHaveCount(0);
  await checkBalance(loan);

  await submit(owner);
  await go(owner, 'table');
  await expect(row).toBeVisible();
  await checkBalance(loan - installment, installment);
  expect(errors).toEqual([]);
});

test('local login, theme persistence and role navigation at desktop and phone widths', async t => {
  const {login, errors, url} = await localApp(t);
  const owner = await login('owner', 1440);
  await expect(owner.locator('html')).toHaveClass(/light/);
  await expect(owner.locator('[data-section="roster"]')).toBeVisible();
  const admin = await login('admin', 390);
  await expect(admin.locator('html')).not.toHaveClass(/light/);
  await expect(admin.locator('[data-section="roster"]')).toHaveCount(0);
  await expect(admin.locator('#payrollForm')).toBeVisible();
  await owner.goto(url + '/team.html');
  await expect(owner.locator('#rolesList')).toContainText('admin');
  await expect(owner.locator('#rolesList').getByRole('button', { name: 'Edit', exact: true })).toBeEnabled();
  const timings = await owner.evaluate(() => performance.getEntriesByType('measure').map(entry => entry.name));
  expect(timings).toEqual(expect.arrayContaining(['team:authorization','team:categories','team:roles']));
  expect(errors).toEqual([]);
});

// Drive the production UI handlers. Only the synthetic setup and inspection bypass rules.
async function loanCase(t, overrides = {}) {
  const { seed, login, errors } = await localApp(t);
  const page = await login('owner', 1440);
  const name = randomUUID(), category = 'Synthetic';
  const month = await page.inputValue('#recordMonth');
  const id = name + '__' + month;
  const payroll = {
    ...zeroWages, workerName: name, workerType: category, recordMonth: month,
    kasbonLama: category.length, potonganKasbon: 1, kasbonKantor: 0,
    hasKerajinanBonus: false, isLombok: false, metrics: {}, appliedRules: [], ruleFlags: {},
    timestamp: Timestamp.now(), submittedBy: 'Synthetic', ...overrides
  };
  const input = { workerName: name, workerType: category, recordMonth: month,
    status: 'finalized', finalizedRecordId: id };
  await seed(async db => {
    await setDoc(doc(db, 'worker_roster', category), { category, workers: [name] });
    await setDoc(doc(db, 'payroll_inputs', id), input);
    await setDoc(doc(db, 'payroll_records', id), payroll);
  });
  await page.evaluate(() => { location.hash = 'table'; });
  const row = page.locator('#payrollTableBody tr').filter({ hasText: name }).first();
  await expect(row).toBeVisible();
  const remove = async () => {
    page.once('dialog', dialog => dialog.accept());
    await row.locator('.delete-btn').click();
  };
  const setWage = settings => seed(db => setDoc(doc(db, 'default_wages', name), settings));
  async function read() {
    let state;
    await seed(async db => {
      const get = async (path, key) => (await getDocFromServer(doc(db, path, key))).data();
      state = {
        record: await get('payroll_records', id), input: await get('payroll_inputs', id),
        wage: await get('default_wages', name), audits: (await getDocs(collection(db, 'audit_logs'))).size
      };
    });
    return state;
  }
  async function rejectBadBalances(action) {
    for (const settings of [undefined, { insentif: 0 },
      ...[-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1].map(kasbonLama => ({ kasbonLama }))]) {
      if (settings) await setWage(settings);
      const before = await read();
      expect(before.wage).toEqual(settings);
      await action();
      const error = page.locator('#toastHost .toast-error').last();
      await expect(error).toContainText('Loan balance missing or invalid');
      await error.evaluate(el => el.remove());
      expect(await read()).toEqual(before);
    }
  }
  t.after(() => expect(errors).toEqual([]));
  return { page, row, remove, setWage, read, rejectBadBalances, payroll };
}

test('delete preserves record, input and audit on bad balances and restores exactly from zero', async t => {
  const { remove, rejectBadBalances, row, setWage, read, payroll } = await loanCase(t);
  await rejectBadBalances(remove);
  await setWage(zeroWages);
  await remove();
  await expect(row).toHaveCount(0);
  const after = await read();
  expect(after.record).toBeUndefined();
  expect(after.input).toBeUndefined();
  expect(after.wage).toMatchObject({ ...zeroWages, kasbonLama: payroll.potonganKasbon });
  expect(after.audits).toBe(1);
});

test('delete without a deduction needs no wage document and creates none', async t => {
  const { remove, row, read } = await loanCase(t, { potonganKasbon: 0 });
  await remove();
  await expect(row).toHaveCount(0);
  expect(await read()).toEqual({ record: undefined, input: undefined, wage: undefined, audits: 1 });
});

test('edit rejects bad balances and underflow atomically but permits an exact zero result', async t => {
  const { page, row, setWage, read, rejectBadBalances, payroll } = await loanCase(t);
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  const deduction = payroll.potonganKasbon + 1;
  await page.fill('#editPotonganKasbon', String(deduction));
  const submit = () => page.click('#editForm button[type=submit]');
  await rejectBadBalances(submit);
  await setWage(zeroWages);
  const before = await read();
  await submit();
  await expect(page.locator('#toastHost')).toContainText('loan balance negative');
  expect(await read()).toEqual(before);
  await setWage({ ...zeroWages, kasbonLama: 1 });
  await submit();
  await expect(page.locator('#editModal')).toBeHidden();
  const after = await read();
  expect(after.record.potonganKasbon).toBe(deduction);
  expect(after.wage).toMatchObject(zeroWages);
  expect(after.input).toEqual(before.input);
  expect(after.audits).toBe(1);
});

test('linked history visibly explains why Delete and Edit are unavailable', async t => {
  const { page, row } = await loanCase(t, { employeeId: 'synthetic' });
  const note = 'Linked history · read only';
  await expect(row).toContainText(note);
  await expect(row.locator('.delete-btn')).toHaveCount(0);
  await row.locator('.view-btn').click();
  await expect(page.locator('#recordLock')).toBeVisible();
  await expect(page.locator('#recordLock')).toHaveText(note);
  await expect(page.locator('#editRecordBtn')).toBeHidden();
});
