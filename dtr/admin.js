import {
  Timestamp, collection, deleteDoc, deleteField, doc, getDoc, getDocs, onSnapshot, orderBy, query, runTransaction, serverTimestamp, setDoc,
  updateDoc, where,
  writeBatch,
} from 'https://www.gstatic.com/firebasejs/13.0.0/firebase-firestore.js';
import {
  emailOfKey, isSchedulePeriod, jobForClient, jobsForShift, jobsOf, sharesShifts, newJobId, payScheduleOf, schedulePeriods, timeZoneOf, withJobChanges,
} from './clients.js?v=17';
import { clientPayrollHtml, coeHtml, copyFileName, invoiceHtml, payslipDays, payslipHtml, rangeText, timesheetHtml } from './docs.js?v=48';
import { setFileAudience, startAdminFiles } from './files.js?v=14';
import { downloadPdfZip, safeFileName } from './pdfzip.js?v=1';
import { downloadBackup } from './backup.js?v=3';
import { db } from './firebase.js?v=2';
import {
  BUSINESS_TZ, calendarToday, dayKey, formatDuration, formatHM, formatPhp, formatUsd, hmFromHours, matchesName,
  paidMs, payFor, periodRange, periodsOverlap, round2, round3, rowsToCsv, shiftRows, sortShifts, summarize, totalsRows,
  zonedToDate,
} from './report.js?v=15';
import { leaveDaysFor, payslipDayInfo, refreshLeave, startAdminRequests } from './requests.js?v=50';
import {
  $, asDate, cell, downloadText, el, fmt, fmtDay, fmtWeekday, fromDateTimeInput, loadXlsx, numCell, openDocument, show, showError,
  toDateInput, toDateTimeInput,
} from './ui.js?v=14';

const DEFAULT_PAY_ANCHOR = '2026-10-11'; // a Sunday; admins can change it under Company details

// usdRate: the VA's USD rate per hour (Employee demographics). VA invoices sets phpRate = usdRate x the exchange rate.
// phpRate: the VA's peso pay per hour, used on payslips.
// What the client is billed is set separately in Client invoices > VA rates and kept in settings/clientRates, so changing
// it there never changes Employee demographics. A VA with no client rate saved there yet uses their usdRate.
// authApp: true lets a VA use the Auth Checker at /reauth/ (admins always can).
// extraClients: a VA's other clients under the same email, each with its own position, rates and start date (see clients.js).
const VA_FIELDS = ['name', 'role', 'active', 'clientName', 'position', 'phpRate', 'usdRate', 'startDate', 'authApp', 'extraClients'];
const CLIENT_RATES_DOC = () => doc(db, 'settings', 'clientRates');
// Extra details per VA that are not on their allowed/{email} record (the database rules only allow certain fields there):
// endDates: { email: last working day } for deactivated VAs; noHolidayPay: { email: [US holiday days not paid to them] }.
// They are merged into the records in `vas`, as endDate and noHolidayPay, and never written back to allowed/.
const VA_EXTRAS_DOC = () => doc(db, 'settings', 'vaExtras');
let vaExtras = {};
let allowedRecords = [];
function setVas() {
  vas = new Map(allowedRecords.map((r) => [r.email, {
    ...r, endDate: vaExtras.endDates?.[r.email] ?? '', noHolidayPay: vaExtras.noHolidayPay?.[r.email] ?? [],
  }]));
}
let clientRates = {}; // job key (email, or email#id for a VA's other clients) -> USD/hr billed to the client
const clientRateOf = (key) => {
  const saved = clientRates[key];
  return saved !== undefined && saved !== null ? Number(saved) || 0 : jobByKey(key)?.usdRate || 0;
};
const pick = (o) => Object.fromEntries(VA_FIELDS.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

let me = null;
let vas = new Map(); // email -> allowed record (plus settings/vaExtras), kept live

// Jobs: one per VA per client (see clients.js).
const allJobs = () => [...vas.values()].flatMap(jobsOf);
const jobByKey = (key) => jobsOf(vas.get(emailOfKey(key))).find((j) => j.key === key);
const jobOfShift = (s) => jobForClient(vas.get(s.email), s.client);
// Whether a shift counts toward a client: its own client, or any of the VA's clients if they share shifts (clients.js).
const countsFor = (s, client) => s.client === client
  || (sharesShifts(vas.get(s.email)) && jobsOf(vas.get(s.email)).some((j) => j.clientName === client));
const slipKey = (slip) => slip.key ?? slip.email; // payslips made before VAs could have several clients have no key
const allClients = () => [...new Set(allJobs().map((j) => j.clientName).filter(Boolean))].sort();

export function startAdmin(signedIn, track) {
  me = signedIn;

  track(onSnapshot(collection(db, 'status'), (snap) => {
    nowList = snap.docs.map((d) => {
      const data = d.data({ serverTimestamps: 'estimate' });
      return { email: d.id, savedName: data.name, since: data.clockIn.toDate() };
    });
    renderNow();
  }, showError));

  track(onSnapshot(collection(db, 'requests'), renderRequests, showError));

  track(onSnapshot(collection(db, 'allowed'), (snap) => {
    allowedRecords = snap.docs.map((d) => ({ email: d.id, ...d.data() }));
    setVas();
    renderVas();
    renderNow(); // names and clients on "On the clock" come from these records
    setFileAudience([...vas.values()]);
    const clients = allClients();
    $('clientList').replaceChildren(...clients.map((c) => el('option', { value: c })));
    const current = $('invClient').value;
    $('invClient').replaceChildren(...clients.map((c) => el('option', { value: c, textContent: c })));
    if (clients.includes(current)) $('invClient').value = current;
    if ($('invClient').value !== current) {
      if (followsPayPeriod('inv')) setPeriod('inv', lastKind.inv); // the first client listed may have its own pay dates
      setInvoiceDue();
    }
    fillTsClients();
    const payClient = $('payClient').value;
    $('payClient').replaceChildren(el('option', { value: '', textContent: 'All clients' }), ...clients.map((c) => el('option', { value: c, textContent: c })));
    if (clients.includes(payClient)) $('payClient').value = payClient;
    fillAddShiftVas();
    renderInvoiceRates();
    refreshLeave();
  }, showError));

  track(onSnapshot(VA_EXTRAS_DOC(), (snap) => {
    vaExtras = snap.exists() ? snap.data() : {};
    setVas();
    renderVas();
  }, (err) => { console.warn('Could not load settings/vaExtras.', err); }));
  track(onSnapshot(CLIENT_RATES_DOC(), (snap) => {
    clientRates = snap.exists() ? (snap.data().rates ?? {}) : {};
    renderInvoiceRates();
  }, (err) => { console.warn('Could not load client rates; using Employee demographics rates.', err); }));

  track(onSnapshot(collection(db, 'advanceInvoices'), (snap) => {
    advanceSaved = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    advanceError = null;
  }, (err) => { advanceError = err; console.warn('Could not load saved advance invoices (advanceInvoices rule missing?).', err); }));
  track(onSnapshot(collection(db, 'coeRequests'), renderCoeRequests, showError));
  startAdminRequests(me, track, async (ids) => new Map(await Promise.all(ids.map(async (id) => {
    const snap = await getDoc(doc(db, 'entries', id));
    return [id, snap.exists() ? { clockIn: asDate(snap.data().clockIn), clockOut: asDate(snap.data().clockOut) } : null];
  }))), (email) => vas.get(email), async (email) => {
    const profile = await getDoc(doc(db, 'profiles', email));
    return (profile.exists() && profile.data().fullName) || vas.get(email)?.name || email;
  });
  startAdminFiles(me, track);

  setInvoiceDue();
  // Pay periods depend on the saved pay-cycle start date, so set them once it has loaded.
  loadCompany().finally(() => {
    setPeriod('ts', 'thisBiweek');
    fillPayPeriods();
    setPeriod('inv', 'lastBiweek');
    setInvoiceDue();
  });
  loadSignature();
}

// ---------- Periods ----------

// "This/Last pay period" follow the pay schedule of the client picked on that screen (see payScheduleOf in clients.js);
// with all clients, the company's 14-day cycle.
const lastKind = {}; // the period button last clicked on each screen, so changing the client can move to its pay period
function setPeriod(prefix, kind) {
  lastKind[prefix] = kind;
  if (kind === 'thisBiweek' || kind === 'lastBiweek' || kind === 'nextBiweek') {
    const schedule = payScheduleOf($(`${prefix}Client`).value, payAnchor);
    const [current, previous] = schedulePeriods(schedule, calendarToday(BUSINESS_TZ), 1);
    // Next pay period: the period holding the day after this one ends (for advance invoices).
    const [ey, em, ed] = current.end.split('-').map(Number);
    const p = { thisBiweek: current, lastBiweek: previous }[kind] ?? schedulePeriods(schedule, new Date(ey, em - 1, ed + 1), 0)[0];
    [$(`${prefix}From`).value, $(`${prefix}To`).value] = [p.start, p.end];
    return;
  }
  const [from, to] = periodRange(kind, calendarToday(BUSINESS_TZ), payAnchor);
  $(`${prefix}From`).value = toDateInput(from);
  $(`${prefix}To`).value = toDateInput(to);
}
const followsPayPeriod = (prefix) => ['thisBiweek', 'lastBiweek', 'nextBiweek'].includes(lastKind[prefix]);

const AFTER_PERIOD = { ts: () => runTimesheet(), inv: () => setInvoiceDue() };

// Starting due date on Client invoices (it can still be changed by hand). Good Life is due the Friday of the week
// after its pay period ends (period 11/22 to 12/05/2026 is due Friday 12/11/2026); every other client, today + 7 days.
// After "Next pay period" (an advance invoice), the day before that period starts, or today + 7 days if that is sooner.
const isGoodLife = (client) => /good\s*life/i.test(client || '');
function setInvoiceDue() {
  let due = calendarToday(BUSINESS_TZ); due.setDate(due.getDate() + 7);
  const to = $('invTo').value;
  if (lastKind.inv === 'nextBiweek' && $('invFrom').value) {
    const [y, m, d] = $('invFrom').value.split('-').map(Number);
    const before = new Date(y, m - 1, d - 1);
    if (before < due) due = before;
  } else if (isGoodLife($('invClient').value) && to) {
    const [y, m, d] = to.split('-').map(Number);
    due = new Date(y, m - 1, d + 1); // the day after the period ends (a Sunday for a pay period)...
    due.setDate(due.getDate() + ((5 - due.getDay() + 7) % 7)); // ...then the first Friday from there
  }
  $('invDue').value = toDateInput(due);
}
$('invClient').addEventListener('change', () => { if (followsPayPeriod('inv')) setPeriod('inv', lastKind.inv); setInvoiceDue(); });
$('invTo').addEventListener('change', setInvoiceDue);
for (const id of ['invFrom', 'invTo']) $(id).addEventListener('change', () => { lastKind.inv = null; });
for (const id of ['tsFrom', 'tsTo']) $(id).addEventListener('change', () => { lastKind.ts = null; });
for (const btn of document.querySelectorAll('[data-period]')) {
  btn.onclick = () => {
    setPeriod(btn.dataset.for, btn.dataset.period);
    Promise.resolve(AFTER_PERIOD[btn.dataset.for]()).catch(showError);
  };
}

const nextDay = (day) => new Date(Date.UTC(...day.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0))) + 86_400_000).toISOString().slice(0, 10);
const prevDay = (day) => new Date(Date.UTC(...day.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0))) - 86_400_000).toISOString().slice(0, 10);
// Shifts for payroll and invoices: one extra day on each side, since some clients count days in Central Time
// (see timeZoneOf in clients.js). payWithHolidays keeps only the shifts on the period's days in the client's time zone.
const fetchPayShifts = (fromDay, toDay) => fetchShifts(prevDay(fromDay), nextDay(toDay));
// Shifts on the days from..to in Eastern Time, for counting open shifts in messages.
const inEastern = (shifts, from, to) => shifts.filter((s) => { const d = dayKey(s.clockIn, BUSINESS_TZ); return d >= from && d <= to; });

// Shifts that started between two YYYY-MM-DD days (Eastern Time), inclusive.
async function fetchShifts(fromDay, toDay) {
  const from = zonedToDate(fromDay, '00:00', BUSINESS_TZ);
  const to = zonedToDate(nextDay(toDay), '00:00', BUSINESS_TZ);
  const [snap, overtime] = await Promise.all([
    getDocs(query(collection(db, 'entries'),
      where('clockIn', '>=', Timestamp.fromDate(from)), where('clockIn', '<', Timestamp.fromDate(to)), orderBy('clockIn'))),
    getDocs(query(collection(db, 'overtime'), where('status', '==', 'approved'))),
  ]);
  // Approved overtime lets a shift count past 8 hours in timesheets, payroll and invoices.
  const approvedOt = new Map(overtime.docs.map((d) => [d.id, d.data().extraHours]));
  return snap.docs.map((d) => {
    const s = d.data();
    return {
      id: d.id, email: s.email, name: s.name, client: s.client || vas.get(s.email)?.clientName || '',
      clockIn: asDate(s.clockIn), clockOut: asDate(s.clockOut), edited: !!s.lastEditId, raw: s, otHours: approvedOt.get(d.id) ?? 0,
    };
  });
}

// ---------- VAs and approvals ----------

