import { invalidWages, zeroWages } from './wage-cases.js';
import test from 'node:test';
import { expect } from '@playwright/test';
import { localApp } from './browser-fixture.js';
import { randomUUID } from 'node:crypto';
import { collection, doc, setDoc, getDocFromServer, getDocs, deleteDoc, Timestamp } from 'firebase/firestore';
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
  await expect(owner.locator('#workerStatus')).toContainText('No record or input');
  await expect(submit).toBeEnabled();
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
    const occupied = doc(db, 'payroll_inputs', id);
    await setDoc(occupied, { status: 'finalized', finalizedRecordId: id });
    await submit.click();
    await expect(owner.locator('#toastHost')).toContainText('already has a payroll input');
    expect((await getDocFromServer(record)).exists()).toBe(false);
    await deleteDoc(occupied);
    await submit.press('Enter');
    await expect(owner.locator('#toastHost')).toContainText('submitted successfully');
    await expect(owner.locator('#lastSubmission')).toContainText(worker);
    const option = owner.locator('#workerName option').filter({ hasText: worker });
    await expect(option).toHaveText(worker + ' — Submitted');
    await owner.selectOption('#workerName', worker);
    await expect(owner.locator('#workerStatus')).toContainText('already has a payroll record');
    await expect(submit).toBeDisabled();
    await owner.locator('#recordMonth').evaluate(input => {
      input.value = input.value === '2031-01' ? '2031-02' : '2031-01';
      input.dispatchEvent(new Event('change'));
    });
    await expect(owner.locator('#workerStatus')).toContainText('No record or input');
    await expect(submit).toBeEnabled();
    await expect(option).toHaveText(worker);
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
  await expect(admin.locator('#toastHost')).toContainText(await admin.inputValue('#recordMonth'));
  await expect(admin.locator('#adminInputsList')).toContainText(worker);
  await expect(admin.locator('#lastSubmission')).toContainText(worker);
  await expect(admin.locator('#workerName option').filter({ hasText: worker })).toHaveText(worker + ' — Pending review');
  await admin.selectOption('#workerName', worker);
  await expect(admin.locator('#workerStatus')).toContainText('pending review');
  await expect(admin.locator('#submitPayrollBtn')).toBeDisabled();
  const oldRowRemoved = await admin.evaluate(() => {
    const filter = document.querySelector('#adminInputsMonthFilter');
    filter.value = filter.value === '2031-01' ? '2031-02' : '2031-01';
    filter.dispatchEvent(new Event('change'));
    return document.querySelector('#adminInputsList').textContent;
  });
  expect(oldRowRemoved).not.toContain(worker);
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
  await owner.click('#addRosterWorker');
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
  await owner.uncheck('#syncDefaults');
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
  return { seed, id, page, row, remove, setWage, read, rejectBadBalances, payroll };
}

for (const action of ['click', 'Enter']) {
  test('payroll row opens the selected payslip via ' + action, async t => {
    const { page, row, payroll } = await loanCase(t);
    await expect(row).not.toHaveAttribute('aria-expanded');
    await page.evaluate(() => {
      window.addEventListener('pagehide', () => {
        sessionStorage.setItem('inlineDetails', String(document.querySelectorAll('.payroll-detail-row, [data-detail-for]').length));
      });
    });
    if (action === 'click') await row.locator('td').first().click();
    else {
      await row.focus();
      await page.keyboard.press('Enter');
    }
    await expect(page).toHaveURL(/worker-detail[.]html$/);
    await expect(page.locator('#workerNameDisplay')).toHaveText(payroll.workerName);
    expect(await page.evaluate(() => sessionStorage.getItem('inlineDetails'))).toBe('0');
  });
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
  const { page, remove, row, read } = await loanCase(t, { potonganKasbon: 0 });
  const tableURL = page.url();
  await remove();
  await expect(row).toHaveCount(0);
  await expect(page).toHaveURL(tableURL);
  expect(await read()).toEqual({ record: undefined, input: undefined, wage: undefined, audits: 1 });
});

