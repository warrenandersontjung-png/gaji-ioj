import { validMonth, parseYm, PeriodError } from './payroll-month.js';
import { monthlyPayroll, readHistory, matchesPayroll, payrollSummary, tablePager } from './payroll-pages.js';
import { createEmployeeEditor } from './employee-editor.js';
import { createMetricFields } from './payroll-fields.js';
import { loadExportLibrary } from './export-libraries.js';
/* ==========================================================================
   Payroll Portal — dashboard controller
   ========================================================================== */

import {
  collection, doc, runTransaction,
  query, where, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import * as firestore from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { requireWages, hasCompleteWages, wageKeys, payrollStore, editValues, trustedPayroll } from './payroll-transactions.js';
import { db, requireRole, logout } from "./firebase-init.js";
import { initializeSidebar } from "./sidebar.js";
import {
  BONUS_KERAJINAN,
  slugifyRuleId,
  normalizeRule,
  getEffectiveWorkerConfig,
  getRecordWorkerConfig, recordSettings, payrollLocked, requireLoanBalance, LoanReconciliationError,
  isLombokWorker,
  isKerajinanEligible,
  formatMoney, parseMoney, rupiah, resolveLoan, remainingLoan, payslipPayload,
  calculateRuleBreakdown
} from "./payroll-utils.js";

const $  = (id) => document.getElementById(id);
const on = (el, evt, fn, opts) => el && el.addEventListener(evt, fn, opts);
const state = { user: null, uid: null, role: null, isOwner: false, allowedCategories: [], rosterDocs: {}, roster: {}, wages: {}, records: [], inputs: [], pendingInputs: [] };
let lombokFormDirty = false;
let lombokOriginal = null;
let payrollWagesLoaded = false;
let rosterReady = false;
let monthResult = { loading: true };
let activeMonth;
let historyRequest = null;
let historyResult = null;
let settingsError = false;
const pager = tablePager();
const pendingInputQueue = [];
const queuedPendingInputIds = new Set();
const processingPendingInputIds = new Set();
const pendingInputAttention = new Map();
let pendingInputQueueRunning = false;

const nf = new Intl.NumberFormat('en-US');

function toast(message, type = 'info', ms = 3600) {
  const host = $('toastHost'); if (!host) return;
  const el = document.createElement('div'); el.className = `toast toast-${type}`; el.textContent = message; host.appendChild(el);
  setTimeout(() => { el.classList.add('leaving'); el.addEventListener('animationend', () => el.remove(), { once: true }); }, ms);
}

const THEME_KEY = 'payrollTheme';
function applyTheme(theme) {
  const light = theme === 'light'; document.documentElement.classList.toggle('light', light);
  $('themeIconSun')?.classList.toggle('hidden', !light); $('themeIconMoon')?.classList.toggle('hidden', light);
}
applyTheme(document.documentElement.classList.contains('light') ? 'light' : 'dark');
$('themeToggleBtn')?.addEventListener('click', () => { const next = document.documentElement.classList.contains('light') ? 'dark' : 'light'; try { localStorage.setItem(THEME_KEY, next); } catch (_) { /* ignore */ } applyTheme(next); });

document.addEventListener('input', (e) => { if (e.target instanceof HTMLInputElement && e.target.classList.contains('money-input')) e.target.value = formatMoney(e.target.value); });
function debounce(fn, wait = 180) { let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); }; }

function getAllCategories() {
  return Object.keys(state.rosterDocs).sort((a, b) => a.localeCompare(b));
}

function getAvailableCategories() {
  return state.isOwner ? getAllCategories() : state.allowedCategories.slice();
}

function isArchived(category, name) {
  return state.rosterDocs[category]?.workerRules?.[name]?.inactive === true;
}

function getLombokWorkers() {
  const list = [];
  Object.entries(state.rosterDocs).forEach(([cat, docData]) => {
    const workers = Array.isArray(docData?.workers) ? docData.workers : [];
    workers.forEach((name) => {
      if (getEffectiveWorkerConfig(docData, name).isLombok) {
        list.push({ name, category: cat });
      }
    });
  });
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

function getLombokNames() {
  return new Set(getLombokWorkers().map((w) => w.name));
}

function getLombokCategory(name) {
  return getLombokWorkers().find((w) => w.name === name)?.category || '';
}

function fillCategorySelect(select, { includeAll = false, allLabel = 'All Categories', categories = [] } = {}) {
  if (!select) return;
  const prev = select.value;
  select.replaceChildren();
  if (includeAll) select.appendChild(new Option(allLabel, 'ALL', false, true));
  categories.forEach((c) => select.appendChild(new Option(c, c)));
  if (prev && Array.from(select.options).some((o) => o.value === prev)) select.value = prev;
}

function refreshCategorySelects() {
  const allCats = getAllCategories();
  const availCats = getAvailableCategories();
  fillCategorySelect($('newWorkerCategory'), { categories: allCats });
  const editCategory = $('editWorkerCategory');
  const selected = editCategory?.value;
  fillCategorySelect(editCategory, { categories: allCats });
  if ($('editWorkerModal')?.open && selected && !allCats.includes(selected)) {
    editCategory.value = '';
    editor?.categoryRemoved();
  }
  fillCategorySelect($('rosterCategoryFilter'), { includeAll: true, categories: allCats });
  fillCategorySelect($('ruleCategorySelect'), { categories: allCats });
  fillCategorySelect($('workerType'), { categories: availCats });

  const tableSel = $('tableCategoryFilter');
  if (tableSel) {
    const prev = tableSel.value;
    tableSel.replaceChildren(new Option('All Categories', 'ALL', false, true));
    allCats.forEach((c) => tableSel.appendChild(new Option(c, c)));
    const sep = new Option('──────────', 'SEP'); sep.disabled = true;
    tableSel.appendChild(sep);
    tableSel.appendChild(new Option('★ Lombok Workers (Owner only)', 'LOMBOK'));
    syncPayrollCategoryOptions();
    if (prev && !Array.from(tableSel.options).some(o => o.value === prev)) {
      tableSel.add(new Option(prev, prev));
    }
    if (prev) tableSel.value = prev;
  }
}

const params = new URLSearchParams(window.location.search);
const { user, role, displayName, allowedCategories } = await requireRole(['owner', 'admin']);
const store = payrollStore(db, firestore, { user, role });
state.user = displayName;
state.uid = user.uid;
state.role = role;
state.isOwner = role === 'owner';
state.allowedCategories = Array.isArray(allowedCategories) ? allowedCategories : [];
document.body.classList.remove('hidden');

$('activeUserBadge').textContent = state.isOwner ? `${displayName} · Owner` : `${displayName} · Admin`;
$('exitSessionBtn').addEventListener('click', () => { logout(); });

fillCategorySelect($('workerType'), { categories: getAvailableCategories() });

(function applyRolePermissions() {
  if (state.isOwner) {
    $('ownerSection')?.classList.remove('hidden');
    $('lombokFormSection')?.classList.remove('hidden');
    $('adminInputsSection')?.remove();
  } else {
    $('overviewSection')?.remove();
    $('ownerSection')?.remove();
    $('lombokFormSection')?.remove();
    $('pendingInputsSection')?.remove();
    $('workerRosterSection')?.remove();
    $('adminInputsSection')?.classList.remove('hidden');
    if (state.allowedCategories.length === 0) {
      $('payrollForm')?.classList.add('hidden');
      const msg = document.createElement('p');
      msg.id = 'noCategoriesMessage';
      msg.className = 'rounded-2xl border border-warn/40 bg-warn/10 p-5 text-sm font-medium text-warn';
      msg.textContent = 'No categories are assigned to your account. Please contact the owner to configure your access.';
      $('payrollForm')?.parentElement?.appendChild(msg);
    }
  }
  $('adminFormSection')?.classList.remove('hidden');
})();

const FILTER_STATE_KEY = 'payrollFilters';
function readFilterState() { try { const raw = sessionStorage.getItem(FILTER_STATE_KEY); return raw ? JSON.parse(raw) : null; } catch (_) { return null; } }
function writeFilterState() {
  const p = $('tablePeriodFilter'), c = $('tableCategoryFilter'), s = $('tableSearchInput'), t = $('tableContent'), f = $('filterToolbar');
  if (!p || !c || !s || !t || !f) return;
  try { sessionStorage.setItem(FILTER_STATE_KEY, JSON.stringify({ period: p.value, category: c.value, search: s.value, tableCollapsed: t.classList.contains('is-collapsed'), filterCollapsed: f.classList.contains('is-collapsed') })); } catch (_) { /* ignore */ }
}
function applySavedFilterState() {
  const s = readFilterState(); if (!s) return;
  if ($('tablePeriodFilter') && typeof s.period === 'string') $('tablePeriodFilter').value = s.period;
  const category = $('tableCategoryFilter');
  if (category && typeof s.category === 'string' && s.category) {
    if (!Array.from(category.options).some(o => o.value === s.category)) category.add(new Option(s.category, s.category));
    category.value = s.category;
  }
  if ($('tableSearchInput') && typeof s.search === 'string') $('tableSearchInput').value = s.search;
  if ($('tableContent')) $('tableContent').classList.toggle('is-collapsed', !!s.tableCollapsed);
  if ($('filterToolbar')) $('filterToolbar').classList.toggle('is-collapsed', !!s.filterCollapsed);
}
applySavedFilterState();

(function setDefaultMonth() {
  const now = new Date(); const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if ($('recordMonth')) $('recordMonth').value = ym; if ($('lombokRecordMonth')) $('lombokRecordMonth').value = ym;
  if ($('overviewMonthFilter') && !$('overviewMonthFilter').value) $('overviewMonthFilter').value = ym;
  if ($('tablePeriodFilter') && !$('tablePeriodFilter').value) $('tablePeriodFilter').value = ym;
  if (state.isOwner) {
    activeMonth = ym;
    $('overviewMonthFilter').value = $('tablePeriodFilter').value;
  }
  if ($('adminInputsMonthFilter') && !$('adminInputsMonthFilter').value) $('adminInputsMonthFilter').value = ym;
})();

function bindCollapsible(triggers, panel, chevron, labelEl, onToggle) {
  if (!panel) return null; const list = triggers.filter(Boolean); if (list.length === 0) return null;
  let collapsed = panel.classList.contains('is-collapsed');
  const render = () => { panel.style.display = collapsed ? 'none' : ''; panel.classList.toggle('is-collapsed', collapsed); if (chevron) chevron.style.transform = collapsed ? 'rotate(-90deg)' : 'rotate(0deg)'; if (labelEl) labelEl.textContent = collapsed ? 'Expand' : 'Minimise'; list.forEach((el) => { if (el.hasAttribute('aria-expanded')) el.setAttribute('aria-expanded', String(!collapsed)); }); };
  const toggle = () => { collapsed = !collapsed; render(); if (typeof onToggle === 'function') onToggle(); };
  list.forEach((el) => { el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggle(); }); });
  render(); return { toggle, isCollapsed: () => collapsed };
}
bindCollapsible([$('toggleLombokBtn')], $('lombokContent'), $('lombokChevron'), $('lombokToggleLabel'));
bindCollapsible([$('toggleAdminBtn')], $('adminContent'), $('adminChevron'), $('adminToggleLabel'));

const tableCtl = bindCollapsible([$('toggleTableBtn'), $('toggleTableTitleArea')], $('tableContent'), $('tableChevron'), $('tableToggleLabel'), writeFilterState);
const filterToolbar = $('filterToolbar'); const filterChevron = $('filterChevron');
if (filterToolbar && $('toggleFilterBtn')) {
  let filterCollapsed = filterToolbar.classList.contains('is-collapsed');
  const renderFilter = () => { filterToolbar.style.display = filterCollapsed ? 'none' : ''; filterToolbar.classList.toggle('is-collapsed', filterCollapsed); if (filterChevron) filterChevron.style.transform = filterCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)'; $('toggleFilterBtn').setAttribute('aria-expanded', String(!filterCollapsed)); };
  $('toggleFilterBtn').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (tableCtl && tableCtl.isCollapsed()) tableCtl.toggle(); filterCollapsed = !filterCollapsed; renderFilter(); writeFilterState(); });
  renderFilter();
}

const workerTypeSelect = $('workerType'); const workerSelect = $('workerName');
const regularFields = createMetricFields($('dynamicInputs'), '', rupiah);
const lombokFields = createMetricFields($('lombokDynamicInputs'), 'lombok_', rupiah);

const lastSubmissionKey = `lastPayrollSubmission:${state.uid}`;
const lastSubmission = $('lastSubmission');
lastSubmission.textContent = 'No submissions yet in this tab.';
try {
  lastSubmission.textContent = sessionStorage.getItem(lastSubmissionKey) || lastSubmission.textContent;
} catch { /* Storage may be disabled. */ }

let checkVersion = 0;
let savingPayroll = false;
let selectionBlocked = false;

