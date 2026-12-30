// Printable documents (payslip, invoice, certificate, timesheet), opened in a new tab where
// the browser's "Save as PDF" turns them into files. Every value goes through esc().
import { timeZoneOf } from './clients.js?v=17';
import { dayKey, esc, formatHM, formatPhp, formatUsd, hmFromHours, round2, round3 } from './report.js?v=15';

export const COMPANY = {
  legalName: 'Clovers Virtual Assistance Services',
  shortName: 'CLOVERS VA',
  phone: '09201568952',
  email: 'support@cloverva.org',
  signatory: 'Diana Antonio Jaime',
  signatoryTitle: 'Founder',
  place: 'Binangonan, Rizal, Philippines',
};

const asset = (name) => new URL(`../images/${name}`, location.href).href;
const longDate = (d) => d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
const fromDay = (day) => new Date(`${day}T00:00`);
// File names (the PDF's title is what "Save as PDF" suggests), e.g.
// "Diana Antonio Jaime - Trust Home Care Inc Copy - Dec 3 to Dec 16, 2026".
const shortDay = (day) => fromDay(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
export const rangeText = (start, end) => (start.slice(0, 4) === end.slice(0, 4)
  ? `${shortDay(start)} to ${shortDay(end)}, ${end.slice(0, 4)}`
  : `${shortDay(start)}, ${start.slice(0, 4)} to ${shortDay(end)}, ${end.slice(0, 4)}`);
const plain = (s) => String(s || '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
const personOf = (slip) => plain(slip.fullName || slip.name);
export const copyFileName = (slip) => `${personOf(slip)} - ${plain(slip.clientName || 'No client')} Copy - ${rangeText(slip.periodStart, slip.periodEnd)}`;
export const payslipFileName = (slip) => `${personOf(slip)} - ${plain(slip.clientName || 'No client')} Payslip - ${rangeText(slip.periodStart, slip.periodEnd)}`;
export const invoiceFileName = (client, start, end) => `${plain(client)} Invoice - ${rangeText(start, end)}`;
const periodText = (start, end) => `${longDate(fromDay(start))} to ${longDate(fromDay(end))}`;
const masked = (acct) => (acct ? `•••• ${String(acct).slice(-4)}` : '');

// The signature image (a data: URL) sits on the signing line; its white background blends into the page.
const signature = (dataUrl) => (dataUrl ? `<img class="sig" src="${esc(dataUrl)}" alt="Signature">` : '');

// The signing block used on certificates, payslips, statements of hours and invoices.
const signBlock = (signatureUrl, style = '') => `<div class="sign"${style ? ` style="${style}"` : ''}>${signature(signatureUrl)}<div class="line"></div>
  <div>${esc(COMPANY.signatory.toUpperCase())}</div><div>${esc(COMPANY.signatoryTitle)}</div><div>${esc(COMPANY.legalName)}</div></div>`;

function ordinal(n) {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] ?? 'th';
  return `${n}${tail}`;
}

function page(title, body, extraCss = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;600;700&family=Inter:wght@400;600&display=swap" rel="stylesheet">
<style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font: 14px/1.5 Inter, system-ui, sans-serif; color: #152318; background: #fff; }
  .sheet { position: relative; max-width: 800px; margin: 0 auto; padding: 24px; }
  .watermark { position: absolute; inset: 160px 0 auto; margin: auto; width: 60%; opacity: .07; pointer-events: none; z-index: 0; }
  .sheet > *:not(.watermark) { position: relative; z-index: 1; }
  .logo { width: 260px; }
  h1 { font-family: Poppins, sans-serif; letter-spacing: .3em; color: #81be39; text-align: center; margin: 24px 0; }
  .label { font-family: Poppins, sans-serif; font-weight: 600; letter-spacing: .08em; text-transform: uppercase; font-size: 12px; color: #33453a; }
  table.grid { width: 100%; border-collapse: collapse; margin: 20px 0; }
  .grid th { background: #344f1f; color: #fff; font-family: Poppins, sans-serif; padding: 10px 8px; text-align: center; }
  .grid td { border: 1px solid #d9e0d4; padding: 8px; text-align: center; }
  .grid tfoot td { background: #344f1f; color: #fff; font-weight: 700; }
  .num { text-align: center; white-space: nowrap; }
  .meta td { padding: 2px 16px 2px 0; vertical-align: top; }
  .footer { text-align: center; margin-top: 40px; font-family: Poppins, sans-serif; font-weight: 600; letter-spacing: .06em; }
  .footer .thanks { color: #81be39; }
  .footer .contact { color: #0a5a2e; }
  .sign { margin-top: 48px; width: 240px; text-align: center; position: relative; } /* name, title and company centered under the line */
  .sign .line { width: 240px; border-bottom: 1px solid #152318; height: 50px; }
  .sign .line + div { margin-top: 10px; }
  /* The signature (a see-through PNG) is laid over the line and the top of the name, like a pen signature on paper. */
  .sign .sig { position: absolute; top: 0; left: 50%; transform: translateX(-50%); height: 80px; max-width: 230px;
    object-fit: contain; mix-blend-mode: multiply; z-index: 2; }
  .tag { display: inline-block; padding: 1px 8px; border-radius: 999px; background: #fde9c8; color: #7a4a00; font-size: 12px; font-weight: 600; }
  tr.leave td { background: #fff8ec; }
  tr.absent td { background: #fdeeee; }
  tr.absent .tag { background: #f8d4d4; color: #8a1c1c; }
  tr.before td { background: #f3f4f2; color: #5b6660; }
  tr.before .tag { background: #e2e5e0; color: #3d4741; }
  tr.short td { background: #fdf3ee; }
  tr.short .tag { background: #fbdcc8; color: #8a3a0c; }
  .toolbar { text-align: center; padding: 12px; background: #eef6e2; }
  .toolbar button { font: 600 14px Poppins, sans-serif; padding: 8px 18px; border-radius: 8px; border: 0; background: #0a5a2e; color: #fff; cursor: pointer; }
  @media print { .toolbar { display: none; } }
  ${extraCss}
</style></head><body>
<div class="toolbar"><button onclick="print()">Print / Save as PDF</button></div>
<div class="sheet"><img class="watermark" src="${asset('clover-icon.png')}" alt="">${body}</div>
<script>addEventListener('load', () => setTimeout(print, 300));</script>
</body></html>`;
}

const footerFor = (email) => `<div class="footer"><div class="thanks">THANK YOU FOR YOUR BUSINESS</div>
<div class="contact">${esc(COMPANY.shortName)}, ${esc(COMPANY.phone)} - ${esc(email)}</div></div>`;
const footer = footerFor(COMPANY.email);

// The day-by-day table on payslips. info = { leaves, holidays, startDate } (see payslipDayInfo in requests.js):
// - approved leave/absence days get their request's tag;
// - paid US holidays (saved on the payslip's days with holiday: name) are tagged "Paid US holiday";
// - any other weekday with no clock-in is tagged "No clock-in", or "Holiday" if it is on the holiday list.
// - a Saturday or Sunday with no clock-in is listed as "Weekend" with no hours, unless an admin removed it in
//   VA invoices > Details (saved on the payslip's days as { day, hours: 0, off: true }). It is never counted as an absence.
// Weekdays before the VA's start date are tagged "Before start date"; days after yesterday (Eastern Time) are not marked. Payslips with typed-in hours
// (no daily breakdown) only show leave days, since there is nothing to compare against.
// payslipDays returns the tagged day list (also used by the Details list in VA invoices); dailyTable prints it.
const FULL_DAY_HOURS = 8;

export function payslipDays(slip, { leaves = [], holidays = [], startDate = '', endDate = '', lateHours = FULL_DAY_HOURS } = {}) {
  const removed = new Set((slip.days ?? []).filter((x) => x.off).map((x) => x.day));
  const rows = new Map((slip.days ?? []).filter((x) => !x.off).map((x) => [x.day, x.holiday
    ? { hours: x.hours, tag: `Paid US holiday: ${x.holiday}`, kind: 'leave', paidHoliday: true }
    : x.note ? { hours: x.hours, tag: x.note, kind: 'leave' } : { hours: x.hours, tag: '' }]));
  for (const l of leaves) rows.set(l.day, { hours: rows.get(l.day)?.hours ?? 0, tag: l.label, kind: 'leave' });
  let absent = 0;
  let holidayCount = 0;
  if (slip.days?.length || !slip.hours) {
    const today = dayKey(new Date(), 'America/New_York');
    const holidayOn = new Map(holidays.map((h) => [h.day, h.name]));
    for (let day = slip.periodStart; day <= slip.periodEnd && day < today; day = nextDay(day)) {
      const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
      if (rows.has(day)) continue;
      if (weekday === 0 || weekday === 6) {
        const employed = !(startDate && day < startDate) && !(endDate && day > endDate);
        if (employed && !removed.has(day)) rows.set(day, { hours: 0, tag: 'Weekend', kind: 'before', blankWeekend: true });
        continue;
      }
      if (startDate && day < startDate) { rows.set(day, { hours: 0, tag: 'Before start date', kind: 'before' }); continue; }
      if (endDate && day > endDate) { rows.set(day, { hours: 0, tag: 'After last day', kind: 'before' }); continue; }
      if (holidayOn.has(day)) { rows.set(day, { hours: 0, tag: `Holiday: ${holidayOn.get(day)}`, kind: 'leave' }); holidayCount += 1; }
      else { rows.set(day, { hours: 0, tag: 'No clock-in', kind: 'absent' }); absent += 1; }
    }
  }
  // Weekdays with some clocked time but less than a full day (and no leave tag) are marked as a late log-in deduction.
  // A full day is 8 hours unless the VA's job says otherwise (e.g. 4 for a part-time shift). All logged hours are still paid.
  let short = 0;
  for (const [day, r] of rows) {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (r.tag || !r.hours || r.hours >= lateHours || weekday === 0 || weekday === 6) continue;
    rows.set(day, { ...r, tag: 'Deduction due to late log in', kind: 'short' });
    short += 1;
  }
  const list = [...rows].sort(([x], [y]) => x.localeCompare(y)).map(([day, r]) => ({ day, ...r }));
  const paidHolidays = list.filter((r) => r.paidHoliday).length;
  return { list, absent, short, holidayCount, paidHolidays, leaveCount: leaves.length };
}

function dailyTable(slip, info = {}) {
  const { list, absent, short, holidayCount, paidHolidays, leaveCount } = payslipDays(slip, info);
  const startDate = info.startDate ?? '';
  const lateHours = info.lateHours ?? FULL_DAY_HOURS; // 0 = this VA is never tagged
  if (!list.length) return '';
  const notes = [
    leaveCount ? `Approved leave and absence days: <b>${leaveCount}</b>` : '',
    absent ? `Days with no clock-in: <b>${absent}</b>` : '',
    holidayCount ? `Holidays with no clock-in: <b>${holidayCount}</b>` : '',
  ].filter(Boolean);
  return `<p class="label">Daily hours (${timeZoneOf(slip.clientName) === 'America/Chicago' ? 'Central Time' : 'Eastern Time'})</p>
<table class="grid">
  <thead><tr><th>Date</th><th class="num">Hours (H:MM)</th><th>Note</th></tr></thead>
  <tbody>${list.map((r) => `<tr${r.tag ? ` class="${r.kind}"` : ''}><td>${esc(longDate(fromDay(r.day)))}</td>
    <td class="num">${r.hours ? esc(hmFromHours(r.hours)) : '-'}</td><td>${r.tag ? `<span class="tag">${esc(r.tag)}</span>` : ''}</td></tr>`).join('')}</tbody>
</table>
${info.endDate && info.endDate <= slip.periodEnd ? `<p>Last working day: <b>${esc(longDate(fromDay(info.endDate)))}</b>. Weekdays after it are marked "After last day" and not paid.</p>` : ''}
${startsLate(slip, startDate) ? `<p>Start date: <b>${esc(longDate(fromDay(startDate)))}</b>. Weekdays before it are marked "Before start date", not "No clock-in".</p>` : ''}
${notes.length ? `<p>${notes.join(' &middot; ')}. These days have no clocked hours, so they are not counted in the hours or amount above.</p>` : ''}
${paidHolidays ? `<p>US holidays on weekdays, paid as a full shift: <b>${paidHolidays}</b>. Their hours are included above.</p>` : ''}
${short ? `<p>Days with less than ${lateHours} hours logged: <b>${short}</b>. These are marked "Deduction due to late log in"; only the hours actually logged are paid.</p>` : ''}`;
}

// True when the VA started (was hired) after the first day of this pay period.
const startsLate = (slip, startDate) => Boolean(startDate) && startDate > slip.periodStart;

// The start date line for the top of a payslip, only when the VA started during (or after) this pay period.
const startRow = (slip, startDate) => (startsLate(slip, startDate)
  ? `<td class="label">Start date</td><td>${esc(longDate(fromDay(startDate)))}</td>` : '<td></td><td></td>');

// The next calendar day, as YYYY-MM-DD.
function nextDay(day) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// slip: payslip doc data; bank: the VA's {bankName, accountName, accountNumber} or null; info: see dailyTable().
// slip.fullName (optional) is used in the file name only.
export function payslipHtml(slip, bank, signatureUrl = null, info = {}) {
  const paid = slip.status === 'paid' && slip.paidAt;
  return page(payslipFileName(slip), `
<img class="logo" src="${asset('logo-transparent.png')}" alt="Clovers Virtual Assistance">
<h1>PAYSLIP</h1>
<table class="meta">
  <tr><td class="label">Employee</td><td>${esc(slip.name)}</td><td class="label">Pay period</td><td>${esc(periodText(slip.periodStart, slip.periodEnd))}</td></tr>
  <tr><td class="label">Position</td><td>${esc(slip.position || '-')}</td><td class="label">Status</td><td>${paid ? `Paid on ${esc(longDate(slip.paidAt))}` : 'Pending payout'}</td></tr>
  <tr><td class="label">Client</td><td>${esc(slip.clientName || '-')}</td>${startRow(slip, info.startDate)}</tr>
</table>
<table class="grid">
  <thead><tr><th>Description</th><th class="num">Hours</th><th class="num">Rate (PHP/hr)</th><th class="num">Amount (PHP)</th></tr></thead>
  <tbody><tr><td>Virtual assistance services${slip.clientName ? ` for ${esc(slip.clientName)}` : ''}</td>
    <td class="num">${slip.hours.toFixed(2)}</td><td class="num">${esc(formatPhp(slip.phpRate))}</td><td class="num">${esc(formatPhp(slip.amount))}</td></tr></tbody>
  <tfoot><tr><td>TOTAL</td><td class="num">${slip.hours.toFixed(2)}</td><td></td><td class="num">${esc(formatPhp(slip.amount))}</td></tr></tfoot>
</table>
${dailyTable(slip, info)}
<p class="label">Paid to</p>
${bank ? `<table class="meta">
  <tr><td>Bank</td><td>: ${esc(bank.bankName)}</td></tr>
  <tr><td>Account name</td><td>: ${esc(bank.accountName)}</td></tr>
  <tr><td>Account number</td><td>: ${esc(masked(bank.accountNumber))}</td></tr>
</table>` : '<p>No bank details on file yet.</p>'}
${signBlock(signatureUrl)}
${footer}`);
}

// The client's copy of one payslip: the VA's hours day by day at their USD billing rate. Never shows PHP pay or bank details.
// slip: payslip doc data; usdRate: the VA's current USD rate; signatureUrl: the founder's signature or null.
// Paid US holidays are billed to the client too, so they are in the hours and the day list like on the VA's payslip.
export function clientPayrollHtml(slip, usdRate, signatureUrl = null, info = {}) {
  const amount = round3(slip.hours * usdRate);
  return page(copyFileName(slip), `
<img class="logo" src="${asset('logo-transparent.png')}" alt="Clovers Virtual Assistance">
<h1>STATEMENT OF HOURS</h1>
<table class="meta">
  <tr><td class="label">VA</td><td>${esc(slip.name)}</td><td class="label">Pay period</td><td>${esc(periodText(slip.periodStart, slip.periodEnd))}</td></tr>
  <tr><td class="label">Position</td><td>${esc(slip.position || '-')}</td><td class="label">Client</td><td>${esc(slip.clientName || '-')}</td></tr>
${startsLate(slip, info.startDate) ? `<tr><td></td><td></td>${startRow(slip, info.startDate)}</tr>` : ''}
</table>
<table class="grid">
  <thead><tr><th>Description</th><th class="num">Hours</th><th class="num">Rate (USD/hr)</th><th class="num">Amount (USD)</th></tr></thead>
  <tbody><tr><td>Virtual assistance services${slip.clientName ? ` for ${esc(slip.clientName)}` : ''}</td>
    <td class="num">${slip.hours.toFixed(2)}</td><td class="num">${esc(formatUsd(usdRate))}</td><td class="num">${esc(formatUsd(amount))}</td></tr></tbody>
  <tfoot><tr><td>TOTAL</td><td class="num">${slip.hours.toFixed(2)}</td><td></td><td class="num">${esc(formatUsd(amount))}</td></tr></tfoot>
</table>
${dailyTable(slip, info)}
${signBlock(signatureUrl)}
${footer}`);
}

// lines: [{name, position, usdRate, hours}], one per VA with their total for the cut-off. No bank details are printed.
// advance: true for an invoice sent before the period, billing each VA's scheduled hours (see the advance invoice in admin.js).
// adjustments: [{name, position, usdRate, hours, periodStart, periodEnd}] on an advance invoice: hours actually worked
// minus hours billed in advance for an earlier period (negative for absences), listed under the regular lines.
// Lines made by hand (manual advance invoice) have manual: true, so the notes don't say the hours are the schedule.
// flat: true is a one-time amount: usdRate is the whole amount, and no rate or hours are shown.
export function invoiceHtml({ clientName, periodStart, periodEnd, invoiceDate, dueDate, lines, signatureUrl, advance = false, adjustments = [], invoiceNo = '' }) {
  const cutOff = periodText(periodStart, periodEnd);
  const totalOf = (l) => (l.flat ? round3(l.usdRate) : round3(l.hours * l.usdRate));
  const manual = lines.some((l) => l.manual);
  const row = (l, period) => `<tr><td>${esc(l.name)}</td><td>${esc(l.position || '')}</td><td class="num">${l.flat ? '-' : esc(formatUsd(l.usdRate))}</td>
      <td>${esc(period)}</td><td class="num">${l.flat ? '-' : l.hours.toFixed(2)}</td><td class="num">${esc(formatUsd(totalOf(l)))}</td></tr>`;
  const rows = lines.map((l) => row(l, cutOff)).join('');
  const adjRows = adjustments.map((l) => row(l, `Adjustment: ${rangeText(l.periodStart, l.periodEnd)}`)).join('');
  const all = [...lines, ...adjustments];
  const hours = round2(all.reduce((s, l) => s + (l.flat ? 0 : l.hours), 0));
  const amount = round3(all.reduce((s, l) => s + totalOf(l), 0));
  const kind = `${advance ? ' Advance' : ''} Invoice${invoiceNo ? ` ${invoiceNo}` : ''} - `;
  const title = invoiceFileName(clientName, periodStart, periodEnd).replace(' Invoice - ', kind);
  return page(title, `
<img class="logo" src="${asset('logo-transparent.png')}" alt="Clovers Virtual Assistance">
${advance ? '<h1>ADVANCE INVOICE</h1>' : ''}
<table class="meta" style="margin-top:24px;width:100%">
${invoiceNo ? `<tr><td class="label">Invoice no. :</td><td>${esc(invoiceNo)}</td><td></td></tr>` : ''}
  <tr><td class="label">Invoice date :</td><td>${esc(longDate(invoiceDate))}</td><td class="label">Bill to</td></tr>
  <tr><td class="label">Due date :</td><td>${esc(longDate(dueDate))}</td><td>${esc(clientName)}</td></tr>
  <tr><td class="label">${advance ? 'Service period :' : 'Cut-off :'}</td><td>${esc(cutOff)}</td><td></td></tr>
</table>
<table class="grid">
  <thead><tr><th>Name</th><th>Position</th><th class="num">Rate ($)</th><th>${advance ? 'Service period' : 'Cut-off period'}</th><th class="num">${advance ? (adjRows || manual ? 'Hours' : 'Scheduled hrs.') : 'Total hrs.'}</th><th class="num">Total ($)</th></tr></thead>
  <tbody>${rows + adjRows || '<tr><td colspan="6">No hours in this period.</td></tr>'}</tbody>
  <tfoot><tr><td colspan="4">TOTAL</td><td class="num">${hours.toFixed(2)}</td><td class="num">${esc(formatUsd(amount))}</td></tr></tfoot>
</table>
${advance ? `<p>This invoice is billed in advance for the service period above.${manual ? '' : ` Hours are each VA's scheduled shifts
(Monday to Friday, a full shift a day, approved leave left out).`} Any difference from the hours actually worked (unpaid
leave, absences or approved overtime) will be adjusted on the next invoice.</p>` : ''}
${adjRows ? `<p>Adjustment lines are the difference between the hours billed in advance for an earlier service period
and the hours actually worked in it: a negative number is a credit (absences, unpaid leave), a positive one is extra
time (approved overtime).</p>` : ''}
${signBlock(signatureUrl)}
<p class="label" style="margin-top:24px">Terms and conditions</p>
<p>Please make the payment by the due date. We accept cloud-based financial operations platforms such as Wise Transfer and Bill.com.</p>
${footer}`);
}

// issuedOn: the YYYY-MM-DD day an admin approved it; signatureUrl: the signature frozen into that approval.
export function coeHtml({ name, position, startDate, purpose, issuedOn, signatureUrl }) {
  const today = issuedOn ? fromDay(issuedOn) : new Date();
  const since = startDate ? longDate(fromDay(startDate)) : '____________';
  const month = today.toLocaleDateString('en-US', { month: 'long' });
  return page(`Certificate of Employment ${name}`, `
<h1 style="font-size:40px;margin-top:150px;text-decoration:underline;text-underline-offset:10px">CERTIFICATION</h1>
<p style="margin-top:48px;font-size:17px">TO WHOM THIS MAY CONCERN :</p>
<p class="body"><b>This is to certify</b> that <u>${esc(name)}</u> is a bona fide employee of <b>${esc(COMPANY.legalName)}</b>,
holding the position of <u>${esc(position || '____________')}</u>. He/She has been with us since <u>${esc(since)}</u> until <u>present</u>.</p>
<p class="body">This certification is issued upon request of the person concerned for <u>${esc(purpose)}</u>.</p>
<p class="body">Done on this ${ordinal(today.getDate())} day of ${esc(month)}, ${today.getFullYear()} in ${esc(COMPANY.place)}.</p>
${signBlock(signatureUrl)}
${footer}`, `
  .sheet { min-height: 1000px; }
  .sheet::before, .sheet::after { content: ""; position: absolute; width: 150px; height: 170px; background: linear-gradient(135deg, #0a5a2e, #0e7a37); z-index: 0; }
  .sheet::before { top: 0; left: 0; border-bottom-right-radius: 100% 80%; }
  .sheet::after { bottom: 0; right: 0; border-top-left-radius: 100% 80%; }
  .body { font: 18px/1.7 Georgia, 'Times New Roman', serif; margin: 20px 0 20px 32px; }
  .footer { text-align: left; }`);
}

// The leave request letter an admin sends to the VA's client for approval.
// It comes from Human Resources (not the individual admin who sends it) and has no sender signature block.
const HR = { name: 'Human Resources', email: 'humanresources@cloverva.org' };
// request: the leaveRequests doc with requestedAt as a Date and typeLabel; va: {fullName, position, clientName}.
export function leaveLetterHtml({ request: r, va }) {
  const days = Math.round((Date.parse(r.endDay) - Date.parse(r.startDay)) / 86_400_000) + 1;
  const dates = r.startDay === r.endDay ? longDate(fromDay(r.startDay)) : periodText(r.startDay, r.endDay);
  const box = '<span class="box"></span>';
  return page(`Leave request ${va.fullName} ${r.startDay}`, `
<img class="logo" src="${asset('logo-transparent.png')}" alt="Clovers Virtual Assistance">
<h1>LEAVE REQUEST</h1>
<table class="meta">
  <tr><td class="label">Date</td><td>${esc(longDate(new Date()))}</td></tr>
  <tr><td class="label">To</td><td>${esc(va.clientName)}</td></tr>
  <tr><td class="label">From</td><td>${esc(HR.name)}, ${esc(COMPANY.legalName)}</td></tr>
  <tr><td class="label">Subject</td><td>Leave request of ${esc(va.fullName)}</td></tr>
</table>
<p style="margin-top:24px">Dear ${esc(va.clientName)},</p>
<p>Our virtual assistant assigned to you, <b>${esc(va.fullName)}</b>, has filed the request below. Leave requests need your
approval before CloversVA can approve them. Please mark your decision at the bottom and send this letter back to us,
or reply with your decision.</p>
<table class="grid">
  <tbody>
    <tr><td class="label">Requested by</td><td>${esc(va.fullName)}</td></tr>
    <tr><td class="label">Position</td><td>${esc(va.position || '-')}</td></tr>
    <tr><td class="label">Type</td><td>${esc(r.typeLabel)}</td></tr>
    <tr><td class="label">Dates</td><td>${esc(dates)} (${days} day${days === 1 ? '' : 's'})</td></tr>
    <tr><td class="label">Reason</td><td>${esc(r.reason)}</td></tr>
    <tr><td class="label">Filed on</td><td>${esc(longDate(r.requestedAt))}</td></tr>
  </tbody>
</table>
<p>Thank you for your time. Please contact us at ${esc(HR.email)} if you have any questions.</p>
<div class="decision">
  <p class="label">Client decision</p>
  <p>${box} Approved &nbsp;&nbsp;&nbsp; ${box} Not approved</p>
  <p>Comments: <span class="fill"></span></p>
  <div class="sign-row">
    <div><div class="line"></div><div>Signature over printed name</div></div>
    <div><div class="line short"></div><div>Date</div></div>
  </div>
</div>
${footerFor(HR.email)}`, `
  .decision { margin-top: 32px; border: 1px solid #d9e0d4; border-radius: 8px; padding: 12px 16px; }
  .decision .box { display: inline-block; width: 14px; height: 14px; border: 1.5px solid #152318; vertical-align: -2px; margin-right: 4px; }
  .decision .fill { display: inline-block; width: 75%; border-bottom: 1px solid #152318; }
  .sign-row { display: flex; gap: 40px; flex-wrap: wrap; margin-top: 28px; }
  .sign-row .line { width: 260px; border-bottom: 1px solid #152318; height: 28px; }
  .sign-row .line.short { width: 160px; }
  .grid td.label { width: 160px; background: #eef6e2; }`);
}

// totals: summarize() rows plus clientName; shifts: [{name, clockIn, clockOut}]; fmt shows a time in the viewer's chosen zone.
export function timesheetHtml({ from, to, totals, shifts, fmt }) {
  return page(`Timesheet ${from} to ${to}`, `
<img class="logo" src="${asset('logo-transparent.png')}" alt="Clovers Virtual Assistance">
<h1>TIMESHEET</h1>
<p style="text-align:center">${esc(periodText(from, to))}</p>
<table class="grid">
  <thead><tr><th>VA</th><th>Client</th><th class="num">Shifts</th><th class="num">Hours (H:MM)</th><th class="num">Still open</th></tr></thead>
  <tbody>${totals.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.clientName || '')}</td><td class="num">${r.shifts}</td>
    <td class="num">${esc(hmFromHours(r.hours))}</td><td class="num">${r.open || ''}</td></tr>`).join('') || '<tr><td colspan="5">No shifts.</td></tr>'}</tbody>
</table>
<table class="grid">
  <thead><tr><th>VA</th><th>Clock in</th><th>Clock out</th><th class="num">Hours (H:MM)</th></tr></thead>
  <tbody>${shifts.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(fmt(s.clockIn))}</td><td>${s.clockOut ? esc(fmt(s.clockOut)) : 'Open'}</td>
    <td class="num">${s.clockOut ? esc(formatHM(s.clockOut - s.clockIn)) : ''}</td></tr>`).join('')}</tbody>
</table>
${footer}`);
}