function renderRequests(snap) {
  const waiting = snap.docs
    .map((d) => ({ email: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
    .sort((a, b) => b.at.toMillis() - a.at.toMillis());
  $('waitingCount').textContent = String(waiting.length);
  show('waitingCount', waiting.length > 0);
  show('requestsBox', waiting.length > 0);
  $('requestRows').replaceChildren(...waiting.map((r) => {
    const name = el('input', { value: r.name, maxLength: 100, required: true, ariaLabel: `Name for ${r.email}` });
    const approve = el('button', { className: 'primary', textContent: 'Approve' });
    const deny = el('button', { textContent: 'Deny' });
    approve.onclick = async () => {
      if (!name.value.trim()) { name.focus(); return; }
      approve.disabled = true;
      const b = writeBatch(db);
      b.set(doc(db, 'allowed', r.email), { name: name.value.trim(), role: 'va', active: true });
      b.delete(doc(db, 'requests', r.email));
      await b.commit().catch(showError);
      approve.disabled = false;
    };
    deny.onclick = () => {
      if (confirm(`Deny access for ${r.email}? They will see "not approved" and can ask again by signing in.`)) {
        deleteDoc(doc(db, 'requests', r.email)).catch(showError);
      }
    };
    return el('tr', {}, cell(name), cell(r.email), cell(fmt(r.at.toDate())), cell(approve, ' ', deny));
  }));
}

// Trust Home Care is billed in USD; every other client is paid in pesos, so their rows show the PHP rate.
const billedInUsd = (clientName) => /trust\s*home\s*care/i.test(clientName || '');
const rateText = (job) => (billedInUsd(job.clientName)
  ? (job.usdRate ? `${formatUsd(job.usdRate)}/hr` : '')
  : (job.phpRate ? `${formatPhp(job.phpRate)}/hr` : ''));

// One row per VA per client: a VA with two clients under the same email has two rows, both with that email.
function renderVas() {
  const rows = [...vas.values()].sort((a, b) => a.name.localeCompare(b.name)).flatMap(jobsOf);
  $('vaRows').replaceChildren(...rows.map((job) => {
    const va = vas.get(job.email);
    const self = va.email === me.email;
    const locked = { disabled: self, title: self ? 'Another admin has to edit your own record' : '' };
    const who = el('div', {}, el('div', { textContent: va.name }), el('div', { className: 'muted', textContent: va.email }));
    const cells = [cell(who), cell(job.clientName), cell(job.position), numCell(rateText(job)),
      cell(va.role === 'admin' ? 'Admin' : 'VA'), cell(va.active ? 'Active' : `Deactivated${va.endDate ? ` (last day ${fmtDay(va.endDate)})` : ''}`)];
    if (!job.first) {
      const edit = el('button', { textContent: 'Edit', ...locked });
      edit.onclick = () => openJobEditor(va, job);
      const remove = el('button', { className: 'danger', textContent: 'Remove', ...locked });
      remove.onclick = () => removeJob(va, job);
      return el('tr', { className: 'extra-client' }, ...cells, cell(edit, ' ', remove));
    }
    const edit = el('button', { textContent: 'Edit', ...locked });
    edit.onclick = () => openVaEditor(va);
    const add = el('button', { textContent: 'Add client', ...locked, title: self ? locked.title : 'Another client for this person, under the same email' });
    add.onclick = () => openJobEditor(va, null);
    const toggle = el('button', { textContent: va.active ? 'Deactivate' : 'Reactivate', disabled: self });
    toggle.onclick = () => (va.active ? openEndDialog(va) : reactivate(va));
    return el('tr', {}, ...cells, cell(edit, ' ', add, ' ', toggle));
  }));
}

// ---------- A VA's other clients (same email) ----------

let jobVa = null; // the VA whose client is being added or edited
let jobEditing = null; // the job being edited, or null when adding

// job null = add a client: starts from the VA's first client's details so only what differs needs changing.
function openJobEditor(va, job) {
  jobVa = va;
  jobEditing = job;
  const from = job ?? jobsOf(va)[0];
  $('jobDialogTitle').textContent = job ? 'Edit client for' : 'Add a client for';
  $('jobDialogName').textContent = `${va.name} (${va.email})`;
  $('jobClient').value = job ? job.clientName : '';
  $('jobPosition').value = from.position;
  $('jobPhp').value = from.phpRate || '';
  $('jobUsd').value = from.usdRate || '';
  $('jobStart').value = job ? job.startDate : '';
  $('jobDialog').showModal();
  $('jobClient').focus();
}

$('jobCancel').onclick = () => $('jobDialog').close();

// Deactivating asks for the VA's last working day, so their last payslip and invoice still count the days up to it.
let ending = null;
function openEndDialog(va) {
  ending = va;
  $('endDialogName').textContent = va.name;
  $('endDate').value = dayKey(new Date(), BUSINESS_TZ);
  $('endDialog').showModal();
}
$('endCancel').onclick = () => $('endDialog').close();
$('endForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!ending || !$('endDate').value) return;
  try {
    const b = writeBatch(db);
    b.set(doc(db, 'allowed', ending.email), pick({ ...vas.get(ending.email), active: false }));
    b.set(VA_EXTRAS_DOC(), { endDates: { [ending.email]: $('endDate').value } }, { merge: true });
    await b.commit();
    $('endDialog').close();
  } catch (err) { showError(err); }
};
function reactivate(va) {
  if (!confirm(`Reactivate ${va.name}? They can sign in again, and their last working day is cleared.`)) return;
  const b = writeBatch(db);
  b.set(doc(db, 'allowed', va.email), pick({ ...vas.get(va.email), active: true }));
  b.set(VA_EXTRAS_DOC(), { endDates: { [va.email]: deleteField() } }, { merge: true });
  b.commit().catch(showError);
}
// Still working on some day of from..to: active, or deactivated with a last day on or after from.
const workedIn = (va, from) => Boolean(va) && (va.active !== false || (va.endDate && va.endDate >= from));

$('jobForm').onsubmit = async (e) => {
  e.preventDefault();
  if ($('jobPhp').validity.badInput || $('jobUsd').validity.badInput) {
    alert('Type each rate as a plain number, like 400 or 1000.50, without commas or ₱/$ signs.');
    return;
  }
  const va = vas.get(jobVa.email);
  if (!va) { $('jobDialog').close(); return; }
  const clientName = $('jobClient').value.trim();
  if (!clientName) { alert('Type the client for this job.'); return; }
  const clash = jobsOf(va).find((j) => j.key !== jobEditing?.key && j.clientName.toLowerCase() === clientName.toLowerCase());
  if (clash) { alert(`${va.name} already has ${clash.clientName}. Click Edit on that row instead.`); return; }
  const fields = {
    clientName,
    position: $('jobPosition').value.trim(),
    phpRate: round2(Number($('jobPhp').value) || 0),
    usdRate: round3(Number($('jobUsd').value) || 0),
    startDate: $('jobStart').value,
  };
  if (!(fields.phpRate > 0) && va.role === 'va'
    && !confirm(`${va.name} has no PHP hourly rate for ${clientName}, so payslips for it will show ₱0.00. Save anyway?`)) return;
  if (jobEditing && jobEditing.clientName !== clientName && !confirm(`Shifts already clocked for ${jobEditing.clientName} stay under that name `
    + `and will count toward ${va.name}'s first client (${va.clientName || 'no client'}). Change the client to ${clientName} anyway?`)) return;
  const record = jobEditing ? withJobChanges(va, jobEditing.key, fields)
    : { ...va, extraClients: [...(va.extraClients ?? []), { id: newJobId(), ...fields }] };
  try {
    await setDoc(doc(db, 'allowed', va.email), pick(record));
    $('jobDialog').close();
    await applyRatesToPending(va.email, record);
  } catch (err) {
    if (err.code === 'permission-denied') {
      showError({ message: 'Not saved: the database rules do not allow a second client on the same email yet. The Firestore rule for "allowed" needs to accept the extraClients field.' });
    } else showError(err);
  }
};

async function removeJob(va, job) {
  if (!confirm(`Remove ${job.clientName} from ${va.name}? Their first client (${va.clientName || 'no client'}) and existing shifts and payslips stay. `
    + `Shifts already clocked for ${job.clientName} will count toward their first client.`)) return;
  const extraClients = (va.extraClients ?? []).filter((x) => x.id !== job.extraId);
  try {
    await setDoc(doc(db, 'allowed', va.email), pick({ ...va, extraClients }));
  } catch (err) { showError(err); }
}

$('addForm').onsubmit = async (e) => {
  e.preventDefault();
  const email = $('newEmail').value.trim().toLowerCase();
  // Adding an email that is already listed would replace that person's record and wipe their client and rates.
  if (vas.has(email)) {
    alert(`${email} is already in Employee demographics (${vas.get(email).name}). To give them another client, click "Add client" on their row.`);
    return;
  }
  try {
    await setDoc(doc(db, 'allowed', email), { name: $('newName').value.trim(), role: $('newRole').value, active: true });
    e.target.reset();
  } catch (err) { showError(err); }
};

let editingVa = null;
let editingProfile = null;
let editingBank; // the VA's bank record while the editor is open

function openVaEditor(va) {
  editingVa = va;
  $('vaDialogEmail').textContent = va.email;
  $('vaName').value = va.name;
  $('vaClient').value = va.clientName ?? '';
  $('vaPosition').value = va.position ?? '';
  $('vaPhp').value = va.phpRate ?? '';
  $('vaUsd').value = va.usdRate ?? '';
  $('vaStart').value = va.startDate ?? '';
  $('vaRole').value = va.role;
  $('vaAuthApp').checked = va.authApp === true;
  $('vaProfile').replaceChildren(el('dd', { className: 'muted', textContent: 'Loading...' }));
  editingProfile = null;
  show('vaFullNameLabel', false);
  $('vaDialog').showModal();
  getDoc(doc(db, 'profiles', va.email)).then((snap) => {
    const p = snap.exists() ? snap.data() : null;
    editingProfile = p;
    if (!p) { $('vaProfile').replaceChildren(el('dd', { className: 'muted', textContent: 'Not filled in yet.' })); return; }
    $('vaFullName').value = p.fullName;
    show('vaFullNameLabel');
    const rows = [['Date of birth', p.birthDate ? fmtDay(p.birthDate) : ''], ['Address', p.address], ['Phone', p.phone]];
    $('vaProfile').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { textContent: k }), el('dd', { textContent: v || '-' })]));
  }).catch(showError);
  // Bank details: the VA enters these, and admins can correct them here.
  editingBank = undefined; // undefined = still loading, null = none on file
  const bankInputs = ['vaBankName', 'vaBankAccountName', 'vaBankAccountNumber'];
  bankInputs.forEach((id) => { $(id).value = ''; $(id).disabled = true; });
  $('vaBankNote').textContent = 'Loading...';
  getDoc(doc(db, 'bank', va.email)).then((snap) => {
    if (editingVa !== va) return; // another VA was opened meanwhile
    editingBank = snap.exists() ? snap.data() : null;
    $('vaBankName').value = editingBank?.bankName ?? '';
    $('vaBankAccountName').value = editingBank?.accountName ?? '';
    $('vaBankAccountNumber').value = editingBank?.accountNumber ?? '';
    bankInputs.forEach((id) => { $(id).disabled = false; });
    $('vaBankNote').textContent = editingBank ? 'Entered by the VA. Change them here if they need correcting.' : 'No bank details yet. You can fill them in for the VA.';
  }).catch((err) => { $('vaBankNote').textContent = 'Could not load bank details.'; showError(err); });
}

$('vaCancel').onclick = () => $('vaDialog').close();

$('vaForm').onsubmit = async (e) => {
  e.preventDefault();
  // A rate typed with a comma or currency sign used to be saved silently as 0.
  if ($('vaPhp').validity.badInput || $('vaUsd').validity.badInput) {
    alert('Type each rate as a plain number, like 400 or 1000.50, without commas or ₱/$ signs.');
    return;
  }
  if (!(Number($('vaPhp').value) > 0) && $('vaRole').value === 'va'
    && !confirm(`${$('vaName').value} has no PHP hourly rate, so their payslips will show ₱0.00. Save anyway?`)) return;
  const bank = {
    bankName: $('vaBankName').value.trim(),
    accountName: $('vaBankAccountName').value.trim(),
    accountNumber: $('vaBankAccountNumber').value.trim(),
  };
  const bankFilled = Object.values(bank).filter(Boolean).length;
  const bankChanged = editingBank !== undefined
    && ['bankName', 'accountName', 'accountNumber'].some((k) => bank[k] !== (editingBank?.[k] ?? ''));
  if (bankChanged && bankFilled < 3) {
    alert('Fill in all three bank details (bank, account name and account number), or leave all three as they were.');
    return;
  }
  const sameAsOther = (vas.get(editingVa.email)?.extraClients ?? [])
    .find((x) => $('vaClient').value.trim() && x.clientName.toLowerCase() === $('vaClient').value.trim().toLowerCase());
  if (sameAsOther) { alert(`${sameAsOther.clientName} is already one of this person's other clients (its own row in the list). Pick a different client here.`); return; }
  const record = {
    name: $('vaName').value.trim(),
    role: $('vaRole').value,
    active: editingVa.active,
    clientName: $('vaClient').value.trim(),
    position: $('vaPosition').value.trim(),
    phpRate: round2(Number($('vaPhp').value) || 0),
    usdRate: round3(Number($('vaUsd').value) || 0),
    startDate: $('vaStart').value,
    authApp: $('vaAuthApp').checked,
    extraClients: vas.get(editingVa.email)?.extraClients, // other clients are edited on their own rows; keep them
  };
  try {
    await setDoc(doc(db, 'allowed', editingVa.email), pick(record));
    await applyRatesToPending(editingVa.email, record);
    const fullName = $('vaFullName').value.trim();
    if (editingProfile && fullName && fullName !== editingProfile.fullName) {
      await updateDoc(doc(db, 'profiles', editingVa.email), { fullName });
    }
    if (bankChanged) {
      try {
        await setDoc(doc(db, 'bank', editingVa.email), bank);
      } catch (err) {
        if (err.code !== 'permission-denied') throw err;
        alert('The other details were saved, but the bank details were not: the database does not allow admins to change bank details yet. '
          + 'The Firestore security rules need updating first.');
        return;
      }
      payBanks.set(editingVa.email, bank); // so Payroll shows the new details without a reload
    }
    $('vaDialog').close();
  } catch (err) { showError(err); }
};