function showWorkerStatus(message, blocked, warning = false) {
  const status = $('workerStatus');
  status.textContent = message;
  status.classList.toggle('hidden', !message);
  status.classList.toggle('text-danger', warning);
  status.classList.toggle('text-fg-soft', !warning);
  selectionBlocked = blocked;
  $('submitPayrollBtn').disabled = savingPayroll || blocked;
}

async function checkWorkerSubmission(workerName, month) {
  const version = ++checkVersion;
  if (!workerName || !validMonth(month)) return showWorkerStatus('', false);
  showWorkerStatus('Checking submissions…', true);
  try {
    const [input, records] = await Promise.all([
      firestore.getDocFromServer(doc(db, 'payroll_inputs', `${workerName}__${month}`)),
      state.isOwner ? firestore.getDocsFromServer(query(collection(db, 'payroll_records'),
        where('workerName', '==', workerName), where('recordMonth', '==', month))) : null
    ]);
    if (version !== checkVersion) return;
    const period = monthShort(month);
    if (records && !records.empty) {
      showWorkerStatus(`${workerName} already has a payroll record for ${period}.`, true, true);
    } else if (input.exists()) {
      const result = input.data().status === 'pending' ? 'is pending review' : 'was already submitted';
      showWorkerStatus(`${workerName} · ${period} — input ${result}.`, true, true);
    } else {
      showWorkerStatus(state.isOwner ? `No record or input for ${workerName} in ${period}.`
        : `You have no submission for ${workerName} in ${period}. Only your own submissions are visible.`, false);
    }
  } catch (error) {
    if (version !== checkVersion) return;
    if (!state.isOwner && error.code === 'permission-denied') {
      showWorkerStatus('This input is private or unavailable. Ask the owner to check this worker and month.', true, true);
    } else {
      showWorkerStatus('Could not check this worker. Submitting will retry the check.', false, true);
    }
  }
}

function renderDynamicInputs() {
  watchSubmissionList();
  checkWorkerSubmission(workerSelect.value, $('recordMonth').value);
  const cat = workerTypeSelect.value; const w = workerSelect.value;
  if ($('punctualityBlock')) $('punctualityBlock').classList.remove('hidden');
  regularFields.render(w, $('recordMonth').value, getEffectiveWorkerConfig(state.rosterDocs[cat], w));
}

function renderLombokDynamicInputs() {
  if (!$('lombokWorker')) return;
  const w = $('lombokWorker').value;
  const cat = getLombokCategory(w);
  $('lombokCategoryDisplay').textContent = cat || '—';
  lombokFields.render(w, $('lombokRecordMonth').value, getEffectiveWorkerConfig(state.rosterDocs[cat], w));
}

let submissionList;

function stopSubmissionList() {
  submissionList?.stops.forEach(stop => stop());
  submissionList = null;
}

function labelWorkerOptions() {
  const list = submissionList;
  const hint = $('workerListHint');
  hint.textContent = !list ? 'Choose a valid payroll month.'
    : list.failed ? 'Submission labels unavailable. Select a worker to check.'
    : !list.inputs || !list.records ? 'Checking monthly submissions…'
    : state.isOwner ? '' : 'Labels show only your own submissions.';
  hint.classList.toggle('hidden', !hint.textContent);
  for (const option of workerSelect.options) {
    const name = option.value;
    if (!name) continue;
    const status = list?.records?.has(name) ? 'Submitted' : list?.inputs?.get(name);
    const label = status ? name + ' — ' + status : name;
    if (option.textContent !== label) option.textContent = label;
  }
}

function watchSubmissionList() {
  const month = $('recordMonth').value;
  if (submissionList?.month === month) return;
  stopSubmissionList();
  if (!validMonth(month)) return labelWorkerOptions();
  const list = { month, stops: [], records: state.isOwner ? null : new Set() };
  submissionList = list;
  labelWorkerOptions();
  function watch(source, apply) {
    list.stops.push(onSnapshot(source, snap => {
      if (submissionList !== list) return;
      apply(snap.docs);
      labelWorkerOptions();
    }, () => {
      if (submissionList !== list) return;
      list.failed = true;
      labelWorkerOptions();
    }));
  }
  const period = where('recordMonth', '==', month);
  const scope = state.isOwner ? [] : [where('submittedByUid', '==', state.uid)];
  watch(query(collection(db, 'payroll_inputs'), period, ...scope), docs => {
    list.inputs = new Map(docs.map(row => {
      const input = row.data();
      return [input.workerName, input.status === 'pending' ? 'Pending review' : 'Submitted'];
    }));
  });
  if (state.isOwner) {
    watch(query(collection(db, 'payroll_records'), period), docs => {
      list.records = new Set(docs.map(row => row.data().workerName));
    });
  }
}

function updateWorkerOptions() {
  const cat = workerTypeSelect.value;
  const allowed = getAvailableCategories();
  const lombokNames = getLombokNames();
  const prev = workerSelect.value;
  const workers = (cat && allowed.includes(cat) ? (state.roster[cat] || []) : []).filter((name) => !isArchived(cat, name) && !lombokNames.has(name));
  workerSelect.replaceChildren(new Option('Select Worker', '', true, true)); workerSelect.firstElementChild.disabled = true;
  workers.forEach((name) => workerSelect.appendChild(new Option(name, name)));
  labelWorkerOptions();
  if (prev && workers.includes(prev)) workerSelect.value = prev;
  else if (prev && isArchived(cat, prev)) {
    $('kasbonKantorInput').value = '0';
    $('hasKerajinanBonus').selectedIndex = 0;
  }
}
function populateLombokWorkerDropdown() {
  const sel = $('lombokWorker'); if (!sel) return;
  const prev = sel.value;
  const lombokWorkers = getLombokWorkers().filter(w => !isArchived(w.category, w.name));
  sel.replaceChildren(new Option('Select Lombok Worker', '', true, true)); sel.firstElementChild.disabled = true;
  lombokWorkers.forEach((w) => sel.appendChild(new Option(`${w.name} — ${w.category}`, w.name)));
  if (prev && lombokWorkers.some((w) => w.name === prev)) sel.value = prev;
  else if (prev) sel.dispatchEvent(new Event('change'));
}

/* ==========================================================================
   Submit Records & Persist Deductions
   ========================================================================== */
function buildMetrics(category, workerName, prefix = '') {
  const cfg = getEffectiveWorkerConfig(state.rosterDocs[category], workerName);
  const metrics = {};
  for (const rule of cfg.rules) {
    if (rule.type === 'fixed') {
      metrics[rule.id] = rule.rate;
      continue;
    }
    const el = $(`${prefix}rule_${rule.id}`);
    if (!el) continue;
    if (rule.type === 'insentif_override' || rule.type === 'percentage') {
      if (el.value && el.value.trim() !== '') metrics[rule.id] = parseMoney(el.value);
    } else {
      metrics[rule.id] = Number(el.value || 0);
    }
  }
  return metrics;
}

// Confirm outside the retryable transaction, then check the reviewed values again inside it.
async function reviewOpening(workerName, month) {
  const history = await firestore.getDocsFromServer(query(collection(db, 'payroll_records'),
    where('workerName', '==', workerName)));
  let prior;
  for (const row of history.docs) {
    const period = row.data().recordMonth;
    if (period === month) throw Object.assign(new Error(), { code: 'duplicate-record' });
    if (validMonth(period) && period < month && (!prior || period > prior.data().recordMonth)) prior = row;
  }
  if (!prior) return async () => {};

  const wage = requireWages((await firestore.getDocFromServer(doc(db, 'default_wages', workerName))).data());
  const opening = wage.kasbonLama;
  const previous = prior.data();
  const closing = record => {
    const amounts = recordSettings(record);
    if (![record.kasbonLama ?? amounts.kasbonLama, record.potonganKasbon ?? amounts.potonganKasbon]
      .every(value => Number.isSafeInteger(value) && value >= 0)) return null;
    return resolveLoan(record).sisaKasbon;
  };
  const balance = closing(previous);
  if (balance !== opening) {
    const detail = balance === null ? 'Closing balance unavailable. Check the prior payslip.' :
      'Closing balance: ' + rupiah(balance) + '\nDifference: ' + (opening > balance ? '+' : '−') + rupiah(Math.abs(opening - balance));
    if (!confirm('Kasbon warning for ' + workerName + ' (' + previous.recordMonth + ')\n' + detail +
      '\nWorker Roster: ' + rupiah(opening) + '\nContinue with this adjustment?')) return null;
  }
  return async (tx, current) => {
    const latest = (await tx.get(prior.ref)).data();
    if (current.kasbonLama !== opening || latest?.workerName !== workerName ||
        latest.recordMonth !== previous.recordMonth || closing(latest) !== balance) {
      throw new Error('Kasbon changed during review. Submit again to check the latest balance.');
    }
  };
}

$('payrollForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const workerName = workerSelect.value, category = workerTypeSelect.value, month = $('recordMonth').value;
  if (!workerName || !category || !validMonth(month)) { toast('Please select a worker and payroll month.', 'error'); return; }
  if (getLombokNames().has(workerName)) { toast('That worker is Lombok-only and cannot be filed from this form.', 'error'); return; }
  if (!state.isOwner && !state.allowedCategories.includes(category)) { toast('You are not authorized to submit for this category.', 'error'); return; }

  if (savingPayroll || selectionBlocked) return;
  savingPayroll = true;
  const submitBtn = $('submitPayrollBtn'); submitBtn.disabled = true;
  try {
    const metrics = buildMetrics(category, workerName);
    const hasKerajinanBonus = $('hasKerajinanBonus').value === 'true';
    const kasbonKantor = parseMoney($('kasbonKantorInput').value);

    if (state.isOwner) {
      const verifyOpening = await reviewOpening(workerName, month);
      if (!verifyOpening) return;

      const recordId = `${workerName}__${month}`;
      await runTransaction(db, async (transaction) => {
        const recordRef = doc(db, 'payroll_records', recordId);
        const inputRef = doc(db, 'payroll_inputs', recordId);
        const wageRef = doc(db, 'default_wages', workerName);
        const roster = await transaction.get(doc(db, 'worker_roster', category));
        const snapshot = trustedPayroll(roster.data(), workerName, category, false, metrics);
        const recordSnap = await transaction.get(recordRef);
        const inputSnap = await transaction.get(inputRef);
        const wageSnap = await transaction.get(wageRef);

        if (recordSnap.exists()) {
          const dupErr = new Error('DUPLICATE_RECORD');
          dupErr.code = 'duplicate-record';
          throw dupErr;
        }
        if (inputSnap.exists() && inputSnap.data().status !== 'pending') {
          throw new PeriodError('This month already has a payroll input. Review it before filing.');
        }
        if (inputSnap.exists() && inputSnap.data().status === 'pending') {
          const pendingErr = new Error('PENDING_INPUT_EXISTS');
          pendingErr.code = 'pending-input-exists';
          throw pendingErr;
        }

        const cfg = requireWages(wageSnap.data());
        await verifyOpening(transaction, cfg);
        const kasbonLama = cfg.kasbonLama || 0, setting = cfg.potonganKasbon || 0;
        const potongan = kasbonLama > 0 && setting > 0 ? Math.min(setting, kasbonLama) : 0;
        const sisaKasbon = remainingLoan(kasbonLama, potongan);

        store.audit(transaction, 'payroll.create', 'payroll_records', recordRef.id);
        transaction.set(recordRef, {
          workerName, workerType: category, recordMonth: month,
          hasKerajinanBonus, isLombok: false, kasbonKantor, potonganKasbon: potongan, kasbonLama,
          defaultGajiPokok: cfg.defaultGajiPokok || 0, uangMakan: cfg.uangMakan || 0, insentif: cfg.insentif || 0,
          ...snapshot, submittedBy: state.user || 'Admin', timestamp: serverTimestamp()
        });

        transaction.set(wageRef, {
          kasbonLama: sisaKasbon, kasbonKantor: 0, updatedAt: serverTimestamp()
        }, { merge: true });
      });

      if (historyResult) selectMonth(activeMonth);
      toast(`Record for ${workerName} submitted successfully for ${month}.`, 'success');
    } else {
      await store.submitInput({
        workerName, workerType: category, recordMonth: month, hasKerajinanBonus,
        kasbonKantor, metrics, submittedByName: state.user || 'Admin'
      });

      toast(`Input for ${workerName} (${month}) submitted for review.`, 'success');
    }

    lastSubmission.textContent = `Last submitted in this tab: ${workerName} · ${monthShort(month)}`;
    try { sessionStorage.setItem(lastSubmissionKey, lastSubmission.textContent); } catch { /* Keep the visible update. */ }
    regularFields.submitted(workerName, month);
    if (workerSelect.value !== workerName || $('recordMonth').value !== month) return;
    $('payrollForm').reset(); $('recordMonth').value = month;
    workerTypeSelect.value = category;
    updateWorkerOptions(); renderDynamicInputs(); $('kasbonKantorInput').value = '0';
  } catch (err) {
    if (err?.code === 'duplicate-record') toast(`A record for "${workerName}" already exists for ${month}.`, 'error', 5000);
    else if (err?.code === 'pending-input-exists') toast(`A pending input for "${workerName}" (${month}) is being processed automatically.`, 'error', 6000);
    else if (err?.code === 'duplicate-input') toast(`"${workerName}" has already been submitted for ${month}.`, 'error', 5000);
    else if (err?.code === 'permission-denied') toast('Permission denied. Could not save submission.', 'error', 5000);
    else toast(err.message || 'Could not save the record. Please try again.', 'error');
  }
  finally {
    savingPayroll = false;
    submitBtn.disabled = selectionBlocked;
  }
});