test('edit rejects bad balances and underflow atomically but permits an exact zero result', async t => {
  const { page, row, setWage, read, rejectBadBalances, payroll } = await loanCase(t);
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  await page.uncheck('#syncDefaults');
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

test('month move preserves finalized input links and refuses occupied targets before writing', async t => {
  const { page, row, read, seed, id, payroll } = await loanCase(t);
  const target = payroll.recordMonth === '2031-01' ? '2031-02' : '2031-01';
  const targetId = payroll.workerName + '__' + target;
  const before = await read();
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  await page.uncheck('#syncDefaults');
  await page.fill('#editRecordMonth', target);
  const submit = () => page.click('#editForm button[type=submit]');
  await submit();
  await expect(page.locator('#toastHost')).toContainText('source month has a payroll input');
  expect(await read()).toEqual(before);
  await seed(async db => {
    expect((await getDocFromServer(doc(db, 'payroll_records', targetId))).exists()).toBe(false);
    await deleteDoc(doc(db, 'payroll_inputs', id));
    await setDoc(doc(db, 'payroll_inputs', targetId), { ...before.input, recordMonth: target, finalizedRecordId: targetId });
  });
  const unlinked = await read();
  await submit();
  await expect(page.locator('#toastHost')).toContainText('target month has a payroll input');
  expect(await read()).toEqual(unlinked);
  const legacy = randomUUID();
  await seed(async db => {
    await deleteDoc(doc(db, 'payroll_inputs', targetId));
    await setDoc(doc(db, 'payroll_records', legacy), { ...payroll, recordMonth: target });
  });
  await submit();
  await expect(page.locator('#toastHost')).toContainText('already exists for ' + target);
  expect(await read()).toEqual(unlinked);
  await seed(db => deleteDoc(doc(db, 'payroll_records', legacy)));
  await submit();
  await expect(page.locator('#editModal')).toBeHidden();
  expect((await read()).record).toBeUndefined();
  await seed(async db => {
    const moved = (await getDocFromServer(doc(db, 'payroll_records', targetId))).data();
    expect(moved.recordMonth).toBe(target);
    expect(calculateTotalWage(moved)).toBe(calculateTotalWage(payroll));
  });
});

test('month mismatch prevents deleting an unrelated input or changing the loan', async t => {
  const { page, remove, read, seed, id, setWage } = await loanCase(t);
  await setWage(zeroWages);
  const { input } = await read();
  await seed(db => setDoc(doc(db, 'payroll_inputs', id), { ...input, recordMonth: '2001-01' }));
  const before = await read();
  await remove();
  await expect(page.locator('#toastHost')).toContainText('Payroll input does not match');
  expect(await read()).toEqual(before);
});

test('month errors keep malformed history visible but prevent mislabeled exports and deletion', async t => {
  const { page, seed, payroll } = await loanCase(t);
  const workerName = randomUUID();
  await seed(db => setDoc(doc(db, 'payroll_records', randomUUID()), { ...payroll, workerName, recordMonth: '2030-13' }));
  await page.click('#clearPeriodFilterBtn');
  const row = page.locator('#payrollTableBody tr').filter({ hasText: workerName }).first();
  await expect(row).toBeVisible();
  await expect(row).not.toContainText('Jan 2031');
  for (const button of ['#exportExcelBtn', '#downloadAllPayslipsBtn']) {
    await page.click(button);
    const notice = page.locator('#toastHost .toast-error').last();
    await expect(notice).toContainText('Export blocked');
    await notice.evaluate(el => el.remove());
  }
  await row.locator('.delete-btn').click();
  await expect(page.locator('#toastHost')).toContainText('Cannot delete');
  await row.locator('.view-btn').click();
  await expect(page.locator('#periodDisplay')).toHaveText('N/A');
  for (const button of ['#downloadPdfBtn', '#sharePayslipBtn']) {
    await page.click(button);
    await expect(page.locator('#toastHost')).toContainText('Export blocked');
    await page.evaluate(() => document.querySelector('#toastHost').replaceChildren());
  }
});

test('month changes after opening the edit modal prevent a stale save', async t => {
  const { page, seed, row, id, read, payroll } = await loanCase(t);
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  await expect(page.locator('#editModal')).toBeVisible();
  await expect(page.locator('#editRecordMonth')).toHaveValue(payroll.recordMonth);
  const recordMonth = payroll.recordMonth === '2031-01' ? '2031-02' : '2031-01';
  await seed(db => setDoc(doc(db, 'payroll_records', id), { ...payroll, recordMonth }));
  const before = await read();
  await page.click('#editForm button[type=submit]');
  await expect(page.locator('#toastHost')).toContainText('Record changed');
  expect(await read()).toEqual(before);
  await page.reload();
  await page.click('#editRecordBtn');
  await expect(page.locator('#toastHost')).toContainText('Reopen it from payroll');
  await expect(page.locator('#editModal')).toBeHidden();
  expect(await read()).toEqual(before);
});

test('Excel keeps finite earnings including zero and falls back only for absent or non-finite totals', async t => {
  const { login, errors } = await localApp(t);
  const page = await login('owner', 1440);
  const results = await page.evaluate(async () => {
    const { excelTotalEarnings } = await import('./script.js');
    const values = { baseSalary: 3, meal: 2, insentif: -1 };
    return [0, '0', -2, 4.5, null, undefined, NaN, Infinity, -Infinity].map(total =>
      excelTotalEarnings(total, values, 1, 2));
  });
  expect(results).toEqual([0, 0, -2, 4.5, 7, 7, 7, 7, 7]);
  expect(errors).toEqual([]);
});

test('screen and PDF earnings show negative incentives, hide zero and match calculated pay', async t => {
  const { login, errors } = await localApp(t);
  const page = await login('owner', 1440);
  for (const insentif of [-3, 0]) {
    const record = { ...zeroWages, workerName: randomUUID(), workerType: 'Synthetic',
      recordMonth: '2031-01', defaultGajiPokok: 9, uangMakan: 2, insentif,
      appliedRules: [], ruleFlags: {}, metrics: {}, hasKerajinanBonus: false, kasbonKantor: 0 };
    await page.evaluate(data => sessionStorage.setItem('selectedWorker', JSON.stringify(data)), record);
    await page.goto(new URL('/worker-detail.html', page.url()).href);
    const total = calculateTotalWage(record);
    await expect(page.locator('#totalWageDisplay')).toHaveText('Rp ' + total);
    await expect(page.locator('#insentifRow')).toBeVisible({ visible: insentif !== 0 });
    if (insentif) await expect(page.locator('#insentifDisplay')).toHaveText('Rp -3');
    const lines = ['Rp 9', 'Rp 2', ...(insentif ? ['Rp -3'] : [])];
    expect(await page.locator('#gajiPokokDisplay, #uangMakanDisplay, #insentifDisplay:visible').allTextContents()).toEqual(lines);
    expect(lines.reduce((sum, text) => sum + Number(text.slice(3)), 0)).toBe(total);
    await page.evaluate(async data => {
      // Exercise the real template, substituting only the external rasterizer.
      window.html2canvas = async () => document.createElement('canvas');
      await window.exportPayslipImage(data);
    }, record);
    await expect(page.locator('#pdfEarningsBody tr:not(.subtotal) td.right')).toHaveText(lines);
    await expect(page.locator('#pdfEarningsBody .subtotal td.right')).toHaveText('Rp ' + total);
    await expect(page.locator('#pdfNetPay')).toHaveText('Rp ' + total);
  }
  expect(errors).toEqual([]);
});

test('Team scopes previews to the verified owner and fails closed until both reads succeed', async t => {
  const { seed, login, url } = await localApp(t);
  const id = randomUUID();
  await seed(db => setDoc(doc(db, 'roles', id), {
    role: 'admin', displayName: 'Synthetic preview', allowedCategories: ['Synthetic'], extra: 'omit'
  }));
  const page = await login('owner', 1440);
  const team = url + '/team.html';
  const list = page.locator('#rolesList');
  const create = page.locator('#createUserForm button[type=submit]');
  const locked = async () => {
    await expect(create).toBeDisabled();
    await expect(list.locator('button')).toHaveCount(0);
  };
  await page.goto(team);
  await expect(create).toBeEnabled();
  const key = await page.evaluate(() => Object.keys(sessionStorage).find(k => k.startsWith('teamRoles:')));
  const preview = await page.evaluate(k => JSON.parse(sessionStorage.getItem(k)), key);
  expect(preview.find(row => row.id === id).data).toEqual({
    displayName: 'Synthetic preview', role: 'admin', email: '', allowedCategories: ['Synthetic']
  });
  await seed(db => setDoc(doc(db, 'roles', id), {
    role: 'admin', displayName: 'Synthetic fresh', allowedCategories: ['Synthetic']
  }));

  // Hold each real emulator stage independently, without changing application code.
  await page.route(url + '/team-access.js', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('  let start;', `
      const gate = Promise.withResolvers();
      (window.gates ??= {})[stage] = gate;
      await gate.promise;
      let start;`);
    await route.fulfill({response, body});
  });
  const release = stage => page.evaluate(name => window.gates[name].resolve(), stage);
  const open = async () => {
    await page.goto(team, {waitUntil: 'commit'});
    await page.waitForFunction(() => window.gates?.authorization);
    await expect(list).toBeEmpty();
    await expect(page.locator('#newCategoryList')).toBeEmpty();
    await release('authorization');
    await page.waitForFunction(() => window.gates.roles && window.gates.categories);
    await expect(list).toBeVisible();
    await locked();
  };
  await open();
  await expect(list).toContainText('Synthetic preview');
  await release('roles');
  await expect(list).toContainText('Synthetic fresh');
  await locked();
  await release('categories');
  await expect(create).toBeEnabled();
  await expect(list.getByText('Edit', {exact:true})).toBeEnabled();

  await page.evaluate(k => {
    sessionStorage.setItem('teamRoles:other', sessionStorage.getItem(k));
    sessionStorage.removeItem(k);
  }, key);
  await open();
  await expect(list).toContainText('Loading team access');
  await expect(list).not.toContainText('Synthetic fresh');
  await release('roles');
  await page.evaluate(() => window.gates.categories.reject(new Error('offline')));
  await expect(page.locator('#teamMessage')).toContainText('Cannot verify categories');
  await expect(list).toContainText('Synthetic fresh');
  await locked();

  await open();
  await release('categories');
  await page.evaluate(() => window.gates.roles.reject(new Error('offline')));
  await expect(list).toContainText('Could not load team roles');
  await locked();
  await page.click('#exitSessionBtn');
  await page.waitForURL(url + '/index.html');
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(k =>
    k.startsWith('teamRoles:') || k === 'payrollCategoriesCache'))).toEqual([]);
});