// Excel list of every VA's bank details, for sending pay. Admins can read the "bank" collection (Payroll uses it too).
$('bankXlsxBtn').onclick = async () => {
  const btn = $('bankXlsxBtn');
  btn.disabled = true;
  try {
    const people = [...vas.values()].sort((a, b) => a.name.localeCompare(b.name));
    const banks = await Promise.all(people.map(async (va) => {
      const snap = await getDoc(doc(db, 'bank', va.email));
      return snap.exists() ? snap.data() : null;
    }));
    const rows = [['Name', 'Email', 'Client', 'Position', 'Role', 'Status', 'Bank', 'Account name', 'Account number']];
    people.forEach((va, i) => {
      const b = banks[i];
      rows.push([va.name, va.email, jobsOf(va).map((j) => j.clientName).filter(Boolean).join(', '), jobsOf(va).map((j) => j.position).filter(Boolean).join(', '), va.role === 'admin' ? 'Admin' : 'VA',
        va.active ? 'Active' : 'Deactivated', b?.bankName ?? 'No bank details yet', b?.accountName ?? '', String(b?.accountNumber ?? '')]);
    });
    const XLSX = await loadXlsx();
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    // Keep account numbers as text so Excel doesn't drop leading zeros or show them as 1.23E+12.
    for (let r = 1; r < rows.length; r += 1) {
      const ref = XLSX.utils.encode_cell({ r, c: 8 });
      if (sheet[ref]) { sheet[ref].t = 's'; sheet[ref].z = '@'; }
    }
    sheet['!cols'] = [24, 30, 18, 18, 8, 12, 22, 26, 22].map((wch) => ({ wch }));
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Bank details');
    XLSX.writeFile(book, `bank-details-${dayKey(new Date(), BUSINESS_TZ)}.xlsx`);
  } catch (err) { showError(err); } finally { btn.disabled = false; }
};

// ---------- On the clock ----------

// "Margarita Khassandra Manio" -> "Manio, Margarita Khassandra". The last word is taken as the last name,
// together with any Filipino/Spanish particles before it ("Juan dela Cruz" -> "dela Cruz, Juan").
const PARTICLES = new Set(['de', 'del', 'dela', 'della', 'delos', 'los', 'la', 'las', 'san', 'sta.', 'sta', 'santa', 'santo', 'van', 'von', 'di', 'da']);
function lastFirst(name = '') {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || name.includes(',')) return name.trim();
  let i = words.length - 1;
  while (i > 1 && PARTICLES.has(words[i - 1].toLowerCase())) i -= 1;
  return `${words.slice(i).join(' ')}, ${words.slice(0, i).join(' ')}`;
}

let nowList = [];
let nowSort = { key: 'name', dir: 1 };

// Every client a VA works for: their record's clients (see clients.js), plus the client on any other active record
// with the same name (from before one email could have several clients, a VA had one record per client).
const sameName = (a = '', b = '') => a.trim().toLowerCase() === b.trim().toLowerCase();
function clientsOf(email) {
  const va = vas.get(email);
  if (!va) return [];
  const others = [...vas.values()].filter((v) => v.email !== email && v.active && sameName(v.name, va.name));
  return [...new Set([va, ...others].flatMap(jobsOf).map((j) => j.clientName).filter(Boolean))];
}

function renderNow() {
  const list = nowList.map((r) => ({
    ...r, name: lastFirst(vas.get(r.email)?.name ?? r.savedName), client: clientsOf(r.email).join(', '),
  }));
  const by = {
    name: (a, b) => a.name.localeCompare(b.name),
    client: (a, b) => a.client.localeCompare(b.client) || a.name.localeCompare(b.name),
    since: (a, b) => a.since - b.since,
    length: (a, b) => b.since - a.since, // clocked in earlier = longer so far
  }[nowSort.key];
  const rows = list.sort((a, b) => by(a, b) * nowSort.dir);
  $('nowRows').replaceChildren(...rows.map((r) => {
    const timer = el('span', { textContent: formatDuration(Date.now() - r.since) });
    timer.dataset.since = r.since.getTime();
    return el('tr', {}, cell(r.name), cell(r.client), cell(fmt(r.since)), cell(timer));
  }));
  show('nowEmpty', rows.length === 0);
  document.querySelectorAll('#nowHead button.sort').forEach((b) => {
    b.closest('th').setAttribute('aria-sort', b.dataset.sort !== nowSort.key ? 'none' : nowSort.dir === 1 ? 'ascending' : 'descending');
  });
}

document.querySelectorAll('#nowHead button.sort').forEach((b) => {
  b.onclick = () => {
    nowSort = { key: b.dataset.sort, dir: nowSort.key === b.dataset.sort ? -nowSort.dir : 1 };
    renderNow();
  };
});

// ---------- Timesheets ----------

let tsShifts = [];
let tsSort = { key: 'clockIn', dir: 1 };

// Client dropdown: every client in Employee demographics, plus any client on the shifts loaded (e.g. a VA who has since moved).
function fillTsClients() {
  const current = $('tsClient').value;
  const clients = [...new Set([...allClients(), ...tsShifts.map((s) => s.client)].filter(Boolean))].sort();
  $('tsClient').replaceChildren(el('option', { value: '', textContent: 'All clients' }),
    ...clients.map((c) => el('option', { value: c, textContent: c })));
  if (clients.includes(current)) $('tsClient').value = current;
}

// A shift belongs to the client the VA worked for when they clocked in.
const matchesClient = (s) => !$('tsClient').value || countsFor(s, $('tsClient').value);

// The filtered, sorted shifts currently on screen; the CSV and PDF use exactly these.
const shownShifts = () => sortShifts(tsShifts.filter((s) => matchesClient(s) && matchesName(s, $('tsFilter').value)), tsSort.key, tsSort.dir);
// Totals: one row per VA per client, so a VA with two clients gets a row for each.
const totalsOf = (shifts) => summarize(shifts, (s) => (sharesShifts(vas.get(s.email)) && $('tsClient').value
  ? jobForClient(vas.get(s.email), $('tsClient').value)?.key : jobOfShift(s)?.key) ?? s.email)
  .map((r) => ({ ...r, clientName: jobByKey(r.key)?.clientName ?? vas.get(r.email)?.clientName ?? '' }))
  .sort((a, b) => a.name.localeCompare(b.name) || a.clientName.localeCompare(b.clientName));

let tsLeave = [];

async function runTimesheet() {
  const from = $('tsFrom').value; const to = $('tsTo').value;
  const [shifts, leave] = await Promise.all([
    fetchShifts(from, to),
    getDocs(query(collection(db, 'leaveRequests'), where('status', '==', 'approved'))),
  ]);
  tsShifts = shifts;
  fillTsClients();
  tsLeave = leave.docs.map((d) => d.data())
    .filter((r) => periodsOverlap({ start: from, end: to }, { start: r.startDay, end: r.endDay }))
    .sort((a, b) => a.startDay.localeCompare(b.startDay));
  renderTimesheet();
}

function renderTimesheet() {
  const shown = shownShifts();
  $('totalRows').replaceChildren(...totalsOf(shown).map((r) =>
    el('tr', {}, cell(r.name), cell(r.clientName), numCell(String(r.shifts)), numCell(hmFromHours(r.hours)), numCell(hmFromHours(r.paidHours)), numCell(r.open ? String(r.open) : ''))));
  $('shiftRows').replaceChildren(...shown.map((s) => {
    const edit = el('button', { textContent: s.clockOut ? 'Fix' : 'Close shift' });
    edit.onclick = () => openShiftEditor(s);
    const del = el('button', { className: 'danger', textContent: 'Delete' });
    del.onclick = () => deleteShift(s);
    return el('tr', {}, cell(s.name), cell(s.client), cell(fmt(s.clockIn)),
      cell(s.clockOut ? fmt(s.clockOut) : 'Open'), cell(s.clockOut ? formatHM(s.clockOut - s.clockIn) : ''),
      cell(s.clockOut ? formatHM(paidMs(s)) : '', s.otHours ? el('span', { className: 'muted', textContent: ` incl. ${s.otHours} h OT` }) : null),
      cell(edit, ' ', del, s.edited ? el('span', { className: 'muted', textContent: ' edited' }) : null));
  }));
  for (const b of document.querySelectorAll('[data-panel="timesheets"] button.sort')) {
    b.closest('th').setAttribute('aria-sort', b.dataset.sort !== tsSort.key ? 'none' : tsSort.dir === 1 ? 'ascending' : 'descending');
  }
  show('tsEmpty', tsShifts.length > 0 && shown.length === 0);
  const client = $('tsClient').value;
  const leave = tsLeave.filter((r) => matchesName(r, $('tsFilter').value)
    && (!client || (r.clientName || vas.get(r.email)?.clientName) === client));
  show('tsLeaveEmpty', leave.length === 0);
  $('tsLeaveRows').replaceChildren(...leave.map((r) => el('tr', {}, cell(r.name),
    cell(r.startDay === r.endDay ? fmtDay(r.startDay) : `${fmtDay(r.startDay)} to ${fmtDay(r.endDay)}`),
    cell(r.type === 'leave' ? 'Leave (unpaid)' : 'Absence (unpaid)'), cell(r.reason))));
  $('csvBtn').disabled = $('tsPrintBtn').disabled = $('xlsxBtn').disabled = shown.length === 0;
}

for (const b of document.querySelectorAll('[data-panel="timesheets"] button.sort')) {
  b.onclick = () => {
    tsSort = { key: b.dataset.sort, dir: tsSort.key === b.dataset.sort ? -tsSort.dir : 1 };
    renderTimesheet();
  };
}
$('tsFilter').oninput = () => renderTimesheet();
$('tsClient').onchange = () => {
  if (!followsPayPeriod('ts')) { renderTimesheet(); return; }
  setPeriod('ts', lastKind.ts);
  runTimesheet().catch(showError);
};

async function deleteShift(shift) {
  const when = `${shift.name}, ${fmt(shift.clockIn)}`;
  const reason = prompt(`Delete this shift?\n${when}\n\nWhy? (for example "duplicate login"). The shift is archived with your reason.`);
  if (reason === null) return;
  if (reason.trim().length < 3) { alert('Please give a reason of at least 3 characters.'); return; }
  const b = writeBatch(db);
  b.set(doc(db, 'deletedShifts', shift.id), { shift: shift.raw, by: me.email, at: serverTimestamp(), reason: reason.trim() });
  b.delete(doc(db, 'entries', shift.id));
  if (!shift.clockOut) b.delete(doc(db, 'status', shift.email)); // an open shift also takes the VA off the clock
  try {
    await b.commit();
    tsShifts = tsShifts.filter((s) => s.id !== shift.id);
    renderTimesheet();
  } catch (err) { showError(err); }
}

$('tsForm').onsubmit = (e) => { e.preventDefault(); runTimesheet().catch(showError); };

// Downloads cover exactly the filtered, sorted rows on screen (e.g. one VA when filtered by name).
const exportName = (ext) => {
  const who = [$('tsClient').value, $('tsFilter').value.trim()].filter(Boolean).join(' ').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  return `cloversva-hours_${$('tsFrom').value}_to_${$('tsTo').value}${who ? `_${who}` : ''}.${ext}`;
};

$('csvBtn').onclick = () => {
  const shown = shownShifts();
  downloadText(exportName('csv'), `${rowsToCsv(totalsRows(totalsOf(shown)))}\r\n\r\n${rowsToCsv(shiftRows(shown, fmt))}`);
};

$('xlsxBtn').onclick = async () => {
  const shown = shownShifts();
  try {
    const XLSX = await loadXlsx();
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(totalsRows(totalsOf(shown))), 'Totals');
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(shiftRows(shown, fmt)), 'Shifts');
    XLSX.writeFile(book, exportName('xlsx'));
  } catch (err) { showError(err); }
};

$('tsPrintBtn').onclick = () => {
  const shown = shownShifts();
  openDocument(timesheetHtml({ from: $('tsFrom').value, to: $('tsTo').value, totals: totalsOf(shown), shifts: shown, fmt }));
};

// ---------- Add a shift by hand ----------

// One choice per VA per client, so the shift is saved under the right client.
function fillAddShiftVas() {
  const current = $('addShiftVa').value;
  const list = allJobs().filter((j) => j.active).sort((a, b) => a.name.localeCompare(b.name) || (b.first - a.first));
  $('addShiftVa').replaceChildren(el('option', { value: '', textContent: 'Choose a VA' }),
    ...list.map((j) => el('option', { value: j.key, textContent: `${j.name}${j.clientName ? ` (${j.clientName})` : ''}` })));
  if (list.some((j) => j.key === current)) $('addShiftVa').value = current;
}

// Saved like a normal clock-in, plus an entry in the shift's change history saying who added it and why.
$('addShiftForm').onsubmit = async (e) => {
  e.preventDefault();
  const va = jobByKey($('addShiftVa').value);
  if (!va) { alert('Choose a VA first.'); return; }
  const clockIn = fromDateTimeInput($('addShiftIn').value);
  const clockOut = fromDateTimeInput($('addShiftOut').value);
  if (!(clockOut > clockIn)) { alert('Clock out must be after clock in.'); return; }
  if (clockOut - clockIn > 16 * 3_600_000 && !confirm(`That shift is ${formatHM(clockOut - clockIn)} long. Add it anyway?`)) return;
  if (clockIn > new Date()) { alert('The clock-in time is in the future.'); return; }
  const button = e.target.querySelector('button');
  button.disabled = true;
  try {
    // Warn about a shift that overlaps one the VA already has.
    const nearby = await fetchShifts(dayKey(new Date(clockIn - 86_400_000), BUSINESS_TZ), dayKey(clockOut, BUSINESS_TZ));
    const clash = nearby.find((x) => x.email === va.email && x.clockIn < clockOut && (x.clockOut ?? new Date()) > clockIn);
    if (clash && !confirm(`${va.name} already has a shift from ${fmt(clash.clockIn)} to ${clash.clockOut ? fmt(clash.clockOut) : 'now (still open)'}, which overlaps. Add this one anyway?`)) return;
    const entryRef = doc(collection(db, 'entries'));
    const editRef = doc(collection(db, 'entries', entryRef.id, 'edits'));
    const b = writeBatch(db);
    b.set(entryRef, {
      email: va.email, name: va.name, client: va.clientName ?? '',
      clockIn: Timestamp.fromDate(clockIn), clockOut: Timestamp.fromDate(clockOut), lastEditId: editRef.id,
    });
    b.set(editRef, {
      by: me.email, at: serverTimestamp(), reason: `Added by admin: ${$('addShiftReason').value.trim()}`,
      before: { clockIn: null, clockOut: null },
      after: { clockIn: Timestamp.fromDate(clockIn), clockOut: Timestamp.fromDate(clockOut) },
    });
    await b.commit();
    $('addShiftNote').textContent = `Added ${va.name}: ${fmt(clockIn)} to ${fmt(clockOut)}. If a payslip for that period exists, click "Recount hours" in VA invoices.`;
    $('addShiftIn').value = ''; $('addShiftOut').value = ''; $('addShiftReason').value = '';
    await runTimesheet();
  } catch (err) {
    if (err?.code === 'permission-denied') {
      showError({ message: 'The database rules do not let admins add shifts for a VA yet. The Firestore rules for "entries" need updating (see the notes from your developer).' });
    } else showError(err);
  } finally { button.disabled = false; }
};