if (state.isOwner) {
  $('lombokForm')?.addEventListener('submit', async (e) => {
  e.preventDefault(); if (!state.isOwner) { toast('Only the owner can file Lombok records.', 'error'); return; }
  const workerName = $('lombokWorker').value, category = getLombokCategory(workerName), month = $('lombokRecordMonth').value;
  if (!workerName || !category || !validMonth(month)) { toast('Please select a Lombok worker and payroll month.', 'error'); return; }

  const submitBtn = $('lombokSubmitBtn'); submitBtn.disabled = true;
  try {
    if (!payrollWagesLoaded || !lombokOriginal) throw new Error('Wait for wage settings to load.');
    const original = lombokOriginal;
    const metrics = buildMetrics(category, workerName, 'lombok_');
    const draft = {
      uangMakan: parseMoney($('lombokUangMakanInput').value),
      insentif: parseMoney($('lombokInsentifInput').value),
      kasbonLama: parseMoney($('lombokKasbonLamaInput').value),
      potonganKasbon: parseMoney($('lombokPotonganKasbonInput').value)
    };
    const enteredKasbonKantor = parseMoney($('lombokKasbonKantorInput').value);
    const verifyOpening = await reviewOpening(workerName, month);
    if (!verifyOpening) return;
    await store.submitLombok({ verifyOpening, workerName, month, category, metrics, original, draft,
      enteredKasbonKantor, submittedBy: state.user || 'Owner' });

    if (historyResult) selectMonth(activeMonth);
    toast(`Lombok record for ${workerName} submitted successfully for ${month}.`, 'success');
    lombokFields.submitted(workerName, month);
    if ($('lombokWorker').value !== workerName || $('lombokRecordMonth').value !== month) return;
    lombokFormDirty = false;
    $('lombokForm').reset(); $('lombokRecordMonth').value = month; $('lombokKasbonKantorInput').value = '0';
    renderLombokDynamicInputs();
  } catch (err) {
    if (err?.code === 'duplicate-record') toast(`A record for "${workerName}" already exists for ${month}.`, 'error', 5000);
    else toast(err.message || 'Could not save the record. Please try again.', 'error');
  }
  finally { submitBtn.disabled = false; }
  });
}

/* ==========================================================================
   Firestore listeners
   ========================================================================== */
function applyRosterDocs(docsMap) {
  state.rosterDocs = docsMap;
  const roster = {};
  Object.entries(docsMap).forEach(([cat, d]) => {
    if (Array.isArray(d?.workers)) roster[cat] = d.workers;
  });
  state.roster = roster;
  if (state.isOwner) {
    try {
      sessionStorage.setItem('payrollCategoriesCache', JSON.stringify(Object.keys(docsMap).sort((a, b) => a.localeCompare(b))));
    } catch (_) { /* ignore storage errors */ }
  }
  refreshCategorySelects();
  updateWorkerOptions();
  populateLombokWorkerDropdown();
  renderDynamicInputs();
  renderLombokDynamicInputs();
  renderRosterList();
  renderCategoryRulesList();
  scheduleRender();
  renderOverview();
}

const subscriptions = [];
function listen(...args) {
  const start = () => onSnapshot(...args);
  subscriptions.push({ start, stop: start() });
}

function refreshPayrollViews() {
  state.records = (historyResult || monthResult).rows || [];
  scheduleRender();
  renderOverview();
}

const months = monthlyPayroll(db, firestore, result => {
  monthResult = result;
  refreshPayrollViews();
});

function payrollStatus(result) {
  if (settingsError || result.error) return 'Unable to load payroll. Reload to retry.';
  if (result.loading || !rosterReady || !payrollWagesLoaded) return 'Loading payroll…';
  return '';
}

function selectMonth(month) {
  historyRequest?.abort();
  historyRequest = null;
  historyResult = null;
  const selected = validMonth(month) ? month : activeMonth;
  activeMonth = selected;
  $('overviewMonthFilter').value = selected;
  $('tablePeriodFilter').value = selected;
  months.select(selected);
  refreshPayrollViews();
  writeFilterState();
}

async function showHistory() {
  historyRequest?.abort();
  historyRequest = new AbortController();
  const { signal } = historyRequest;
  $('tablePeriodFilter').value = '';
  historyResult = { loading: true };
  refreshPayrollViews();
  writeFilterState();
  try {
    const rows = await readHistory(db, firestore, signal);
    if (!signal.aborted) historyResult = { rows };
  } catch (error) {
    if (!signal.aborted) historyResult = { error };
  }
  if (!signal.aborted) refreshPayrollViews();
}

if (state.isOwner) {
  listen(collection(db, 'worker_roster'), { includeMetadataChanges: true }, (snap) => {
    if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
    rosterReady = true;
    const docsMap = {};
    snap.forEach((d) => { const data = d.data(); const cat = data.category || d.id; if (cat && Array.isArray(data.workers)) docsMap[cat] = data; });
    applyRosterDocs(docsMap);
  }, (err) => {
    settingsError = true; refreshPayrollViews();
    console.error('worker_roster listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading roster.' : 'Could not load roster data.', 'error');
  });
} else {
  const adminRosterDocs = new Map();
  state.allowedCategories.forEach((cat) => {
    listen(doc(db, 'worker_roster', cat), (snap) => {
      if (snap.exists()) adminRosterDocs.set(cat, snap.data());
      else adminRosterDocs.delete(cat);
      const docsMap = {};
      adminRosterDocs.forEach((data, key) => {
        const c = data.category || key;
        if (c && Array.isArray(data.workers)) docsMap[c] = data;
      });
      applyRosterDocs(docsMap);
    }, (err) => {
      console.error(`worker_roster (${cat}) listener error:`, err);
      toast(err?.code === 'permission-denied' ? 'Permission denied loading roster.' : 'Could not load roster data.', 'error');
    });
  });
}

if (state.isOwner) {
  $('lombokSubmitBtn').disabled = true;
  $('lombokWorker').disabled = true;
  listen(collection(db, 'default_wages'), { includeMetadataChanges: true }, (snap) => {
    if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
    if (!payrollWagesLoaded) {
      $('lombokSubmitBtn').disabled = false;
      $('lombokWorker').disabled = false;
    }
    const map = {};
    snap.forEach((d) => {
      const x = d.data();
      const name = x.workerName || d.id;
      // Keep missing fields distinct from saved zeros for the owner editor.
      map[name] = Object.fromEntries(wageKeys.map(key => [key, x[key]]));
      map[name].kasbonKantor = x.kasbonKantor || 0;
    });
    state.wages = map;
    payrollWagesLoaded = true;
    renderRosterList();

    const selectedLombok = $('lombokWorker')?.value;
    if (selectedLombok && (!lombokFormDirty || !lombokOriginal)) {
        const cfg = map[selectedLombok] || {};
        lombokOriginal = editValues(cfg);
        $('lombokUangMakanInput').value = formatMoney(cfg.uangMakan || 0);
        $('lombokInsentifInput').value = formatMoney(cfg.insentif || 0);
        $('lombokKasbonLamaInput').value = formatMoney(cfg.kasbonLama || 0);
        $('lombokPotonganKasbonInput').value = formatMoney(cfg.potonganKasbon || 0);
        $('lombokKasbonKantorInput').value = '0';
    }
    scheduleRender();
    renderOverview();
  }, (err) => {
    payrollWagesLoaded = false;
    settingsError = true; refreshPayrollViews();
    $('lombokSubmitBtn').disabled = true;
    console.error('default_wages listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading wages.' : 'Could not load wage data.', 'error');
  });

  listen(query(collection(db, 'payroll_inputs'), where('status', '==', 'pending')), (snap) => {
    state.pendingInputs = snap.docs
      .map((d) => {
        const data = d.data();
        const ms = data.timestamp?.toMillis ? data.timestamp.toMillis() : 0;
        const date = data.timestamp?.toDate ? data.timestamp.toDate() : null;
        return {
          id: d.id,
          ...data,
          _tsMs: ms,
          formattedDateTime: date ? date.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
        };
      })
      .sort((a, b) => b._tsMs - a._tsMs);
    enqueuePendingInputs();
  }, (err) => {
    console.error('pending payroll_inputs listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading pending inputs.' : 'Could not load pending inputs.', 'error');
  });
}

function enqueuePendingInputs() {
  if (!state.isOwner) return;
  const pendingIds = new Set(state.pendingInputs.map((item) => item.id));
  for (const id of pendingInputAttention.keys()) {
    if (!pendingIds.has(id)) pendingInputAttention.delete(id);
  }
  for (const item of state.pendingInputs) {
    if (queuedPendingInputIds.has(item.id) || processingPendingInputIds.has(item.id) || pendingInputAttention.has(item.id)) continue;
    queuedPendingInputIds.add(item.id);
    pendingInputQueue.push(item);
  }
  renderPendingInputAttention();
  void processPendingInputQueue();
}

async function processPendingInputQueue() {
  if (!state.isOwner || pendingInputQueueRunning) return;
  pendingInputQueueRunning = true;
  const processedMonths = new Set();
  let processedCount = 0;
  try {
    while (pendingInputQueue.length > 0) {
      const item = pendingInputQueue.shift();
      queuedPendingInputIds.delete(item.id);
      if (processingPendingInputIds.has(item.id)) continue;
      processingPendingInputIds.add(item.id);
      try {
        const result = await finalizePendingInput(item.id);
        if (result.success) {
          processedMonths.add(item.recordMonth);
          processedCount += 1;
          pendingInputAttention.delete(item.id);
        } else if (result.code !== 'input-not-pending') {
          pendingInputAttention.set(item.id, {
            id: item.id,
            workerName: item.workerName || '—',
            recordMonth: item.recordMonth,
            error: result.error
          });
          toast(`Could not process input for ${item.workerName || 'worker'}: ${result.error}`, 'error', 6000);
        }
      } finally {
        processingPendingInputIds.delete(item.id);
      }
      renderPendingInputAttention();
    }
  } finally {
    pendingInputQueueRunning = false;
  }
  if (processedCount > 0) {
    toast(`Processed ${processedCount} submitted input${processedCount === 1 ? '' : 's'} for ${[...processedMonths].sort().join(', ')}.`, 'success');
  }
}

function renderPendingInputAttention() {
  const section = $('pendingInputsSection');
  const listEl = $('pendingInputsList');
  if (!state.isOwner || !section || !listEl) return;
  section.classList.toggle('hidden', pendingInputAttention.size === 0);
  if (pendingInputAttention.size === 0) {
    listEl.replaceChildren();
    renderOverview();
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of pendingInputAttention.values()) {
    const row = document.createElement('div');
    row.className = 'flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between';

    const info = document.createElement('div');
    info.className = 'min-w-0 space-y-1';

    const heading = document.createElement('p');
    heading.className = 'text-sm font-semibold text-fg';
    heading.textContent = `${item.workerName} · ${monthShort(item.recordMonth)}`;

    const error = document.createElement('p');
    error.className = 'text-xs text-danger';
    error.textContent = item.error;
    info.append(heading, error);

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'shrink-0 self-start rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-danger transition-all hover:bg-danger/25 active:scale-95 disabled:opacity-50 sm:self-center';
    rejectBtn.textContent = 'Reject';
    rejectBtn.addEventListener('click', () => rejectPendingInput(item.id, item.workerName, item.recordMonth, rejectBtn));

    row.append(info, rejectBtn);
    frag.appendChild(row);
  }
  listEl.replaceChildren(frag);
  renderOverview();
}

async function finalizePendingInput(inputId) {
  if (!state.isOwner) return;
  try {
    const workerLabel = await store.finalize(inputId);
    if (historyResult) selectMonth(activeMonth);
    return { success: true, workerLabel };
  } catch (err) {
    console.error('finalizePendingInput error:', err);
    let error = err?.message || err?.code || 'Could not finalize input.';
    if (err?.code === 'input-not-pending') error = 'Input is no longer pending.';
    else if (err?.code === 'duplicate-record') error = 'A payroll record already exists for this worker and month.';
    else if (err?.code === 'permission-denied') error = 'Permission denied. Could not finalize input.';
    return { success: false, error, code: err?.code };
  }
}

