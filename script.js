/* ==========================================================================
   Payroll Portal — dashboard controller
   ========================================================================== */

import {
  collection, doc, setDoc, deleteDoc, runTransaction,
  query, where, getDocs, orderBy, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { db, requireRole, logout } from "./firebase-init.js";
import { CATEGORIES } from "./categories.js";
import { initializeSidebar } from "./sidebar.js";

/* --------------------------------------------------------------- constants */
const BONUS_KERAJINAN    = 300_000;
const CLEANING_ALLOWANCE = 1_000_000;
const RATES = { gpsUnit: 5_000, gpsInstall: 25_000, gpsCheck: 15_000, cctvInstall: 25_000, cctvService: 15_000, salesCommission: 0.01 };

const LOMBOK_WORKERS = [
  { name: "Efendi Zulsilhamdi",         category: "Mekanik HPZ" },
  { name: "Afrilia Indriyani",           category: "Admin HPZ"   },
  { name: "Iwan Pratama",                category: "Sales HPZ"   },
  { name: "Ni Kadek Dwina Suryani Dewi", category: "Admin HPZ"   }
];
const LOMBOK_NAMES   = new Set(LOMBOK_WORKERS.map((w) => w.name));
const LOMBOK_BY_NAME = new Map(LOMBOK_WORKERS.map((w) => [w.name, w.category]));

const DEFAULT_ROSTER = {
  "Admin GPS": ["Mei Dhea Cahya Ardika", "Tri Maharani"],
  "Finance HPZ": ["Wahyuningsih"],
  "Finance VNS": ["Christy Martika"],
  "Admin HPZ": ["Ni Luh Ayu Atmi Kamaratih", "Widya Nurliza", "Ni Luh Febriyanti", "Aldina Verbiana", "Afrilia Indriyani", "Ni Kadek Dwina Suryani Dewi"],
  "Team comm": ["Tio Atrik Herdiansyah"], "Sales HPZ": ["Richard Antonius", "Iwan Pratama"],
  "Gudang": ["Pande Gede Ngurah Dana", "Ashera Devi Swarna Vista", "Nadia Ayu Riskiyah Putri", "Ganna Sine Kustury Vegat"],
  "Driver": ["Hersi Arnantyo", "Wiraganda Pattiwaellapia"],
  "Mekanik HPZ": ["Rohmad Imam Safii", "Ahmad Ardy Firmansyah", "Candra Bayu Pratama", "Munhamir Amin Almadkur", "Efendi Zulsilhamdi"],
  "Mekanik GPS": ["Heri Hermansah", "Hauzi Alwi"], "Mekanik CCTV": ["Jackson M Bessie", "Stefanus Rofinus R C"],
  "Helper": ["Yoyok Ujianto"]
};

const $  = (id) => document.getElementById(id);
const on = (el, evt, fn, opts) => el && el.addEventListener(evt, fn, opts);
const state = { user: null, uid: null, role: null, isOwner: false, allowedCategories: [], roster: structuredClone(DEFAULT_ROSTER), wages: {}, records: [], inputs: [], pendingInputs: [] };
let payrollWagesLoaded = false;
let payrollRecordsLoaded = false;
const pendingInputQueue = [];
const queuedPendingInputIds = new Set();
const processingPendingInputIds = new Set();
const pendingInputAttention = new Map();
let pendingInputQueueRunning = false;

const nf = new Intl.NumberFormat('en-US');
const formatMoney = (v) => { const digits = String(v ?? '').replace(/\D/g, ''); return digits ? nf.format(Number(digits)) : ''; };
const parseMoney = (v) => Number(String(v ?? '').replace(/\D/g, '')) || 0;
const rupiah = (n) => `Rp ${nf.format(Math.round(Number(n) || 0))}`;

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

function getAvailableCategories() {
  return state.isOwner ? CATEGORIES : state.allowedCategories;
}

function fillCategorySelect(select, { includeAll = false, allLabel = 'All Categories', categories = CATEGORIES } = {}) {
  if (!select) return; select.replaceChildren();
  if (includeAll) select.appendChild(new Option(allLabel, 'ALL', false, true));
  categories.forEach((c) => select.appendChild(new Option(c, c)));
}
fillCategorySelect($('settingCategorySelect'), { includeAll: true });
fillCategorySelect($('newWorkerCategory')); fillCategorySelect($('rosterCategoryFilter'), { includeAll: true });

(function addLombokTableFilter() {
  const sel = $('tableCategoryFilter'); if (!sel) return;
  sel.replaceChildren(new Option('All Categories', 'ALL', false, true));
  CATEGORIES.forEach((c) => sel.appendChild(new Option(c, c)));
  const sep = new Option('──────────', 'SEP'); sep.disabled = true;
  sel.appendChild(sep); sel.appendChild(new Option('★ Lombok Workers (Owner only)', 'LOMBOK'));
})();

const params = new URLSearchParams(window.location.search);
const { user, role, displayName, allowedCategories } = await requireRole(['owner', 'admin']);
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
    $('gajiPokokSettingsSection')?.classList.remove('hidden');
    $('lombokFormSection')?.classList.remove('hidden');
    $('adminInputsSection')?.remove();
  } else {
    $('overviewSection')?.remove();
    $('ownerSection')?.remove();
    $('gajiPokokSettingsSection')?.remove();
    $('lombokFormSection')?.remove();
    $('pendingInputsSection')?.remove();
    $('workerRosterModal')?.remove();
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
  if ($('tableCategoryFilter') && typeof s.category === 'string') $('tableCategoryFilter').value = s.category;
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
bindCollapsible([$('toggleSettingsBtn')], $('settingsContent'), $('settingsChevron'), $('settingsToggleLabel'));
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
const field = (id, label, { type = 'number', value = '0', money = false, min = '0', placeholder = '' } = {}) => `<div><label for="${id}" class="mb-2 block text-[11px] font-semibold uppercase tracking-wider text-brand">${label}</label><input type="${type}" id="${id}" value="${value}" ${type === 'number' ? `min="${min}"` : ''} inputmode="${money ? 'numeric' : 'decimal'}" class="field ${money ? 'money-input' : ''} font-mono" placeholder="${placeholder}" /></div>`;
const lombokField = (id, label, { type = 'number', value = '0', money = false, min = '0', placeholder = '' } = {}) => `<div><label for="${id}" class="mb-2 block text-[11px] font-semibold uppercase tracking-wider text-warn">${label}</label><input type="${type}" id="${id}" value="${value}" ${type === 'number' ? `min="${min}"` : ''} inputmode="${money ? 'numeric' : 'decimal'}" class="field ${money ? 'money-input' : ''} font-mono" placeholder="${placeholder}" /></div>`;

function renderDynamicInputs() {
  const cat = workerTypeSelect.value; const w = workerSelect.value; 
  if ($('punctualityBlock')) {
    $('punctualityBlock').classList.remove('hidden');
  }
  let html = '';
  switch (cat) {
    case 'Admin GPS': 
      if (w === 'Tri Maharani') html = `<div class="md:col-span-2">${field('insentifOverride', 'Insentif Khusus Tri Maharani (IDR)', { type: 'text', value: '', money: true, placeholder: 'Leave blank for base wage' })}</div>`;
      else html = `<div class="md:col-span-2">${field('unitCount', 'Jumlah Penjualan Unit GPS')}</div>`; 
      break;
    case 'Sales HPZ': 
      if (w === 'Richard Antonius') {
        html = `<div class="md:col-span-2">${field('sales2MonthsAgo', 'Total Penjualan 2 Bulan Lalu (IDR)', { type: 'text', value: '', money: true, placeholder: 'Optional...' })}</div>`; 
      } else {
        html = `<p class="md:col-span-2 text-xs italic text-muted">Standard wage components apply for this worker.</p>`;
      }
      break;
    case 'Mekanik HPZ': 
      if (w === 'Rohmad Imam Safii') html = `<div class="md:col-span-2">${field('instalasiHpzAmount', 'Total Penjualan Instalasi HPZ Bulan Ini (IDR)', { type: 'text', value: '', money: true, placeholder: 'Optional...' })}</div>`;
      else html = `<p class="md:col-span-2 text-xs italic text-muted">No installation commission assigned for this worker.</p>`;
      break;
    case 'Mekanik GPS': case 'Helper': html = field('pasangGpsUnits', 'Jumlah Pasang GPS') + field('cekGpsUnits', 'Jumlah Cek Unit GPS'); break;
    case 'Mekanik CCTV': html = field('pasangCctvUnits', 'Jumlah Pasang CCTV') + field('servisCctvUnits', 'Jumlah Servis CCTV'); break;
    default: html = `<p class="md:col-span-2 text-xs italic text-muted">No variable metrics required for this role — standard wage components apply.</p>`;
  }
  $('dynamicInputs').innerHTML = html;
}

function renderLombokDynamicInputs() {
  if (!$('lombokWorker')) return;
  const w = $('lombokWorker').value; const cat = LOMBOK_BY_NAME.get(w) || ''; $('lombokCategoryDisplay').textContent = cat || '—';
  let html = ''; const f = (id, label, opts) => lombokField(`lombok_${id}`, label, opts);
  switch (cat) {
    case 'Admin GPS': 
      if (w === 'Tri Maharani') html = `<div class="md:col-span-2">${f('insentifOverride', 'Insentif Khusus Tri Maharani (IDR)', { type: 'text', value: '', money: true, placeholder: 'Leave blank for base wage' })}</div>`;
      else html = `<div class="md:col-span-2">${f('unitCount', 'Jumlah Penjualan Unit GPS')}</div>`; 
      break;
    case 'Sales HPZ': 
      if (w === 'Richard Antonius') {
        html = `<div class="md:col-span-2">${f('sales2MonthsAgo', 'Total Penjualan 2 Bulan Lalu (IDR)', { type: 'text', value: '', money: true, placeholder: 'Optional...' })}</div>`; 
      } else {
        html = `<p class="md:col-span-2 text-xs italic text-muted">Standard wage components apply.</p>`;
      }
      break;
    case 'Mekanik HPZ': 
      if (w === 'Rohmad Imam Safii') html = `<div class="md:col-span-2">${f('instalasiHpzAmount', 'Total Penjualan Instalasi HPZ Bulan Ini (IDR)', { type: 'text', value: '', money: true, placeholder: 'Optional...' })}</div>`;
      else html = `<p class="md:col-span-2 text-xs italic text-muted">No installation commission assigned for this worker.</p>`;
      break;
    case 'Mekanik GPS': case 'Helper': html = f('pasangGpsUnits', 'Jumlah Pasang GPS') + f('cekGpsUnits', 'Jumlah Cek Unit GPS'); break;
    case 'Mekanik CCTV': html = f('pasangCctvUnits', 'Jumlah Pasang CCTV') + f('servisCctvUnits', 'Jumlah Servis CCTV'); break;
    default: html = w ? `<p class="md:col-span-2 text-xs italic text-muted">No variable metrics required for this role — standard wage components apply.</p>` : `<p class="md:col-span-2 text-xs italic text-muted">Select a Lombok worker to load their performance fields.</p>`;
  }
  $('lombokDynamicInputs').innerHTML = html;
}

function updateWorkerOptions() {
  const cat = workerTypeSelect.value;
  const allowed = getAvailableCategories();
  const workers = (cat && allowed.includes(cat) ? (state.roster[cat] || []) : []).filter((name) => !LOMBOK_NAMES.has(name));
  workerSelect.replaceChildren(new Option('Select Worker', '', true, true)); workerSelect.firstElementChild.disabled = true;
  workers.forEach((name) => workerSelect.appendChild(new Option(name, name)));
}
function updateSettingsWorkerDropdown() {
  if (!$('settingCategorySelect') || !$('settingWorkerSelect')) return;
  const cat = $('settingCategorySelect').value;
  const list = cat === 'ALL' ? [...new Set(Object.values(state.roster).flat())].sort((a, b) => a.localeCompare(b)) : (state.roster[cat] || []);
  const sel = $('settingWorkerSelect'); sel.replaceChildren(new Option('Select Worker', '', true, true)); sel.firstElementChild.disabled = true;
  list.forEach((name) => sel.appendChild(new Option(name, name)));
}
function populateLombokWorkerDropdown() {
  const sel = $('lombokWorker'); if (!sel) return; sel.replaceChildren(new Option('Select Lombok Worker', '', true, true)); sel.firstElementChild.disabled = true;
  LOMBOK_WORKERS.forEach((w) => sel.appendChild(new Option(`${w.name} — ${w.category}`, w.name)));
}

const SETTING_FIELDS = ['settingGajiPokokAmount', 'settingInsentifAmount', 'settingUangMakanAmount', 'settingKasbonLama', 'settingPotonganKasbon', 'settingKasbonKantor'];
function updateSisaKasbonLive() {
  const lama = parseMoney($('settingKasbonLama').value); const pot = parseMoney($('settingPotonganKasbon').value);
  $('settingSisaKasbonDisplay').textContent = rupiah(Math.max(0, lama - pot));
}
function loadSettingsForWorker(workerName) {
  const cfg = state.wages[workerName];
  const vals = cfg ? { settingGajiPokokAmount: cfg.defaultGajiPokok, settingInsentifAmount: cfg.insentif, settingUangMakanAmount: cfg.uangMakan, settingKasbonLama: cfg.kasbonLama, settingPotonganKasbon: cfg.potonganKasbon, settingKasbonKantor: cfg.kasbonKantor } : Object.fromEntries(SETTING_FIELDS.map((id) => [id, 0]));
  SETTING_FIELDS.forEach((id) => { $(id).value = formatMoney(vals[id] ?? 0); }); updateSisaKasbonLive();
}
on($('settingCategorySelect'), 'change', updateSettingsWorkerDropdown);
on($('settingWorkerSelect'), 'change', (e) => loadSettingsForWorker(e.target.value));
on($('settingKasbonLama'), 'input', updateSisaKasbonLive); on($('settingPotonganKasbon'), 'input', updateSisaKasbonLive);

function resolveLoan(record, settings = {}) {
  const kasbonLama = record.kasbonLama !== undefined ? record.kasbonLama : (settings.kasbonLama || 0);
  const rawDeduct  = record.potonganKasbon !== undefined ? record.potonganKasbon : (settings.potonganKasbon || 0);
  const kasbonKantor = record.kasbonKantor !== undefined ? record.kasbonKantor : (settings.kasbonKantor || 0);
  const potongan = kasbonLama > 0 && rawDeduct > 0 ? Math.min(rawDeduct, kasbonLama) : 0;
  const finalPotongan = record.potonganKasbon !== undefined ? record.potonganKasbon : potongan;
  return { kasbonLama, potonganKasbon: finalPotongan, kasbonKantor, sisaKasbon: Math.max(0, kasbonLama - finalPotongan) };
}
function isKerajinanEligible(record) { 
  if (LOMBOK_NAMES.has(record.workerName)) return false; 
  return record.hasKerajinanBonus === true || record.hasKerajinanBonus === 'true'; 
}

function calculateTotalWage(record, settings = {}) {
  const base = record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : (settings.defaultGajiPokok || 0);
  const meal = record.uangMakan !== undefined ? record.uangMakan : (settings.uangMakan || 0);
  const m = record.metrics || {};
  
  let baseInsentif = record.insentif !== undefined ? record.insentif : (settings.insentif || 0);
  if (record.workerName === 'Tri Maharani' && m.insentifOverride !== undefined) {
    baseInsentif = m.insentifOverride;
  }
  
  const bonusKerajinan = isKerajinanEligible(record) ? BONUS_KERAJINAN : 0;
  const { potonganKasbon, kasbonKantor } = resolveLoan(record, settings);
  const ded = potonganKasbon + kasbonKantor; 
  
  switch (record.workerType) {
    case 'Admin GPS': {
      const gpsSalesBonus = (record.workerName === 'Tri Maharani') ? 0 : (m.unitCount || 0) * RATES.gpsUnit;
      return base + meal + baseInsentif + bonusKerajinan + gpsSalesBonus - ded;
    }
    case 'Sales HPZ': {
      if (record.workerName === 'Richard Antonius') return meal + bonusKerajinan + (m.sales2MonthsAgo || 0) * RATES.salesCommission - ded;
      return base + meal + baseInsentif + bonusKerajinan - ded;
    }
    case 'Mekanik HPZ': {
      const instalasiBonus = (record.workerName === 'Rohmad Imam Safii') ? (m.instalasiHpzAmount || 0) * RATES.salesCommission : 0;
      return base + meal + baseInsentif + bonusKerajinan + instalasiBonus - ded;
    }
    case 'Mekanik GPS': return base + meal + baseInsentif + bonusKerajinan + (m.pasangGpsUnits || 0) * RATES.gpsInstall + (m.cekGpsUnits || 0) * RATES.gpsCheck - ded;
    case 'Mekanik CCTV': return base + meal + baseInsentif + bonusKerajinan + (m.pasangCctvUnits || 0) * RATES.cctvInstall + (m.servisCctvUnits || 0) * RATES.cctvService - ded;
    case 'Helper': return base + meal + baseInsentif + bonusKerajinan + (m.pasangGpsUnits || 0) * RATES.gpsInstall + (m.cekGpsUnits || 0) * RATES.gpsCheck + (m.cleaningServiceAllowance ?? CLEANING_ALLOWANCE) - ded;
    default: return base + meal + baseInsentif + bonusKerajinan - ded;
  }
}

/* ==========================================================================
   Submit Records & Persist Deductions
   ========================================================================== */
function buildMetrics(category, workerName, prefix = '') {
  const metrics = {};
  switch (category) {
    case 'Admin GPS':
      if (workerName === 'Tri Maharani') {
        const overrideVal = $(`${prefix}insentifOverride`)?.value;
        if (overrideVal && overrideVal.trim() !== '') metrics.insentifOverride = parseMoney(overrideVal);
      } else {
        metrics.unitCount = Number($(`${prefix}unitCount`)?.value || 0);
      }
      break;
    case 'Sales HPZ':
      if (workerName === 'Richard Antonius') {
        const salesVal = $(`${prefix}sales2MonthsAgo`)?.value;
        if (salesVal && salesVal.trim() !== '') metrics.sales2MonthsAgo = parseMoney(salesVal);
      }
      break;
    case 'Mekanik HPZ':
      if (workerName === 'Rohmad Imam Safii') {
        const instVal = $(`${prefix}instalasiHpzAmount`)?.value;
        if (instVal && instVal.trim() !== '') metrics.instalasiHpzAmount = parseMoney(instVal);
      }
      break;
    case 'Mekanik GPS': metrics.pasangGpsUnits = Number($(`${prefix}pasangGpsUnits`)?.value || 0); metrics.cekGpsUnits = Number($(`${prefix}cekGpsUnits`)?.value || 0); break;
    case 'Mekanik CCTV': metrics.pasangCctvUnits = Number($(`${prefix}pasangCctvUnits`)?.value || 0); metrics.servisCctvUnits = Number($(`${prefix}servisCctvUnits`)?.value || 0); break;
    case 'Helper': metrics.pasangGpsUnits = Number($(`${prefix}pasangGpsUnits`)?.value || 0); metrics.cekGpsUnits = Number($(`${prefix}cekGpsUnits`)?.value || 0); metrics.cleaningServiceAllowance = CLEANING_ALLOWANCE; break;
  }
  return metrics;
}

$('payrollForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const workerName = workerSelect.value, category = workerTypeSelect.value, month = $('recordMonth').value;
  if (!workerName || !category || !month) { toast('Please select a worker and payroll month.', 'error'); return; }
  if (LOMBOK_NAMES.has(workerName)) { toast('That worker is Lombok-only and cannot be filed from this form.', 'error'); return; }
  if (!state.isOwner && !state.allowedCategories.includes(category)) { toast('You are not authorized to submit for this category.', 'error'); return; }

  const submitBtn = $('submitPayrollBtn'); submitBtn.disabled = true;
  try {
    const metrics = buildMetrics(category, workerName);
    const hasKerajinanBonus = $('hasKerajinanBonus').value === 'true';
    const kasbonKantor = parseMoney($('kasbonKantorInput').value);

    if (state.isOwner) {
      const dupSnap = await getDocs(query(collection(db, 'payroll_records'), where('workerName', '==', workerName), where('recordMonth', '==', month)));
      if (!dupSnap.empty) { toast(`A record for "${workerName}" already exists for ${month}.`, 'error', 5000); return; }

      const recordId = `${workerName}__${month}`;
      await runTransaction(db, async (transaction) => {
        const recordRef = doc(db, 'payroll_records', recordId);
        const inputRef = doc(db, 'payroll_inputs', recordId);
        const wageRef = doc(db, 'default_wages', workerName);
        const recordSnap = await transaction.get(recordRef);
        const inputSnap = await transaction.get(inputRef);
        const wageSnap = await transaction.get(wageRef);

        if (recordSnap.exists()) {
          const dupErr = new Error('DUPLICATE_RECORD');
          dupErr.code = 'duplicate-record';
          throw dupErr;
        }
        if (inputSnap.exists() && inputSnap.data().status === 'pending') {
          const pendingErr = new Error('PENDING_INPUT_EXISTS');
          pendingErr.code = 'pending-input-exists';
          throw pendingErr;
        }

        const cfg = wageSnap.exists() ? wageSnap.data() : {};
        const kasbonLama = cfg.kasbonLama || 0, setting = cfg.potonganKasbon || 0;
        const potongan = kasbonLama > 0 && setting > 0 ? Math.min(setting, kasbonLama) : 0;
        const sisaKasbon = Math.max(0, kasbonLama - potongan);

        transaction.set(recordRef, {
          workerName, workerType: category, recordMonth: month,
          hasKerajinanBonus, isLombok: false, kasbonKantor, potonganKasbon: potongan, kasbonLama,
          defaultGajiPokok: cfg.defaultGajiPokok || 0, uangMakan: cfg.uangMakan || 0, insentif: cfg.insentif || 0,
          metrics, submittedBy: state.user || 'Admin', timestamp: serverTimestamp()
        });

        transaction.set(wageRef, {
          kasbonLama: sisaKasbon, kasbonKantor: 0, updatedAt: serverTimestamp()
        }, { merge: true });
      });

      toast(`Record for ${workerName} submitted successfully.`, 'success');
    } else {
      const inputId = `${workerName}__${month}`;
      await runTransaction(db, async (transaction) => {
        const inputRef = doc(db, 'payroll_inputs', inputId);
        const inputSnap = await transaction.get(inputRef);
        if (inputSnap.exists()) {
          const dupErr = new Error('DUPLICATE_INPUT');
          dupErr.code = 'duplicate-input';
          throw dupErr;
        }
        transaction.set(inputRef, {
          workerName,
          workerType: category,
          recordMonth: month,
          hasKerajinanBonus,
          kasbonKantor,
          metrics,
          status: 'pending',
          submittedByUid: state.uid,
          submittedByName: state.user || 'Admin',
          timestamp: serverTimestamp()
        });
      });

      toast(`Input for ${workerName} submitted for review.`, 'success');
    }

    $('payrollForm').reset(); $('recordMonth').value = month;
    workerTypeSelect.value = category;
    updateWorkerOptions(); renderDynamicInputs(); $('kasbonKantorInput').value = '0';
  } catch (err) {
    if (err?.code === 'duplicate-record') toast(`A record for "${workerName}" already exists for ${month}.`, 'error', 5000);
    else if (err?.code === 'pending-input-exists') toast(`A pending input for "${workerName}" (${month}) is being processed automatically.`, 'error', 6000);
    else if (err?.code === 'duplicate-input') toast(`"${workerName}" has already been submitted for ${month}.`, 'error', 5000);
    else if (err?.code === 'permission-denied') toast('Permission denied. Could not save submission.', 'error', 5000);
    else toast('Could not save the record. Please try again.', 'error');
  }
  finally { submitBtn.disabled = false; }
});