// ---------- Fix a shift ----------

let editingShift = null;

async function openShiftEditor(shift) {
  editingShift = shift;
  $('editName').textContent = shift.name;
  $('editIn').value = toDateTimeInput(shift.clockIn);
  $('editOut').value = shift.clockOut ? toDateTimeInput(shift.clockOut) : '';
  // The VA's clients (Employee demographics), plus the one saved on the shift if they no longer have it.
  const clients = [...new Set([shift.client, ...jobsOf(vas.get(shift.email)).map((j) => j.clientName)].filter(Boolean))];
  $('editClient').replaceChildren(...clients.map((c) => el('option', { value: c, textContent: c })));
  $('editClient').value = shift.client;
  show('editClientLabel', clients.length > 1 && !sharesShifts(vas.get(shift.email))); // shared shifts count for every client
  $('editReason').value = '';
  $('editHistory').replaceChildren(el('li', { textContent: 'Loading...' }));
  $('editDialog').showModal();
  try {
    const edits = await getDocs(query(collection(db, 'entries', shift.id, 'edits'), orderBy('at')));
    $('editHistory').replaceChildren(...(edits.empty
      ? [el('li', { textContent: 'No changes yet.' })]
      : edits.docs.map((d) => {
        const e = d.data();
        return el('li', { textContent: `${fmt(e.at.toDate())} by ${e.by}: ${e.reason}` });
      })));
  } catch (err) { showError(err); }
}

$('editCancel').onclick = () => $('editDialog').close();

$('editForm').onsubmit = async (e) => {
  e.preventDefault();
  const clockIn = fromDateTimeInput($('editIn').value);
  const clockOut = fromDateTimeInput($('editOut').value);
  if (!(clockOut > clockIn)) { alert('Clock out must be after clock in.'); return; }

  const entryRef = doc(db, 'entries', editingShift.id);
  const editRef = doc(collection(db, 'entries', editingShift.id, 'edits'));
  const b = writeBatch(db);
  // Moving a shift to another of the VA's clients changes which client's payslip and invoice it counts toward.
  const client = $('editClient').value || editingShift.client;
  const clientChanged = client !== editingShift.client;
  b.update(entryRef, { clockIn: Timestamp.fromDate(clockIn), clockOut: Timestamp.fromDate(clockOut), lastEditId: editRef.id,
    ...(clientChanged ? { client } : {}) });
  b.set(editRef, {
    by: me.email,
    at: serverTimestamp(),
    reason: clientChanged ? `${$('editReason').value.trim()} (client: ${editingShift.client || 'none'} to ${client})` : $('editReason').value.trim(),
    before: { clockIn: Timestamp.fromDate(editingShift.clockIn), clockOut: editingShift.clockOut ? Timestamp.fromDate(editingShift.clockOut) : null },
    after: { clockIn: Timestamp.fromDate(clockIn), clockOut: Timestamp.fromDate(clockOut) },
  });
  if (!editingShift.clockOut) b.delete(doc(db, 'status', editingShift.email)); // closing a forgotten shift
  try {
    await b.commit();
    $('editDialog').close();
    await runTimesheet();
  } catch (err) { showError(err); }
};

// ---------- Payroll ----------

// One payslip per VA per client per period. key: the job key (the email for a VA's first client, see clients.js).
const slipId = (periodStart, key) => `${periodStart}_${key}`;
const slipRef = (slip) => doc(db, 'payslips', slipId(slip.periodStart, slipKey(slip)));
// A VA's full name from their personal information (for file names), or the name on their record.
const fullNames = new Map();
async function fullNameOf(email) {
  if (!fullNames.has(email)) {
    const snap = await getDoc(doc(db, 'profiles', email)).catch(() => null);
    fullNames.set(email, snap?.data()?.fullName || vas.get(email)?.name || '');
  }
  return fullNames.get(email);
}
const startDateOf = (slip) => jobByKey(slipKey(slip))?.startDate ?? vas.get(slip.email)?.startDate ?? '';
// US holidays (Announcements > Holidays, country US) that fall on a weekday in a period, as [{ day, name }].
async function usWeekdayHolidays(from, to) {
  const snap = await getDocs(collection(db, 'holidays'));
  return snap.docs.map((d) => d.data())
    .filter((h) => h.country === 'US' && h.day >= from && h.day <= to && ![0, 6].includes(new Date(`${h.day}T12:00:00Z`).getUTCDay()));
}

// Pay for a payslip with weekday US holidays paid: a US holiday the VA did not clock in on counts as a full shift
// (their hours in a full shift for that client, usually 8). Days before their start date are not paid. A holiday they
// worked is paid for the hours worked, like any other day. Holiday days are saved with holiday: name, for the payslip.
// Shifts are counted on their day in tz, and only days from..to are kept.
// For a deactivated VA, nothing after their last working day counts.
function payWithHolidays(allShifts, rate, job, allHolidays, { tz, from, to }) {
  const last = job?.endDate && job.active === false ? job.endDate : to;
  const holidays = allHolidays.filter((h) => h.day <= last && !(job?.noHolidayPay ?? []).includes(h.day));
  const shifts = allShifts.filter((s) => { const d = dayKey(s.clockIn, tz); return d >= from && d <= to && d <= last; });
  const pay = payFor(shifts, rate, tz);
  const worked = new Set(pay.days.map((d) => d.day));
  const extra = holidays.filter((h) => !worked.has(h.day) && !(job?.startDate && h.day < job.startDate))
    .map((h) => ({ day: h.day, hours: job?.dayHours ?? 8, holiday: h.name }));
  // Paid shifts (PAID_DAYS in clients.js): counted as a full shift, or the hours worked if more.
  const full = job?.dayHours ?? 8;
  const paidDays = new Set((job?.paidDays ?? []).filter((d) => d >= from && d <= last && !extra.some((h) => h.day === d)));
  if (!extra.length && !paidDays.size) return pay;
  const kept = pay.days.map((d) => (paidDays.has(d.day) ? { ...d, hours: Math.max(d.hours, full), note: 'Paid shift' } : d));
  const added = [...paidDays].filter((d) => !worked.has(d)).map((day) => ({ day, hours: full, note: 'Paid shift' }));
  const days = [...kept, ...extra, ...added].sort((a, b) => a.day.localeCompare(b.day));
  const hours = round2(days.reduce((sum, d) => sum + d.hours, 0));
  return { hours, amount: round2(hours * rate), days };
}
// Blank weekend days an admin removed from a payslip's day list, kept when its hours are recounted (unless now worked).
function keepRemovedDays(slip, days) {
  const worked = new Set(days.map((d) => d.day));
  return [...days, ...(slip.days ?? []).filter((d) => d.off && !worked.has(d.day))].sort((a, b) => a.day.localeCompare(b.day));
}
const endDateOf = (slip) => (vas.get(slip.email)?.active === false ? vas.get(slip.email)?.endDate ?? '' : '');
const lateHoursOf = (slip) => jobByKey(slipKey(slip))?.lateHours ?? 8; // fewer hours than this on a weekday = late log-in tag

// Saves new rates on the VAs' records. changes: [[job key, {phpRate}], ...]; several jobs of one VA become one write.
function saveJobRates(b, changes) {
  const records = new Map();
  for (const [key, fields] of changes) {
    const email = emailOfKey(key);
    const va = records.get(email) ?? vas.get(email);
    if (va && jobByKey(key)) records.set(email, withJobChanges(va, key, fields));
  }
  for (const [email, record] of records) b.set(doc(db, 'allowed', email), pick(record));
}
// After a VA's PHP rate is changed in Employee demographics, their pending payslips (VA invoices) use the new rate too,
// so the amounts match without clicking anything else. Paid payslips are never changed. record: the VA's saved allowed record.
async function applyRatesToPending(email, record) {
  try {
    await updatePendingRates(email, record);
  } catch (err) {
    alert(`Saved, but the pending payslips in VA invoices were not updated to the new rate (${err.message}). Click "Recount hours" there to update them.`);
  }
}
async function updatePendingRates(email, record) {
  const jobs = jobsOf({ ...record, email });
  const snap = await getDocs(query(collection(db, 'payslips'), where('email', '==', email)));
  const b = writeBatch(db);
  let changed = 0;
  for (const slip of snap.docs.map((d) => d.data()).filter((x) => x.status === 'pending')) {
    const rate = jobs.find((j) => j.key === slipKey(slip))?.phpRate;
    if (!(rate > 0) || rate === slip.phpRate) continue;
    b.set(slipRef(slip), { ...slipFields(slip), phpRate: rate, amount: round2((slip.hours || 0) * rate), ...stamp() });
    changed += 1;
  }
  if (changed) {
    await b.commit();
    if ($('payFrom').value) await loadPayroll();
  }
}

// Added to every payslip write. Only the fields the database rules allow on a payslip are saved: the time zone is worked
// out from the client (timeZoneOf) and the signature is read from settings, so neither is stored on the payslip.
const stamp = () => ({ updatedBy: me.email, updatedAt: serverTimestamp() });
const slipFields = ({ signature, timeZone, ...rest }) => rest; // drops fields an earlier version added

let paySlips = [];
let otherSlips = []; // payslips with other dates that share days with the period picked (e.g. made before a client's pay dates changed)
let payBanks = new Map();

async function loadPayroll() {
  const from = $('payFrom').value; const to = $('payTo').value;
  // Any payslip starting up to 31 days before the period, so ones with other dates that overlap it are found too.
  const [y, m, d] = from.split('-').map(Number);
  const earliest = dayKey(new Date(y, m - 1, d - 31));
  const snap = await getDocs(query(collection(db, 'payslips'), where('periodStart', '>=', earliest), where('periodStart', '<=', to)));
  const byName = (a, b) => a.name.localeCompare(b.name) || (a.clientName ?? '').localeCompare(b.clientName ?? '');
  const all = snap.docs.map((x) => x.data());
  paySlips = all.filter((s) => s.periodStart === from && s.periodEnd === to).sort(byName);
  otherSlips = all.filter((s) => !(s.periodStart === from && s.periodEnd === to) && s.periodEnd >= from).sort(byName);
  payBanks = new Map(await Promise.all([...paySlips, ...otherSlips].map(async (s) => {
    const b = await getDoc(doc(db, 'bank', s.email));
    return [s.email, b.exists() ? b.data() : null];
  })));
  renderPayroll();
}

// The client filter only changes what is shown; payslips are still made for every VA.
function renderPayroll() {
  const client = $('payClient').value;
  const slips = client ? paySlips.filter((s) => s.clientName === client) : paySlips;
  show('payEmpty', slips.length === 0);
  $('payEmpty').textContent = client && paySlips.length ? `No payslips for ${client} in this period.` : 'No payslips for this period yet.';
  const total = round2(slips.reduce((sum, s) => sum + s.amount, 0));
  $('payTotal').textContent = slips.length ? `Total${client ? ` for ${client}` : ''}: ${formatPhp(total)}` : '';
  // Payslips with other dates that overlap this period are listed underneath, so a wrong one can be found and deleted.
  // The buttons at the top (create, recount, rates, mark all paid) never touch them.
  const others = client ? otherSlips.filter((s) => s.clientName === client) : otherSlips;
  $('payRows').replaceChildren(...slips.flatMap((s) => payrollRow(s, payBanks.get(s.email))),
    ...(others.length ? [el('tr', { className: 'pay-other-head' }, el('td', { colSpan: 7 },
      el('strong', { textContent: 'Other payslips with overlapping dates' }),
      el('div', { className: 'muted', textContent: 'Made for different dates (for example, before a client\'s pay dates changed). Delete any that are wrong, then click Create payslips.' })))] : []),
    ...others.flatMap((s) => payrollRow(s, payBanks.get(s.email))));
  // Show the rate the pending payslips share, so the box starts from what is in use.
  const rates = [...new Set(slips.filter((s) => s.status === 'pending').map((s) => s.phpRate))];
  if (document.activeElement !== $('payRate')) $('payRate').value = rates.length === 1 ? rates[0] : '';
}