async function rejectPendingInput(inputId, workerName, recordMonth, btn) {
  if (!state.isOwner) return;
  if (!confirm(`Reject and delete pending input for "${workerName}" (${monthShort(recordMonth)})?`)) return;
  if (btn) btn.disabled = true;
  try {
    await store.removePending(inputId);
    pendingInputAttention.delete(inputId);
    renderPendingInputAttention();
    toast(`Rejected pending input for ${workerName}.`, 'success');
  } catch (err) {
    console.error('rejectPendingInput error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied. Could not reject input.' : 'Failed to reject input.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

let unsubAdminInputs = null;
function renderAdminInputs() {
  const listEl = $('adminInputsList');
  if (!listEl) return;
  if (state.allowedCategories.length === 0) {
    const msg = document.createElement('p');
    msg.className = 'py-6 text-center text-xs text-warn';
    msg.textContent = 'No categories assigned to your account.';
    listEl.replaceChildren(msg);
    return;
  }
  if (state.inputs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'py-6 text-center text-xs text-dim';
    empty.textContent = 'No inputs submitted for this month.';
    listEl.replaceChildren(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of state.inputs) {
    const row = document.createElement('div');
    row.className = 'flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between';

    const info = document.createElement('div');
    info.className = 'min-w-0 space-y-1';

    const top = document.createElement('div');
    top.className = 'flex flex-wrap items-center gap-2';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'text-sm font-semibold text-fg';
    nameSpan.textContent = item.workerName || '—';

    const catSpan = document.createElement('span');
    catSpan.className = 'rounded-lg border border-line bg-panel/70 px-2 py-0.5 text-[10px] font-semibold text-fg-soft';
    catSpan.textContent = item.workerType || '—';

    const statusSpan = document.createElement('span');
    const isPending = item.status === 'pending';
    statusSpan.className = isPending
      ? 'rounded-full border border-warn/40 bg-warn/10 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-warn'
      : 'rounded-full border border-success/40 bg-success/10 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-success';
    statusSpan.textContent = isPending ? 'Submitted' : item.status === 'finalized' ? 'Processed' : 'Unknown';

    top.append(nameSpan, catSpan, statusSpan);

    const meta = document.createElement('p');
    meta.className = 'text-[11px] text-muted';
    meta.textContent = `Submitted by ${item.submittedByName || 'Admin'} · ${item.formattedDateTime || ''}`;

    info.append(top, meta);
    row.appendChild(info);

    if (isPending) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'delete-input-btn shrink-0 self-start rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-danger transition-all hover:bg-danger/25 active:scale-95 sm:self-center';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', () => deleteAdminInput(item.id, item.workerName, item.recordMonth));
      row.appendChild(delBtn);
    }

    frag.appendChild(row);
  }
  listEl.replaceChildren(frag);
}

async function deleteAdminInput(inputId, workerName, recordMonth) {
  if (!confirm(`Delete pending input for "${workerName}" (${monthShort(recordMonth)})?`)) return;
  try {
    await store.removePending(inputId);
    toast(`Pending input for ${workerName} deleted.`, 'success');
  } catch (err) {
    console.error('deleteAdminInput error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied. Could not delete input.' : 'Failed to delete input.', 'error');
  }
}

function subscribeAdminInputs(month) {
  if (unsubAdminInputs) { unsubAdminInputs(); unsubAdminInputs = null; }
  if (state.isOwner) return;
  state.inputs = [];
  $('adminInputsList').textContent = 'Loading submitted inputs…';
  if (!validMonth(month) || !state.uid || state.allowedCategories.length === 0) {
    if (!validMonth(month)) {
      $('adminInputsList').textContent = 'Select a valid payroll month.';
      return;
    }
    renderAdminInputs();
    return;
  }
  const q = query(
    collection(db, 'payroll_inputs'),
    where('recordMonth', '==', month),
    where('submittedByUid', '==', state.uid)
  );
  unsubAdminInputs = onSnapshot(q, (snap) => {
    if ($('adminInputsMonthFilter').value !== month) return;
    state.inputs = snap.docs
      .map((d) => {
        const data = d.data();
        const ms = data.timestamp?.toMillis ? data.timestamp.toMillis() : 0;
        const date = data.timestamp?.toDate ? data.timestamp.toDate() : null;
        return {
          id: d.id,
          ...data,
          _tsMs: ms,
          formattedDateTime: date ? date.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
        };
      })
      .sort((a, b) => b._tsMs - a._tsMs);
    renderAdminInputs();
  }, (err) => {
    if ($('adminInputsMonthFilter').value !== month) return;
    $('adminInputsList').textContent = 'Could not load submitted inputs.';
    console.error('payroll_inputs listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading submitted inputs.' : 'Could not load submitted inputs.', 'error');
  });
}

if (!state.isOwner) {
  on($('adminInputsMonthFilter'), 'change', (e) => subscribeAdminInputs(e.target.value));
  subscribeAdminInputs($('adminInputsMonthFilter')?.value);
}

/* ==========================================================================
   Table rendering
   ========================================================================== */
let renderScheduled = false;
function scheduleRender() { if (renderScheduled) return; renderScheduled = true; requestAnimationFrame(() => { renderScheduled = false; renderPayrollTable(); }); }

function payrollFilters() {
  return { category: $('tableCategoryFilter').value, search: $('tableSearchInput').value };
}

// Both export formats use every matching row, independent of the visible page.
function matchingRecords() {
  if (payrollStatus(historyResult || monthResult)) return [];
  return matchesPayroll(state.records, payrollFilters(), state.rosterDocs);
}

let bulkPayslipBusy = false;
function setBulkPayslipButtonState({ working = bulkPayslipBusy, current = 0, total = 0 } = {}) {
  bulkPayslipBusy = working;
  const button = $('downloadAllPayslipsBtn');
  const label = $('downloadAllPayslipsText');
  if (!button || !label) return;
  const count = working ? total : matchingRecords().length;
  button.disabled = working || count === 0;
  label.textContent = working ? `Generating ZIP (${current}/${total})...` : 'Download payslips (.zip)';
  button.title = count ? `Download ${count} matching payslip${count === 1 ? '' : 's'} as a ZIP file` : 'No payslips match the current filters';
}

let exportExcelBusy = false;
function setExportExcelButtonState({ working = exportExcelBusy } = {}) {
  exportExcelBusy = working;
  const button = $('exportExcelBtn');
  const label = $('exportExcelText');
  if (!button || !label) return;
  const count = matchingRecords().length;
  button.disabled = working || count === 0;
  label.textContent = working ? 'Exporting Excel...' : 'Export Excel (.xlsx)';
  button.title = count ? `Export ${count} matching record${count === 1 ? '' : 's'} to Excel` : 'No records match the current filters';
}

function filenameSafe(value, fallback = 'Payslip') {
  const cleaned = String(value ?? '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, '_').replace(/^\.+|\.+$/g, '');
  return cleaned || fallback;
}

function zipPeriodLabel(records) {
  const periods = [...new Set(records.map((record) => record.recordMonth).filter(Boolean))].sort();
  if (!periods.length) return 'Undated';
  const periodEnd = (month) => {
    const end = parseYm(month);
    end.setMonth(end.getMonth() + 1, 0);
    return `${month}-${end.getDate()}`;
  };
  return `${periods[0]}-01_to_${periodEnd(periods.at(-1))}`;
}

async function getBulkPayslipRenderer() {
  const frame = document.createElement('iframe');
  frame.className = 'bulk-payslip-renderer';
  frame.title = 'Payslip renderer';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.src = 'worker-detail.html?bulkExport=1';
  document.body.appendChild(frame);
  const timeoutAt = Date.now() + 30000;
  while (Date.now() < timeoutAt) {
    try {
      if (typeof frame.contentWindow?.exportPayslipImage === 'function') return frame;
    } catch (_err) { /* wait for the same-origin document to finish loading */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  frame.remove();
  throw new Error('The payslip renderer did not load. Check your connection and try again.');
}

async function downloadAllPayslips() {
  if (!state.isOwner || bulkPayslipBusy) return;
  const records = matchingRecords();
  if (records.some(r => !validMonth(r.recordMonth))) return toast('Export blocked: invalid payroll month in the selection.', 'error');
  if (!records.length) { toast('No payslips match the current filters.', 'error'); setBulkPayslipButtonState(); return; }

  const button = $('downloadAllPayslipsBtn');
  const errors = [];
  const { wages, rosterDocs } = state;
  const rootName = `Payslips_${zipPeriodLabel(records)}`;
  const usedNames = new Set();
  let renderer;
  setBulkPayslipButtonState({ working: true, current: 0, total: records.length });
  try {
    const JSZip = await loadExportLibrary('JSZip');
    const zip = new JSZip();
    const rootFolder = zip.folder(rootName);
    renderer = await getBulkPayslipRenderer();
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      setBulkPayslipButtonState({ working: true, current: index + 1, total: records.length });
      try {
        const payload = payslipPayload(record, wages, rosterDocs);
        const blob = await renderer.contentWindow.exportPayslipImage(payload);
        const base = `Payslip_${filenameSafe(record.workerName, 'Employee')}_${filenameSafe(record.recordMonth, 'Period')}`;
        let fileName = `${base}.jpg`, duplicate = 2;
        while (usedNames.has(fileName.toLowerCase())) fileName = `${base}_${record.id ? filenameSafe(record.id) : duplicate++}.jpg`;
        usedNames.add(fileName.toLowerCase());
        rootFolder.file(fileName, blob);
      } catch (error) {
        console.error('Bulk payslip export failed:', record.workerName, error);
        errors.push(record.workerName || `worker ${index + 1}`);
      }
    }
    if (usedNames.size === 0) throw new Error('No payslips could be generated.');
    setBulkPayslipButtonState({ working: true, current: records.length, total: records.length });
    const archive = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(archive);
    const link = document.createElement('a');
    link.href = url; link.download = `${rootName}.zip`;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    if (errors.length) alert(`ZIP downloaded, but ${errors.length} payslip(s) could not be generated: ${errors.join(', ')}.`);
    else toast(`${usedNames.size} payslip${usedNames.size === 1 ? '' : 's'} downloaded as a ZIP.`, 'success');
  } catch (error) {
    console.error('Bulk payslip ZIP failed:', error);
    alert(error.message || 'Could not generate the payslip ZIP.');
  } finally {
    renderer?.remove();
    if (button) button.disabled = false;
    setBulkPayslipButtonState({ working: false });
  }
}

$('downloadAllPayslipsBtn')?.addEventListener('click', downloadAllPayslips);

function formatExcelSheetColumns(ws, headers, rows, currencyColIndices = []) {
  const colWidths = headers.map((header, colIdx) => {
    let maxLen = String(header).length;
    for (const row of rows) {
      const cellVal = row[colIdx];
      const strLen = cellVal === null || cellVal === undefined ? 0 : String(cellVal).length;
      if (strLen > maxLen) maxLen = strLen;
    }
    return { wch: Math.min(Math.max(maxLen + 3, 10), 42) };
  });
  ws['!cols'] = colWidths;
  if (currencyColIndices.length && ws['!ref'] && window.XLSX?.utils?.decode_range) {
    const range = window.XLSX.utils.decode_range(ws['!ref']);
    for (let r = 1; r <= range.e.r; r += 1) {
      for (const c of currencyColIndices) {
        const addr = window.XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        if (cell && typeof cell.v === 'number') cell.z = '#,##0';
      }
    }
  }
}

export function excelTotalEarnings(total, values, bonusKerajinan, dynamicBonuses) {
  const amount = Number(total);
  if (total != null && Number.isFinite(amount)) return amount;
  return values.baseSalary + values.meal + values.insentif + bonusKerajinan + dynamicBonuses;
}

async function exportPayrollToExcel() {
  if (!state.isOwner || exportExcelBusy) return;
  const records = matchingRecords();
  if (records.some(r => !validMonth(r.recordMonth))) return toast('Export blocked: invalid payroll month in the selection.', 'error');
  if (!records.length) { toast('No records match the current filters.', 'error'); setExportExcelButtonState(); return; }

  setExportExcelButtonState({ working: true });
  try {
    const { ordered } = orderedPayroll(records);

    const summaryHeaders = [
      'No', 'Employee', 'Category', 'Lombok', 'Period',
      'Base Salary', 'Meal Allowance', 'Insentif', 'Bonus Kerajinan', 'Kerajinan Eligible',
      'Dynamic Bonuses', 'Total Earnings', 'Loan Deduction (Potongan Kasbon)',
      'Kasbon Kantor', 'Remaining Loan (Sisa Kasbon)', 'Total Net Wage (THP)',
      'Submitted By', 'Submitted At'
    ];

    const totals = {
      baseSalary: 0, meal: 0, insentif: 0, bonusKerajinan: 0,
      dynamicBonuses: 0, totalEarnings: 0, potonganKasbon: 0,
      kasbonKantor: 0, sisaKasbon: 0, totalWage: 0
    };

    const categoryMap = new Map();
    const breakdownRows = [];

    const summaryRows = ordered.map(({ record, values }, idx) => {
      const b = values.breakdown || {};
      const bonusKerajinan = b.bonusKerajinan || 0;
      const dynamicBonuses = Array.isArray(b.ruleItems) ? b.ruleItems.reduce((sum, item) => sum + (Number(item.amount) || 0), 0) : 0;
      const totalEarnings = excelTotalEarnings(b.totalEarnings, values, bonusKerajinan, dynamicBonuses);

      totals.baseSalary += values.baseSalary || 0;
      totals.meal += values.meal || 0;
      totals.insentif += values.insentif || 0;
      totals.bonusKerajinan += bonusKerajinan;
      totals.dynamicBonuses += dynamicBonuses;
      totals.totalEarnings += totalEarnings;
      totals.potonganKasbon += values.potonganKasbon || 0;
      totals.kasbonKantor += values.kasbonKantor || 0;
      totals.sisaKasbon += values.sisaKasbon || 0;
      totals.totalWage += values.totalWage || 0;

      const catName = values.workerType || 'Uncategorized';
      if (!categoryMap.has(catName)) {
        categoryMap.set(catName, { count: 0, baseSalary: 0, meal: 0, insentif: 0, bonusKerajinan: 0, dynamicBonuses: 0, deductions: 0, totalWage: 0 });
      }
      const catAgg = categoryMap.get(catName);
      catAgg.count += 1;
      catAgg.baseSalary += values.baseSalary || 0;
      catAgg.meal += values.meal || 0;
      catAgg.insentif += values.insentif || 0;
      catAgg.bonusKerajinan += bonusKerajinan;
      catAgg.dynamicBonuses += dynamicBonuses;
      catAgg.deductions += (values.potonganKasbon || 0) + (values.kasbonKantor || 0);
      catAgg.totalWage += values.totalWage || 0;

      if (Array.isArray(b.ruleItems)) {
        b.ruleItems.forEach((item) => {
          breakdownRows.push([
            values.workerName || '',
            catName,
            values.recordMonth || '',
            item.label || '',
            item.type || '',
            Number(item.metricValue) || 0,
            Number(item.rate) || 0,
            Number(item.amount) || 0
          ]);
        });
      }

      return [
        idx + 1,
        values.workerName || '',
        catName,
        values.isLombok ? 'Yes' : 'No',
        values.recordMonth || '',
        values.baseSalary || 0,
        values.meal || 0,
        values.insentif || 0,
        bonusKerajinan,
        values.kerajinanEligible ? 'Yes' : 'No',
        dynamicBonuses,
        totalEarnings,
        values.potonganKasbon || 0,
        values.kasbonKantor || 0,
        values.sisaKasbon || 0,
        values.totalWage || 0,
        values.submittedBy || '',
        values.formattedDateTime || ''
      ];
    });

    summaryRows.push([
      '', 'GRAND TOTAL', '', '', `${ordered.length} record(s)`,
      totals.baseSalary, totals.meal, totals.insentif, totals.bonusKerajinan, '',
      totals.dynamicBonuses, totals.totalEarnings, totals.potonganKasbon,
      totals.kasbonKantor, totals.sisaKasbon, totals.totalWage, '', ''
    ]);

    await loadExportLibrary('XLSX');
    const wb = window.XLSX.utils.book_new();
    const summaryWs = window.XLSX.utils.aoa_to_sheet([summaryHeaders, ...summaryRows]);
    formatExcelSheetColumns(summaryWs, summaryHeaders, summaryRows, [5, 6, 7, 8, 10, 11, 12, 13, 14, 15]);
    window.XLSX.utils.book_append_sheet(wb, summaryWs, 'Payroll Summary');

    const catHeaders = [
      'Category', 'Records', 'Base Salary', 'Meal Allowance', 'Insentif',
      'Bonus Kerajinan', 'Dynamic Bonuses', 'Total Deductions', 'Total Net Wage (THP)'
    ];
    const catRows = [...categoryMap.entries()]
      .sort((a, b) => b[1].totalWage - a[1].totalWage)
      .map(([catName, agg]) => [
        catName, agg.count, agg.baseSalary, agg.meal, agg.insentif,
        agg.bonusKerajinan, agg.dynamicBonuses, agg.deductions, agg.totalWage
      ]);
    catRows.push([
      'GRAND TOTAL', ordered.length, totals.baseSalary, totals.meal, totals.insentif,
      totals.bonusKerajinan, totals.dynamicBonuses, totals.potonganKasbon + totals.kasbonKantor, totals.totalWage
    ]);
    const catWs = window.XLSX.utils.aoa_to_sheet([catHeaders, ...catRows]);
    formatExcelSheetColumns(catWs, catHeaders, catRows, [2, 3, 4, 5, 6, 7, 8]);
    window.XLSX.utils.book_append_sheet(wb, catWs, 'Category Summary');

    if (breakdownRows.length > 0) {
      const breakdownHeaders = ['Employee', 'Category', 'Period', 'Rule / Bonus', 'Type', 'Input Value', 'Rate', 'Calculated Amount'];
      const breakdownWs = window.XLSX.utils.aoa_to_sheet([breakdownHeaders, ...breakdownRows]);
      formatExcelSheetColumns(breakdownWs, breakdownHeaders, breakdownRows, [6, 7]);
      window.XLSX.utils.book_append_sheet(wb, breakdownWs, 'Performance Breakdown');
    }

    const fileName = `Payroll_Export_${zipPeriodLabel(records)}.xlsx`;
    window.XLSX.writeFile(wb, fileName);
    toast(`Exported ${ordered.length} record${ordered.length === 1 ? '' : 's'} to ${fileName}.`, 'success');
  } catch (error) {
    console.error('Excel export failed:', error);
    toast(error?.message || 'Could not export to Excel.', 'error');
  } finally {
    setExportExcelButtonState({ working: false });
  }
}

$('exportExcelBtn')?.addEventListener('click', exportPayrollToExcel);

const monthLabel = (ym) => {
  const d = parseYm(ym);
  return d ? d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : 'Uncategorised';
};
const monthShort = (ym) => {
  const d = parseYm(ym);
  return d ? d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) : '—';
};

const overviewNumberAnimations = new WeakMap();
function animateNumber(element, fromValue, toValue) {
  if (!element) return;
  const from = Number(fromValue) || 0;
  const to = Number(toValue) || 0;
  const previous = overviewNumberAnimations.get(element);
  if (Number(element.dataset.value) === to) return;
  if (previous?.frameId) cancelAnimationFrame(previous.frameId);

  const startValue = previous ? previous.current : from;
  const format = element.dataset.numberFormat === 'currency'
    ? rupiah
    : (value) => nf.format(Math.round(value));
  element.dataset.value = String(to);

  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    element.textContent = format(to);
    overviewNumberAnimations.set(element, { current: to, frameId: 0 });
    return;
  }

  const startedAt = performance.now();
  const animation = { current: startValue, frameId: 0 };
  const update = (now) => {
    const progress = Math.min((now - startedAt) / 800, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    animation.current = startValue + (to - startValue) * eased;
    element.textContent = format(animation.current);
    if (progress < 1) {
      animation.frameId = requestAnimationFrame(update);
    } else {
      animation.current = to;
      animation.frameId = 0;
      element.textContent = format(to);
    }
  };
  overviewNumberAnimations.set(element, animation);
  animation.frameId = requestAnimationFrame(update);
}

function navigateToPayrollTable(category) {
  selectMonth($('overviewMonthFilter').value);
  if (category !== undefined) {
    const categoryFilter = $('tableCategoryFilter');
    const optionExists = categoryFilter && Array.from(categoryFilter.options).some((option) => option.value === category);
    if (!optionExists) {
      toast(`Could not filter the payroll table for "${category}".`, 'error');
      return;
    }
    categoryFilter.value = category;
    categoryFilter.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const tableTab = document.querySelector('.portal-nav-link[data-section="table"]');
  if (tableTab) tableTab.click();
  else window.location.hash = '#table';
}

function renderOverview() {
  if (!state.isOwner || !$('overviewSection')) return;
  const greeting = $('overviewGreeting');
  const monthFilter = $('overviewMonthFilter');
  if (!greeting || !monthFilter) return;
  greeting.textContent = `Welcome, ${state.user || 'there'}`;

  const selectedMonth = activeMonth;
  if (!selectedMonth) return;
  const status = payrollStatus(monthResult);
  const monthRecords = status ? [] : monthResult.rows;
  const { categoryTotals, netPayroll } = payrollSummary(monthRecords, state.wages, state.rosterDocs);

  const totalElement = $('overviewTotalNetPayroll');
  const totalValue = Number(totalElement?.dataset.value) || 0;
  if (!status) animateNumber(totalElement, totalValue, netPayroll);

  const recordCountElement = $('overviewRecordCount');
  const recordCount = Number(recordCountElement?.dataset.value) || 0;
  if (!status) animateNumber(recordCountElement, recordCount, monthRecords.length);
  else for (const el of [totalElement, recordCountElement]) {
    const animation = overviewNumberAnimations.get(el);
    if (animation?.frameId) cancelAnimationFrame(animation.frameId);
    overviewNumberAnimations.delete(el);
    delete el.dataset.value;
    el.textContent = '—';
  }

  const attentionCard = $('overviewAttentionCard');
  const attentionValueElement = $('overviewAttentionCount');
  const attentionCheck = $('overviewAttentionCheck');
  const attentionCount = pendingInputAttention.size;
  if (attentionCount > 0) {
    attentionCheck?.classList.add('hidden');
    const previousCount = Number(attentionValueElement?.dataset.value) || 0;
    animateNumber(attentionValueElement, previousCount, attentionCount);
    attentionCard?.setAttribute('aria-label', `${attentionCount} input${attentionCount === 1 ? '' : 's'} need attention. Open the Payroll table.`);
  } else {
    const animation = attentionValueElement && overviewNumberAnimations.get(attentionValueElement);
    if (animation?.frameId) cancelAnimationFrame(animation.frameId);
    if (attentionValueElement) {
      overviewNumberAnimations.delete(attentionValueElement);
      attentionValueElement.dataset.value = '0';
      attentionValueElement.textContent = 'None';
    }
    attentionCheck?.classList.remove('hidden');
    attentionCard?.setAttribute('aria-label', 'No inputs need attention. Open the Payroll table.');
  }

  const sortedCategories = [...categoryTotals.entries()].sort((a, b) => b[1] - a[1]);
  const chart = $('overviewChart');
  const textList = $('overviewChartText');
  const emptyState = $('overviewEmptyState');
  if (!chart || !textList || !emptyState) return;
  chart.replaceChildren();
  textList.replaceChildren();

  if (monthRecords.length === 0) {
    emptyState.textContent = status || `No payroll records for ${monthLabel(selectedMonth)} yet.`;
    emptyState.classList.remove('hidden');
    chart.classList.add('hidden');
    textList.classList.add('hidden');
    chart.setAttribute('aria-label', `Net payroll by category. No payroll records for ${monthLabel(selectedMonth)}.`);
    return;
  }

  emptyState.classList.add('hidden');
  chart.classList.remove('hidden');
  textList.classList.remove('hidden');
  const topCategories = sortedCategories.slice(0, 3).map(([category, amount]) => `${category}: ${rupiah(amount)}`);
  chart.setAttribute('aria-label', `Net payroll by category. Top categories: ${topCategories.join('; ')}.`);
  const maxAbsoluteTotal = sortedCategories.reduce((max, [, amount]) => Math.max(max, Math.abs(amount)), 0);

  sortedCategories.forEach(([category, amount], index) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'overview-category-row w-full rounded-xl p-3 text-left transition-colors hover:bg-panel/60';
    row.setAttribute('aria-label', `Filter payroll table by ${category}. Net payroll: ${rupiah(amount)}.`);
    row.addEventListener('click', () => navigateToPayrollTable(category));

    const labels = document.createElement('span');
    labels.className = 'mb-2 flex items-center justify-between gap-3 text-xs';
    const name = document.createElement('span');
    name.className = 'truncate font-semibold text-fg';
    name.textContent = category;
    const amountLabel = document.createElement('span');
    amountLabel.className = 'shrink-0 font-mono font-semibold text-fg-soft';
    amountLabel.textContent = rupiah(amount);
    labels.append(name, amountLabel);

    const track = document.createElement('span');
    track.className = 'overview-chart-track block w-full';
    track.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    fill.className = 'overview-chart-fill block';
    fill.style.width = `${maxAbsoluteTotal ? Math.abs(amount) / maxAbsoluteTotal * 100 : 0}%`;
    fill.style.animationDelay = `${Math.min(index * 60, 300)}ms`;
    track.appendChild(fill);

    row.append(labels, track);
    chart.appendChild(row);

    const listItem = document.createElement('li');
    listItem.textContent = `${category}: ${rupiah(amount)}`;
    textList.appendChild(listItem);
  });
}



const PAYROLL_TABLE_SORT_KEY = 'payrollTableSort';
const PAYROLL_TABLE_SORT_FIELDS = new Set([
  'workerName', 'workerType', 'recordMonth', 'baseSalary', 'meal', 'insentif',
  'kerajinan', 'potonganKasbon', 'kasbonKantor', 'sisaKasbon', 'totalWage',
  'submittedBy', 'actions'
]);
const payrollNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function readPayrollTableSort() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(PAYROLL_TABLE_SORT_KEY) || 'null');
    if (saved && PAYROLL_TABLE_SORT_FIELDS.has(saved.key) && ['ascending', 'descending'].includes(saved.direction)) {
      return { key: saved.key, direction: saved.direction };
    }
  } catch (_) { /* ignore unavailable or invalid session storage */ }
  return { key: null, direction: 'ascending' };
}
let payrollSort = readPayrollTableSort();


function getPayrollTableValues(record) {
  const settings = recordSettings(record, state.wages[record.workerName]);
  const workerCfg = getRecordWorkerConfig(record, state.rosterDocs);
  const breakdown = calculateRuleBreakdown(record, settings, workerCfg);
  const { potonganKasbon, kasbonKantor, sisaKasbon } = breakdown.loan;

  return {
    workerName: record.workerName,
    workerType: record.workerType,
    recordMonth: record.recordMonth,
    baseSalary: breakdown.baseSalary,
    meal: breakdown.meal,
    insentif: breakdown.insentif,
    kerajinanEligible: breakdown.bonusKerajinan > 0,
    potonganKasbon,
    kasbonKantor,
    sisaKasbon,
    totalWage: breakdown.netPay,
    breakdown,
    submittedBy: record.submittedBy || '—',
    formattedDateTime: record.formattedDateTime || '',
    isLombok: isLombokWorker(record, workerCfg)
  };
}

function savePayrollTableSort() {
  try {
    sessionStorage.setItem(PAYROLL_TABLE_SORT_KEY, JSON.stringify(payrollSort));
  } catch (_) { /* ignore unavailable session storage */ }
}

function makePayrollCell(className, value) {
  const cell = document.createElement('td');
  cell.className = className;
  cell.textContent = value;
  return cell;
}

function clearPayrollFilters() {
  if (historyResult) selectMonth(activeMonth);
  $('tableCategoryFilter').value = 'ALL';
  $('tableSearchInput').value = '';
  persistAndRender();
}

function syncPayrollCategoryOptions() {
  const categoryFilter = $('tableCategoryFilter');
  if (!categoryFilter) return;
  const categories = [...new Set(state.records.map((record) => record.workerType).filter(Boolean))]
    .sort((a, b) => payrollNameCollator.compare(a, b));
  for (const category of categories) {
    if (!Array.from(categoryFilter.options).some((option) => option.value === category)) {
      categoryFilter.add(new Option(category, category));
    }
  }
}

function comparePayrollTableEntries(left, right) {
  const key = payrollSort.key;
  if (!key) return left.index - right.index;

  const leftValue = key === 'actions' ? left.record.id : key === 'kerajinan' ? left.values.kerajinanEligible : left.values[key];
  const rightValue = key === 'actions' ? right.record.id : key === 'kerajinan' ? right.values.kerajinanEligible : right.values[key];
  const numericKeys = new Set(['baseSalary', 'meal', 'insentif', 'kerajinan', 'potonganKasbon', 'kasbonKantor', 'sisaKasbon', 'totalWage']);
  const comparison = numericKeys.has(key)
    ? (Number(leftValue) || 0) - (Number(rightValue) || 0)
    : payrollNameCollator.compare(String(leftValue || ''), String(rightValue || ''));
  if (comparison === 0) return left.index - right.index;
  return payrollSort.direction === 'ascending' ? comparison : -comparison;
}

// The workbook and paginated table use exactly the same order and groups.
function orderedPayroll(records) {
  const entries = records.map((record, index) => ({ record, values: getPayrollTableValues(record), index }));
  if (payrollSort.key) return { ordered: entries.sort(comparePayrollTableEntries) };
  const groups = new Map();
  for (const entry of entries) {
    const label = monthLabel(entry.record.recordMonth);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(entry);
  }
  return { ordered: [...groups.values()].flat(), groups };
}

function renderPayrollTable() {
  if (!state.isOwner || !$('payrollTableBody')) return;
  const period = $('tablePeriodFilter').value;
  const status = payrollStatus(historyResult || monthResult);
  const filtered = matchingRecords();
  const { ordered, groups } = orderedPayroll(filtered);

  $('summarySubtext').textContent = period
    ? `All matching records for ${monthLabel(period)}.`
    : 'All periods · snapshot. Refresh history to include later changes.';
  $('clearPeriodFilterBtn').textContent = historyResult ? 'Refresh history' : 'Show all periods';
  $('clearPeriodFilterBtn').disabled = !!historyResult?.loading;
  const page = pager.view(ordered, [period, payrollFilters(), payrollSort]);
  $('payrollTableResultCount').textContent = status || (filtered.length
    ? `Showing ${page.start + 1}–${page.start + page.rows.length} of ${filtered.length} matches · Exports include all matches`
    : 'No matching records');
  $('payrollPrev').disabled = !page.index;
  $('payrollNext').disabled = page.index + 1 >= page.count;
  $('payrollPage').textContent = page.count ? `Page ${page.index + 1} of ${page.count}` : '';
  $('payrollTableBody').setAttribute('aria-busy', String(!!status && status.startsWith('Loading')));
  $('clearPayrollSortBtn')?.classList.toggle('hidden', !payrollSort.key);
  syncPayrollCategoryOptions();

  document.querySelectorAll('.payroll-sort-button').forEach((button) => {
    const active = button.dataset.sortKey === payrollSort.key;
    const header = button.closest('th');
    if (header) header.setAttribute('aria-sort', active ? payrollSort.direction : 'none');
    const arrow = button.querySelector('[aria-hidden="true"]');
    if (arrow) arrow.textContent = active ? payrollSort.direction === 'ascending' ? '↑' : '↓' : '↕';
    const label = button.firstChild?.textContent?.trim() || 'column';
    button.setAttribute('aria-label', active
      ? `Sort by ${label}; currently ${payrollSort.direction}. Activate to ${payrollSort.direction === 'ascending' ? 'reverse the order' : 'clear the sort'}.`
      : `Sort by ${label} in ascending order.`);
  });

  const body = $('payrollTableBody');
  const footer = $('payrollTableFooter');
  if (ordered.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 13;
    cell.className = 'p-10 text-center text-xs text-dim';
    const message = document.createElement('p');
    message.textContent = status || 'No records match these filters';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.dataset.clearPayrollFilters = '';
    clear.className = 'mt-3 rounded-lg border border-brand/40 bg-brand/10 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-brand focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';
    clear.textContent = 'Clear filters';
    clear.hidden = !!status;
    cell.append(message, clear); row.appendChild(cell); body.replaceChildren(row); footer.replaceChildren();
    $('grandTotalWageDisplay').textContent = status ? '—' : 'Rp 0';
    $('grandTotalRecordCount').textContent = status || '0 submissions';
  } else {
    const fragment = document.createDocumentFragment();
    const grandTotal = ordered.reduce((sum, entry) => sum + entry.values.totalWage, 0);
    let lastMonthLabel = null;
    page.rows.forEach(({ record, values }) => {
      if (!payrollSort.key) {
        const label = monthLabel(record.recordMonth);
        if (label !== lastMonthLabel) {
          lastMonthLabel = label;
          const headRow = document.createElement('tr');
          headRow.className = 'border-y border-line bg-inset';
          const headCell = document.createElement('td');
          headCell.colSpan = 13;
          headCell.className = 'px-4 py-3 text-[10px] font-semibold uppercase tracking-wider text-brand';
          const monthTotal = groups.get(label).length;
          headCell.textContent = `${label} — ${monthTotal} submission${monthTotal === 1 ? '' : 's'}`;
          headRow.appendChild(headCell);
          fragment.appendChild(headRow);
        }
      }
      const row = document.createElement('tr');
      row.dataset.id = record.id;
      row.className = `payroll-record-row cursor-pointer group border-b border-line/40 transition-colors hover:bg-panel/40${values.isLombok ? ' bg-warn/[0.03]' : ''}`;
      row.tabIndex = 0;
      row.setAttribute('aria-label', `${values.workerName || 'Worker'}, ${values.workerType || 'Uncategorized'}, ${monthShort(values.recordMonth)}. Press Enter or Space to open the payslip.`);

      const employee = makePayrollCell('px-3 py-3 font-medium text-fg transition-colors group-hover:text-brand', values.workerName);
      if (values.isLombok) {
        const badge = document.createElement('span');
        badge.className = 'ml-2 inline-block align-middle rounded border border-warn/50 bg-warn/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-warn';
        badge.textContent = 'Lombok'; employee.appendChild(badge);
      }
      const category = makePayrollCell('px-3 py-3', '');
      const categoryBadge = document.createElement('span');
      categoryBadge.className = 'rounded-lg border border-line bg-panel/70 px-2 py-1 text-[10px] font-semibold text-fg-soft whitespace-nowrap';
      categoryBadge.textContent = values.workerType; category.appendChild(categoryBadge);
      const kerajinan = makePayrollCell('px-3 py-3 whitespace-nowrap', '');
      const kerajinanBadge = document.createElement('span');
      kerajinanBadge.className = values.kerajinanEligible ? 'rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[10px] font-semibold text-success' : 'rounded-full border border-danger/40 bg-danger/10 px-2 py-0.5 text-[10px] font-semibold text-danger';
      kerajinanBadge.textContent = values.kerajinanEligible ? 'Yes' : 'No'; kerajinan.appendChild(kerajinanBadge);
      row.append(
        employee, category,
        makePayrollCell('px-3 py-3 font-mono text-[11px] text-brand whitespace-nowrap', monthShort(values.recordMonth)),
        makePayrollCell(`px-3 py-3 font-mono ${values.baseSalary ? 'font-semibold text-warn' : 'text-dim'}`, rupiah(values.baseSalary || 0)),
        makePayrollCell(`px-3 py-3 font-mono ${values.meal ? 'font-semibold text-success' : 'text-dim'}`, rupiah(values.meal || 0)),
        makePayrollCell('px-3 py-3 font-mono font-semibold text-success', rupiah(values.insentif || 0)), kerajinan,
        makePayrollCell('px-3 py-3 font-mono font-semibold text-danger', rupiah(values.potonganKasbon)),
        makePayrollCell('px-3 py-3 font-mono font-semibold text-danger', rupiah(values.kasbonKantor)),
        makePayrollCell('px-3 py-3 font-mono font-semibold text-warn', rupiah(values.sisaKasbon)),
        makePayrollCell('px-3 py-3 bg-success/10 font-mono font-bold text-success', rupiah(values.totalWage))
      );
      const submitted = makePayrollCell('px-3 py-3 text-[10px] text-muted whitespace-nowrap', '');
      const submitter = document.createElement('span'); submitter.className = 'font-medium text-fg-soft'; submitter.textContent = values.submittedBy;
      const timestamp = document.createElement('span'); timestamp.className = 'font-mono text-[9px] text-dim'; timestamp.textContent = values.formattedDateTime;
      submitted.append(submitter, document.createElement('br'), timestamp); row.appendChild(submitted);
      const actions = makePayrollCell('px-3 py-3 text-center space-x-2 whitespace-nowrap sticky right-0 backdrop-blur-md bg-base/90 border-l border-line shadow-[-10px_0_15px_-3px_rgba(0,0,0,0.1)]', '');
      const view = document.createElement('button'); view.type = 'button'; view.className = 'view-btn rounded-lg border border-brand/40 bg-brand/10 px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-brand transition-all hover:bg-brand/25 active:scale-95'; view.dataset.id = record.id; view.title = 'View Payslip'; view.textContent = 'View';
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'delete-btn inline-block rounded-lg border border-danger/40 bg-danger/10 px-2 py-1.5 align-middle text-[10px] font-bold uppercase tracking-wider text-danger transition-all hover:bg-danger/25 active:scale-95'; remove.dataset.id = record.id; remove.dataset.name = record.workerName; remove.dataset.period = record.recordMonth; remove.title = 'Delete submission'; remove.textContent = 'Delete';
      view.setAttribute('aria-label', `View payslip for ${values.workerName || 'worker'}`);
      remove.setAttribute('aria-label', `Delete submission for ${values.workerName || 'worker'}`);
      actions.append(view);
      if (payrollLocked(record)) {
        const note = document.createElement('span');
        note.className = 'text-xs text-fg-soft';
        note.textContent = 'Linked history · read only';
        actions.append(note);
      } else actions.append(remove);
      row.appendChild(actions);

      fragment.appendChild(row);
    });
    body.replaceChildren(fragment);
    $('grandTotalWageDisplay').textContent = rupiah(grandTotal);
    $('grandTotalRecordCount').textContent = `${ordered.length} submission${ordered.length === 1 ? '' : 's'}`;
    const footerRow = document.createElement('tr'); footerRow.className = 'bg-success/10 text-success';
    const footerLabel = document.createElement('td'); footerLabel.colSpan = 10; footerLabel.className = 'p-4 text-right text-[11px] font-extrabold uppercase tracking-wider'; footerLabel.textContent = 'Total net payroll';
    const footerTotal = makePayrollCell('p-4 font-mono text-sm font-extrabold text-success', rupiah(grandTotal));
    const footerCount = document.createElement('td'); footerCount.colSpan = 2; footerCount.className = 'p-4 text-[10px] font-normal text-muted'; footerCount.textContent = `${ordered.length} worker(s)`;
    footerRow.append(footerLabel, footerTotal, footerCount); footer.replaceChildren(footerRow);
  }

  setBulkPayslipButtonState();
  setExportExcelButtonState();
}

if (state.isOwner) {
  $('payrollTableBody')?.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const deleteBtn = target.closest('.delete-btn');
    if (deleteBtn) { e.stopPropagation(); deletePayrollRecord(deleteBtn.dataset.id, deleteBtn.dataset.name, deleteBtn.dataset.period); return; }

    if (target.closest('button, a, input, select, textarea') && !target.closest('.view-btn')) return;
    const row = target.closest('tr.payroll-record-row');
    if (row) openPayrollRow(row);
  });
  $('payrollTableBody')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target instanceof Element ? e.target.closest('tr.payroll-record-row') : null;
    if (!row || e.target !== row) return;
    e.preventDefault();
    openPayrollRow(row);
  });
}

