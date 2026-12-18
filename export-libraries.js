// Only requested by the corresponding owner export action.
const libraries = {
  JSZip: ['https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js', () => typeof window.JSZip === 'function'],
  XLSX: ['https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js', () => typeof window.XLSX?.utils?.book_new === 'function']
};
const loading = new Map();

export function loadExportLibrary(name) {
  const [src, ready] = libraries[name];
  if (ready()) return Promise.resolve(window[name]);
  if (loading.has(name)) return loading.get(name);
  const request = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.referrerPolicy = 'no-referrer';
    script.async = true;
    script.onerror = () => {
      script.remove();
      reject(new Error('Could not load ' + name + '. Check your connection and retry.'));
    };
    script.onload = () => ready() ? resolve(window[name]) : script.onerror();
    document.head.appendChild(script);
  }).finally(() => loading.delete(name));
  loading.set(name, request);
  return request;
}
