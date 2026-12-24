export const BONUS_KERAJINAN = 300_000;

export const RULE_TYPES = [
  { value: "per_unit", label: "Per Unit (Units × Rate)" },
  { value: "percentage", label: "Percentage (% of Amount)" },
  { value: "fixed", label: "Fixed Allowance (Auto-added)" },
  { value: "insentif_override", label: "Insentif Override (Replaces Base Insentif)" }
];

export function slugifyRuleId(text, fallback = "metric") {
  const cleaned = String(text ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9\s_]/g, "")
    .replace(/\s+/g, "_");
  if (!cleaned) return fallback;
  return cleaned.charAt(0).toLowerCase() + cleaned.slice(1);
}

export function normalizeRule(rule = {}) {
  return {
    id: String(rule.id || slugifyRuleId(rule.label || "metric")).trim(),
    label: String(rule.label || rule.id || "Rule").trim(),
    inputLabel: String(rule.inputLabel || rule.label || rule.id || "Value").trim(),
    type: ["per_unit", "percentage", "fixed", "insentif_override"].includes(rule.type) ? rule.type : "per_unit",
    rate: Number(rule.rate) || 0,
    combineGroup: String(rule.combineGroup || "").trim()
  };
}

export function getEffectiveWorkerConfig(rosterDoc, workerName) {
  const categoryRules = Array.isArray(rosterDoc?.rules) ? rosterDoc.rules.map(normalizeRule) : [];
  const workerOverride =
    workerName && rosterDoc?.workerRules && typeof rosterDoc.workerRules === "object"
      ? rosterDoc.workerRules[workerName] || null
      : null;

  const inherit = workerOverride?.inheritCategoryRules !== false;
  const personRules = Array.isArray(workerOverride?.rules) ? workerOverride.rules.map(normalizeRule) : [];

  const mergedMap = new Map();
  if (inherit) {
    categoryRules.forEach((r) => mergedMap.set(r.id, r));
  }
  personRules.forEach((r) => mergedMap.set(r.id, r));

  const isLombok = Boolean(workerOverride?.isLombok);
  return {
    isLombok,
    excludeBaseSalary: Boolean(workerOverride?.excludeBaseSalary),
    excludeInsentif: Boolean(workerOverride?.excludeInsentif),
    excludeKerajinan: isLombok || Boolean(workerOverride?.excludeKerajinan),
    rules: [...mergedMap.values()]
  };
}

export const displayAmounts = ['defaultGajiPokok', 'uangMakan', 'insentif', 'kasbonLama', 'potonganKasbon', 'kasbonKantor'];

export function recordSettings(record, settings = {}) {
  if (!record.snapshotStatus) return settings;
  const frozen = record.legacyDisplay?.amounts || {};
  if (displayAmounts.some(k => !Number.isFinite(record[k] ?? frozen[k]))) {
    throw new Error('Historical amounts unavailable. Review this payslip.');
  }
  return frozen;
}

export function getRecordWorkerConfig(record, rosterDocs = {}) {
  if (record?.snapshotStatus) {
    if (record.legacyDisplay?.config) return record.legacyDisplay.config;
    if (!Array.isArray(record.appliedRules) || !record.ruleFlags) {
      throw new Error('Historical rules unavailable. Review this payslip.');
    }
  }
  if (Array.isArray(record?.appliedRules)) {
    const flags = record.ruleFlags || {};
    const isLombok = Boolean(record.isLombok || flags.isLombok);
    return {
      isLombok,
      excludeBaseSalary: Boolean(flags.excludeBaseSalary),
      excludeInsentif: Boolean(flags.excludeInsentif),
      excludeKerajinan: isLombok || Boolean(flags.excludeKerajinan),
      rules: record.appliedRules.map(normalizeRule)
    };
  }
  const rosterDoc = rosterDocs?.[record?.workerType];
  const cfg = getEffectiveWorkerConfig(rosterDoc, record?.workerName);
  if (record?.isLombok) {
    cfg.isLombok = true;
    cfg.excludeKerajinan = true;
  }
  return cfg;
}

export function isLombokWorker(record, workerConfig = null) {
  return Boolean(record?.isLombok || workerConfig?.isLombok);
}

export function isKerajinanEligible(record, workerConfig = null) {
  if (isLombokWorker(record, workerConfig) || workerConfig?.excludeKerajinan) return false;
  return record?.hasKerajinanBonus === true || record?.hasKerajinanBonus === "true";
}

const nf = new Intl.NumberFormat('en-US');
export const formatMoney = (v) => { const digits = String(v ?? '').replace(/\D/g, ''); return digits ? nf.format(Number(digits)) : ''; };
export const parseMoney = (v) => Number(String(v ?? '').replace(/\D/g, '')) || 0;
export const rupiah = (n) => `Rp ${nf.format(Math.round(Number(n) || 0))}`;

// Callers retain their own input coercion and deduction caps.
export function remainingLoan(balance, deduction) {
  return Math.max(0, balance - deduction);
}