function openPayrollRow(row) {
  const record = state.records.find(r => r.id === row.dataset.id);
  if (record) openPayslip(record);
}

function openPayslip(record) {
  if (!state.isOwner) return;
  const payload = payslipPayload(record, state.wages, state.rosterDocs);
  writeFilterState(); try { sessionStorage.setItem('selectedWorker', JSON.stringify(payload)); } catch (_err) { toast('Storage error — could not open the payslip.', 'error'); return; }
  window.location.href = 'worker-detail.html';
}

async function deletePayrollRecord(recordId, workerName, month) {
  if (!validMonth(month)) return toast('Cannot delete a record with an invalid payroll month.', 'error');
  const periodFormatted = monthShort(month);
  if (!confirm(`Permanently delete the submission for "${workerName}" (${periodFormatted})?`)) return;
  try {
    await runTransaction(db, async (transaction) => {
      const recordRef = doc(db, 'payroll_records', recordId);
      const wageRef = doc(db, 'default_wages', workerName);
      const inputRef = doc(db, 'payroll_inputs', recordId);
      const recordSnap = await transaction.get(recordRef);
      const wageSnap = await transaction.get(wageRef);
      const inputSnap = await transaction.get(inputRef);

      if (!recordSnap.exists()) return;
      const rec = recordSnap.data();
      if (payrollLocked(rec)) throw new Error('Linked history is read only.');

      if (rec.workerName !== workerName || rec.recordMonth !== month) {
        throw new PeriodError('Record changed. Refresh payroll before deleting.');
      }
      const input = inputSnap.data();
      if (input && (input.workerName !== workerName || input.recordMonth !== month ||
          input.status !== 'finalized' || input.finalizedRecordId !== recordId)) {
        throw new PeriodError('Payroll input does not match this record. Review it before deleting.');
      }

      if (rec.potonganKasbon > 0) {
        const currentLama = requireLoanBalance(wageSnap.exists() ? wageSnap.data() : undefined);
        transaction.update(wageRef, {
          kasbonLama: currentLama + rec.potonganKasbon,
          updatedAt: serverTimestamp()
        });
      }

      store.audit(transaction, 'payroll.delete', 'payroll_records', recordId);
      transaction.delete(recordRef);
      if (inputSnap.exists()) transaction.delete(inputRef);
    });
    if (historyResult) selectMonth(activeMonth);
    toast(`Record for ${workerName} deleted.`, 'success');
  } catch (err) {
    if (err instanceof PeriodError || err instanceof LoanReconciliationError) return toast(err.message, 'error', 6000);
    console.error('deletePayrollRecord error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied. Could not delete record.' : 'Failed to delete the record.', 'error');
  }
}
function persistAndRender() { writeFilterState(); renderPayrollTable(); }
const persistAndRenderDebounced = debounce(persistAndRender, 180);
on($('tablePeriodFilter'), 'change', event => selectMonth(event.target.value));
on($('tableCategoryFilter'), 'change', persistAndRender); on($('tableSearchInput'), 'input', persistAndRenderDebounced);
on($('clearPeriodFilterBtn'), 'click', showHistory);
for (const [id, delta] of [['payrollPrev', -1], ['payrollNext', 1]]) {
  on($(id), 'click', () => {
    pager.move(delta);
    renderPayrollTable();
    document.querySelector('.payroll-table-scroll').scrollTop = 0;
  });
}
on($('payrollTableHead'), 'click', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  const button = target?.closest('.payroll-sort-button');
  if (!button) return;
  const key = button.dataset.sortKey;
  if (!PAYROLL_TABLE_SORT_FIELDS.has(key)) return;
  if (payrollSort.key === key && payrollSort.direction === 'descending') payrollSort = { key: null, direction: 'ascending' };
  else payrollSort = { key, direction: payrollSort.key === key && payrollSort.direction === 'ascending' ? 'descending' : 'ascending' };
  savePayrollTableSort();
  renderPayrollTable();
});
on($('clearPayrollSortBtn'), 'click', () => {
  payrollSort = { key: null, direction: 'ascending' };
  savePayrollTableSort();
  renderPayrollTable();
});
on($('ownerSection'), 'click', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('[data-clear-payroll-filters]')) clearPayrollFilters();
});