if (state.isOwner) {
  $('lombokForm')?.addEventListener('submit', async (e) => {
  e.preventDefault(); if (!state.isOwner) { toast('Only the owner can file Lombok records.', 'error'); return; }
  const workerName = $('lombokWorker').value, category = LOMBOK_BY_NAME.get(workerName), month = $('lombokRecordMonth').value;
  if (!workerName || !category || !month) { toast('Please select a Lombok worker and payroll month.', 'error'); return; }

  const submitBtn = $('lombokSubmitBtn'); submitBtn.disabled = true;
  try {
    const dupSnap = await getDocs(query(collection(db, 'payroll_records'), where('workerName', '==', workerName), where('recordMonth', '==', month)));
    if (!dupSnap.empty) { toast(`A record for "${workerName}" already exists for ${month}.`, 'error', 5000); return; }

    const metrics = buildMetrics(category, workerName, 'lombok_');
    const enteredUangMakan = parseMoney($('lombokUangMakanInput').value);
    const enteredInsentif = parseMoney($('lombokInsentifInput').value);
    const enteredKasbonLama = parseMoney($('lombokKasbonLamaInput').value);
    const enteredPotongan = parseMoney($('lombokPotonganKasbonInput').value);
    const enteredKasbonKantor = parseMoney($('lombokKasbonKantorInput').value);
    const potongan = enteredKasbonLama > 0 && enteredPotongan > 0 ? Math.min(enteredPotongan, enteredKasbonLama) : 0;
    const sisaKasbon = Math.max(0, enteredKasbonLama - potongan);
    const recordId = `${workerName}__${month}`;

    await runTransaction(db, async (transaction) => {
      const recordRef = doc(db, 'payroll_records', recordId);
      const wageRef = doc(db, 'default_wages', workerName);
      const recordSnap = await transaction.get(recordRef);
      const wageSnap = await transaction.get(wageRef);

      if (recordSnap.exists()) {
        const dupErr = new Error('DUPLICATE_RECORD');
        dupErr.code = 'duplicate-record';
        throw dupErr;
      }

      const cfg = wageSnap.exists() ? wageSnap.data() : {};

      transaction.set(recordRef, {
        workerName, workerType: category, recordMonth: month,
        hasKerajinanBonus: false, isLombok: true, kasbonKantor: enteredKasbonKantor,
        potonganKasbon: potongan, kasbonLama: enteredKasbonLama, defaultGajiPokok: cfg.defaultGajiPokok || 0, uangMakan: enteredUangMakan,
        insentif: enteredInsentif, metrics, submittedBy: state.user || 'Admin', timestamp: serverTimestamp()
      });

      transaction.set(wageRef, {
        uangMakan: enteredUangMakan, insentif: enteredInsentif, potonganKasbon: enteredPotongan,
        kasbonLama: sisaKasbon, kasbonKantor: 0, updatedAt: serverTimestamp()
      }, { merge: true });
    });

    toast(`Lombok record for ${workerName} submitted successfully.`, 'success');
    $('lombokForm').reset(); $('lombokRecordMonth').value = month; $('lombokKasbonKantorInput').value = '0';
    $('lombokCategoryDisplay').textContent = '—'; $('lombokDynamicInputs').innerHTML = `<p class="md:col-span-2 text-xs italic text-muted">Select a Lombok worker to load their performance fields.</p>`;
  } catch (err) {
    if (err?.code === 'duplicate-record') toast(`A record for "${workerName}" already exists for ${month}.`, 'error', 5000);
    else toast('Could not save the record. Please try again.', 'error');
  }
  finally { submitBtn.disabled = false; }
  });

  $('gajiPokokForm')?.addEventListener('submit', async (e) => {
  e.preventDefault(); const workerName = $('settingWorkerSelect').value;
  if (!workerName) { toast('Select a worker first.', 'error'); return; }
  const payload = {
    workerName, defaultGajiPokok: parseMoney($('settingGajiPokokAmount').value),
    insentif: parseMoney($('settingInsentifAmount').value), uangMakan: parseMoney($('settingUangMakanAmount').value),
    kasbonLama: parseMoney($('settingKasbonLama').value), potonganKasbon: parseMoney($('settingPotonganKasbon').value),
    kasbonKantor: parseMoney($('settingKasbonKantor').value), updatedAt: serverTimestamp()
  };
  try { await setDoc(doc(db, 'default_wages', workerName), payload); toast(`Wage & loan configuration saved for ${workerName}.`, 'success'); e.target.reset(); $('settingSisaKasbonDisplay').textContent = 'Rp 0'; updateSettingsWorkerDropdown(); }
  catch (_err) { toast('Failed to save configuration.', 'error'); }
  });
}

