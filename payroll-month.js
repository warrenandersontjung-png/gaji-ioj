export class PeriodError extends Error {}

export function validMonth(value) {
  return typeof value === 'string' && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function requireMonth(value) {
  if (!validMonth(value)) throw new PeriodError('Select a valid payroll month.');
}

// Use local calendar components. Date's numeric constructor changes years 1–99 to 1901–1999.
export function parseYm(value) {
  if (!validMonth(value)) return null;
  const date = new Date(0);
  date.setFullYear(Number(value.slice(0, 4)), Number(value.slice(5)) - 1, 1);
  return date;
}