test('individual payslip shares the download JPEG, handles cancellation and stays hidden in bulk mode', async t => {
  const { page, row, payroll } = await loanCase(t);
  await row.locator('.view-btn').click();
  const share = page.getByRole('button', {name: 'Share payslip'});
  const download = page.locator('#downloadPdfBtn');
  await expect(share).toBeVisible();
  await page.evaluate(() => {
    window.html2canvas = async () => document.createElement('canvas');
    window.calls = [];
    Object.defineProperties(navigator, {
      canShare: { configurable: true, value: ({ files }) => files.length === 1 && files[0] instanceof File },
      share: { value: async ({ files, title, text }) => {
        const [file] = files;
        window.calls.push({ count: files.length, file: file instanceof File, name: file.name,
          type: file.type, populated: file.size > 0, title, text: text ?? null });
        window.sheet = Promise.withResolvers();
        await window.sheet.promise;
      } }
    });
  });
  const downloads = [];
  page.on('download', item => downloads.push(item.suggestedFilename()));
  const normal = page.waitForEvent('download');
  await download.click();
  const filename = (await normal).suggestedFilename();
  expect(filename).toBe('Slip_Gaji_' + [payroll.workerName, payroll.recordMonth].join('_').replace(/-/g, '_') + '.jpg');
  await page.evaluate(() => document.querySelector('#toastHost').replaceChildren());

  await share.click();
  await page.waitForFunction(() => window.calls.length === 1);
  await expect(share).toBeDisabled();
  await expect(download).toBeDisabled();
  expect(await page.evaluate(() => window.calls)).toEqual([{
    count: 1, file: true, name: filename, type: 'image/jpeg', populated: true, title: 'Payslip', text: null
  }]);
  await page.evaluate(() => window.sheet.resolve());
  await expect(share).toBeEnabled();
  await share.click();
  await page.waitForFunction(() => window.calls.length === 2);
  await page.evaluate(() => window.sheet.reject(new DOMException('Cancelled', 'AbortError')));
  await expect(share).toBeEnabled();
  await expect(page.locator('#toastHost')).toBeEmpty();
  expect(downloads).toEqual([filename]);

  for (const unavailable of [false, true]) {
    await page.evaluate(missing => {
      document.querySelector('#toastHost').replaceChildren();
      Object.defineProperty(navigator, 'canShare', { value: missing ? undefined : () => false });
    }, unavailable);
    const fallback = page.waitForEvent('download');
    await share.click();
    expect((await fallback).suggestedFilename()).toBe(filename);
    await expect(page.locator('#toastHost')).toHaveText("Direct sharing isn't supported in this browser — downloaded the payslip instead.");
  }
  expect(await page.evaluate(() => window.calls.length)).toBe(2);
  await page.goto(page.url() + '?bulkExport=1');
  await page.waitForFunction(() => typeof window.exportPayslipImage === 'function');
  await expect(page.locator('#sharePayslipBtn')).toBeHidden();
});