/* ==========================================================================
   Firestore listeners
   ========================================================================== */
if (state.isOwner) {
  onSnapshot(collection(db, 'worker_roster'), (snap) => {
    const merged = structuredClone(DEFAULT_ROSTER);
    snap.forEach((d) => { const { category, workers } = d.data(); if (category && Array.isArray(workers) && workers.length > 0) merged[category] = workers; });
    state.roster = merged; try { localStorage.setItem('payrollRoster', JSON.stringify(merged)); } catch (_) { /* ignore */ }
    updateWorkerOptions(); updateSettingsWorkerDropdown(); renderRosterList();
  }, (err) => {
    console.error('worker_roster listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading roster.' : 'Could not load roster data.', 'error');
  });
} else {
  const adminRosterDocs = new Map();
  state.allowedCategories.forEach((cat) => {
    onSnapshot(doc(db, 'worker_roster', cat), (snap) => {
      if (snap.exists()) adminRosterDocs.set(cat, snap.data());
      else adminRosterDocs.delete(cat);
      const merged = structuredClone(DEFAULT_ROSTER);
      adminRosterDocs.forEach(({ category, workers }) => {
        if (category && Array.isArray(workers) && workers.length > 0) merged[category] = workers;
      });
      state.roster = merged; try { localStorage.setItem('payrollRoster', JSON.stringify(merged)); } catch (_) { /* ignore */ }
      updateWorkerOptions(); updateSettingsWorkerDropdown(); renderRosterList();
    }, (err) => {
      console.error(`worker_roster (${cat}) listener error:`, err);
      toast(err?.code === 'permission-denied' ? 'Permission denied loading roster.' : 'Could not load roster data.', 'error');
    });
  });
}