// One PHP rate for everyone: re-prices each pending payslip on screen and saves it as those VAs' rate for next time.
$('payRateForm').onsubmit = async (e) => {
  e.preventDefault();
  if ($('payRate').validity.badInput) { alert('Type the rate as a plain number, like 150 or 150.50, without commas or a ₱ sign.'); return; }
  const rate = round2(Number($('payRate').value) || 0);
  const client = $('payClient').value;
  const pending = paySlips.filter((s) => s.status === 'pending' && (!client || s.clientName === client));
  if (!pending.length) { alert('There are no pending payslips to update. Create payslips first, or pick another period.'); return; }
  if (!confirm(`Set the PHP rate to ${formatPhp(rate)}/hr for ${pending.length} pending payslip${pending.length === 1 ? '' : 's'}`
    + `${client ? ` for ${client}` : ''}? Each of those VAs' PHP rate is updated too, so future payslips use it.`)) return;
  const button = e.target.querySelector('button');
  button.disabled = true;
  try {
    const b = writeBatch(db);
    for (const slip of pending) b.set(slipRef(slip), { ...slipFields(slip), phpRate: rate, amount: round2(slip.hours * rate), ...stamp() });
    saveJobRates(b, pending.map((slip) => [slipKey(slip), { phpRate: rate }]));
    await b.commit();
    await loadPayroll();
  } catch (err) { showError(err); } finally { button.disabled = false; }
};

// PHP rate from each VA's USD/hr (Employee demographics) x exchange rate, for every pending payslip shown.
const FX_KEY = 'cloversva.payFx';
try { const saved = localStorage.getItem(FX_KEY); if (saved) $('payFx').value = saved; } catch { /* private window: start empty */ }

$('payFxForm').onsubmit = async (e) => {
  e.preventDefault();
  if ($('payFx').validity.badInput) { alert('Type the exchange rate as a plain number, like 58.50, without commas or a ₱ sign.'); return; }
  const fx = Number($('payFx').value);
  if (!(fx > 0)) { alert('Type how many pesos one US dollar is, like 58.50.'); return; }
  const client = $('payClient').value;
  const pending = paySlips.filter((s) => s.status === 'pending' && (!client || s.clientName === client));
  if (!pending.length) { alert('There are no pending payslips to update. Create payslips first, or pick another period.'); return; }
  const usdOf = (slip) => jobByKey(slipKey(slip))?.usdRate || 0; // the rate for that payslip's client
  const withUsd = pending.filter((s) => usdOf(s) > 0);
  const noUsd = pending.filter((s) => !(usdOf(s) > 0)).map((s) => s.name);
  if (!withUsd.length) { alert('None of these VAs has a USD/hr rate yet. Set it under Employee demographics > Edit first.'); return; }
  const lines = withUsd.map((s) => {
    const usd = usdOf(s);
    return `${s.name}${s.clientName ? ` (${s.clientName})` : ''}: ${formatUsd(usd)} × ${fx} = ${formatPhp(round2(usd * fx))}/hr`;
  });
  if (!confirm(`Set each VA's PHP rate from their USD/hr (Employee demographics) × ${fx}?\n\n${lines.join('\n')}`
    + (noUsd.length ? `\n\nNot changed (no USD/hr rate): ${noUsd.join(', ')}` : '')
    + '\n\nThose VAs\' PHP rates are updated too, so future payslips use them.')) return;
  const button = e.target.querySelector('button');
  button.disabled = true;
  try {
    const b = writeBatch(db);
    const rateOf = (slip) => round2(usdOf(slip) * fx);
    for (const slip of withUsd) b.set(slipRef(slip), { ...slipFields(slip), phpRate: rateOf(slip), amount: round2(slip.hours * rateOf(slip)), ...stamp() });
    saveJobRates(b, withUsd.map((slip) => [slipKey(slip), { phpRate: rateOf(slip) }]));
    await b.commit();
    try { localStorage.setItem(FX_KEY, String(fx)); } catch { /* not saved: fine */ }
    await loadPayroll();
  } catch (err) { showError(err); } finally { button.disabled = false; }
};

function payrollRow(slip, bank) {
  const pending = slip.status === 'pending';
  const btn = (textContent, props = {}) => el('button', { type: 'button', textContent, ...props });

  const paid = btn(pending ? 'Mark paid' : 'Undo paid', { className: pending ? 'primary' : '' });
  paid.onclick = () => {
    if (!pending && !confirm(`Mark ${slip.name}'s payslip as not paid?`)) return;
    saveSlip(pending ? { ...slip, status: 'paid', paidAt: Timestamp.now() } : { ...slip, status: 'pending', paidAt: null });
  };
  const remove = btn('Delete', { className: 'danger', hidden: !pending });
  remove.onclick = async () => {
    if (!confirm(`Delete ${slip.name}'s pending payslip for ${fmtDay(slip.periodStart)} to ${fmtDay(slip.periodEnd)}?`)) return;
    try { await deleteDoc(slipRef(slip)); await loadPayroll(); } catch (err) { showError(err); }
  };
  // The PDF tags leave, absence and holiday days. The tab is opened first so pop-up blockers allow it.
  const withLeaves = async (make) => {
    const w = window.open('', '_blank');
    const info = await payslipDayInfo(slip.email, slip.periodStart, slip.periodEnd);
    openDocument(await make({ ...info, startDate: startDateOf(slip), lateHours: lateHoursOf(slip), endDate: endDateOf(slip) }), w);
  };
  const pdf = btn('VA payslip', { title: "The VA's payslip at their PHP pay rate, as a PDF" });
  pdf.onclick = () => withLeaves(async (leaves) => payslipHtml({ ...slip, fullName: await fullNameOf(slip.email), paidAt: asDate(slip.paidAt) }, bank, signatureUrl, leaves));

  const status = el('span', { className: `pill ${slip.status}`, textContent: pending ? 'Pending' : `Paid ${fmtDay(dayKey(slip.paidAt.toDate(), BUSINESS_TZ))}` });

  // Daily hours and the VA's bank details, shown under the row on request. Absences, leave and holidays are
  // tagged the same way as on the payslip PDF; they are looked up the first time Details is opened.
  const bankText = bank ? `${bank.bankName} · ${bank.accountName} · ${bank.accountNumber}` : 'No bank details yet';
  const dayBox = el('div', {}, el('span', { className: 'muted', textContent: 'Loading...' }));
  const detailsRow = el('tr', { className: 'day-list', hidden: true }, el('td', { colSpan: 7 },
    el('p', { className: 'pay-bank' }, el('strong', { textContent: 'Bank: ' }), el('span', { className: bank ? '' : 'muted', textContent: bankText })),
    dayBox));
  let daysLoaded = false;
  const loadDays = async () => {
    daysLoaded = true;
    const info = await payslipDayInfo(slip.email, slip.periodStart, slip.periodEnd);
    const { list, absent } = payslipDays(slip, { ...info, startDate: startDateOf(slip), lateHours: lateHoursOf(slip), endDate: endDateOf(slip) });
    // On a pending payslip, a paid US holiday can be taken off (e.g. it was not their shift), and put back.
    const skipped = vas.get(slip.email)?.noHolidayPay ?? [];
    const usHoliday = new Map(info.holidays.filter((h) => h.country === 'US').map((h) => [h.day, h.name]));
    const holidayButton = (x) => {
      if (!pending) return [];
      if (x.paidHoliday) return [' ', btn("Don't pay this holiday", { onclick: () => setHolidayPay(slip, x.day, false) })];
      if (skipped.includes(x.day) && usHoliday.has(x.day) && !x.hours) {
        return [' ', btn('Pay this holiday', { onclick: () => setHolidayPay(slip, x.day, true, usHoliday.get(x.day)) })];
      }
      return [];
    };
    // Weekends with no clock-in are listed with no hours; ones not needed are removed here. Pay never changes.
    const setDays = async (days, button) => {
      button.disabled = true;
      try {
        await updateDoc(slipRef(slip), { days, ...stamp() });
        slip.days = days;
        await loadDays();
      } catch (err) { button.disabled = false; showError(err); }
    };
    const removeWeekends = (days, button) => setDays([...(slip.days ?? []), ...days.map((day) => ({ day, hours: 0, off: true }))]
      .sort((a, b) => a.day.localeCompare(b.day)), button);
    const weekendButton = (x) => (x.blankWeekend
      ? [' ', btn('Remove', { ariaLabel: `Remove ${fmtWeekday(x.day)}`, onclick: (e) => removeWeekends([x.day], e.currentTarget) })] : []);
    const blankWeekends = list.filter((x) => x.blankWeekend).map((x) => x.day);
    const weekendTools = [
      ...(blankWeekends.length > 1 ? [btn('Remove all blank weekends', { onclick: (e) => removeWeekends(blankWeekends, e.currentTarget) })] : []),
      ...(slip.days?.some((d) => d.off) ? [btn('Put back removed weekends', { onclick: (e) => setDays(slip.days.filter((d) => !d.off), e.currentTarget) })] : []),
    ];
    const items = list.map((x) => el('li', { className: x.kind ?? '' },
      `${fmtWeekday(x.day)}: ${x.hours ? hmFromHours(x.hours) : '-'}`,
      ...(x.tag ? [' ', el('span', { className: 'day-tag', textContent: x.tag })] : []), ...holidayButton(x), ...weekendButton(x)));
    dayBox.replaceChildren(
      ...(slip.days?.length ? [] : [el('p', { className: 'muted', textContent: 'No daily breakdown saved for this payslip. Click "Recount hours" at the top to add it.' })]),
      ...(items.length ? [el('ul', {}, ...items)] : []),
      ...(weekendTools.length ? [el('div', { className: 'row' }, ...weekendTools)] : []),
      ...(absent ? [el('p', { className: 'muted', textContent: `No clock-in: ${absent} day${absent === 1 ? '' : 's'}. Not counted in the hours or amount.` })] : []));
  };
  const details = btn('Details', { ariaExpanded: 'false' });
  details.onclick = () => {
    detailsRow.hidden = !detailsRow.hidden;
    details.ariaExpanded = String(!detailsRow.hidden);
    if (!detailsRow.hidden && !daysLoaded) loadDays().catch((err) => { daysLoaded = false; showError(err); });
  };

  // Everything for one payslip on one line: who, the numbers, the status, then the buttons.
  const who = el('div', { className: 'pay-who' }, el('strong', { textContent: slip.name }),
    el('span', { className: 'muted', textContent: slip.clientName || 'No client' }),
    ...(slip.periodStart !== $('payFrom').value || slip.periodEnd !== $('payTo').value
      ? [el('span', { className: 'muted', textContent: `${fmtDay(slip.periodStart)} to ${fmtDay(slip.periodEnd)}` })] : []));
  const buttons = el('div', { className: 'pay-buttons' }, paid, details, pdf, remove);
  const payUsd = jobByKey(slipKey(slip))?.usdRate;
  const row = el('tr', { className: 'pay-main' }, cell(who), numCell(slip.hours.toFixed(2)),
    numCell(payUsd ? formatUsd(payUsd) : '-'), numCell(formatPhp(slip.phpRate)), numCell(formatPhp(slip.amount)), cell(status), cell(buttons));
  return [row, detailsRow];
}

// Takes a paid US holiday off a pending payslip (pay = false) or puts it back. The day is remembered on the VA's record,
// so "Recount hours" and client invoices leave it out too.
async function setHolidayPay(slip, day, pay, name = '') {
  const va = vas.get(slip.email);
  if (!va) return;
  if (!confirm(pay ? `Pay ${slip.name} for the US holiday on ${fmtDay(day)} (${name})? It is billed to the client too.`
    : `Remove the paid US holiday on ${fmtDay(day)} from ${slip.name}'s payslip? It won't be billed to the client either.`)) return;
  const job = jobByKey(slipKey(slip));
  const days = pay
    ? [...(slip.days ?? []).filter((d) => d.day !== day), { day, hours: job?.dayHours ?? 8, holiday: name }].sort((a, b) => a.day.localeCompare(b.day))
    : (slip.days ?? []).filter((d) => !(d.day === day && d.holiday));
  const hours = round2(days.reduce((sum, d) => sum + d.hours, 0));
  const skipped = new Set(va.noHolidayPay ?? []);
  if (pay) skipped.delete(day); else skipped.add(day);
  // Saved one after the other, so a refusal from the database rules says which part was refused.
  try {
    await setDoc(VA_EXTRAS_DOC(), { noHolidayPay: { [va.email]: [...skipped].sort() } }, { merge: true });
  } catch (err) {
    alert('Not saved: the database rules do not let admins save settings/vaExtras. Send your developer this message.');
    console.warn(err); return;
  }
  try {
    await setDoc(slipRef(slip), { ...slipFields(slip), days, hours, amount: round2(hours * (slip.phpRate || 0)), ...stamp() });
  } catch (err) {
    alert('The holiday choice was saved, but the payslip was not updated: the database rules refused the payslip. '
      + 'Send your developer this message.');
    console.warn(err);
  }
  await loadPayroll().catch(showError);
}

async function saveSlip(slip) {
  try {
    await setDoc(slipRef(slip), { ...slipFields(slip), ...stamp() });
    await loadPayroll();
  } catch (err) { showError(err); }
}

// Payroll only works in whole pay periods, picked from a list, so payslips can't overlap. The list follows the pay
// schedule of the client picked (SOS Care Now is twice a month, for example); with all clients, the company's cycle.
const paySchedule = () => payScheduleOf($('payClient').value, payAnchor);
function fillPayPeriods() {
  const before = $('payPeriod').value;
  const periods = schedulePeriods(paySchedule(), calendarToday(BUSINESS_TZ));
  $('payPeriod').replaceChildren(...periods.map((p, i) => el('option', {
    value: `${p.start}|${p.end}`,
    textContent: `${fmtDay(p.start)} to ${fmtDay(p.end)}${i === 0 ? ' (still running)' : i === 1 ? ' (just ended)' : ''}`,
  })));
  $('payPeriod').selectedIndex = 1;
  if (periods.some((p) => `${p.start}|${p.end}` === before)) $('payPeriod').value = before;
  choosePayPeriod();
}

function choosePayPeriod() {
  [$('payFrom').value, $('payTo').value] = $('payPeriod').value.split('|');
  loadPayroll().catch(showError);
}

$('payPeriod').onchange = choosePayPeriod;
$('payClient').onchange = fillPayPeriods;
$('payForm').onsubmit = (e) => e.preventDefault();

