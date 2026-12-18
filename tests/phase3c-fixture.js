// Synthetic Firestore REST fixture. Never reads a backup from disk.
const root = 'projects/demo-phase3c/databases/(default)/documents';
export const flags = { isLombok: false, excludeBaseSalary: false, excludeInsentif: false, excludeKerajinan: false };
export const rule = { id: 'units', type: 'per_unit', label: 'Units', rate: 500 };
export const wages = { defaultGajiPokok: 1234567, uangMakan: 100, insentif: 90,
  kasbonLama: 900, potonganKasbon: 300, kasbonKantor: 200 };

export function fixture() {
  const common = { workerName: 'Sample Person', workerType: 'Sales', hasKerajinanBonus: true,
    metrics: { units: 2 }, timestamp: new Date('2026-11-10T12:00:00Z') };
  return {
    worker_roster: { Sales: { workers: ['Sample Person'], rules: [rule] } },
    workers: { opaque: { name: 'Sample Person', category: 'Sales' } },
    default_wages: { 'Sample Person': { ...wages } },
    payroll_inputs: { submitted: { ...common, recordMonth: '2026-11', status: 'finalized', finalizedRecordId: 'current' } },
    payroll_records: {
      legacy: { ...common, recordMonth: '2026-10' },
      current: { ...common, recordMonth: '2026-11', ...wages, appliedRules: [], ruleFlags: flags }
    }
  };
}

function encode(value) {
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (value?.toDate) return encode(value.toDate());
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === 'object') return { mapValue: { fields: Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, encode(v)])) } };
  if (typeof value === 'number') return { integerValue: String(value) };
  if (typeof value === 'boolean') return { booleanValue: value };
  return { stringValue: value };
}

export function backup(data) {
  return { root, collections: Object.entries(data).map(([key, rows]) => ({
    name: root + '/' + key,
    documents: Object.entries(rows).map(([id, row]) => ({
      name: root + '/' + key + '/' + id, fields: encode(row).mapValue.fields
    }))
  })) };
}