/* ==========================================================================
   Worker Roster, Categories & Rules Section
   ========================================================================== */
const editor = state.isOwner ? createEmployeeEditor({
  state, store, wagesReady: () => payrollWagesLoaded, formatMoney, parseMoney, rupiah, formatRuleSummary, toast
}) : null;

function formatRuleSummary(rule) {
  if (rule.type === 'per_unit') return `${rupiah(rule.rate)} / unit`;
  if (rule.type === 'percentage') return `${rule.rate}% of amount`;
  if (rule.type === 'fixed') return `Fixed +${rupiah(rule.rate)}`;
  return 'Overrides Insentif';
}

function renderCategoryRulesList() {
  const listEl = $('categoryRulesList');
  const cat = $('ruleCategorySelect')?.value;
  if (!listEl) return;
  const docData = cat ? state.rosterDocs[cat] : null;
  const rules = Array.isArray(docData?.rules) ? docData.rules.map(normalizeRule) : [];
  if (!cat || rules.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'py-3 text-center text-xs italic text-dim';
    empty.textContent = cat ? 'No category-wide rules yet (standard base + meal + insentif).' : 'Create or select a category.';
    listEl.replaceChildren(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  rules.forEach((rule) => {
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between gap-2 py-2';
    const info = document.createElement('div');
    info.className = 'min-w-0';
    const title = document.createElement('p');
    title.className = 'truncate text-xs font-semibold text-fg';
    title.textContent = rule.label;
    const sub = document.createElement('p');
    sub.className = 'text-[10px] text-muted';
    sub.textContent = `${formatRuleSummary(rule)}${rule.combineGroup ? ` · Group: ${rule.combineGroup}` : ''}`;
    info.append(title, sub);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'shrink-0 rounded px-2 py-1 text-[10px] font-bold uppercase text-danger hover:bg-danger/15 disabled:opacity-50';
    del.textContent = 'Remove';
    del.setAttribute('aria-label', 'Remove rule ' + rule.label);
    del.addEventListener('click', async () => {
      del.disabled = true;
      try {
        const result = await saveRosterDoc(cat, (existing) => {
          const cur = Array.isArray(existing.rules) ? existing.rules.map(normalizeRule) : [];
          return { rules: cur.filter((r) => r.id !== rule.id) };
        });
        if (result.ok) toast(`Removed rule "${rule.label}" from ${cat}.`, 'success');
      } finally {
        del.disabled = false;
      }
    });
    row.append(info, del);
    frag.appendChild(row);
  });
  listEl.replaceChildren(frag);
}

const linkedWorkerMessage = 'This worker has linked history and cannot be removed from the roster. Leave them out of monthly payroll instead.';

function isLinkedWorker(roster, name) {
  return Object.hasOwn(roster?.employeeIdsByName ?? {}, name);
}

const collapsedCategories = new Set();

function showRosterPanel(button, category) {
  const panel = $(button.getAttribute('aria-controls'));
  const open = category !== undefined || panel.hidden;
  for (const control of [$('manageCategories'), $('addRosterWorker')]) {
    const selected = control === button && open;
    control.setAttribute('aria-expanded', String(selected));
    $(control.getAttribute('aria-controls')).hidden = !selected;
  }
  if (!open) return;
  const adding = button === $('addRosterWorker');
  if (category !== undefined) {
    $(adding ? 'newWorkerCategory' : 'ruleCategorySelect').value = category;
    if (!adding) renderCategoryRulesList();
  }
  panel.scrollIntoView({ block: 'nearest' });
  $(adding ? 'newWorkerName' : 'ruleCategorySelect').focus();
}
for (const id of ['manageCategories', 'addRosterWorker']) {
  on($(id), 'click', event => showRosterPanel(event.currentTarget));
}

function rosterElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (tag === 'button') element.type = 'button';
  if (text !== undefined) element.textContent = text;
  return element;
}

function rosterWorkerRow(cat, name) {
  const archived = isArchived(cat, name);
  const linked = isLinkedWorker(state.rosterDocs[cat], name);
  const item = rosterElement('li', 'roster-worker');
  const info = rosterElement('div', 'roster-identity');
  info.append(rosterElement('span', 'roster-name', name));
  if (archived) info.append(rosterElement('span', 'roster-badge', 'Archived'));
  if (linked) {
    const note = rosterElement('span', 'roster-badge', 'Linked');
    note.title = linkedWorkerMessage;
    note.setAttribute('role', 'note');
    note.setAttribute('aria-label', 'Linked history · cannot remove');
    info.append(note);
  }
  if (!archived && payrollWagesLoaded && !hasCompleteWages(state.wages[name])) {
    info.append(rosterElement('small', 'roster-incomplete', 'Wage setup incomplete'));
  }

  const actions = rosterElement('div', 'roster-actions');
  if (!archived) {
    const editBtn = rosterElement('button', 'edit-worker-btn', 'Edit');
    editBtn.dataset.cat = cat;
    editBtn.dataset.name = name;
    actions.append(editBtn);
  }
  const toggle = rosterElement('button', 'roster-toggle', archived ? 'Reactivate' : 'Archive');
  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    try {
      await store.setWorkerInactive(cat, name, !archived);
      toast(archived ? 'Worker reactivated.' : 'Worker archived. Payroll history is unchanged.', 'success');
    } catch (err) {
      toast(err.message || 'Could not update the roster.', 'error');
    } finally {
      toggle.disabled = false;
    }
  });
  actions.append(toggle);
  if (!linked && !archived) {
    const removeBtn = rosterElement('button', 'remove-worker-btn', 'Remove');
    removeBtn.dataset.cat = cat;
    removeBtn.dataset.name = name;
    removeBtn.title = 'Remove employee';
    removeBtn.setAttribute('aria-label', 'Remove ' + name + ' from ' + cat);
    actions.append(removeBtn);
  }
  item.append(info, actions);
  return item;
}