$('payCreateBtn').onclick = async () => {
  const from = $('payFrom').value; const to = $('payTo').value;
  if (to >= dayKey(new Date(), BUSINESS_TZ)
    && !confirm('This pay period has not ended yet, so later shifts would be missing. Create payslips anyway? (You can use "Recount hours" later.)')) return;
  try {
    const [shifts, holidays] = await Promise.all([fetchPayShifts(from, to), usWeekdayHolidays(from, to)]);
    // One payslip per VA per client per period: a VA with two clients gets one for each, at that client's PHP rate.
    // Skip only those that already have a payslip for this exact period. Payslips with other dates are not checked:
    // VAs often have two or more clients paid on different dates, so their payslips' dates overlap on purpose.
    const all = (await getDocs(collection(db, 'payslips'))).docs.map((d) => d.data());
    const period = { start: from, end: to };
    const have = new Set(all.filter((x) => x.periodStart === from).map(slipKey));
    const byJob = new Map();
    const otherSchedule = new Set(); // VAs whose client is paid on different dates: their payslips are made from that client's list
    for (const s of shifts) {
      for (const job of jobsForShift(vas.get(s.email), s.client)) byJob.set(job.key, [...(byJob.get(job.key) ?? []), s]);
    }
    // A weekday US holiday is paid even with no clock-in, so active VAs on this pay schedule with no shifts at all
    // still get a payslip for the holiday.
    if (holidays.length) {
      for (const job of allJobs()) {
        if (workedIn(job, from) && job.clientName && !byJob.has(job.key) && isSchedulePeriod(payScheduleOf(job.clientName, payAnchor), period)) byJob.set(job.key, []);
      }
    }
    const openCount = inEastern(shifts, from, to).filter((s) => !s.clockOut).length;
    const b = writeBatch(db);
    let made = 0;
    for (const [key, theirs] of byJob) {
      const job = jobByKey(key);
      if (!job || have.has(key)) continue;
      if (!isSchedulePeriod(payScheduleOf(job.clientName, payAnchor), period)) { otherSchedule.add(job.clientName || 'No client'); continue; }
      const timeZone = timeZoneOf(job.clientName);
      const { hours, amount, days } = payWithHolidays(theirs, job.phpRate, job, holidays, { tz: timeZone, from, to });
      if (hours === 0) continue;
      b.set(doc(db, 'payslips', slipId(from, key)), {
        email: job.email, ...(job.first ? {} : { key }), name: job.name, clientName: job.clientName, position: job.position,
        periodStart: from, periodEnd: to, hours, phpRate: job.phpRate, amount, days, status: 'pending', ...stamp(),
      });
      made += 1;
    }
    if (made) await b.commit();
    await loadPayroll();
    alert(`${made} payslip${made === 1 ? '' : 's'} created.`
      + (otherSchedule.size ? ` Not made for ${[...otherSchedule].join(', ')}: this is not one of their pay periods. Pick that client under Client to see theirs.` : '')
      + (openCount ? ` ${openCount} shift(s) in this period are still open and were not counted; close them, then use "Recount hours".` : ''));
  } catch (err) { showError(err); }
};

// The client copy of every payslip shown (all clients, or the one picked) as PDFs in one .zip, one folder per client.
// Made in the browser, the same as clicking each Client Copy button one by one. VAs without a USD rate are skipped.
$('payZipBtn').onclick = async () => {
  const client = $('payClient').value;
  const slips = client ? paySlips.filter((s) => s.clientName === client) : paySlips;
  if (!slips.length) { alert('There are no payslips in this period to download. Create payslips first.'); return; }
  const noUsd = slips.filter((s) => !clientRateOf(slipKey(s))).map((s) => s.name);
  if (noUsd.length === slips.length) { alert('None of these VAs has a USD rate yet. Set them under Client invoices > VA rates first.'); return; }
  const button = $('payZipBtn');
  const label = button.textContent;
  button.disabled = true;
  try {
    const range = rangeText($('payFrom').value, $('payTo').value);
    const docs = [];
    for (const slip of slips) {
      const usdRate = clientRateOf(slipKey(slip));
      if (!usdRate) continue;
      const info = { ...(await payslipDayInfo(slip.email, slip.periodStart, slip.periodEnd)), startDate: startDateOf(slip), lateHours: lateHoursOf(slip), endDate: endDateOf(slip) };
      // e.g. "Trust Home Care Inc/Diana Antonio Jaime - Trust Home Care Inc Copy - Dec 3 to Dec 16, 2026.pdf"
      const named = { ...slip, fullName: await fullNameOf(slip.email) };
      docs.push({ path: `${safeFileName((slip.clientName || 'No client').replace(/\.+$/, ''))}/${copyFileName(named)}.pdf`,
        html: clientPayrollHtml(named, usdRate, signatureUrl, info) });
    }
    await downloadPdfZip(`${client ? `${safeFileName(client.replace(/\.+$/, ''))} Copies` : 'Client Copies'} - ${range}.zip`, docs,
      (done, total) => { button.textContent = `Making PDFs... ${done} of ${total}`; });
    if (noUsd.length) alert(`Downloaded. No client copy for ${noUsd.join(', ')}: set their USD rate first (Client invoices > VA rates).`);
  } catch (err) { showError(err); } finally { button.disabled = false; button.textContent = label; }
};

// Marks every pending payslip shown (all clients, or the one picked) as paid, after one confirmation.
$('payAllPaidBtn').onclick = async () => {
  const client = $('payClient').value;
  const pending = paySlips.filter((s) => s.status === 'pending' && (!client || s.clientName === client));
  if (!pending.length) { alert('There are no pending payslips to mark as paid in this period.'); return; }
  const total = round2(pending.reduce((sum, s) => sum + s.amount, 0));
  if (!confirm(`Mark ${pending.length} payslip${pending.length === 1 ? '' : 's'}${client ? ` for ${client}` : ''} as paid (total ${formatPhp(total)})?`
    + ' The VAs will see them as paid. You can undo one with "Undo paid".')) return;
  const button = $('payAllPaidBtn');
  button.disabled = true;
  try {
    const b = writeBatch(db);
    const paidAt = Timestamp.now();
    for (const slip of pending) b.set(slipRef(slip), { ...slipFields(slip), status: 'paid', paidAt, ...stamp() });
    await b.commit();
    await loadPayroll();
  } catch (err) { showError(err); } finally { button.disabled = false; }
};

// Recounts every pending payslip shown (all clients, or the one picked) from the latest time clock records,
// for example after fixing or adding a shift or approving overtime, at each VA's current PHP rate. Paid payslips are never changed.
$('payRecountBtn').onclick = async () => {
  const client = $('payClient').value;
  const pending = paySlips.filter((s) => s.status === 'pending' && (!client || s.clientName === client));
  if (!pending.length) { alert('There are no pending payslips to recount in this period.'); return; }
  const noBreakdown = pending.filter((s) => s.hours > 0 && !s.days?.length);
  const replaceTyped = noBreakdown.length > 0 && confirm(`${noBreakdown.map((s) => s.name).join(', ')}: hours have no daily breakdown `
    + '(for example, they were typed in). Replace those with the time clock hours too?\n\nOK = replace them. Cancel = leave them as they are.');
  const button = $('payRecountBtn');
  button.disabled = true;
  try {
    const [shifts, holidays] = await Promise.all([fetchPayShifts($('payFrom').value, $('payTo').value),
      usWeekdayHolidays($('payFrom').value, $('payTo').value)]);
    const b = writeBatch(db);
    let changed = 0;
    for (const slip of pending) {
      if (noBreakdown.includes(slip) && !replaceTyped) continue;
      // Only this payslip's client's shifts (all of the VA's shifts if they have one client).
      // If that client was since removed from the VA, its payslip keeps the shifts saved under that client's name.
      const gone = !jobByKey(slipKey(slip));
      const theirs = shifts.filter((x) => x.email === slip.email && (gone ? x.client === slip.clientName : jobsForShift(vas.get(x.email), x.client).some((j) => j.key === slipKey(slip))));
      const timeZone = timeZoneOf(slip.clientName);
      const rate = jobByKey(slipKey(slip))?.phpRate || slip.phpRate || 0; // the VA's current PHP rate (Employee demographics)
      const { hours, amount, days } = payWithHolidays(theirs, rate, jobByKey(slipKey(slip)), holidays,
        { tz: timeZone, from: slip.periodStart, to: slip.periodEnd });
      b.set(slipRef(slip), { ...slipFields(slip), phpRate: rate, hours, amount, days: keepRemovedDays(slip, days), ...stamp() });
      changed += 1;
    }
    if (changed) await b.commit();
    await loadPayroll();
    const open = inEastern(shifts, $('payFrom').value, $('payTo').value).filter((x) => !x.clockOut).length;
    alert(`Recounted ${changed} pending payslip${changed === 1 ? '' : 's'}.`
      + (open ? ` ${open} shift(s) in this period are still open and were not counted.` : ''));
  } catch (err) { showError(err); } finally { button.disabled = false; }
};

// ---------- Client invoices ----------

let company = {};
let payAnchor = DEFAULT_PAY_ANCHOR;

async function loadCompany() {
  const [snap, cycle] = await Promise.all([
    getDoc(doc(db, 'settings', 'company')).catch(showError),
    getDoc(doc(db, 'settings', 'payCycle')).catch(showError),
  ]);
  company = snap?.exists() ? snap.data() : {};
  payAnchor = (cycle?.exists() && cycle.data().anchor) || company.payAnchor || DEFAULT_PAY_ANCHOR;
  $('coPayAnchor').value = payAnchor;
}

// Saved where VAs can read it too, so their "This pay period" box uses the same dates.
$('payCycleForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await setDoc(doc(db, 'settings', 'payCycle'), { anchor: $('coPayAnchor').value }, { merge: true });
    payAnchor = $('coPayAnchor').value;
    fillPayPeriods();
    $('payCycleNote').textContent = 'Saved. Pay periods now start from this date.';
  } catch (err) { showError(err); }
};

// ---------- Backup ----------

$('backupBtn').onclick = async () => {
  const btn = $('backupBtn');
  btn.disabled = true;
  show('backupResult', false);
  try {
    const { counts, failed } = await downloadBackup(me.email, (text) => { $('backupNote').textContent = text; });
    const blocked = Object.keys(failed).filter((k) => !counts[k]);
    $('backupNote').textContent = blocked.length
      ? 'Downloaded, but some parts could not be read (listed below).'
      : 'Downloaded. Check your Downloads folder.';
    $('backupResult').replaceChildren(
      ...Object.entries(counts).map(([k, n]) => el('li', {}, `${k}: ${n} record${n === 1 ? '' : 's'}`)),
      ...blocked.map((k) => el('li', { className: 'error' }, `${k}: not backed up (the database rules block admins from reading it)`)),
    );
    show('backupResult', true);
  } catch (err) {
    $('backupNote').textContent = '';
    showError(err);
  } finally { btn.disabled = false; }
};

// ---------- Signature ----------

let signatureUrl = null;
const MAX_SIGNATURE_CHARS = 290_000; // the database rule allows 300,000

async function loadSignature() {
  const snap = await getDoc(doc(db, 'settings', 'signature')).catch(showError);
  signatureUrl = snap?.exists() ? snap.data().dataUrl : null;
  $('sigPreview').src = signatureUrl ?? '';
  show('sigPreview', !!signatureUrl);
  show('sigNone', !signatureUrl);
  // VAs can't read settings/signature, but they can read settings/payCycle, so a copy is kept there for the
  // payslip PDFs they download from My payslips. Best effort: if the rules refuse it, their copy prints unsigned.
  if (!signatureUrl) return;
  const cycle = await getDoc(doc(db, 'settings', 'payCycle')).catch(() => null);
  if (cycle?.data()?.signature !== signatureUrl) {
    await setDoc(doc(db, 'settings', 'payCycle'), { signature: signatureUrl }, { merge: true })
      .catch((err) => console.warn('Could not copy the signature for VAs.', err));
  }
}

// Shrinks an uploaded image to at most 600px wide so it fits in the database.
function imageToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(img.src);
      // The paper is removed: white and near-white turn see-through, light grey edges fade out smoothly, and the ink
      // is kept as it is. Then the picture is cropped to the ink, so the signature can sit over the line and the name.
      const full = el('canvas', { width: img.width, height: img.height });
      const fctx = full.getContext('2d');
      fctx.drawImage(img, 0, 0);
      const data = fctx.getImageData(0, 0, full.width, full.height);
      const px = data.data;
      let minX = full.width; let minY = full.height; let maxX = -1; let maxY = -1;
      for (let i = 0; i < px.length; i += 4) {
        const light = (px[i] + px[i + 1] + px[i + 2]) / 3;
        const ink = Math.max(0, Math.min(1, (235 - light) / 135)); // 235+ = paper, 100- = full ink
        px[i + 3] = Math.round(px[i + 3] * ink);
        if (px[i + 3] > 20) {
          const p = i / 4; const x = p % full.width; const y = (p - x) / full.width;
          minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        }
      }
      if (maxX < 0) { reject(new Error('No signature found in that image: it looks blank.')); return; }
      fctx.putImageData(data, 0, 0);
      const pad = 4;
      const sx = Math.max(0, minX - pad); const sy = Math.max(0, minY - pad);
      const sw = Math.min(full.width, maxX + pad + 1) - sx; const sh = Math.min(full.height, maxY + pad + 1) - sy;
      // Saved as PNG (keeps the see-through background), made smaller until it fits in the database.
      for (let width = Math.min(600, sw); width >= 100; width = Math.round(width * 0.8)) {
        const scale = width / sw;
        const canvas = el('canvas', { width: Math.round(sw * scale), height: Math.max(1, Math.round(sh * scale)) });
        canvas.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        const png = canvas.toDataURL('image/png');
        if (png.length <= MAX_SIGNATURE_CHARS) { resolve(png); return; }
      }
      resolve(''); // too detailed even when small
    };
    img.onerror = () => reject(new Error('That file could not be read as an image.'));
    img.src = URL.createObjectURL(file);
  });
}