test('roster rechecks links at removal and still lets owners remove unlinked workers', async t => {
  const { seed, login, errors } = await localApp(t);
  const category = 'Synthetic', linked = randomUUID(), removable = randomUUID();
  const roster = { category, workers: [linked, removable] };
  const ref = db => doc(db, 'worker_roster', category);
  await seed(db => setDoc(ref(db), roster));
  const page = await login('owner', 1440);
  await page.evaluate(() => { location.hash = 'roster'; });
  const row = name => page.locator('#rosterListContainer .roster-worker').filter({ hasText: name });
  const linkedRow = row(linked);
  const message = 'This worker has linked history and cannot be removed from the roster. Leave them out of monthly payroll instead.';

  // Another session links this worker while the owner is confirming removal.
  const employeeIdsByName = { [linked]: randomUUID() };
  const dialog = page.waitForEvent('dialog');
  const click = linkedRow.locator('.remove-worker-btn').click();
  const confirmation = await dialog;
  try {
    await seed(db => setDoc(ref(db), { ...roster, employeeIdsByName }));
  } finally {
    await confirmation.accept();
  }
  await click;
  await expect(page.locator('#toastHost')).toContainText(message);
  await expect(page.locator('#toastHost')).not.toContainText('Permission denied');
  await expect(linkedRow.getByRole('note', { name: 'Linked history · cannot remove' })).toHaveAttribute('title', message);
  await expect(linkedRow.locator('.remove-worker-btn')).toHaveCount(0);
  await expect(linkedRow.locator('.edit-worker-btn')).toBeEnabled();
  await seed(async db => {
    expect((await getDocFromServer(ref(db))).data()).toEqual({ ...roster, employeeIdsByName });
    expect((await getDocs(collection(db, 'audit_logs'))).size).toBe(0);
  });

  page.once('dialog', prompt => prompt.accept());
  await row(removable).locator('.remove-worker-btn').click();
  await expect(row(removable)).toHaveCount(0);
  await seed(async db => {
    expect((await getDocFromServer(ref(db))).data()).toMatchObject({ workers: [linked], employeeIdsByName });
  });
  expect(errors).toEqual([]);
});

