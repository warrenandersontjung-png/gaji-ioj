import { validMonth } from './payroll-month.js';
import { calculateTotalWage, getRecordWorkerConfig, isLombokWorker } from './payroll-utils.js';

export const PAGE_SIZE = 25;

// Equality + document ID uses Firestore's built-in index and includes legacy
// rows without a timestamp. Never use a mutable salary or timestamp as a cursor.
function pageQuery(db, sdk, month, cursor, size) {
  const clauses = month ? [sdk.where('recordMonth', '==', month)] : [];
  clauses.push(sdk.orderBy(sdk.documentId()));
  if (cursor) clauses.push(sdk.startAfter(cursor));
  return sdk.query(sdk.collection(db, 'payroll_records'), ...clauses, sdk.limit(size));
}

function records(docs) {
  return docs.map(doc => {
    const data = doc.data();
    const date = data.timestamp?.toDate?.();
    return { ...data, id: doc.id, dateISO: date?.toISOString() || '',
      formattedDateTime: date?.toLocaleDateString('en-US', {
        day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
      }) || '' };
  }).sort((a, b) => b.dateISO.localeCompare(a.dateISO));
}

// One chain shared by the dashboard, table and exports. Watch the entire
// selected month for exact calculated KPIs. Only re-read downstream pages
// when a boundary moves. Never publish a partial chain as a monthly total.
export function monthlyPayroll(db, sdk, publish, size = PAGE_SIZE) {
  const pages = [];
  let active;
  function detach(index) {
    for (const page of pages.splice(index)) page.stop();
  }
  function stop() {
    active = null;
    detach(0);
  }
  function watch(cursor) {
    const index = pages.length;
    const page = {};
    pages.push(page);
    page.stop = sdk.onSnapshot(pageQuery(db, sdk, active, cursor, size),
      { includeMetadataChanges: true }, snap => {
        if (pages[index] !== page || snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
        const boundary = snap.size === size ? snap.docs.at(-1) : null;
        page.docs = snap.docs;
        if (boundary?.id !== page.boundary) {
          page.boundary = boundary?.id;
          detach(index + 1);
          if (boundary) {
            publish({ loading: true });
            watch(boundary);
            return;
          }
        }
        if (pages.every(p => p.docs)) publish({ rows: records(pages.flatMap(p => p.docs)) });
      }, error => {
        if (pages[index] !== page) return;
        stop();
        publish({ error });
      });
  }
  return {
    select(month) {
      if (!validMonth(month)) throw new Error('Select a valid payroll month.');
      if (active === month) return;
      stop();
      active = month;
      publish({ loading: true });
      watch();
    },
    stop
  };
}

// Explicit all-period request only. No history listener survives the request.
export async function readHistory(db, sdk, signal, size = 200) {
  const docs = [];
  for (;;) {
    signal.throwIfAborted();
    const page = await sdk.getDocsFromServer(pageQuery(db, sdk, null, docs.at(-1), size));
    signal.throwIfAborted();
    docs.push(...page.docs);
    if (page.size < size) return records(docs);
  }
}

export function matchesPayroll(rows, { category, search }, roster) {
  const term = search.trim().toLowerCase();
  return rows.filter(row => {
    if (term && !row.workerName?.toLowerCase().includes(term)) return false;
    if (category === 'LOMBOK') return isLombokWorker(row, getRecordWorkerConfig(row, roster));
    return !category || category === 'ALL' || row.workerType === category;
  });
}

export function payrollSummary(rows, wages, roster) {
  const categoryTotals = new Map();
  let netPayroll = 0;
  for (const row of rows) {
    const amount = calculateTotalWage(row, wages[row.workerName] || {}, getRecordWorkerConfig(row, roster));
    const category = row.workerType || 'Uncategorized';
    netPayroll += amount;
    categoryTotals.set(category, (categoryTotals.get(category) || 0) + amount);
  }
  return { categoryTotals, netPayroll };
}

// Search, custom sorts and Lombok eligibility require the complete month.
// Page only the presentation, never the input to KPIs or exports.
export function tablePager(size = PAGE_SIZE) {
  let index = 0;
  let key;
  return {
    move(delta) { index += delta; },
    view(entries, filters) {
      const next = JSON.stringify(filters);
      if (key !== next) index = 0;
      key = next;
      const count = Math.ceil(entries.length / size);
      index = Math.max(0, Math.min(index, count - 1));
      const start = index * size;
      return { rows: entries.slice(start, start + size), index, count, start };
    }
  };
}