$('sigFile').onchange = async () => {
  const file = $('sigFile').files[0];
  if (!file) return;
  try {
    const dataUrl = await imageToDataUrl(file);
    if (!dataUrl || dataUrl.length > MAX_SIGNATURE_CHARS) { alert('That image is too detailed. Crop it closer to the signature and try again.'); return; }
    await setDoc(doc(db, 'settings', 'signature'), { dataUrl });
    $('sigNote').textContent = 'Saved.';
    await loadSignature();
  } catch (err) { showError(err); }
};

// ---------- COE requests ----------

function renderCoeRequests(snap) {
  const requests = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
    // Waiting requests first, then newest first.
    .sort((a, b) => (b.status === 'pending') - (a.status === 'pending') || b.requestedAt.toMillis() - a.requestedAt.toMillis());
  const waiting = requests.filter((r) => r.status === 'pending').length;
  $('coeCount').textContent = String(waiting);
  show('coeCount', waiting > 0);
  show('coeEmpty', requests.length === 0);
  $('coeRows').replaceChildren(...requests.map((r) => {
    const who = el('div', {}, el('div', { textContent: r.name }), el('div', { className: 'muted', textContent: r.email }));
    const label = { pending: 'Waiting', approved: `Approved ${r.issuedOn ? fmtDay(r.issuedOn) : ''}`, denied: 'Denied' }[r.status];
    const status = el('span', { className: `pill ${r.status === 'approved' ? 'paid' : 'pending'}`, textContent: label });
    const actions = [];
    if (r.status === 'pending') {
      const approve = el('button', { className: 'primary', textContent: 'Approve' });
      approve.onclick = () => approveCoe(r, approve);
      const deny = el('button', { textContent: 'Deny' });
      deny.onclick = () => {
        if (!confirm(`Deny ${r.name}'s certificate request?`)) return;
        updateDoc(doc(db, 'coeRequests', r.id), { status: 'denied', decidedBy: me.email, decidedAt: serverTimestamp() }).catch(showError);
      };
      actions.push(approve, ' ', deny);
    } else if (r.status === 'approved') {
      const view = el('button', { textContent: 'View' });
      view.onclick = () => openDocument(coeHtml({
        name: r.fullName, position: r.position, startDate: r.startDate, purpose: r.purpose, issuedOn: r.issuedOn, signatureUrl: r.signature,
      }));
      actions.push(view);
    }
    return el('tr', {}, cell(who), cell(r.purpose), cell(fmt(r.requestedAt.toDate())), cell(status), cell(...actions));
  }));
}

// Approving freezes the certificate's details and the signature into the request, so it reads the same forever.
async function approveCoe(r, button) {
  if (!signatureUrl) { alert('Upload the signature under Company details first.'); return; }
  const va = vas.get(r.email) ?? {};
  try {
    const profile = await getDoc(doc(db, 'profiles', r.email));
    const fullName = (profile.exists() && profile.data().fullName) || va.name || r.name;
    const summary = `Approve and sign this certificate?\n\nName: ${fullName}\nPosition: ${va.position || '(not set)'}\n`
      + `Start date: ${va.startDate ? fmtDay(va.startDate) : '(not set)'}\nReason: ${r.purpose}\n\nFix any missing details under Employee demographics > Edit first.`;
    if (!confirm(summary)) return;
    button.disabled = true;
    await updateDoc(doc(db, 'coeRequests', r.id), {
      status: 'approved', decidedBy: me.email, decidedAt: serverTimestamp(),
      fullName, position: va.position || '', startDate: va.startDate || '', issuedOn: dayKey(new Date(), BUSINESS_TZ), signature: signatureUrl,
    });
  } catch (err) { showError(err); button.disabled = false; }
}

// Each VA's hours actually worked for a client in from..to, as invoice lines [{ email, hours, name, position, usdRate }].
// Hours are added up the same way as on payslips, weekday US holidays included, so the client is billed for them too.
async function workedInvoiceLines(client, from, to) {
  const tz = timeZoneOf(client); // the client's days: Central Time for Good Life and SOS Care Now
  const [all, holidays] = await Promise.all([fetchPayShifts(from, to), usWeekdayHolidays(from, to)]);
  const shifts = all.filter((s) => countsFor(s, client));
  // Every VA who worked for this client, plus its other active VAs (they may only have a paid US holiday in the range).
  // Deactivated VAs are left off, unless their last working day is in the range: then only days up to it count.
  // Admins (the founder) are never billed to a client, even if they have a client set or clocked in for one.
  const emails = new Set([...shifts.map((s) => s.email),
    ...allJobs().filter((j) => j.clientName === client).map((j) => j.email)]
    .filter((email) => workedIn(vas.get(email), from) && vas.get(email)?.role !== 'admin'));
  return [...emails].map((email) => {
    const job = jobForClient(vas.get(email), client); // this VA's details for this client
    const forThisClient = job?.clientName === client; // holidays are only added for a VA who still has this client
    const { hours } = payWithHolidays(shifts.filter((s) => s.email === email), 0, job, forThisClient ? holidays : [], { tz, from, to });
    return { email, hours, name: job?.name ?? email, position: job?.position ?? '', usdRate: job ? clientRateOf(job.key) : 0 };
  }).filter((l) => l.hours > 0).sort((a, b) => a.name.localeCompare(b.name));
}

// Invoice numbers (asked for 12/18/2026): INV-<year>-<number>, e.g. INV-2026-0001, for regular and advance invoices.
// The number NEVER restarts or changes: it keeps counting up across years, and only the year part follows the date the
// invoice is first made (INV-2026-0005 is followed by INV-2027-0006). The owner asked for this; don't reset it.
// A number belongs to one invoice (kind + client + period), so downloading the same invoice again shows the same number.
// Kept in settings/invoiceNumbers: counter = last number used, issued = { invoice key: full invoice number }.
const INVOICE_NUMBERS_DOC = () => doc(db, 'settings', 'invoiceNumbers');
const clientSlug = (client) => client.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
async function invoiceNumberFor(kind, client, from, to) {
  const key = `${kind}_${clientSlug(client)}_${from}_${to}`;
  return runTransaction(db, async (t) => {
    const snap = await t.get(INVOICE_NUMBERS_DOC());
    const data = snap.exists() ? snap.data() : {};
    if (data.issued?.[key]) return data.issued[key];
    const year = String(calendarToday(BUSINESS_TZ).getFullYear());
    const n = (Number(data.counter) || 0) + 1;
    const number = `INV-${year}-${String(n).padStart(4, '0')}`;
    t.set(INVOICE_NUMBERS_DOC(), { counter: n, issued: { [key]: number } }, { merge: true });
    return number;
  });
}
// The invoice still opens if the number can't be saved, with a warning, rather than not at all.
const numberOrWarn = (kind, client, from, to) => invoiceNumberFor(kind, client, from, to).catch((err) => {
  console.warn(err);
  setTimeout(() => alert(`This invoice has no invoice number: it could not be saved (${err.message}).`), 0);
  return '';
});

// The tab is opened right at the click (before anything is loaded) so pop-up blockers allow it.
$('invForm').onsubmit = async (e) => {
  e.preventDefault();
  const client = $('invClient').value;
  if (!client) { alert('Assign a client to a VA first (Employee demographics > Edit).'); return; }
  const from = $('invFrom').value; const to = $('invTo').value;
  const w = window.open('', '_blank');
  if (!w) { showError({ message: 'Your browser blocked the new tab. Allow pop-ups for this site and try again.' }); return; }
  w.document.write('<p style="font-family:sans-serif">Preparing the invoice…</p>');
  try {
    const [lines, invoiceNo] = await Promise.all([workedInvoiceLines(client, from, to), numberOrWarn('inv', client, from, to)]);
    openDocument(invoiceHtml({
      clientName: client, periodStart: from, periodEnd: to, invoiceDate: calendarToday(BUSINESS_TZ), dueDate: new Date(`${$('invDue').value}T00:00`), lines, signatureUrl, invoiceNo,
    }), w);
  } catch (err) { w.close(); showError(err); }
};

