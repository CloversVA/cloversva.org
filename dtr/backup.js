// "Download a full backup" (Admin > Company details): reads every Time Tracker collection the
// signed-in admin is allowed to read and saves it all as one JSON file on this computer.
// Nothing is written to the database. Collections the rules block are listed in the file and on
// screen instead of stopping the backup. reauthKey (the Claude API key) is left out on purpose.
import {
  Bytes, DocumentReference, GeoPoint, Timestamp, collection, collectionGroup, doc, getDoc, getDocs,
} from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-firestore.js';
import { db } from './firebase.js?v=2';
import { downloadText } from './ui.js?v=14';

const COLLECTIONS = [
  'allowed', 'requests', 'profiles', 'bank', 'prefs', 'status', 'entries', 'deletedShifts', 'payslips',
  'leaveRequests', 'overtime', 'coeRequests', 'holidays', 'birthdays', 'announcements', 'announcementMedia',
  'comments', 'files', 'fileData', 'settings', 'advanceInvoices',
];
// Records keyed by a person's email: if listing the whole collection is blocked, each one is read by email.
const BY_EMAIL = ['profiles', 'bank', 'prefs', 'status'];
const SETTINGS_IDS = ['company', 'payCycle', 'signature', 'clientRates', 'invoiceNumbers'];

// Firestore values that JSON can't hold are saved with a "__type" tag so they can be put back exactly.
function plain(v) {
  if (v instanceof Timestamp) return { __type: 'timestamp', seconds: v.seconds, nanoseconds: v.nanoseconds, iso: v.toDate().toISOString() };
  if (v instanceof DocumentReference) return { __type: 'ref', path: v.path };
  if (v instanceof GeoPoint) return { __type: 'geopoint', latitude: v.latitude, longitude: v.longitude };
  if (v instanceof Bytes) return { __type: 'bytes', base64: v.toBase64() };
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}
const snapData = (snap) => plain(snap.data());

async function readAll(name) {
  const snap = await getDocs(collection(db, name));
  return Object.fromEntries(snap.docs.map((d) => [d.id, snapData(d)]));
}

// Reads the given record ids one by one; ones that are missing or blocked are skipped.
async function readEach(name, ids) {
  const out = {};
  await Promise.all([...new Set(ids)].map(async (id) => {
    try {
      const snap = await getDoc(doc(db, name, id));
      if (snap.exists()) out[id] = snapData(snap);
    } catch { /* blocked: leave it out */ }
  }));
  return out;
}

// Shift edit histories live under entries/{id}/edits.
async function readEdits(entryIds) {
  try {
    const snap = await getDocs(collectionGroup(db, 'edits'));
    const out = {};
    for (const d of snap.docs) {
      const entryId = d.ref.parent.parent?.id;
      if (entryId) (out[entryId] ??= {})[d.id] = snapData(d);
    }
    return out;
  } catch {
    const out = {};
    for (let i = 0; i < entryIds.length; i += 25) { // 25 at a time so the browser isn't flooded
      await Promise.all(entryIds.slice(i, i + 25).map(async (id) => {
        try {
          const snap = await getDocs(collection(db, 'entries', id, 'edits'));
          if (!snap.empty) out[id] = Object.fromEntries(snap.docs.map((d) => [d.id, snapData(d)]));
        } catch { /* blocked: leave it out */ }
      }));
    }
    return out;
  }
}

// onProgress(text) is called as each part is read. Returns { counts, failed } for the on-screen summary.
export async function downloadBackup(adminEmail, onProgress = () => {}) {
  const data = {};
  const failed = {};
  for (const name of COLLECTIONS) {
    onProgress(`Reading ${name}…`);
    try {
      data[name] = await readAll(name);
    } catch (err) {
      failed[name] = err.code || err.message;
    }
  }

  // Second tries for collections that only allow reading one record at a time.
  const emails = [...Object.keys(data.allowed ?? {}), ...Object.keys(data.requests ?? {})].map((e) => e.toLowerCase());
  for (const name of BY_EMAIL) {
    if (data[name] || !emails.length) continue;
    onProgress(`Reading ${name} one person at a time…`);
    data[name] = await readEach(name, emails);
  }
  if (!data.settings) data.settings = await readEach('settings', SETTINGS_IDS);
  if (!data.fileData && data.files) data.fileData = await readEach('fileData', Object.keys(data.files));
  if (!data.announcementMedia && data.announcements) {
    const ids = Object.entries(data.announcements)
      .flatMap(([id, p]) => Array.from({ length: p.media?.chunks ?? 0 }, (_, i) => `${id}_${i}`));
    data.announcementMedia = await readEach('announcementMedia', ids);
  }
  // A second try that found something counts as backed up.
  for (const name of Object.keys(failed)) if (Object.keys(data[name] ?? {}).length) failed[name] = `${failed[name]} (partly saved one by one)`;

  onProgress('Reading shift edit histories…');
  const edits = await readEdits(Object.keys(data.entries ?? {}));

  const counts = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Object.keys(v).length]));
  counts['entries/*/edits'] = Object.values(edits).reduce((n, x) => n + Object.keys(x).length, 0);

  const backup = {
    about: 'CloversVA Time Tracker backup. Contains VA personal and bank details: keep it private, do not upload it to GitHub.',
    project: 'va-time-tracker-fabd7',
    madeAt: new Date().toISOString(),
    madeBy: adminEmail,
    counts,
    notBackedUp: failed,
    collections: data,
    subcollections: { 'entries/edits': edits },
  };
  onProgress('Saving the file…');
  downloadText(`cloversva-time-tracker-backup-${backup.madeAt.slice(0, 10)}.json`, JSON.stringify(backup, null, 1), 'application/json');
  return { counts, failed };
}
