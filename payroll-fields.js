// Drafts stay in this page only. Never reuse quantities across periods or rule types.
export function createMetricFields(container, prefix, rupiah) {
  const drafts = new Map();
  let active;
  const identity = (worker, month) => JSON.stringify([worker, month]);

  function submitted(worker, month) {
    const key = identity(worker, month);
    drafts.delete(key);
    if (active?.key === key) active = undefined;
  }

  function render(workerName, month, cfg) {
    if (!container) return;
    const key = identity(workerName, month);
    const signature = JSON.stringify(cfg);
    if (active?.key === key && active.signature === signature) return;
    if (active?.workerName) {
      const values = new Map();
      for (const [id, { type, input }] of active.fields) {
        values.set(id, { type, value: input.value });
      }
      drafts.set(active.key, values);
    }
    const saved = drafts.get(key);
    active = { key, workerName, signature, fields: new Map() };
    const inputRules = cfg.rules.filter((r) => r.type !== 'fixed');
    const fixedRules = cfg.rules.filter((r) => r.type === 'fixed');

    if (inputRules.length === 0 && fixedRules.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'md:col-span-2 text-xs italic text-muted';
      empty.textContent = workerName
        ? 'No variable metrics required for this worker — standard wage components apply.'
        : 'Select a worker to load their performance fields.';
      container.replaceChildren(empty);
      return;
    }

    const fields = document.createDocumentFragment();
    for (const rule of inputRules) {
      const money = rule.type === 'percentage' || rule.type === 'insentif_override';
      const wrapper = document.createElement('div');
      if (inputRules.length === 1) wrapper.className = 'md:col-span-2';
      const label = document.createElement('label');
      const input = document.createElement('input');
      label.htmlFor = input.id = prefix + 'rule_' + rule.id;
      label.textContent = rule.inputLabel || rule.label;
      label.className = 'mb-2 block text-[11px] font-semibold uppercase tracking-wider ' + (prefix ? 'text-warn' : 'text-brand');
      input.type = money ? 'text' : 'number';
      input.inputMode = money ? 'numeric' : 'decimal';
      input.className = 'field font-mono' + (money ? ' money-input' : '');
      if (money) input.placeholder = rule.type === 'insentif_override' ? 'Leave blank for default' : 'Optional...';
      else { input.min = '0'; input.value = '0'; }
      const previous = saved?.get(rule.id);
      if (previous?.type === rule.type) input.value = previous.value;
      active.fields.set(rule.id, { type: rule.type, input });
      wrapper.append(label, input);
      fields.append(wrapper);
    }
    container.replaceChildren(fields);
    fixedRules.forEach((rule) => {
      const note = document.createElement('p');
      note.className = 'md:col-span-2 text-xs text-muted';
      note.textContent = `Auto-applied: ${rule.label} (+${rupiah(rule.rate)})`;
      container.appendChild(note);
    });
  }

  return { render, submitted };
}