// Advance invoice: bills a period before it is worked, for each VA's scheduled hours instead of their logged hours.
// Scheduled = every Monday to Friday in the period (weekday US holidays included, as they are billed as a full shift
// anyway) times the VA's full shift for this client (usually 8 h), from their start date, leaving out approved leave and
// absence days and holidays marked "Don't pay this holiday". Only active VAs of the client are listed (no admins). First asked for
// SOS Care Now, but it works for any client.
const isWeekday = (day) => ![0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
const fromDayText = (day) => new Date(`${day}T00:00`);

// Carry-over (SOS Care Now only, asked for 12/18/2026): each advance invoice is saved in Firestore advanceInvoices.
// Once its period is over, the next advance invoice for that client adds an adjustment line per VA: hours actually
// worked minus hours billed in advance (absences and unpaid leave come out negative, approved overtime positive).
// A saved invoice is marked adjustedIn: <id of the invoice that adjusted it>, so it is never adjusted twice. A period that
// is not over yet when the next invoice is made is adjusted on the one after. Needs the advanceInvoices rule (admins only).
const CARRIES_OVER = /sos\s*care\s*now/i;
const advanceId = (client, from, to) => `${clientSlug(client)}_${from}_${to}`;

// Adjustment lines for the client's earlier advance invoices whose period is over and not yet adjusted (or adjusted
// by this same invoice, when it is made again). Returns { adjustments, adjusted: [record ids], notOver: [records] }.
let advanceSaved = new Map(); // advanceInvoices, kept live (id -> record)
let advanceError = null; // set when they can't be read, e.g. the Firestore rule isn't added yet
async function carryOverFor(client, id, from) {
  const today = dayKey(new Date(), timeZoneOf(client));
  const earlier = [...advanceSaved.values()]
    .filter((r) => r.client === client && r.id !== id && r.to < from && (!r.adjustedIn || r.adjustedIn === id))
    .sort((a, b) => a.from.localeCompare(b.from));
  const ready = earlier.filter((r) => r.to < today);
  const adjustments = [];
  for (const r of ready) {
    const worked = new Map((await workedInvoiceLines(client, r.from, r.to)).map((l) => [l.email, l]));
    // Lines added by hand (no VA email) are not compared with hours worked.
    const billed = new Map((r.lines ?? []).filter((l) => l.email).map((l) => [l.email, l]));
    for (const email of new Set([...billed.keys(), ...worked.keys()])) {
      const b = billed.get(email); const w = worked.get(email);
      const hours = round2((w?.hours ?? 0) - (b?.hours ?? 0));
      if (Math.abs(hours) < 0.01) continue;
      const info = b ?? w; // the rate billed in advance, so the difference is billed at the same rate
      adjustments.push({ email, hours, name: info.name, position: info.position || '', usdRate: info.usdRate, periodStart: r.from, periodEnd: r.to });
    }
  }
  adjustments.sort((a, b) => a.periodStart.localeCompare(b.periodStart) || a.name.localeCompare(b.name));
  return { adjustments, adjusted: ready.map((r) => r.id), notOver: earlier.filter((r) => r.to >= today) };
}

// Each active VA of the client with their scheduled hours in from..to (0 if on leave throughout), sorted by name.
async function scheduledLines(client, from, to) {
  const jobs = allJobs().filter((j) => j.clientName === client && j.active !== false && j.role !== 'admin'); // admins are never billed
  return (await Promise.all(jobs.map(async (job) => {
    const off = new Set([...(await leaveDaysFor(job.email, from, to)).map((l) => l.day), ...job.noHolidayPay]);
    let days = 0;
    for (let day = from; day <= to; day = nextDay(day)) {
      if (isWeekday(day) && !off.has(day) && !(job.startDate && day < job.startDate)) days += 1;
    }
    return { email: job.email, hours: days * job.dayHours, name: job.name, position: job.position || '', usdRate: clientRateOf(job.key) };
  }))).sort((a, b) => a.name.localeCompare(b.name));
}

// The tab is opened right at the click (before anything is loaded) so pop-up blockers allow it.
$('invAdvance').onclick = async () => {
  if (!$('invForm').reportValidity()) return;
  const client = $('invClient').value;
  const from = $('invFrom').value; const to = $('invTo').value;
  if (to < from) { alert('"To" must be on or after "From".'); return; }
  const carry = CARRIES_OVER.test(client);
  const id = advanceId(client, from, to);
  const s = carry ? advanceSaved.get(id) : null;
  if (s?.adjustedIn) {
    alert(`The advance invoice for ${rangeText(from, to)} was made on ${fmtDay(s.madeOn)}, and its differences are already on a later invoice, so it can't be made again. Opening the saved one as it was made.`);
  }
  const remake = s && !s.adjustedIn && confirm(`An advance invoice for ${client}, ${rangeText(from, to)}, was already made on ${fmtDay(s.madeOn)}.\n\n`
    + 'OK: make it again with today\'s figures and replace the saved one (the next invoice\'s adjustment will use the new figures).\n'
    + 'Cancel: open the saved one exactly as it was made.');
  const w = window.open('', '_blank');
  if (!w) { showError({ message: 'Your browser blocked the new tab. Allow pop-ups for this site and try again.' }); return; }
  if (s && !remake) {
    const invoiceNo = await numberOrWarn('adv', client, from, to);
    openDocument(invoiceHtml({
      clientName: client, periodStart: from, periodEnd: to, invoiceDate: fromDayText(s.madeOn), dueDate: fromDayText(s.dueDate),
      lines: s.lines ?? [], adjustments: s.adjustments ?? [], signatureUrl, advance: true, invoiceNo,
    }), w);
    return;
  }
  w.document.write('<p style="font-family:sans-serif">Preparing the invoice…</p>');
  const notes = [];
  try {
    const lines = (await scheduledLines(client, from, to)).filter((l) => l.hours > 0);
    let adjustments = [];
    if (carry) {
      const co = await carryOverFor(client, id, from);
      adjustments = co.adjustments;
      try {
        if (advanceError) throw advanceError;
        const b = writeBatch(db);
        b.set(doc(db, 'advanceInvoices', id), {
          client, from, to, madeOn: dayKey(new Date(), BUSINESS_TZ), dueDate: $('invDue').value, lines, adjustments,
          madeBy: me.email, madeAt: serverTimestamp(),
        });
        for (const rid of co.adjusted) b.update(doc(db, 'advanceInvoices', rid), { adjustedIn: id });
        await b.commit();
      } catch (err) {
        notes.push(`This invoice could not be saved (${err.message}), so the next invoice can't adjust it. `
          + 'Check that the advanceInvoices rule is in Firestore (see the note under Client invoices), then make it again.');
      }
      if (co.notOver.length) {
        notes.push(`Not adjusted yet: ${co.notOver.map((r) => rangeText(r.from, r.to)).join(', ')} is not over, so its differences go on the next advance invoice made after it ends.`);
      }
    }
    openDocument(invoiceHtml({
      clientName: client, periodStart: from, periodEnd: to, invoiceDate: calendarToday(BUSINESS_TZ), dueDate: new Date(`${$('invDue').value}T00:00`),
      lines, adjustments, signatureUrl, advance: true, invoiceNo: await numberOrWarn('adv', client, from, to),
    }), w);
    if (notes.length) alert(notes.join('\n\n'));
  } catch (err) { w.close(); showError(err); }
};

// ---------- Manual advance invoice ----------
// An extra way to make an advance invoice (asked for 12/30/2026); "Download advance invoice" above works as before.
// Starts from the scheduled hours (or, for SOS Care Now, the invoice already saved for those dates) and every line can be
// changed. Lines are saved with manual: true. It is the same advance invoice for that client and dates, so it shares its
// invoice number, and for SOS Care Now its saved record and carry-over.
let manual = null; // { client, from, to, id, carry, rows: [{ email, name, position, hours, usdRate, flat }], co }

const manualTotal = () => round3([...manual.rows, ...manual.co.adjustments]
  .reduce((sum, l) => sum + (l.flat ? round3(l.usdRate) : round3(l.hours * l.usdRate)), 0));

function renderManual() {
  const totals = () => { $('manTotal').textContent = `Total: ${formatUsd(manualTotal())}`; };
  const lineTotal = (l) => formatUsd(round3(l.flat ? l.usdRate : l.hours * l.usdRate));
  $('manRows').replaceChildren(...manual.rows.map((l) => {
    const total = numCell(lineTotal(l));
    const text = (key, label, props = {}) => {
      const input = el('input', { value: l[key], className: 'wide', ariaLabel: label, maxLength: 120, ...props });
      input.oninput = () => { l[key] = input.value; };
      return input;
    };
    const number = (key, label, min) => {
      const input = el('input', { type: 'number', step: 'any', min, required: true, value: l[key], ariaLabel: `${label}, ${l.name || 'new line'}` });
      input.oninput = () => { l[key] = Number(input.value) || 0; total.textContent = lineTotal(l); totals(); };
      return input;
    };
    const remove = el('button', { type: 'button', className: 'danger', textContent: 'Remove', ariaLabel: `Remove ${l.name || 'line'}` });
    remove.onclick = () => { manual.rows = manual.rows.filter((x) => x !== l); renderManual(); };
    return el('tr', {},
      l.email ? cell(l.name) : cell(text('name', 'Name or description', { required: true, placeholder: l.flat ? 'e.g. Setup fee' : 'Name or description' })),
      l.email ? cell(l.position) : cell(text('position', 'Position or note', { placeholder: 'Optional' })),
      l.flat ? cell('One-time') : cell(number('hours', 'Hours', '0')),
      cell(number('usdRate', l.flat ? 'Amount in USD' : 'USD per hour', l.flat ? '' : '0')), total, cell(remove));
  }), ...manual.co.adjustments.map((l) => el('tr', {}, cell(l.name),
    cell(`Adjustment: ${rangeText(l.periodStart, l.periodEnd)}`), cell(l.hours.toFixed(2)), cell(formatUsd(l.usdRate)), numCell(lineTotal(l)), cell('Automatic'))));
  totals();
}

$('invManual').onclick = async () => {
  if (!$('invForm').reportValidity()) return;
  const client = $('invClient').value;
  const from = $('invFrom').value; const to = $('invTo').value;
  if (!client) { alert('Assign a client to a VA first (Employee demographics > Edit).'); return; }
  if (to < from) { alert('"To" must be on or after "From".'); return; }
  const carry = CARRIES_OVER.test(client);
  const id = advanceId(client, from, to);
  const saved = carry ? advanceSaved.get(id) : null;
  if (saved?.adjustedIn) {
    alert(`The advance invoice for ${rangeText(from, to)} can't be changed: its differences are already on a later invoice. Use "Download advance invoice" to open the saved one.`);
    return;
  }
  if (manual && !confirm('Start the manual invoice again? What you typed in it will be cleared.')) return;
  $('invManual').disabled = true;
  try {
    const scheduled = await scheduledLines(client, from, to);
    const start = saved?.lines ?? scheduled;
    // Active VAs missing from a saved invoice are listed with 0 hours, so they can be added back.
    const rows = [...start, ...(saved ? scheduled.filter((s) => !start.some((l) => l.email === s.email)).map((s) => ({ ...s, hours: 0 })) : [])]
      .map((l) => ({ email: l.email ?? '', name: l.name, position: l.position ?? '', hours: l.hours, usdRate: l.usdRate, flat: !!l.flat }));
    const co = carry ? await carryOverFor(client, id, from) : { adjustments: [], adjusted: [], notOver: [] };
    manual = { client, from, to, id, carry, rows, co };
    $('manTitle').textContent = `${client}, ${rangeText(from, to)}`;
    $('manDue').value = saved?.dueDate ?? $('invDue').value;
    $('manNote').textContent = saved ? 'Started from the advance invoice already saved for these dates.' : '';
    show('manCarryNote', carry);
    renderManual();
    show('manCard');
    $('manCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) { showError(err); } finally { $('invManual').disabled = false; }
};

const addManualLine = (flat) => {
  manual.rows.push({ email: '', name: '', position: '', hours: flat ? 1 : 0, usdRate: 0, flat });
  renderManual();
  $('manRows').children[manual.rows.length - 1].querySelector('input').focus();
};
$('manAddHours').onclick = () => addManualLine(false);
$('manAddFee').onclick = () => addManualLine(true);
$('manClose').onclick = () => {
  if (!confirm('Close the manual invoice? What you typed in it will be cleared.')) return;
  manual = null;
  show('manCard', false);
};

$('manForm').onsubmit = async (e) => {
  e.preventDefault();
  const { client, from, to, id, carry, co } = manual;
  // Lines with no hours are left off. Only added lines have no email.
  const lines = manual.rows.filter((l) => l.flat || l.hours > 0).map((l) => ({
    ...(l.email ? { email: l.email } : {}), name: l.name.trim(), position: l.position.trim(), hours: l.hours, usdRate: l.usdRate,
    manual: true, ...(l.flat ? { flat: true } : {}),
  }));
  if (!lines.length) { alert('Add at least one line with hours or an amount.'); return; }
  if (lines.some((l) => !l.name)) { alert('Type a name or description on every line you added.'); return; }
  const noRate = lines.filter((l) => !l.usdRate).map((l) => l.name);
  if (noRate.length && !confirm(`No rate or amount for ${noRate.join(', ')}, so they are billed at $0. Continue?`)) return;
  const saved = carry ? advanceSaved.get(id) : null;
  if (saved?.adjustedIn || co.adjusted.some((rid) => ![undefined, null, '', id].includes(advanceSaved.get(rid)?.adjustedIn))) {
    alert('Another advance invoice was made in the meantime that this one depends on. Click "Make advance invoice manually" again to start from the latest figures.');
    return;
  }
  if (saved && !confirm(`An advance invoice for ${client}, ${rangeText(from, to)}, is already saved. Replace it with this one?`)) return;
  const dueDate = $('manDue').value;
  const w = window.open('', '_blank');
  if (!w) { showError({ message: 'Your browser blocked the new tab. Allow pop-ups for this site and try again.' }); return; }
  w.document.write('<p style="font-family:sans-serif">Preparing the invoice…</p>');
  const button = $('manDownload');
  button.disabled = true;
  try {
    let note = '';
    if (carry) {
      try {
        if (advanceError) throw advanceError;
        const b = writeBatch(db);
        b.set(doc(db, 'advanceInvoices', id), {
          client, from, to, madeOn: dayKey(new Date(), BUSINESS_TZ), dueDate, lines, adjustments: co.adjustments,
          madeBy: me.email, madeAt: serverTimestamp(),
        });
        for (const rid of co.adjusted) b.update(doc(db, 'advanceInvoices', rid), { adjustedIn: id });
        await b.commit();
      } catch (err) {
        note = `This invoice could not be saved (${err.message}), so the next invoice can't adjust it. Check that the advanceInvoices rule is in Firestore, then download it again.`;
      }
    }
    openDocument(invoiceHtml({
      clientName: client, periodStart: from, periodEnd: to, invoiceDate: calendarToday(BUSINESS_TZ), dueDate: fromDayText(dueDate),
      lines, adjustments: co.adjustments, signatureUrl, advance: true, invoiceNo: await numberOrWarn('adv', client, from, to),
    }), w);
    if (note) alert(note);
  } catch (err) { w.close(); showError(err); } finally { button.disabled = false; }
};

// ---------- VA rates per client ----------

const openClients = new Set(); // clients whose box is open, kept open across redraws
const savedRates = new Set(); // VAs whose rate was saved here, so "Saved" survives the redraw that follows

// One collapsible box per client listing its VAs, each with a USD rate box and Save.
function renderInvoiceRates() {
  const byClient = new Map(); // deactivated VAs are not listed
  for (const job of allJobs().filter((j) => j.clientName && j.role !== 'admin' && j.active !== false).sort((a, b) => a.name.localeCompare(b.name))) {
    byClient.set(job.clientName, [...(byClient.get(job.clientName) ?? []), job]);
  }
  show('invRatesEmpty', byClient.size === 0);
  $('invRates').replaceChildren(...[...byClient].sort((a, b) => a[0].localeCompare(b[0])).map(([client, list]) => {
    const box = el('details', { className: 'client-rates', open: openClients.has(client) });
    box.ontoggle = () => { if (box.open) openClients.add(client); else openClients.delete(client); };
    const missing = list.filter((j) => !clientRateOf(j.key)).length;
    box.append(
      el('summary', {}, el('strong', { textContent: client }),
        el('span', { className: 'muted', textContent: ` · ${list.length} VA${list.length === 1 ? '' : 's'}${missing ? ` · ${missing} without a rate` : ''}` })),
      el('div', { className: 'scroll' }, el('table', {},
        el('thead', {}, el('tr', {}, el('th', { textContent: 'VA' }), el('th', { textContent: 'Position' }), el('th', { className: 'num', textContent: 'USD/hr' }), el('th'))),
        el('tbody', {}, ...list.map(rateRow)))),
    );
    return box;
  }));
}

// job: one VA's work for this client (see clients.js).
function rateRow(va) {
  const rate = clientRateOf(va.key);
  const edit = el('button', { type: 'button', textContent: 'Edit' });
  edit.onclick = () => openRateEditor(va);
  const note = el('span', { className: 'muted', role: 'status', textContent: savedRates.has(va.key) ? ' Saved.' : '' });
  return el('tr', {}, cell(va.name), cell(va.position || ''), numCell(rate ? formatUsd(rate) : 'Not set'), cell(edit, note));
}

let editingRateVa = null;

function openRateEditor(va) {
  editingRateVa = va;
  savedRates.clear();
  $('rateDialogName').textContent = va.name;
  $('rateDialogEmail').textContent = va.email;
  $('rateClient').value = va.clientName ?? '';
  $('ratePosition').value = va.position ?? '';
  $('rateUsd').value = clientRateOf(va.key) || '';
  $('rateDialog').showModal();
}

$('rateCancel').onclick = () => $('rateDialog').close();

$('rateForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = $('rateUsd');
  if (input.validity.badInput || !input.checkValidity()) { alert('Type the rate as a plain number, like 8 or 8.50, without commas or a $ sign.'); return; }
  const va = jobByKey(editingRateVa.key); // latest details, in case they changed while open
  if (!va) { $('rateDialog').close(); return; }
  const clientName = $('rateClient').value.trim();
  const position = $('ratePosition').value.trim();
  const rate = round3(Number(input.value) || 0);
  if (!va.first && !clientName) { alert(`To take ${va.name} off ${va.clientName}, click Remove on that row in Employee demographics.`); return; }
  const clash = jobsOf(vas.get(va.email)).find((j) => j.key !== va.key && clientName && j.clientName.toLowerCase() === clientName.toLowerCase());
  if (clash) { alert(`${va.name} already has ${clash.clientName} as another client. Pick a different client.`); return; }
  if (!clientName && !confirm(`Remove ${va.name} from their client? They will no longer appear on that client's invoices.`)) return;
  const save = e.target.querySelector('button.primary');
  save.disabled = true;
  try {
    if (rate !== clientRateOf(va.key)) {
      try {
        // Saved only for Client invoices; the VA's rate in Employee demographics is not changed.
        await setDoc(CLIENT_RATES_DOC(), { rates: { [va.key]: rate } }, { merge: true });
      } catch (err) {
        if (err.code === 'permission-denied') {
          alert('Not saved: the database rules do not let admins save settings/clientRates yet. Send your developer the "match /settings" part of the Firestore rules.');
          return;
        }
        throw err;
      }
    }
    if (clientName !== va.clientName || position !== va.position) {
      await setDoc(doc(db, 'allowed', va.email), pick(withJobChanges(vas.get(va.email), va.key, { clientName, position })));
    }
    savedRates.add(va.key);
    if (clientName) openClients.add(clientName);
    $('rateDialog').close();
    renderInvoiceRates();
  } catch (err) { showError(err); } finally { save.disabled = false; }
};
