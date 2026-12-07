import { CATEGORIES } from "./categories.js";

export { CATEGORIES };

export const BONUS_KERAJINAN = 300_000;
export const CLEANING_ALLOWANCE = 1_000_000;
export const RATES = {
  gpsUnit: 5_000,
  gpsInstall: 25_000,
  gpsCheck: 15_000,
  cctvInstall: 25_000,
  cctvService: 15_000,
  salesCommission: 0.01
};

export const LOMBOK_WORKERS = [
  { name: "Efendi Zulsilhamdi", category: "Mekanik HPZ" },
  { name: "Afrilia Indriyani", category: "Admin HPZ" },
  { name: "Iwan Pratama", category: "Sales HPZ" },
  { name: "Ni Kadek Dwina Suryani Dewi", category: "Admin HPZ" }
];
export const LOMBOK_NAMES = new Set(LOMBOK_WORKERS.map((w) => w.name));
export const LOMBOK_BY_NAME = new Map(LOMBOK_WORKERS.map((w) => [w.name, w.category]));

export function isLombokWorker(record) {
  return Boolean(record?.isLombok || LOMBOK_NAMES.has(record?.workerName));
}

export function isKerajinanEligible(record) {
  if (isLombokWorker(record)) return false;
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

export function calculateTotalWage(record = {}, settings = {}) {
  const base = Number(record.defaultGajiPokok !== undefined ? record.defaultGajiPokok : settings.defaultGajiPokok) || 0;
  const meal = Number(record.uangMakan !== undefined ? record.uangMakan : settings.uangMakan) || 0;
  const m = record.metrics || {};

  let baseInsentif = Number(record.insentif !== undefined ? record.insentif : settings.insentif) || 0;
  if (record.workerName === "Tri Maharani" && m.insentifOverride !== undefined) {
    baseInsentif = Number(m.insentifOverride) || 0;
  }

  const bonusKerajinan = isKerajinanEligible(record) ? BONUS_KERAJINAN : 0;
  const { potonganKasbon, kasbonKantor } = resolveLoan(record, settings);
  const ded = potonganKasbon + kasbonKantor;

  switch (record.workerType) {
    case "Admin GPS": {
      const gpsSalesBonus = record.workerName === "Tri Maharani" ? 0 : (m.unitCount || 0) * RATES.gpsUnit;
      return base + meal + baseInsentif + bonusKerajinan + gpsSalesBonus - ded;
    }
    case "Sales HPZ": {
      if (record.workerName === "Richard Antonius") {
        return meal + bonusKerajinan + Math.round((m.sales2MonthsAgo || 0) * RATES.salesCommission) - ded;
      }
      return base + meal + baseInsentif + bonusKerajinan - ded;
    }
    case "Mekanik HPZ": {
      const instalasiBonus =
        record.workerName === "Rohmad Imam Safii"
          ? Math.round((m.instalasiHpzAmount || 0) * RATES.salesCommission)
          : 0;
      return base + meal + baseInsentif + bonusKerajinan + instalasiBonus - ded;
    }
    case "Mekanik GPS":
      return (
        base +
        meal +
        baseInsentif +
        bonusKerajinan +
        (m.pasangGpsUnits || 0) * RATES.gpsInstall +
        (m.cekGpsUnits || 0) * RATES.gpsCheck -
        ded
      );
    case "Mekanik CCTV":
      return (
        base +
        meal +
        baseInsentif +
        bonusKerajinan +
        (m.pasangCctvUnits || 0) * RATES.cctvInstall +
        (m.servisCctvUnits || 0) * RATES.cctvService -
        ded
      );
    case "Helper":
      return (
        base +
        meal +
        baseInsentif +
        bonusKerajinan +
        (m.pasangGpsUnits || 0) * RATES.gpsInstall +
        (m.cekGpsUnits || 0) * RATES.gpsCheck +
        (m.cleaningServiceAllowance ?? CLEANING_ALLOWANCE) -
        ded
      );
    default:
      return base + meal + baseInsentif + bonusKerajinan - ded;
  }
}