if (state.isOwner) {
  onSnapshot(collection(db, 'default_wages'), (snap) => {
    const map = {};
    snap.forEach((d) => {
      const x = d.data();
      const name = x.workerName || d.id;
      map[name] = { defaultGajiPokok: x.defaultGajiPokok || 0, insentif: x.insentif || 0, uangMakan: x.uangMakan || 0, kasbonLama: x.kasbonLama || 0, potonganKasbon: x.potonganKasbon || 0, kasbonKantor: x.kasbonKantor || 0 };
    });
    state.wages = map;
    payrollWagesLoaded = true;
    
    const selectedLombok = $('lombokWorker')?.value;
    if (selectedLombok && map[selectedLombok]) {
        const cfg = map[selectedLombok];
        $('lombokUangMakanInput').value = formatMoney(cfg.uangMakan || 0);
        $('lombokInsentifInput').value = formatMoney(cfg.insentif || 0);
        $('lombokKasbonLamaInput').value = formatMoney(cfg.kasbonLama || 0);
        $('lombokPotonganKasbonInput').value = formatMoney(cfg.potonganKasbon || 0);
        $('lombokKasbonKantorInput').value = '0';
    }
    scheduleRender();
    renderOverview();
  }, (err) => {
    console.error('default_wages listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading wages.' : 'Could not load wage data.', 'error');
  });

  onSnapshot(query(collection(db, 'payroll_records'), orderBy('timestamp', 'desc')), (snap) => {
    state.records = snap.docs.map((d) => {
      const data = d.data(); const date = data.timestamp?.toDate ? data.timestamp.toDate() : new Date();
      return { id: d.id, ...data, dateISO: date.toISOString(), formattedDateTime: date.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) };
    });
    payrollRecordsLoaded = true;
    scheduleRender(); renderOverview();
  }, (err) => {
    console.error('payroll_records listener error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied loading payroll records.' : 'Could not load payroll records.', 'error');
  });

  onSnapshot(query(collection(db, 'payroll_inputs'), where('status', '==', 'pending')), (snap) => {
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
    toast(`Processed ${processedCount} submitted input${processedCount === 1 ? '' : 's'}.`, 'success');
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
    let workerLabel = '';
    await runTransaction(db, async (transaction) => {
      const inputRef = doc(db, 'payroll_inputs', inputId);
      const inputSnap = await transaction.get(inputRef);
      if (!inputSnap.exists() || inputSnap.data().status !== 'pending') {
        const err = new Error('INPUT_NOT_PENDING');
        err.code = 'input-not-pending';
        throw err;
      }

      const inputData = inputSnap.data();
      workerLabel = inputData.workerName || inputId;
      const recordRef = doc(db, 'payroll_records', inputId);
      const wageRef = doc(db, 'default_wages', inputData.workerName);
      const recordSnap = await transaction.get(recordRef);
      const wageSnap = await transaction.get(wageRef);

      if (recordSnap.exists()) {
        const err = new Error('DUPLICATE_RECORD');
        err.code = 'duplicate-record';
        throw err;
      }

      const cfg = wageSnap.exists() ? wageSnap.data() : {};
      const kasbonLama = cfg.kasbonLama || 0, setting = cfg.potonganKasbon || 0;
      const potongan = kasbonLama > 0 && setting > 0 ? Math.min(setting, kasbonLama) : 0;
      const sisaKasbon = Math.max(0, kasbonLama - potongan);

      transaction.set(recordRef, {
        workerName: inputData.workerName,
        workerType: inputData.workerType,
        recordMonth: inputData.recordMonth,
        hasKerajinanBonus: Boolean(inputData.hasKerajinanBonus),
        isLombok: false,
        kasbonKantor: Number(inputData.kasbonKantor) || 0,
        potonganKasbon: potongan,
        kasbonLama,
        defaultGajiPokok: cfg.defaultGajiPokok || 0,
        uangMakan: cfg.uangMakan || 0,
        insentif: cfg.insentif || 0,
        metrics: inputData.metrics || {},
        submittedBy: inputData.submittedByName || 'Admin',
        timestamp: serverTimestamp()
      });

      transaction.set(wageRef, {
        kasbonLama: sisaKasbon,
        kasbonKantor: 0,
        updatedAt: serverTimestamp()
      }, { merge: true });

      transaction.update(inputRef, {
        status: 'finalized',
        finalizedAt: serverTimestamp(),
        finalizedRecordId: inputId
      });
    });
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
    await deleteDoc(doc(db, 'payroll_inputs', inputId));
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
    await deleteDoc(doc(db, 'payroll_inputs', inputId));
    toast(`Pending input for ${workerName} deleted.`, 'success');
  } catch (err) {
    console.error('deleteAdminInput error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied. Could not delete input.' : 'Failed to delete input.', 'error');
  }
}