function rosterCard(cat, active, names, index, searching) {
  const card = rosterElement('section', 'roster-card');
  const header = rosterElement('div', 'roster-card-header');
  const heading = document.createElement('h3');
  const disclosure = rosterElement('button', 'roster-disclosure');
  disclosure.append(rosterElement('span', 'roster-category', cat),
    rosterElement('span', 'roster-count', active + ' active'));
  heading.append(disclosure);
  const tools = rosterElement('div', 'roster-card-tools');
  for (const [label, target] of [['+ Add worker', 'addRosterWorker'], ['Rules', 'manageCategories']]) {
    const button = rosterElement('button', 'roster-shortcut', label);
    button.setAttribute('aria-label', label + ' · ' + cat);
    button.addEventListener('click', () => showRosterPanel($(target), cat));
    tools.append(button);
  }
  header.append(heading, tools);
  const list = rosterElement('ul', 'roster-members');
  list.id = 'roster-members-' + index;
  disclosure.setAttribute('aria-controls', list.id);
  function expand(open) {
    list.hidden = !open;
    disclosure.setAttribute('aria-expanded', String(open));
  }
  expand(searching || !collapsedCategories.has(cat));
  disclosure.addEventListener('click', () => {
    expand(list.hidden);
    if (list.hidden) collapsedCategories.add(cat);
    else collapsedCategories.delete(cat);
  });
  for (const name of names) list.append(rosterWorkerRow(cat, name));
  if (!names.length) list.append(rosterElement('li', 'roster-empty', 'No workers yet. Add a worker to this category.'));
  card.append(header, list);
  return card;
}

