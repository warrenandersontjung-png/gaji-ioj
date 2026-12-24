const wageKeys = ['defaultGajiPokok', 'insentif', 'uangMakan', 'kasbonLama', 'potonganKasbon'];

export const zeroWages = Object.fromEntries(wageKeys.map(key => [key, 0]));

// Missing document first, then corrupt one setting at a time.
export function* invalidWages() {
  yield undefined;
  for (const key of wageKeys) {
    const saved = { ...zeroWages, kasbonLama: wageKeys.length, potonganKasbon: 1 };
    const partial = { ...saved };
    delete partial[key];
    yield partial;
    for (const value of [-1, 0.5, '0']) yield { ...saved, [key]: value };
  }
}