test('archive and reactivate update owner, admin and Lombok entry without hiding linked history', async t => {
  const { seed, login, errors } = await localApp(t);
  const category = 'Synthetic', regular = randomUUID(), lombok = randomUUID();
  const workers = [regular, lombok], employeeIdsByName = { [regular]: randomUUID() };
  const roster = db => doc(db, 'worker_roster', category);
  await seed(db => setDoc(roster(db), { category, workers, employeeIdsByName,
    workerRules: { [lombok]: { isLombok: true } } }));
  const owner = await login('owner', 1440);
  const admin = await login('admin', 390);
  const month = await owner.inputValue('#recordMonth');
  const history = { workerName: regular, workerType: category, recordMonth: month, metrics: {},
    employeeId: employeeIdsByName[regular], timestamp: Timestamp.now() };
  await seed(db => setDoc(doc(db, 'payroll_records', regular + '__' + month), history));
  const go = section => owner.evaluate(hash => { location.hash = hash; }, section);
  await go('enter');
  for (const page of [owner, admin]) {
    await page.selectOption('#workerType', category);
    await page.selectOption('#workerName', regular);
  }
  await go('lombok');
  await owner.selectOption('#lombokWorker', lombok);
  const row = name => owner.locator('#rosterListContainer .roster-worker').filter({ hasText: name });
  const entry = async count => {
    for (const page of [owner, admin]) {
      await expect(page.locator('#workerName option').filter({ hasText: regular })).toHaveCount(count);
      await expect(page.locator('#workerName option').filter({ hasText: lombok })).toHaveCount(0);
    }
    await expect(owner.locator('#lombokWorker option').filter({ hasText: lombok })).toHaveCount(count);
  };
  await go('roster');
  await expect(row(regular).getByRole('note', { name: 'Linked history · cannot remove' })).toHaveText('Linked');
  await expect(admin.locator('#showArchived')).toHaveCount(0);
  for (const name of workers) {
    await row(name).getByRole('button', { name: 'Archive', exact: true }).click();
    await expect(row(name)).toHaveCount(0);
  }
  await entry(0);
  await expect(admin.locator('#workerName')).toHaveValue('');
  await expect(owner.locator('#lombokWorker')).toHaveValue('');
  await seed(async db => {
    const saved = (await getDocFromServer(roster(db))).data();
    expect(saved).toMatchObject({ workers, employeeIdsByName, workerRules: {
      [regular]: { inactive: true }, [lombok]: { inactive: true, isLombok: true }
    } });
  });
  await go('table');
  const historical = owner.locator('#payrollTableBody tr').filter({ hasText: regular });
  await expect(historical).toBeVisible();
  await expect(historical).toContainText('Linked history · read only');
  await go('roster');
  await owner.check('#showArchived');
  for (const name of workers) {
    await expect(row(name).locator('.remove-worker-btn')).toHaveCount(0);
    await row(name).getByRole('button', { name: 'Reactivate' }).click();
    await expect(row(name).getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
  }
  await owner.getByRole('radio', { name: 'Active', exact: true }).check();
  await entry(1);
  await expect(row(lombok).locator('.remove-worker-btn')).toBeVisible();
  await seed(async db => {
    expect((await getDocFromServer(roster(db))).data()).toMatchObject({ workers, employeeIdsByName });
    const audits = await getDocs(collection(db, 'audit_logs'));
    expect(audits.docs.filter(d => d.data().action === 'category.edit' &&
      d.data().changedFields.includes('workerRules'))).toHaveLength(4);
  });
  expect(errors).toEqual([]);
});

test('Edit syncs only recurring defaults without copying the opening balance or monthly extras', async t => {
  const { page, row, read, setWage, payroll } = await loanCase(t);
  const kasbonLama = payroll.kasbonLama - payroll.potonganKasbon;
  await setWage({ ...zeroWages, kasbonLama });
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  await expect(page.locator('#syncDefaults')).toBeChecked();
  await page.fill('#editGajiPokok', '7');
  await page.fill('#editUangMakan', '3');
  await page.fill('#editInsentif', '4');
  await page.fill('#editKasbonKantor', '2');
  await page.selectOption('#editKerajinanBonus', 'true');
  await page.click('#editForm button[type=submit]');
  await expect(page.locator('#editModal')).toBeHidden();
  const { record, wage } = await read();
  expect(record).toMatchObject({ kasbonLama: payroll.kasbonLama, hasKerajinanBonus: true, kasbonKantor: 2, metrics: {} });
  expect(wage).toEqual({
    defaultGajiPokok: 7, uangMakan: 3, insentif: 4, potonganKasbon: payroll.potonganKasbon,
    kasbonLama, updatedAt: expect.any(Timestamp)
  });
});

test('one-off edits reconcile only the loan delta and reopening restores default sync', async t => {
  const { page, row, read, setWage, seed, payroll } = await loanCase(t);
  const initial = { ...zeroWages, kasbonLama: payroll.kasbonLama - 1, potonganKasbon: 1 };
  await setWage(initial);
  await row.locator('.view-btn').click();
  const edit = async (fields, sync = false) => {
    await page.click('#editRecordBtn');
    const checkbox = page.getByRole('checkbox', { name: /Also update defaults for future months/ });
    await expect(checkbox).toBeChecked();
    if (!sync) await checkbox.uncheck();
    for (const [key, value] of Object.entries(fields)) await page.fill('#edit' + key, String(value));
    await page.click('#editForm button[type=submit]');
    await expect(page.locator('#editModal')).toBeHidden();
    return read();
  };
  const first = await edit({ GajiPokok: 7, Insentif: 4, UangMakan: 3, KasbonKantor: 2 });
  expect(first.wage).toEqual(initial);
  expect(first.record).toMatchObject({ defaultGajiPokok: 7, insentif: 4, uangMakan: 3, kasbonKantor: 2 });
  expect(await edit({})).toEqual(first);
  expect((await edit({ PotonganKasbon: 2 })).wage).toMatchObject({ ...initial, kasbonLama: initial.kasbonLama - 1 });
  const restored = await edit({ PotonganKasbon: 1 });
  expect(restored.wage).toMatchObject(initial);
  const synced = await edit({}, true);
  expect(synced.wage).toMatchObject({ ...initial, defaultGajiPokok: 7, insentif: 4, uangMakan: 3 });
  expect(synced.audits).toBe(restored.audits + 1);
  const changed = await edit({ PotonganKasbon: 2 }, true);
  expect(changed.wage).toMatchObject({ potonganKasbon: 2, kasbonLama: initial.kasbonLama - 1 });
  await seed(async db => {
    const events = (await getDocs(collection(db, 'audit_logs'))).docs.map(row => row.data());
    expect(events.some(e => e.action === 'employee.edit' && e.changedFields.includes('potonganKasbon'))).toBe(true);
  });
  expect(await edit({})).toEqual(changed);
});

test('stale salary form cannot overwrite a newer opening or deduction', async t => {
  const { page, row, seed, id, read, payroll, setWage } = await loanCase(t);
  await setWage({ ...zeroWages, kasbonLama: payroll.kasbonLama - 1 });
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  await page.fill('#editGajiPokok', '8');
  for (const field of ['kasbonLama', 'potonganKasbon']) {
    await seed(db => setDoc(doc(db, 'payroll_records', id), { ...payroll, [field]: payroll[field] + 1 }));
    const newer = await read();
    await page.click('#editForm button[type=submit]');
    const error = page.locator('#toastHost .toast-error').last();
    await expect(error).toContainText('Kasbon changed in another session');
    expect(await read()).toEqual(newer);
    await error.evaluate(el => el.remove());
  }
});

test('owner carries forward two periods, warns on drift and preserves a confirmed adjustment', async t => {
  const { page, payroll, remove, row, read, setWage, seed } = await loanCase(t);
  const unit = 10 ** 6;
  const prior = new Date(payroll.recordMonth + '-01T00:00:00Z');
  prior.setUTCMonth(prior.getUTCMonth() - 1);
  const recordMonth = prior.toISOString().slice(0, 7);
  await setWage({ ...zeroWages, kasbonLama: 19 * unit - 1, potonganKasbon: 2 * unit });
  await remove();
  await expect(row).toHaveCount(0);
  await seed(db => setDoc(doc(db, 'payroll_records', randomUUID()), {
    ...payroll, recordMonth, kasbonLama: 20 * unit, potonganKasbon: unit
  }));
  // Neither an older nor a future record should determine the opening balance.
  for (const offset of [-2, 1]) {
    const other = new Date(payroll.recordMonth + '-01T00:00:00Z');
    other.setUTCMonth(other.getUTCMonth() + offset);
    await seed(db => setDoc(doc(db, 'payroll_records', randomUUID()), {
      ...payroll, recordMonth: other.toISOString().slice(0, 7)
    }));
  }
  const enter = async () => {
    await page.evaluate(() => { location.hash = 'enter'; });
    await page.selectOption('#workerType', payroll.workerType);
    await page.selectOption('#workerName', payroll.workerName);
    await page.selectOption('#hasKerajinanBonus', 'false');
  };
  await enter();
  const warnings = [];
  const review = async dialog => {
    warnings.push(dialog.message());
    if (warnings.length === 1) await dialog.dismiss();
    else await dialog.accept();
  };
  page.on('dialog', review);
  await page.click('#submitPayrollBtn');
  await expect(page.locator('#toastHost')).toContainText('submitted successfully');
  expect(warnings).toEqual([]);
  expect((await read()).wage.kasbonLama).toBe(17 * unit);
  page.off('dialog', review);
  await page.evaluate(() => { location.hash = 'table'; });
  await remove();
  await expect(row).toHaveCount(0);
  expect((await read()).wage.kasbonLama).toBe(19 * unit);
  await setWage({ ...zeroWages, kasbonLama: 18 * unit, potonganKasbon: 2 * unit });
  await enter();
  page.on('dialog', review);
  await page.click('#submitPayrollBtn');
  await expect.poll(() => warnings.length).toBe(1);
  const money = value => 'Rp ' + (value * unit).toLocaleString('en-US');
  for (const amount of [money(19), money(18), '−' + money(1)]) expect(warnings[0]).toContain(amount);
  expect((await read()).record).toBeUndefined();
  await page.click('#submitPayrollBtn');
  await expect.poll(async () => (await read()).wage.kasbonLama).toBe(16 * unit);
  expect(warnings).toHaveLength(2);
});

test('sync refuses to change an earlier payslip that still depends on defaults', async t => {
  const { page, row, setWage, seed, payroll, read } = await loanCase(t);
  await setWage({ ...zeroWages, kasbonLama: payroll.kasbonLama - 1 });
  const legacy = { ...payroll, recordMonth: '2001-01' };
  delete legacy.insentif;
  await seed(db => setDoc(doc(db, 'payroll_records', randomUUID()), legacy));
  const before = await read();
  await row.locator('.view-btn').click();
  await page.click('#editRecordBtn');
  await page.fill('#editInsentif', '5');
  await expect(page.locator('#syncDefaults')).toBeChecked();
  await page.click('#editForm button[type=submit]');
  await expect(page.locator('#toastHost')).toContainText('Legacy payroll needs');
  expect(await read()).toEqual(before);
});

test('roster search, status, category shortcuts and responsive actions stay scoped to the right worker', async t => {
  const { seed, login, errors } = await localApp(t);
  const linked = 'Sample Alpha', other = 'Sample Beta', archived = 'Retired Alpha';
  const long = 'Synthetic'.repeat(9);
  await seed(async db => {
    for (const [category, workers, settings] of [
      ['Group A', [linked, other], { employeeIdsByName: { [linked]: randomUUID() } }],
      ['Group B', [long, archived], { workerRules: { [archived]: { inactive: true } } }]
    ]) {
      await setDoc(doc(db, 'worker_roster', category), { category, workers, ...settings });
      for (const name of workers) await setDoc(doc(db, 'default_wages', name), zeroWages);
    }
  });
  const page = await login('owner', 1440);
  await page.click('#themeToggleBtn');
  await page.evaluate(() => { location.hash = 'roster'; });
  const rows = page.locator('.roster-worker');
  const row = name => rows.filter({ hasText: name });
  const filter = name => page.getByRole('radio', { name, exact: true });
  const search = page.getByRole('searchbox', { name: 'Search workers by name' });
  await expect(filter('Active')).toBeChecked();
  await expect(page.locator('#rosterSummary')).toHaveText('3 active across 2 categories · 1 archived');
  await expect(rows).toHaveCount(3);
  await expect(row(archived)).toHaveCount(0);
  await expect(row(linked).getByRole('note')).toHaveAccessibleName('Linked history · cannot remove');
  await expect(row(linked).locator('.remove-worker-btn')).toHaveCount(0);
  await expect(row(other).locator('.remove-worker-btn')).toBeVisible();
  const first = page.locator('.roster-card').filter({ hasText: 'Group A' });
  const disclosure = first.locator('.roster-disclosure');
  await disclosure.click();
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(row(linked)).toBeHidden();
  await expect(row(long)).toBeVisible();
  await disclosure.press('Enter');
  await expect(row(linked)).toBeVisible();
  await filter('Archived').check();
  await expect(rows).toHaveCount(1);
  await expect(row(archived).getByText('Reactivate')).toBeVisible();
  await expect(row(archived).locator('.remove-worker-btn')).toHaveCount(0);
  await filter('All').check();
  await expect(rows).toHaveCount(4);
  await search.fill('  ALPHA ');
  await expect(rows).toHaveCount(2);
  await expect(row(linked)).toBeVisible();
  await expect(row(archived)).toBeVisible();
  await page.selectOption('#rosterCategoryFilter', 'Group B');
  await expect(rows).toHaveCount(1);
  await filter('Active').check();
  await expect(page.locator('#rosterListContainer')).toContainText('No workers match');
  await search.clear();
  await page.getByRole('button', { name: '+ Add worker · Group B' }).click();
  await expect(page.locator('#newWorkerCategory')).toHaveValue('Group B');
  await page.getByRole('button', { name: 'Rules · Group B' }).click();
  await expect(page.locator('#ruleCategorySelect')).toHaveValue('Group B');
  await expect(page.locator('#workerPanel')).toBeHidden();
  await page.click('#manageCategories');
  await page.selectOption('#rosterCategoryFilter', 'ALL');
  await filter('All').check();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // The sidebar animates the main content width when crossing the mobile breakpoint.
    await page.locator('.portal-main').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const positions = await rows.evaluateAll(items => items.map(item => {
      const buttons = [...item.querySelectorAll('.roster-actions button')];
      return {
        fits: item.scrollWidth <= item.clientWidth,
        aligned: new Set(buttons.map(b => b.getBoundingClientRect().top)).size === 1,
        edit: item.querySelector('.edit-worker-btn')?.getBoundingClientRect().left,
        toggle: item.querySelector('.roster-toggle').getBoundingClientRect().left
      };
    }));
    expect(positions.filter(p => !p.fits || !p.aligned), String(width)).toEqual([]);
    const active = positions.filter(p => p.edit !== undefined);
    expect(active).toHaveLength(3);
    expect(new Set(active.map(p => p.edit)).size).toBe(1);
    expect(new Set(active.map(p => p.toggle)).size).toBe(1);
    expect(await page.locator('#workerRosterSection').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});
