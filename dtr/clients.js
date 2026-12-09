// A VA can work for more than one client under the same email.
// allowed/{email} holds their first client (clientName, position, phpRate, usdRate, startDate), and
// extraClients holds any others: [{ id, clientName, position, phpRate, usdRate, startDate }].
// Each pairing of a VA and one client is a "job". The first job's key is the plain email, so payslips and client
// rates saved before this existed still match it; every other job's key is "email#id".

// Roan Fhaye works a 4-hour shift and is never tagged "Deduction due to late log in", whatever time she logs in.
// Everyone else: an 8-hour full shift, and a weekday with fewer hours logged is tagged as a late log-in.
const NO_LATE_TAG = /roan\s*fhaye/i;

// US holidays a VA is not paid or billed for because it was not their shift, by name. Admins can also mark these in
// Payroll > Details ("Don't pay this holiday"), which is kept in settings/vaExtras.
const NO_HOLIDAY_PAY = [
  { name: /dannica|\bnica\b/i, days: ['2026-11-26'] }, // Thanksgiving 2026: not her shift
];

// Days a VA is paid (and billed) as a full shift even though the time clock does not show one, by name.
// Saved on the payslip's days with note: 'Paid shift', and shown as "Paid shift" instead of "Holiday" or "No clock-in".
const PAID_DAYS = [
  { name: /jobelle|labongray/i, days: ['2026-11-30'] }, // Nov 30, 2026 (Bonifacio Day): a paid shift, not "Holiday: Bonifacio Day"
];

export function jobsOf(va) {
  if (!va) return [];
  const roan = NO_LATE_TAG.test(va.name || '');
  // endDate: a deactivated VA's last working day (YYYY-MM-DD), set when they were deactivated.
  // noHolidayPay: US holiday days (YYYY-MM-DD) this VA is not paid or billed for, e.g. not their shift (set in Payroll > Details).
  const base = { email: va.email, name: va.name, role: va.role, active: va.active, endDate: va.endDate || '', noHolidayPay: [...(va.noHolidayPay ?? []),
    ...NO_HOLIDAY_PAY.filter((x) => x.name.test(va.name || '')).flatMap((x) => x.days)],
    paidDays: PAID_DAYS.filter((x) => x.name.test(va.name || '')).flatMap((x) => x.days) };
  const job = (key, x, extraId = null) => ({
    ...base, key, extraId, first: !extraId,
    clientName: x.clientName || '', position: x.position || '', phpRate: Number(x.phpRate) || 0, usdRate: Number(x.usdRate) || 0,
    startDate: x.startDate || '',
    dayHours: roan ? 4 : 8, // a full shift: what a paid US holiday counts as
    lateHours: roan ? 0 : 8, // a weekday with fewer hours logged is tagged as a late log-in (0 = never)
  });
  return [job(va.email, va), ...(va.extraClients ?? []).map((x) => job(`${va.email}#${x.id}`, x, x.id))];
}

// The job a shift counts toward: the one for the client saved on the shift. Anything else (no client, or a client
// the VA no longer has) counts toward their first client, the same as before VAs could have more than one.
export function jobForClient(va, client) {
  const jobs = jobsOf(va);
  return jobs.find((j) => !j.first && client && j.clientName === client) ?? jobs[0];
}

// Every VA's shifts count for all of their clients at once (no client to pick at clock-in): each client's payslip and
// invoice includes all their hours, at that client's rates and on that client's pay dates. (First asked for Rena May
// Nebrida and Jean Leslie Rutaquio, then for every VA.) Kept as a function so it could be limited again.
export const sharesShifts = (va) => Boolean(va);

// The jobs a shift counts toward: all of the VA's jobs if they share shifts, otherwise the one for the shift's client.
export function jobsForShift(va, client) {
  if (!va) return [];
  return sharesShifts(va) ? jobsOf(va) : [jobForClient(va, client)];
}

export const emailOfKey = (key) => key.split('#')[0];

export const newJobId = () => Math.random().toString(36).slice(2, 10);

// The allowed/{email} record with one job's fields changed. Only the fields given in changes are touched.
export function withJobChanges(va, key, changes) {
  if (key === va.email) return { ...va, ...changes };
  const id = key.slice(va.email.length + 1);
  return { ...va, extraClients: (va.extraClients ?? []).map((x) => (x.id === id ? { ...x, ...changes } : x)) };
}

// ---------- Pay schedules ----------
// Most clients use the company's 14-day pay cycle (Company details > pay period start date). These clients have their
// own, matched by name (capitals don't matter):
const OWN_SCHEDULES = [
  { match: /good\s*life/i, schedule: { anchor: '2026-11-22' } }, // every 14 days from 11/22/2026 (11/22 to 12/05, 12/06 to 12/19...)
  { match: /sos\s*care\s*now/i, schedule: { semimonthly: true } }, // twice a month: 1st to 15th, 16th to the end of the month
];

// Time zone a client's payslips and invoices count days in. Good Life and SOS Care Now are on US Central Time;
// every other client on US Eastern Time (the business time zone).
const CENTRAL_TIME = /good\s*life|sos\s*care\s*now/i;
export const timeZoneOf = (clientName) => (CENTRAL_TIME.test(clientName || '') ? 'America/Chicago' : 'America/New_York');

// A client's pay schedule: { anchor: 'YYYY-MM-DD' } for 14-day periods from that day, or { semimonthly: true }.
export function payScheduleOf(clientName, companyAnchor) {
  return OWN_SCHEDULES.find((x) => x.match.test(clientName || ''))?.schedule ?? { anchor: companyAnchor };
}

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// The pay period holding `today` (a local Date, e.g. calendarToday) and the `back` periods before it, newest first,
// as [{ start, end }] in YYYY-MM-DD.
export function schedulePeriods(schedule, today, back = 8) {
  const y = today.getFullYear(); const m = today.getMonth(); const d = today.getDate();
  const out = [];
  if (schedule.semimonthly) {
    const half = (y * 12 + m) * 2 + (d <= 15 ? 0 : 1); // counts half-months
    for (let i = 0; i <= back; i += 1) {
      const h = half - i; const month = Math.floor(h / 2);
      const yy = Math.floor(month / 12); const mm = month % 12;
      out.push(h % 2 === 0
        ? { start: ymd(new Date(yy, mm, 1)), end: ymd(new Date(yy, mm, 15)) }
        : { start: ymd(new Date(yy, mm, 16)), end: ymd(new Date(yy, mm + 1, 0)) });
    }
    return out;
  }
  const [ay, am, ad] = schedule.anchor.split('-').map(Number);
  const n = Math.floor(Math.round((new Date(y, m, d) - new Date(ay, am - 1, ad)) / 86_400_000) / 14);
  for (let i = 0; i <= back; i += 1) {
    const start = ad + (n - i) * 14;
    out.push({ start: ymd(new Date(ay, am - 1, start)), end: ymd(new Date(ay, am - 1, start + 13)) });
  }
  return out;
}

// True when { start, end } is one of the schedule's pay periods.
export function isSchedulePeriod(schedule, { start, end }) {
  const [y, m, d] = start.split('-').map(Number);
  return schedulePeriods(schedule, new Date(y, m - 1, d), 0).some((p) => p.start === start && p.end === end);
}