function subscribeAdminInputs(month) {
  if (unsubAdminInputs) { unsubAdminInputs(); unsubAdminInputs = null; }
  if (state.isOwner) return;
  if (!month || !state.uid || state.allowedCategories.length === 0) {
    state.inputs = [];
    renderAdminInputs();
    return;
  }
  const q = query(
    collection(db, 'payroll_inputs'),
    where('recordMonth', '==', month),
    where('submittedByUid', '==', state.uid)
  );
  unsubAdminInputs = onSnapshot(q, (snap) => {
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

function getDisplayedPayrollRecords() {
  const cat = $('tableCategoryFilter')?.value || 'ALL';
  const search = $('tableSearchInput')?.value.trim().toLowerCase() || '';
  const period = $('tablePeriodFilter')?.value || '';
  return state.records.filter((record) => {
    const isLombok = LOMBOK_NAMES.has(record.workerName);
    const categoryMatches = cat === 'LOMBOK' ? isLombok : cat === 'ALL' || cat === 'SEP' ? true : record.workerType === cat;
    return categoryMatches && (!period || record.recordMonth === period) && (!search || (record.workerName || '').toLowerCase().includes(search));
  });
}

function setBulkPayslipButtonState({ working = false, current = 0, total = 0 } = {}) {
  const button = $('downloadAllPayslipsBtn');
  const label = $('downloadAllPayslipsText');
  if (!button || !label) return;
  const count = getDisplayedPayrollRecords().length;
  button.disabled = working || count === 0;
  label.textContent = working ? `Generating ZIP (${current}/${total})...` : 'Download All Payslips (.zip)';
  button.title = count ? `Download ${count} displayed payslip${count === 1 ? '' : 's'} as a ZIP file` : 'No payslips match the current filters';
}

function filenameSafe(value, fallback = 'Payslip') {
  const cleaned = String(value ?? '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/\s+/g, '_').replace(/^\.+|\.+$/g, '');
  return cleaned || fallback;
}

function zipPeriodLabel(records) {
  const selected = $('tablePeriodFilter')?.value;
  const periods = selected ? [selected] : [...new Set(records.map((record) => record.recordMonth).filter(Boolean))].sort();
  if (!periods.length) return 'Undated';
  const periodEnd = (month) => {
    const [year, monthNumber] = month.split('-').map(Number);
    return `${year}-${String(monthNumber).padStart(2, '0')}-${String(new Date(year, monthNumber, 0).getDate()).padStart(2, '0')}`;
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
  const records = getDisplayedPayrollRecords();
  if (!records.length) { toast('No payslips match the current filters.', 'error'); setBulkPayslipButtonState(); return; }
  if (typeof window.JSZip !== 'function') { toast('ZIP library failed to load. Check your connection and try again.', 'error', 6000); return; }

  const button = $('downloadAllPayslipsBtn');
  const errors = [];
  const rootName = `Payslips_${zipPeriodLabel(records)}`;
  const zip = new window.JSZip();
  const rootFolder = zip.folder(rootName);
  const usedNames = new Set();
  let renderer;
  setBulkPayslipButtonState({ working: true, current: 0, total: records.length });
  try {
    renderer = await getBulkPayslipRenderer();
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      setBulkPayslipButtonState({ working: true, current: index + 1, total: records.length });
      try {
        const settings = state.wages[record.workerName] || {};
        const loan = resolveLoan(record, settings);
        const payload = { ...settings, ...record, ...loan, isLombok: LOMBOK_NAMES.has(record.workerName), totalWage: calculateTotalWage(record, settings) };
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
    setBulkPayslipButtonState();
  }
}

$('downloadAllPayslipsBtn')?.addEventListener('click', downloadAllPayslips);

function parseYm(ym) {
  if (!ym) return null;
  const parts = String(ym).split('-');
  if (parts.length < 2) return null;
  const y = Number(parts[0]), m = Number(parts[1]);
  if (isNaN(y) || isNaN(m)) return null;
  return new Date(y, m - 1, 1);
}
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

  const selectedMonth = monthFilter.value;
  if (!selectedMonth) return;
  const monthRecords = state.records.filter((record) => record.recordMonth === selectedMonth);
  const categoryTotals = new Map();
  let netPayroll = 0;
  for (const record of monthRecords) {
    const netPay = calculateTotalWage(record, state.wages[record.workerName] || {});
    netPayroll += netPay;
    const category = record.workerType || 'Uncategorized';
    categoryTotals.set(category, (categoryTotals.get(category) || 0) + netPay);
  }

  const totalElement = $('overviewTotalNetPayroll');
  const totalValue = Number(totalElement?.dataset.value) || 0;
  animateNumber(totalElement, totalValue, netPayroll);

  const recordCountElement = $('overviewRecordCount');
  const recordCount = Number(recordCountElement?.dataset.value) || 0;
  animateNumber(recordCountElement, recordCount, monthRecords.length);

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
    emptyState.textContent = `No payroll records for ${monthLabel(selectedMonth)} yet.`;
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

function renderPayrollTableLegacy() {
  if (!state.isOwner || !$('payrollTableBody')) return;
  const cat = $('tableCategoryFilter').value, search = $('tableSearchInput').value.trim().toLowerCase(), period = $('tablePeriodFilter').value;
  const filtered = state.records.filter((r) => {
    const isLombok = LOMBOK_NAMES.has(r.workerName); let catMatch = true;
    if (cat === 'LOMBOK') catMatch = isLombok; else if (cat !== 'ALL' && cat !== 'SEP') catMatch = r.workerType === cat;
    return catMatch && (!period || r.recordMonth === period) && (!search || (r.workerName || '').toLowerCase().includes(search));
  });

  if (cat === 'LOMBOK') $('summarySubtext').textContent = period ? `Lombok-only commitment for ${monthLabel(period)}.` : 'Total Lombok payroll commitment across all recorded periods.';
  else $('summarySubtext').textContent = period ? `Total net payroll commitment for ${monthLabel(period)}.` : 'Total net payroll commitment across all recorded periods.';

  if (filtered.length === 0) {
    $('payrollTableBody').innerHTML = `<tr><td colspan="13" class="p-10 text-center text-xs text-dim">No matching financial records found.</td></tr>`;
    $('payrollTableFooter').innerHTML = ''; $('grandTotalWageDisplay').textContent = 'Rp 0'; $('grandTotalRecordCount').textContent = '0 Submissions Included'; return;
  }

  const groups = new Map();
  filtered.forEach((r) => { const key = monthLabel(r.recordMonth); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r); });
  const frag = document.createDocumentFragment(); let grandTotal = 0;

  for (const [monthYear, records] of groups) {
    const head = document.createElement('tr'); head.className = 'border-y border-line bg-inset'; head.innerHTML = `<td colspan="13" class="px-4 py-3 text-[10px] font-semibold uppercase tracking-wider text-brand">${monthYear} — ${records.length} submission${records.length === 1 ? '' : 's'}</td>`; frag.appendChild(head);

    for (const record of records) {
      const settings = state.wages[record.workerName] || {};
      const { potonganKasbon, kasbonKantor, sisaKasbon } = resolveLoan(record, settings);
      const totalWage = calculateTotalWage(record, settings); grandTotal += totalWage;

      const isLombokRec = LOMBOK_NAMES.has(record.workerName);
      const kerajinanBadge = isKerajinanEligible(record) ? `<span class="rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[10px] font-semibold text-success">Yes</span>` : `<span class="rounded-full border border-danger/40 bg-danger/10 px-2 py-0.5 text-[10px] font-semibold text-danger">No</span>`;
      const lombokBadge = isLombokRec ? `<span class="ml-2 inline-block align-middle rounded border border-warn/50 bg-warn/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-warn">Lombok</span>` : '';
      
      const actionCell = `<td class="px-3 py-3 text-center space-x-2 whitespace-nowrap sticky right-0 backdrop-blur-md bg-base/90 border-l border-line shadow-[-10px_0_15px_-3px_rgba(0,0,0,0.1)]">
        <button type="button" class="view-btn rounded-lg border border-brand/40 bg-brand/10 px-2 py-1.5 text-[10px] font-bold uppercase tracking-wider text-brand transition-all hover:bg-brand/25 active:scale-95" data-id="${record.id}" title="View Payslip">View</button>
        ${state.isOwner ? `<button type="button" class="delete-btn inline-block rounded-lg border border-danger/40 bg-danger/10 p-1.5 align-middle text-danger transition-all hover:bg-danger/25 active:scale-95" data-id="${record.id}" data-name="${record.workerName}" data-period="${monthShort(record.recordMonth)}" title="Delete submission"><svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg></button>` : ''}
      </td>`;

      const row = document.createElement('tr'); row.dataset.recordId = record.id; row.className = `group border-b border-line/40 transition-colors hover:bg-panel/40${isLombokRec ? ' bg-warn/[0.03]' : ''}`;
      const effectiveGajiPokok = record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : settings.defaultGajiPokok;
      const effectiveUangMakan = record.uangMakan !== undefined ? record.uangMakan : settings.uangMakan;
      
      let effectiveInsentif = record.insentif !== undefined ? record.insentif : settings.insentif;
      if (record.workerName === 'Tri Maharani' && record.metrics?.insentifOverride !== undefined) {
          effectiveInsentif = record.metrics.insentifOverride;
      }

      row.innerHTML = `<td class="px-3 py-3 font-medium text-fg transition-colors group-hover:text-brand">${record.workerName}${lombokBadge}</td><td class="px-3 py-3"><span class="rounded-lg border border-line bg-panel/70 px-2 py-1 text-[10px] font-semibold text-fg-soft whitespace-nowrap">${record.workerType}</span></td><td class="px-3 py-3 font-mono text-[11px] text-brand whitespace-nowrap">${monthShort(record.recordMonth)}</td><td class="px-3 py-3 font-mono ${effectiveGajiPokok ? 'font-semibold text-warn' : 'text-dim'}">${rupiah(effectiveGajiPokok || 0)}</td><td class="px-3 py-3 font-mono ${effectiveUangMakan ? 'font-semibold text-success' : 'text-dim'}">${rupiah(effectiveUangMakan || 0)}</td><td class="px-3 py-3 font-mono font-semibold text-success">${rupiah(effectiveInsentif || 0)}</td><td class="px-3 py-3 whitespace-nowrap">${kerajinanBadge}</td><td class="px-3 py-3 font-mono font-semibold text-danger">${rupiah(potonganKasbon)}</td><td class="px-3 py-3 font-mono font-semibold text-danger">${rupiah(kasbonKantor)}</td><td class="px-3 py-3 font-mono font-semibold text-warn">${rupiah(sisaKasbon)}</td><td class="px-3 py-3 bg-success/10 font-mono font-bold text-success">${rupiah(totalWage)}</td><td class="px-3 py-3 text-[10px] text-muted whitespace-nowrap"><span class="font-medium text-fg-soft">${record.submittedBy || '—'}</span><br><span class="font-mono text-[9px] text-dim">${record.formattedDateTime || ''}</span></td>${actionCell}`;
      frag.appendChild(row);
    }
  }
  $('payrollTableBody').replaceChildren(frag); $('grandTotalWageDisplay').textContent = rupiah(grandTotal); $('grandTotalRecordCount').textContent = `${filtered.length} Submission${filtered.length === 1 ? '' : 's'} Included`;
  $('payrollTableFooter').innerHTML = `<tr class="bg-success/10 text-success"><td colspan="10" class="p-4 text-right text-[11px] font-extrabold uppercase tracking-wider">Grand Total Payroll Commitment</td><td class="p-4 font-mono text-sm font-extrabold text-success">${rupiah(grandTotal)}</td><td colspan="2" class="p-4 text-[10px] font-normal text-muted">${filtered.length} worker(s)</td></tr>`;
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
let payrollParityChecked = false;
const expandedPayrollRows = new Set();

function getPayrollTableValues(record) {
  const settings = state.wages[record.workerName] || {};
  const { potonganKasbon, kasbonKantor, sisaKasbon } = resolveLoan(record, settings);
  const totalWage = calculateTotalWage(record, settings);
  const kerajinanEligible = isKerajinanEligible(record);
  let insentif = record.insentif !== undefined ? record.insentif : settings.insentif;
  if (record.workerName === 'Tri Maharani' && record.metrics?.insentifOverride !== undefined) insentif = record.metrics.insentifOverride;

  return {
    workerName: record.workerName,
    workerType: record.workerType,
    recordMonth: record.recordMonth,
    baseSalary: record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : settings.defaultGajiPokok,
    meal: record.uangMakan !== undefined ? record.uangMakan : settings.uangMakan,
    insentif,
    kerajinanEligible,
    potonganKasbon,
    kasbonKantor,
    sisaKasbon,
    totalWage,
    submittedBy: record.submittedBy || '—',
    formattedDateTime: record.formattedDateTime || '',
    isLombok: LOMBOK_NAMES.has(record.workerName)
  };
}

function checkPayrollParity() {
  let differences = 0;
  state.records.forEach((record) => {
    const settings = state.wages[record.workerName] || {};
    const legacyLoan = resolveLoan(record, settings);
    const legacyValues = {
      baseSalary: (record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : settings.defaultGajiPokok) || 0,
      meal: (record.uangMakan !== undefined ? record.uangMakan : settings.uangMakan) || 0,
      insentif: (() => {
        let value = record.insentif !== undefined ? record.insentif : settings.insentif;
        if (record.workerName === 'Tri Maharani' && record.metrics?.insentifOverride !== undefined) value = record.metrics.insentifOverride;
        return value || 0;
      })(),
      potonganKasbon: legacyLoan.potonganKasbon,
      kasbonKantor: legacyLoan.kasbonKantor,
      sisaKasbon: legacyLoan.sisaKasbon,
      totalWage: calculateTotalWage(record, settings),
      kerajinanEligible: isKerajinanEligible(record)
    };
    const values = getPayrollTableValues(record);
    Object.entries(legacyValues).forEach(([field, legacyValue]) => {
      const matches = field === 'kerajinanEligible'
        ? legacyValue === values[field]
        : rupiah(legacyValue) === rupiah(values[field]);
      if (!matches) {
        differences += 1;
        console.error('payroll parity mismatch', { worker: record.workerName, field, legacyValue, helperValue: values[field] });
      }
    });
  });
  if (differences === 0) console.log('payroll parity OK', state.records.length);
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
  $('tablePeriodFilter').value = '';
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

function createPayrollDetailRow(record, values) {
  const detail = document.createElement('tr');
  detail.id = `payroll-detail-${encodeURIComponent(record.id)}`;
  detail.dataset.detailFor = record.id;
  detail.className = 'payroll-detail-row border-b border-line/40 bg-inset/60';
  const cell = document.createElement('td');
  cell.colSpan = 13;
  cell.className = 'px-4 py-4 sm:px-6';
  const heading = document.createElement('h3');
  heading.className = 'mb-3 text-[10px] font-bold uppercase tracking-wider text-muted';
  heading.textContent = `Pay breakdown · ${values.workerName || 'Worker'}`;
  const list = document.createElement('dl');
  list.className = 'grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8';
  const amounts = [
    ['Base pay', values.baseSalary || 0],
    ['Meal', values.meal || 0],
    ['Kerajinan bonus', values.kerajinanEligible ? BONUS_KERAJINAN : 0],
    ['Incentive', values.insentif || 0],
    ['Loan deduction', values.potonganKasbon],
    ['Kasbon kantor', values.kasbonKantor],
    ['Remaining loan', values.sisaKasbon],
    ['Net pay', values.totalWage]
  ];
  for (const [label, amount] of amounts) {
    const item = document.createElement('div');
    item.className = 'min-w-0';
    const term = document.createElement('dt');
    term.className = 'text-[9px] font-semibold uppercase tracking-wide text-muted';
    term.textContent = label;
    const value = document.createElement('dd');
    value.className = 'mt-1 break-words font-mono text-xs font-semibold text-fg';
    value.textContent = rupiah(amount);
    item.append(term, value);
    list.appendChild(item);
  }
  cell.append(heading, list);
  detail.appendChild(cell);
  return detail;
}

function togglePayrollRow(row) {
  const recordId = row.dataset.recordId;
  const record = state.records.find((item) => item.id === recordId);
  if (!record) return;
  const expanded = !expandedPayrollRows.has(recordId);
  row.setAttribute('aria-expanded', String(expanded));
  if (expanded) {
    expandedPayrollRows.add(recordId);
    row.setAttribute('aria-controls', `payroll-detail-${encodeURIComponent(recordId)}`);
    row.after(createPayrollDetailRow(record, getPayrollTableValues(record)));
  } else {
    expandedPayrollRows.delete(recordId);
    row.removeAttribute('aria-controls');
    if (row.nextElementSibling?.dataset.detailFor === recordId) row.nextElementSibling.remove();
  }
}

function renderPayrollTable() {
  if (!state.isOwner || !$('payrollTableBody')) return;
  const cat = $('tableCategoryFilter').value;
  const search = $('tableSearchInput').value.trim().toLowerCase();
  const period = $('tablePeriodFilter').value;
  const filtered = state.records.filter((record) => {
    const isLombok = LOMBOK_NAMES.has(record.workerName);
    const categoryMatches = cat === 'LOMBOK' ? isLombok : cat === 'ALL' || cat === 'SEP' ? true : record.workerType === cat;
    return categoryMatches && (!period || record.recordMonth === period) && (!search || (record.workerName || '').toLowerCase().includes(search));
  });
  const entries = filtered.map((record, index) => ({ record, values: getPayrollTableValues(record), index }));
  const sorted = entries.slice().sort(comparePayrollTableEntries);

  $('summarySubtext').textContent = cat === 'LOMBOK'
    ? (period ? `Lombok-only commitment for ${monthLabel(period)}.` : 'Total Lombok payroll commitment across all recorded periods.')
    : (period ? `Total net payroll commitment for ${monthLabel(period)}.` : 'Total net payroll commitment across all recorded periods.');
  $('payrollTableResultCount').textContent = `Showing ${filtered.length} of ${state.records.length}`;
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
  if (sorted.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 13;
    cell.className = 'p-10 text-center text-xs text-dim';
    const message = document.createElement('p');
    message.textContent = 'No records match these filters';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.dataset.clearPayrollFilters = '';
    clear.className = 'mt-3 rounded-lg border border-brand/40 bg-brand/10 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-brand focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand';
    clear.textContent = 'Clear filters';
    cell.append(message, clear); row.appendChild(cell); body.replaceChildren(row); footer.replaceChildren();
    $('grandTotalWageDisplay').textContent = 'Rp 0';
    $('grandTotalRecordCount').textContent = '0 Submissions Included';
  } else {
    const fragment = document.createDocumentFragment();
    let grandTotal = 0;
    let ordered = sorted;
    const monthCounts = new Map();
    if (!payrollSort.key) {
      const monthGroups = new Map();
      sorted.forEach((entry) => {
        const label = monthLabel(entry.record.recordMonth);
        if (!monthGroups.has(label)) monthGroups.set(label, []);
        monthGroups.get(label).push(entry);
      });
      monthGroups.forEach((groupEntries, label) => monthCounts.set(label, groupEntries.length));
      ordered = [...monthGroups.values()].flat();
    }
    let lastMonthLabel = null;
    ordered.forEach(({ record, values }) => {
      if (!payrollSort.key) {
        const label = monthLabel(record.recordMonth);
        if (label !== lastMonthLabel) {
          lastMonthLabel = label;
          const headRow = document.createElement('tr');
          headRow.className = 'border-y border-line bg-inset';
          const headCell = document.createElement('td');
          headCell.colSpan = 13;
          headCell.className = 'px-4 py-3 text-[10px] font-semibold uppercase tracking-wider text-brand';
          const monthTotal = monthCounts.get(label);
          headCell.textContent = `${label} — ${monthTotal} submission${monthTotal === 1 ? '' : 's'}`;
          headRow.appendChild(headCell);
          fragment.appendChild(headRow);
        }
      }
      grandTotal += values.totalWage;
      const row = document.createElement('tr');
      row.dataset.recordId = record.id;
      row.className = `payroll-record-row group border-b border-line/40 transition-colors hover:bg-panel/40${values.isLombok ? ' bg-warn/[0.03]' : ''}`;
      row.tabIndex = 0;
      const expanded = expandedPayrollRows.has(record.id);
      row.setAttribute('aria-expanded', String(expanded));
      row.setAttribute('aria-label', `${values.workerName || 'Worker'}, ${values.workerType || 'Uncategorized'}, ${monthShort(values.recordMonth)}. Press Enter or Space to toggle pay breakdown.`);
      if (expanded) row.setAttribute('aria-controls', `payroll-detail-${encodeURIComponent(record.id)}`);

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
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'delete-btn inline-block rounded-lg border border-danger/40 bg-danger/10 px-2 py-1.5 align-middle text-[10px] font-bold uppercase tracking-wider text-danger transition-all hover:bg-danger/25 active:scale-95'; remove.dataset.id = record.id; remove.dataset.name = record.workerName; remove.dataset.period = monthShort(record.recordMonth); remove.title = 'Delete submission'; remove.textContent = 'Delete';
      view.setAttribute('aria-label', `View payslip for ${values.workerName || 'worker'}`);
      remove.setAttribute('aria-label', `Delete submission for ${values.workerName || 'worker'}`);
      actions.append(view, remove); row.appendChild(actions);

      fragment.appendChild(row);
      if (expanded) fragment.appendChild(createPayrollDetailRow(record, values));
    });
    body.replaceChildren(fragment);
    $('grandTotalWageDisplay').textContent = rupiah(grandTotal);
    $('grandTotalRecordCount').textContent = `${sorted.length} Submission${sorted.length === 1 ? '' : 's'} Included`;
    const footerRow = document.createElement('tr'); footerRow.className = 'bg-success/10 text-success';
    const footerLabel = document.createElement('td'); footerLabel.colSpan = 10; footerLabel.className = 'p-4 text-right text-[11px] font-extrabold uppercase tracking-wider'; footerLabel.textContent = 'Grand Total Payroll Commitment';
    const footerTotal = makePayrollCell('p-4 font-mono text-sm font-extrabold text-success', rupiah(grandTotal));
    const footerCount = document.createElement('td'); footerCount.colSpan = 2; footerCount.className = 'p-4 text-[10px] font-normal text-muted'; footerCount.textContent = `${sorted.length} worker(s)`;
    footerRow.append(footerLabel, footerTotal, footerCount); footer.replaceChildren(footerRow);
  }

  if (!payrollParityChecked && payrollWagesLoaded && payrollRecordsLoaded) {
    payrollParityChecked = true;
    checkPayrollParity();
  }
  setBulkPayslipButtonState();
}

if (state.isOwner) {
  $('payrollTableBody')?.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const deleteBtn = target.closest('.delete-btn');
    if (deleteBtn) { e.stopPropagation(); deletePayrollRecord(deleteBtn.dataset.id, deleteBtn.dataset.name, deleteBtn.dataset.period); return; }

    const viewBtn = target.closest('.view-btn');
    if (viewBtn) {
      e.stopPropagation();
      const record = state.records.find((r) => r.id === viewBtn.dataset.id);
      if (record) openPayslip(record);
      return;
    }

    if (target.closest('button, a, input, select, textarea')) return;
    const row = target.closest('tr.payroll-record-row');
    if (row) togglePayrollRow(row);
  });
  $('payrollTableBody')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target instanceof Element ? e.target.closest('tr.payroll-record-row') : null;
    if (!row || e.target !== row) return;
    e.preventDefault();
    togglePayrollRow(row);
  });
}

function openPayslip(record) {
  if (!state.isOwner) return;
  const settings = state.wages[record.workerName] || {}; const loan = resolveLoan(record, settings);
  const payload = { ...settings, ...record, ...loan, isLombok: LOMBOK_NAMES.has(record.workerName), totalWage: calculateTotalWage(record, settings) };
  writeFilterState(); try { sessionStorage.setItem('selectedWorker', JSON.stringify(payload)); } catch (_err) { toast('Storage error — could not open the payslip.', 'error'); return; }
  window.location.href = 'worker-detail.html';
}

async function deletePayrollRecord(recordId, workerName, periodFormatted) {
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

      transaction.delete(recordRef);
      if (inputSnap.exists()) transaction.delete(inputRef);

      if (rec.potonganKasbon > 0) {
        const wageCfg = wageSnap.exists() ? wageSnap.data() : {};
        const currentLama = wageCfg.kasbonLama || 0;
        transaction.set(wageRef, {
          kasbonLama: currentLama + rec.potonganKasbon,
          updatedAt: serverTimestamp()
        }, { merge: true });
      }
    });
    toast(`Record for ${workerName} deleted.`, 'success');
  } catch (err) {
    console.error('deletePayrollRecord error:', err);
    toast(err?.code === 'permission-denied' ? 'Permission denied. Could not delete record.' : 'Failed to delete the record.', 'error');
  }
}
function persistAndRender() { writeFilterState(); renderPayrollTable(); }
const persistAndRenderDebounced = debounce(persistAndRender, 180);
on($('tablePeriodFilter'), 'change', persistAndRender); on($('tableCategoryFilter'), 'change', persistAndRender); on($('tableSearchInput'), 'input', persistAndRenderDebounced);
on($('clearPeriodFilterBtn'), 'click', () => { $('tablePeriodFilter').value = ''; persistAndRender(); });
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
   Roster modal
   ========================================================================== */