export function resolveLoan(record = {}, settings = {}) {
  settings = recordSettings(record, settings);
  const kasbonLama = Math.max(
    0,
    Number(record.kasbonLama !== undefined ? record.kasbonLama : settings.kasbonLama) || 0
  );
  const rawDeduct = Math.max(
    0,
    Number(record.potonganKasbon !== undefined ? record.potonganKasbon : settings.potonganKasbon) || 0
  );
  const kasbonKantor = Math.max(
    0,
    Number(record.kasbonKantor !== undefined ? record.kasbonKantor : settings.kasbonKantor) || 0
  );
  const potongan = kasbonLama > 0 && rawDeduct > 0 ? Math.min(rawDeduct, kasbonLama) : 0;
  return {
    kasbonLama,
    potonganKasbon: potongan,
    kasbonKantor,
    sisaKasbon: remainingLoan(kasbonLama, potongan)
  };
}

export function calculateRuleBreakdown(record = {}, settings = {}, workerConfig = null) {
  settings = recordSettings(record, settings);
  const cfg = record.snapshotStatus ? getRecordWorkerConfig(record) : workerConfig || getRecordWorkerConfig(record, {});
  const m = record.metrics || {};

  const baseSalary = cfg.excludeBaseSalary
    ? 0
    : Number(record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : settings.defaultGajiPokok) || 0;
  const meal = Number(record.uangMakan !== undefined ? record.uangMakan : settings.uangMakan) || 0;

  let insentif = cfg.excludeInsentif
    ? 0
    : Number(record.insentif !== undefined ? record.insentif : settings.insentif) || 0;

  for (const rule of cfg.rules) {
    if (!cfg.excludeInsentif && rule.type === "insentif_override" && m[rule.id] !== undefined && m[rule.id] !== "") {
      insentif = Number(m[rule.id]) || 0;
    }
  }

  const bonusKerajinan = isKerajinanEligible(record, cfg) ? BONUS_KERAJINAN : 0;

  const ruleItems = [];
  const groupTotals = new Map();

  for (const rule of cfg.rules) {
    if (rule.type === "insentif_override") continue;
    let amount = 0;
    let metricValue = Number(m[rule.id] || 0);
    if (rule.type === "per_unit") {
      amount = metricValue * rule.rate;
    } else if (rule.type === "percentage") {
      amount = Math.round(metricValue * (rule.rate / 100));
    } else if (rule.type === "fixed") {
      amount = rule.rate;
      metricValue = amount;
    }
    ruleItems.push({ ...rule, metricValue, amount });
    if (rule.combineGroup) {
      const prev = groupTotals.get(rule.combineGroup) || { label: rule.combineGroup, amount: 0, count: 0 };
      prev.amount += amount;
      prev.count += 1;
      groupTotals.set(rule.combineGroup, prev);
    }
  }

  const combinedGroups = [...groupTotals.values()].filter((g) => g.count > 1);
  const rulesTotal = ruleItems.reduce((sum, item) => sum + item.amount, 0);
  const totalEarnings = baseSalary + meal + insentif + bonusKerajinan + rulesTotal;
  const loan = resolveLoan(record, settings);
  const totalDeductions = loan.potonganKasbon + loan.kasbonKantor;

  return {
    config: cfg,
    baseSalary,
    meal,
    insentif,
    bonusKerajinan,
    ruleItems,
    combinedGroups,
    totalEarnings,
    loan,
    totalDeductions,
    netPay: totalEarnings - totalDeductions
  };
}

export function calculateTotalWage(record = {}, settings = {}, workerConfig = null) {
  return calculateRuleBreakdown(record, settings, workerConfig).netPay;
}

export function payslipPayload(record, wages, rosterDocs) {
  const settings = recordSettings(record, wages[record.workerName]);
  const workerCfg = getRecordWorkerConfig(record, rosterDocs);
  const loan = resolveLoan(record, settings);
  return {
    ...settings, ...record, ...loan,
    appliedRules: workerCfg.rules,
    ruleFlags: {
      isLombok: workerCfg.isLombok,
      excludeBaseSalary: workerCfg.excludeBaseSalary,
      excludeInsentif: workerCfg.excludeInsentif,
      excludeKerajinan: workerCfg.excludeKerajinan
    },
    isLombok: isLombokWorker(record, workerCfg),
    totalWage: calculateTotalWage(record, settings, workerCfg)
  };
}

export function payrollLocked(record) {
  return Object.hasOwn(record, 'employeeId') || Object.hasOwn(record, 'snapshotStatus');
}

export class LoanReconciliationError extends Error {}

export function requireLoanBalance(wage) {
  if (!Number.isSafeInteger(wage?.kasbonLama) || wage.kasbonLama < 0) {
    throw new LoanReconciliationError('Loan balance missing or invalid. Reconcile the balance in Worker Roster before retrying.');
  }
  return wage.kasbonLama;
}
