import { normalizeRule, slugifyRuleId } from './payroll-utils.js';
import { wageKeys, editValues, validateName } from './payroll-transactions.js';

const $ = id => document.getElementById(id);

export function createEmployeeEditor({ state, store, wagesReady, formatMoney, parseMoney, rupiah, formatRuleSummary, toast }) {
  let editingWorkerTarget = null;
  let isSaving = false;
  function editError(message, field) {
    for (const el of $('editWorkerModal').querySelectorAll('[aria-invalid]')) {
      el.removeAttribute('aria-invalid');
      el.removeAttribute('aria-describedby');
    }
    if (field) {
      $(field).setAttribute('aria-invalid', 'true');
      $(field).setAttribute('aria-describedby', 'editWorkerError');
      $(field).focus();
    }
    $('editWorkerError').textContent = message;
  }
  let draftWorkerRules = [];

  function updateEditWorkerSisaKasbonLive() {
    const lama = parseMoney($('editWorkerKasbonLama')?.value);
    const pot = parseMoney($('editWorkerPotonganKasbon')?.value);
    if ($('editWorkerSisaKasbonDisplay')) {
      $('editWorkerSisaKasbonDisplay').textContent = rupiah(Math.max(0, lama - pot));
    }
  }

  function openEditWorkerModal(cat, name, { added = false } = {}) {
    if (isSaving) return;
    if (!wagesReady()) { toast('Wait for wage settings to load before editing.', 'error'); return; }
    if (Object.values(state.wages[name] || {}).some(value =>
      value !== undefined && (!Number.isSafeInteger(value) || value < 0))) {
      toast('Wage settings contain invalid or fractional rupiah amounts. Verify them before editing.', 'error');
      return;
    }
    editError('');
    editingWorkerTarget = { cat, name, original: editValues(state.wages[name], state.rosterDocs[cat]?.workerRules?.[name]) };
    const modal = $('editWorkerModal');
    if (!modal) return;
    $('editWorkerModalTitle').textContent = `${name} (${cat})`;
    $('editWorkerCategory').value = cat;
    $('editWorkerName').value = name;

    const wageCfg = state.wages[name] || {};
    const notice = $('editWorkerNotice');
    notice.hidden = !added;
    notice.textContent = added ? 'Employee added to the roster. Complete wage and loan settings before finalizing payroll.' : '';
    for (const key of wageKeys) {
      const input = modal.querySelector('[data-wage-field="' + key + '"]');
      const value = wageCfg[key];
      input.value = value === undefined ? '' : formatMoney(value);
    }
    updateEditWorkerSisaKasbonLive();

    const override = state.rosterDocs[cat]?.workerRules?.[name] || {};
    $('workerRuleExcludeKerajinan').checked = Boolean(override.excludeKerajinan);
    $('workerRuleInherit').checked = override.inheritCategoryRules !== false;
    $('workerRuleIsLombok').checked = Boolean(override.isLombok);
    $('workerRuleExcludeBase').checked = Boolean(override.excludeBaseSalary);
    $('workerRuleExcludeInsentif').checked = Boolean(override.excludeInsentif);
    draftWorkerRules = Array.isArray(override.rules) ? override.rules.map(normalizeRule) : [];
    $('addWorkerRuleForm')?.reset();
    renderWorkerRulesList();

    if (typeof modal.showModal === 'function') {
      if (!modal.open) modal.showModal();
    } else {
      modal.setAttribute('open', '');
    }
    $('editWorkerName').focus();
  }

  function closeEditWorkerModal() {
    if (isSaving) return;
    editingWorkerTarget = null;
    draftWorkerRules = [];
    const modal = $('editWorkerModal');
    if (!modal) return;
    if (typeof modal.close === 'function' && modal.open) modal.close();
    else modal.removeAttribute('open');
    $('editWorkerModalForm')?.reset();
    $('addWorkerRuleForm')?.reset();
  }

  function renderWorkerRulesList() {
    const listEl = $('workerRulesList');
    if (!listEl) return;
    if (draftWorkerRules.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'py-3 text-center text-xs italic text-dim';
      empty.textContent = 'No person-specific rules added.';
      listEl.replaceChildren(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    draftWorkerRules.forEach((rule) => {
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
      del.className = 'shrink-0 rounded px-2 py-1 text-[10px] font-bold uppercase text-danger hover:bg-danger/15';
      del.textContent = 'Remove';
      del.setAttribute('aria-label', 'Remove rule ' + rule.label);
      del.addEventListener('click', () => {
        draftWorkerRules = draftWorkerRules.filter((r) => r.id !== rule.id);
        renderWorkerRulesList();
      });
      row.append(info, del);
      frag.appendChild(row);
    });
    listEl.replaceChildren(frag);
  }

  $('closeEditWorkerModalBtn')?.addEventListener('click', closeEditWorkerModal);
  $('cancelEditWorkerModalBtn')?.addEventListener('click', closeEditWorkerModal);
  $('editWorkerModal')?.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeEditWorkerModal();
  });
  $('editWorkerModal')?.addEventListener('click', (e) => {
    if (e.target === $('editWorkerModal')) closeEditWorkerModal();
  });
  $('editWorkerKasbonLama').addEventListener('input', updateEditWorkerSisaKasbonLive);
  $('editWorkerPotonganKasbon').addEventListener('input', updateEditWorkerSisaKasbonLive);
  $('addWorkerRuleForm').addEventListener('reset', () => editError(''));

  $('addWorkerRuleForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!editingWorkerTarget || isSaving) return;
    const label = $('workerRuleLabel').value.trim();
    const type = $('workerRuleType').value;
    const rate = Number($('workerRuleRate').value || 0);
    const combineGroup = $('workerRuleCombineGroup').value.trim();
    if (!label) return editError('Enter a person rule label.', 'workerRuleLabel');
    if (!$('workerRuleRate').validity.valid || !Number.isFinite(rate) || rate < 0) {
      return editError('Enter a rate of zero or more.', 'workerRuleRate');
    }
    editError('');
    let id = slugifyRuleId(label);
    const inherited = state.rosterDocs[$('editWorkerCategory').value]?.rules || [];
    if (draftWorkerRules.some(r => r.id === id) || inherited.some(r => r.id === id)) id = `${id}_${Date.now().toString(36).slice(-3)}`;
    draftWorkerRules = [...draftWorkerRules, normalizeRule({ id, label, inputLabel: label, type, rate, combineGroup })];
    e.target.reset();
    renderWorkerRulesList();
  });

  $('editWorkerModalForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editingWorkerTarget || isSaving) return;
    const newCat = $('editWorkerCategory').value;
    const newName = $('editWorkerName').value.trim();
    if (!wagesReady()) return editError('Cannot save until wage settings are loaded.');
    if (!newCat) return editError('Select a category.', 'editWorkerCategory');
    try { validateName(newName); }
    catch (error) { return editError(error.message, 'editWorkerName'); }
    for (const input of e.currentTarget.querySelectorAll('.money-input')) {
      if (!input.value.trim() || !Number.isSafeInteger(parseMoney(input.value))) {
        return editError('Enter a whole rupiah amount or zero for ' + input.labels[0].textContent + '.', input.id);
      }
    }
    const unfinished = [...$('addWorkerRuleForm').querySelectorAll('input, select')].find(el =>
      el.tagName === 'SELECT' ? el.selectedIndex !== 0 : el.value !== el.defaultValue || el.validity.badInput);
    if (unfinished) return editError('Add the unfinished person rule or click Clear rule before saving.', unfinished.id);
    const draft = {
      defaultGajiPokok: parseMoney($('editWorkerGajiPokok').value),
      insentif: parseMoney($('editWorkerInsentif').value),
      uangMakan: parseMoney($('editWorkerUangMakan').value),
      kasbonLama: parseMoney($('editWorkerKasbonLama').value),
      potonganKasbon: parseMoney($('editWorkerPotonganKasbon').value),
      inheritCategoryRules: $('workerRuleInherit').checked,
      isLombok: $('workerRuleIsLombok').checked,
      excludeKerajinan: $('workerRuleExcludeKerajinan').checked,
      excludeBaseSalary: $('workerRuleExcludeBase').checked,
      excludeInsentif: $('workerRuleExcludeInsentif').checked,
      rules: draftWorkerRules.map(normalizeRule)
    };
    editError('');
    isSaving = true;
    $('saveEditWorkerModalBtn').textContent = 'Saving…';
    const controls = $('editWorkerModal').querySelectorAll('button, input, select');
    controls.forEach(el => el.disabled = true);
    try {
      await store.editEmployee({ ...editingWorkerTarget, newCat, newName, draft });
    } catch (err) {
      editError(err.message || 'Could not save employee settings.');
      return;
    } finally {
      isSaving = false;
      $('saveEditWorkerModalBtn').textContent = 'Save Changes';
      controls.forEach(el => el.disabled = false);
    }
    closeEditWorkerModal();
    toast('Saved changes for ' + newName + '.', 'success');
  });

  return {
    open: openEditWorkerModal,
    categoryRemoved() {
      editError('Selected category no longer exists. Choose another category.', 'editWorkerCategory');
    },
    closeIfEditing(cat, name) {
      if (editingWorkerTarget?.cat === cat && (!name || editingWorkerTarget.name === name)) closeEditWorkerModal();
    }
  };
}