const rosterModal = $('workerRosterModal');
if (state.isOwner && rosterModal) {
  $('openWorkerRosterModalBtn')?.addEventListener('click', () => { rosterModal.classList.remove('hidden'); rosterModal.classList.add('flex'); renderRosterList(); });
  function closeRosterModal() { rosterModal.classList.add('hidden'); rosterModal.classList.remove('flex'); }
  $('closeWorkerRosterModalBtn')?.addEventListener('click', closeRosterModal); rosterModal.addEventListener('click', (e) => { if (e.target === rosterModal) closeRosterModal(); }); document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !rosterModal.classList.contains('hidden')) closeRosterModal(); });
}

function renderRosterList() {
  const rosterListContainer = $('rosterListContainer'); if (!rosterListContainer) return;
  const filterCat = $('rosterCategoryFilter').value; const frag = document.createDocumentFragment(); let count = 0;
  Object.entries(state.roster).forEach(([cat, workers]) => {
    if (filterCat !== 'ALL' && filterCat !== cat) return;
    workers.forEach((name) => {
      count++; const isLombok = LOMBOK_NAMES.has(name); const item = document.createElement('div'); item.className = 'flex items-center justify-between rounded-lg px-2 py-2 transition-colors hover:bg-panel/70';
      item.innerHTML = `<div class="flex min-w-0 items-center gap-2"><span class="truncate text-xs font-semibold text-fg">${name}</span><span class="shrink-0 rounded-md bg-panel px-2 py-0.5 font-mono text-[9px] text-muted">${cat}</span>${isLombok ? `<span class="shrink-0 rounded border border-warn/50 bg-warn/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-warn">Lombok</span>` : ''}</div><button type="button" class="remove-worker-btn shrink-0 rounded-lg p-1 text-danger transition-all hover:bg-danger/15" data-cat="${cat}" data-name="${name}" title="Remove employee"><svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg></button>`;
      frag.appendChild(item);
    });
  });
  if (count === 0) rosterListContainer.innerHTML = `<p class="p-4 text-center text-xs italic text-dim">No workers in this category.</p>`; else rosterListContainer.replaceChildren(frag);
}
on($('rosterCategoryFilter'), 'change', renderRosterList);
$('rosterListContainer')?.addEventListener('click', (e) => { const btn = e.target.closest('.remove-worker-btn'); if (btn) removeWorkerFromRoster(btn.dataset.cat, btn.dataset.name); });

