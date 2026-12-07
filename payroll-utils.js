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

export function getRecordWorkerConfig(record, rosterDocs = {}) {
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

export function resolveLoan(record = {}, settings = {}) {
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
    sisaKasbon: Math.max(0, kasbonLama - potongan)
  };
}

export function calculateRuleBreakdown(record = {}, settings = {}, workerConfig = null) {
  const cfg = workerConfig || getRecordWorkerConfig(record, {});
  const m = record.metrics || {};

  const baseSalary = cfg.excludeBaseSalary
    ? 0
    : Number(record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : settings.defaultGajiPokok) || 0;
  const meal = Number(record.uangMakan !== undefined ? record.uangMakan : settings.uangMakan) || 0;

  let insentif = cfg.excludeInsentif
    ? 0
    : Number(record.insentif !== undefined ? record.insentif : settings.insentif) || 0;

  for (const rule of cfg.rules) {
    if (rule.type === "insentif_override" && m[rule.id] !== undefined && m[rule.id] !== "") {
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
      amount = m[rule.id] !== undefined ? Number(m[rule.id]) || 0 : rule.rate;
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

/* Optional one-time preset used ONLY when owner clicks "Seed Starter Categories & Rules" in the UI */
export const STARTER_CATEGORIES_PRESET = [
  {
    category: "Admin GPS",
    workers: ["Mei Dhea Cahya Ardika", "Ni Wayan Widiantari", "Tri Maharani"],
    rules: [{ id: "unitCount", label: "Bonus Penjualan GPS", inputLabel: "Jumlah Penjualan Unit GPS", type: "per_unit", rate: 5000, combineGroup: "" }],
    workerRules: {
      "Tri Maharani": {
        inheritCategoryRules: false,
        isLombok: false,
        excludeBaseSalary: false,
        excludeInsentif: false,
        excludeKerajinan: false,
        rules: [{ id: "insentifOverride", label: "Insentif Khusus", inputLabel: "Insentif Khusus Tri Maharani (IDR)", type: "insentif_override", rate: 1, combineGroup: "" }]
      }
    }
  },
  { category: "Finance HPZ", workers: ["Wahyuningsih"], rules: [], workerRules: {} },
  { category: "Finance VNS", workers: ["Christy Martika"], rules: [], workerRules: {} },
  {
    category: "Admin HPZ",
    workers: ["Ni Luh Ayu Atmi Kamaratih", "Widya Nurliza", "Ni Luh Febriyanti", "Aldina Verbiana", "Afrilia Indriyani", "Ni Kadek Dwina Suryani Dewi"],
    rules: [],
    workerRules: {
      "Afrilia Indriyani": { inheritCategoryRules: true, isLombok: true, excludeBaseSalary: false, excludeInsentif: false, excludeKerajinan: true, rules: [] },
      "Ni Kadek Dwina Suryani Dewi": { inheritCategoryRules: true, isLombok: true, excludeBaseSalary: false, excludeInsentif: false, excludeKerajinan: true, rules: [] }
    }
  },
  { category: "Team comm", workers: ["Tio Atrik Herdiansyah"], rules: [], workerRules: {} },
  {
    category: "Sales HPZ",
    workers: ["Richard Antonius", "Iwan Pratama"],
    rules: [],
    workerRules: {
      "Richard Antonius": {
        inheritCategoryRules: false,
        isLombok: false,
        excludeBaseSalary: true,
        excludeInsentif: true,
        excludeKerajinan: false,
        rules: [{ id: "sales2MonthsAgo", label: "Komisi Penjualan (1%)", inputLabel: "Total Penjualan 2 Bulan Lalu (IDR)", type: "percentage", rate: 1, combineGroup: "" }]
      },
      "Iwan Pratama": { inheritCategoryRules: true, isLombok: true, excludeBaseSalary: false, excludeInsentif: false, excludeKerajinan: true, rules: [] }
    }
  },
  { category: "Gudang", workers: ["Pande Gede Ngurah Dana", "Ashera Devi Swarna Vista", "Nadia Ayu Riskiyah Putri", "Ganna Sine Kustury Vegat"], rules: [], workerRules: {} },
  { category: "Driver", workers: ["Hersi Arnantyo", "Wiraganda Pattiwaellapia"], rules: [], workerRules: {} },
  {
    category: "Mekanik HPZ",
    workers: ["Rohmad Imam Safii", "Ahmad Ardy Firmansyah", "Candra Bayu Pratama", "Munhamir Amin Almadkur", "Efendi Zulsilhamdi"],
    rules: [],
    workerRules: {
      "Rohmad Imam Safii": {
        inheritCategoryRules: true,
        isLombok: false,
        excludeBaseSalary: false,
        excludeInsentif: false,
        excludeKerajinan: false,
        rules: [{ id: "instalasiHpzAmount", label: "Instalasi HPZ (1%)", inputLabel: "Total Penjualan Instalasi HPZ Bulan Ini (IDR)", type: "percentage", rate: 1, combineGroup: "" }]
      },
      "Efendi Zulsilhamdi": { inheritCategoryRules: true, isLombok: true, excludeBaseSalary: false, excludeInsentif: false, excludeKerajinan: true, rules: [] }
    }
  },
  {
    category: "Mekanik GPS",
    workers: ["Heri Hermansah", "Hauzi Alwi"],
    rules: [
      { id: "pasangGpsUnits", label: "Bonus Pasang GPS", inputLabel: "Jumlah Pasang GPS", type: "per_unit", rate: 25000, combineGroup: "Pasang + Cek" },
      { id: "cekGpsUnits", label: "Bonus Cek GPS", inputLabel: "Jumlah Cek Unit GPS", type: "per_unit", rate: 15000, combineGroup: "Pasang + Cek" }
    ],
    workerRules: {}
  },
  {
    category: "Mekanik CCTV",
    workers: ["Jackson M Bessie", "Stefanus Rofinus R C"],
    rules: [
      { id: "pasangCctvUnits", label: "Bonus Pasang CCTV", inputLabel: "Jumlah Pasang CCTV", type: "per_unit", rate: 25000, combineGroup: "Pasang + Servis" },
      { id: "servisCctvUnits", label: "Bonus Servis CCTV", inputLabel: "Jumlah Servis CCTV", type: "per_unit", rate: 15000, combineGroup: "Pasang + Servis" }
    ],
    workerRules: {}
  },
  {
    category: "Helper",
    workers: ["Yoyok Ujianto"],
    rules: [
      { id: "pasangGpsUnits", label: "Bonus Pasang GPS", inputLabel: "Jumlah Pasang GPS", type: "per_unit", rate: 25000, combineGroup: "Pasang + Cek" },
      { id: "cekGpsUnits", label: "Bonus Cek GPS", inputLabel: "Jumlah Cek Unit GPS", type: "per_unit", rate: 15000, combineGroup: "Pasang + Cek" },
      { id: "cleaningServiceAllowance", label: "Cleaning Service Allowance", inputLabel: "Cleaning Service Allowance", type: "fixed", rate: 1000000, combineGroup: "" }
    ],
    workerRules: {}
  }
];