function renderRosterList() {
  const container = $('rosterListContainer');
  if (!container || !state.isOwner) return;
  const status = $('rosterStatus').querySelector('input:checked').value;
  const search = $('rosterSearch').value.trim().toLocaleLowerCase();
  const filter = $('rosterCategoryFilter').value || 'ALL';
  const categories = getAllCategories();
  const frag = document.createDocumentFragment();
  let active = 0, archived = 0, matches = 0;
  categories.forEach((cat, index) => {
    const workers = state.roster[cat] || [];
    const count = workers.filter(name => !isArchived(cat, name)).length;
    active += count;
    archived += workers.length - count;
    if (filter !== 'ALL' && filter !== cat) return;
    const names = workers.filter(name =>
      (status === 'all' || isArchived(cat, name) === (status === 'archived')) &&
      name.toLocaleLowerCase().includes(search));
    if (!names.length && (search || workers.length || status === 'archived')) return;
    matches += names.length;
    frag.append(rosterCard(cat, count, names, index, Boolean(search)));
  });
  $('rosterSummary').textContent = active + ' active across ' + categories.length +
    (categories.length === 1 ? ' category' : ' categories') + (archived ? ' · ' + archived + ' archived' : '');
  $('rosterResults').textContent = matches + (matches === 1 ? ' worker found' : ' workers found');
  if (!frag.childElementCount) {
    const message = search ? 'No workers match your search. Try another name or filter.' :
      !categories.length ? 'Create a category to start adding workers.' :
      status === 'archived' ? 'No archived workers in this selection.' : 'No active workers here. Select All to show archived workers.';
    frag.append(rosterElement('p', 'roster-empty', message));
  }
  container.replaceChildren(frag);
}
on($('rosterSearch'), 'input', renderRosterList);
on($('rosterStatus'), 'change', renderRosterList);
on($('rosterCategoryFilter'), 'change', renderRosterList);
on($('ruleCategorySelect'), 'change', renderCategoryRulesList);
$('rosterListContainer')?.addEventListener('click', (e) => {
  const editBtn = e.target.closest('.edit-worker-btn');
  if (editBtn) { editor?.open(editBtn.dataset.cat, editBtn.dataset.name); return; }
  const btn = e.target.closest('.remove-worker-btn');
  if (btn) removeWorkerFromRoster(btn.dataset.cat, btn.dataset.name);
});

async function saveRosterDoc(cat, updater, { mode = 'update' } = {}) {
  const docRef = doc(db, 'worker_roster', cat);
  try {
    const saved = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(docRef);
      const exists = snap.exists();
      if (mode === 'create' && exists) {
        const err = new Error(`Category "${cat}" already exists.`);
        err.code = 'category-exists';
        throw err;
      }
      if (mode === 'update' && !exists) {
        const err = new Error(`Category "${cat}" no longer exists. Refresh the page and try again.`);
        err.code = 'category-not-found';
        throw err;
      }
      const existing = exists
        ? snap.data()
        : { category: cat, workers: [], rules: [], workerRules: {} };
      const patch = typeof updater === 'function' ? updater(existing) : updater;
      if (patch === null || patch === undefined) return null;
      const payload = {
        // Preserve identity metadata from the latest transaction read on replacement.
        ...existing,
        category: cat,
        workers: Array.isArray(patch.workers) ? patch.workers : (Array.isArray(existing.workers) ? existing.workers : []),
        rules: Array.isArray(patch.rules) ? patch.rules : (Array.isArray(existing.rules) ? existing.rules : []),
        workerRules: patch.workerRules !== undefined ? patch.workerRules : (existing.workerRules || {}),
        updatedAt: serverTimestamp()
      };
      await store.checkRosterChange(transaction, existing, payload);
      const additions = payload.workers.filter(name => !existing.workers.includes(name));
      if (additions.length) {
        const mark = await store.checkNames(transaction, additions);
        mark();
      }
      let action = exists ? 'category.edit' : 'category.create';
      if (additions.length) action = 'roster.add';
      else if (existing.workers.length > payload.workers.length) action = 'roster.remove';
      store.audit(transaction, action, 'worker_roster', cat, existing, payload);
      transaction.set(docRef, payload);
      return payload;
    });
    if (saved === null) return { ok: false, code: 'no-op', error: 'No changes were saved.' };
    return { ok: true, data: saved };
  } catch (err) {
    console.error(`saveRosterDoc(${cat}) error:`, err);
    const code = err?.code || 'unknown';
    let error;
    if (
      code === 'category-exists' ||
      code === 'category-not-found' ||
      code === 'worker-exists' ||
      code === 'worker-linked' ||
      code === 'worker-not-found'
    ) {
      error = err.message;
    } else if (code === 'permission-denied') {
      error = 'Permission denied. Only the owner can modify categories and rosters.';
    } else if (code === 'aborted' || code === 'failed-precondition') {
      error = 'Another session updated this category at the same time. Please try again.';
    } else if (code === 'unavailable') {
      error = 'Network unavailable. Check your connection and try again.';
    } else {
      error = err?.message || 'Could not update Firebase category/roster.';
    }
    toast(error, 'error', 5000);
    return { ok: false, code, error };
  }
}

if (state.isOwner) {
  $('addCategoryForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cat = $('newCategoryNameInput').value.trim();
    if (!cat) return;
    if (state.rosterDocs[cat]) { toast(`Category "${cat}" already exists.`, 'error'); return; }
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const result = await saveRosterDoc(cat, { workers: [], rules: [], workerRules: {} }, { mode: 'create' });
      if (!result.ok) return;
      $('newCategoryNameInput').value = '';
      toast(`Category "${cat}" created.`, 'success');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $('deleteCategoryBtn')?.addEventListener('click', async () => {
    const cat = $('ruleCategorySelect')?.value;
    if (!cat) return;
    const count = (state.roster[cat] || []).length;
    if (count) { toast('Move or remove employees before deleting a category.', 'error'); return; }
    const btn = $('deleteCategoryBtn');
    if (btn) btn.disabled = true;
    try {
      const references = await firestore.getDocsFromServer(query(collection(db, 'roles'), where('allowedCategories', 'array-contains', cat)));
      const admins = references.docs.filter(row => row.data().role === 'admin')
        .map(row => row.data().displayName || row.data().email || row.id);
      const reminder = admins.length
        ? '\n\nAssigned to ' + admins.join(', ') + '. Remove this assignment in Team. Recreating the category can restore their access.'
        : '';
      if (!confirm('Delete category "' + cat + '"? Historical payroll records are kept.' + reminder)) return;
      await store.deleteEmptyCategory(cat);
      editor?.closeIfEditing(cat);
      toast(`Category "${cat}" deleted.` + (admins.length ? ' Review obsolete assignments in Team.' : ''), 'success', 6000);
    } catch (err) {
      console.error('deleteCategoryBtn error:', err);
      toast(
        err?.code === 'permission-denied'
          ? 'Permission denied. Only the owner can delete categories.'
          : err?.message || 'Could not delete category.',
        'error',
        5000
      );
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('addCategoryRuleForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cat = $('ruleCategorySelect')?.value;
    const label = $('catRuleLabel').value.trim();
    const type = $('catRuleType').value;
    const rate = Number($('catRuleRate').value || 0);
    const combineGroup = $('catRuleCombineGroup').value.trim();
    if (!cat) { $('ruleCategorySelect').focus(); toast('Select a category.', 'error'); return; }
    if (!label) { $('catRuleLabel').focus(); toast('Enter a category rule label.', 'error'); return; }
    if (!e.currentTarget.reportValidity()) return;
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const result = await saveRosterDoc(cat, (existing) => {
        const existingRules = Array.isArray(existing.rules) ? existing.rules : [];
        let id = slugifyRuleId(label);
        if (existingRules.some((r) => r.id === id)) id = `${id}_${Date.now().toString(36).slice(-3)}`;
        return { rules: [...existingRules, normalizeRule({ id, label, inputLabel: label, type, rate, combineGroup })] };
      });
      if (!result.ok) return;
      e.target.reset();
      toast(`Rule added to ${cat}.`, 'success');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $('addWorkerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cat = $('newWorkerCategory').value;
    const name = $('newWorkerName').value.trim();
    if (!cat || !name) return;
    if (!payrollWagesLoaded) return toast('Wait for wage settings to load before adding an employee.', 'error');
    if ((state.roster[cat] || []).includes(name)) { toast(`"${name}" is already in ${cat}.`, 'error'); return; }
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const result = await saveRosterDoc(cat, (existing) => {
        const workers = Array.isArray(existing.workers) ? [...existing.workers] : [];
        if (workers.includes(name)) {
          const err = new Error(`"${name}" is already in ${cat}.`);
          err.code = 'worker-exists';
          throw err;
        }
        workers.push(name);
        return { workers };
      });
      if (!result.ok) return;
      $('newWorkerName').value = '';
      editor.open(cat, name, { added: true });
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

}
async function removeWorkerFromRoster(cat, name) {
  if (!confirm(`Remove "${name}" from the ${cat} roster?`)) return;
  const result = await saveRosterDoc(cat, (existing) => {
    if (isLinkedWorker(existing, name)) {
      const err = new Error(linkedWorkerMessage);
      err.code = 'worker-linked';
      throw err;
    }
    if (existing.workerRules?.[name]?.inactive === true) {
      throw new Error('This worker is archived. Reactivate them before removing them.');
    }
    const workers = (Array.isArray(existing.workers) ? existing.workers : []).filter((w) => w !== name);
    const nextWorkerRules = { ...(existing.workerRules || {}) };
    delete nextWorkerRules[name];
    return { workers, workerRules: nextWorkerRules };
  });
  if (!result.ok) return;
  editor?.closeIfEditing(cat, name);
  toast(`Removed ${name}.`, 'success');
}

/* ==========================================================================
   Boot
   ========================================================================== */
(function init() {
  const preType = params.get('type');
  if (preType && getAvailableCategories().includes(preType)) { workerTypeSelect.value = preType; workerTypeSelect.disabled = true; workerTypeSelect.dataset.locked = 'true'; }
  updateWorkerOptions(); renderDynamicInputs(); populateLombokWorkerDropdown(); renderLombokDynamicInputs();

  on($('recordMonth'), 'change', renderDynamicInputs);
  on($('lombokRecordMonth'), 'change', renderLombokDynamicInputs);
  workerSelect.addEventListener('change', () => { 
    $('kasbonKantorInput').value = '0'; 
    renderDynamicInputs(); 
  });

  workerTypeSelect.addEventListener('change', () => { 
    updateWorkerOptions(); 
    renderDynamicInputs(); 
  });

  if (state.isOwner) {
    $('lombokForm')?.addEventListener('input', (e) => {
      if (e.target && e.target.id !== 'lombokWorker' && e.target.id !== 'lombokRecordMonth') {
        lombokFormDirty = true;
      }
    });
    $('lombokWorker')?.addEventListener('change', () => { 
      lombokFormDirty = false;
      renderLombokDynamicInputs(); 
      const cfg = state.wages[$('lombokWorker').value] || {};
      lombokOriginal = payrollWagesLoaded ? editValues(cfg) : null;
      $('lombokUangMakanInput').value = formatMoney(cfg.uangMakan || 0);
      $('lombokInsentifInput').value = formatMoney(cfg.insentif || 0);
      $('lombokKasbonLamaInput').value = formatMoney(cfg.kasbonLama || 0);
      $('lombokPotonganKasbonInput').value = formatMoney(cfg.potonganKasbon || 0);
      $('lombokKasbonKantorInput').value = '0'; 
    });
  }
})();

initializeSidebar({ role: state.role, displayName: state.user, currentSection: 'dashboard' });
if (state.isOwner) {
  selectMonth($('overviewMonthFilter').value);
  on($('overviewMonthFilter'), 'change', event => selectMonth(event.target.value));
}
window.addEventListener('pagehide', () => {
  stopSubmissionList();
  months.stop();
  historyRequest?.abort();
  unsubAdminInputs?.();
  for (const sub of subscriptions) sub.stop();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  watchSubmissionList();
  settingsError = false;
  rosterReady = false;
  payrollWagesLoaded = false;
  for (const sub of subscriptions) sub.stop = sub.start();
  if (state.isOwner) selectMonth($('overviewMonthFilter').value);
  else subscribeAdminInputs($('adminInputsMonthFilter')?.value);
});
$('overviewAttentionCard')?.addEventListener('click', () => navigateToPayrollTable());
renderOverview();