async function persistRosterCategory(cat) {
  try { await setDoc(doc(db, 'worker_roster', cat), { category: cat, workers: state.roster[cat] || [] }); try { localStorage.setItem('payrollRoster', JSON.stringify(state.roster)); } catch (_) { /* ignore */ } updateWorkerOptions(); updateSettingsWorkerDropdown(); renderRosterList(); } catch (_err) { toast('Could not update the roster.', 'error'); }
}
if (state.isOwner) {
  $('addWorkerForm')?.addEventListener('submit', async (e) => {
    e.preventDefault(); const cat = $('newWorkerCategory').value, name = $('newWorkerName').value.trim(); if (!cat || !name) return;
    if (!state.roster[cat]) state.roster[cat] = []; if (state.roster[cat].includes(name)) { toast(`"${name}" is already in ${cat}.`, 'error'); return; }
    state.roster[cat].push(name); await persistRosterCategory(cat); $('newWorkerName').value = ''; toast(`Added ${name} to ${cat}.`, 'success');
  });
}
async function removeWorkerFromRoster(cat, name) {
  if (LOMBOK_NAMES.has(name)) { toast(`"${name}" is a Lombok worker and cannot be removed.`, 'error', 4500); return; }
  if (!confirm(`Remove "${name}" from the ${cat} roster?`)) return;
  state.roster[cat] = (state.roster[cat] || []).filter((w) => w !== name); await persistRosterCategory(cat); toast(`Removed ${name}.`, 'success');
}

/* ==========================================================================
   Boot
   ========================================================================== */
(function init() {
  const preType = params.get('type');
  if (preType && getAvailableCategories().includes(preType)) { workerTypeSelect.value = preType; workerTypeSelect.disabled = true; workerTypeSelect.dataset.locked = 'true'; }
  updateWorkerOptions(); updateSettingsWorkerDropdown(); renderDynamicInputs(); populateLombokWorkerDropdown(); renderLombokDynamicInputs();
  try { const cached = JSON.parse(localStorage.getItem('payrollRoster')); if (cached && typeof cached === 'object') { state.roster = { ...structuredClone(DEFAULT_ROSTER), ...cached }; updateWorkerOptions(); updateSettingsWorkerDropdown(); } } catch (_) { /* ignore */ }
  
  workerSelect.addEventListener('change', () => { 
    $('kasbonKantorInput').value = '0'; 
    renderDynamicInputs(); 
  });
  
  workerTypeSelect.addEventListener('change', () => { 
    updateWorkerOptions(); 
    renderDynamicInputs(); 
  });
  
  if (state.isOwner) {
    $('lombokWorker')?.addEventListener('change', () => { 
      renderLombokDynamicInputs(); 
      const cfg = state.wages[$('lombokWorker').value] || {}; 
      $('lombokUangMakanInput').value = formatMoney(cfg.uangMakan || 0);
      $('lombokInsentifInput').value = formatMoney(cfg.insentif || 0);
      $('lombokKasbonLamaInput').value = formatMoney(cfg.kasbonLama || 0);
      $('lombokPotonganKasbonInput').value = formatMoney(cfg.potonganKasbon || 0);
      $('lombokKasbonKantorInput').value = '0'; 
    });
  }
})();

initializeSidebar({ role: state.role, displayName: state.user, currentSection: 'dashboard' });
on($('overviewMonthFilter'), 'change', renderOverview);
$('overviewAttentionCard')?.addEventListener('click', () => navigateToPayrollTable());
renderOverview();
