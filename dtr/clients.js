// A VA can work for more than one client under the same email.
// allowed/{email} holds their first client (clientName, position, phpRate, usdRate, startDate), and
// extraClients holds any others: [{ id, clientName, position, phpRate, usdRate, startDate }].
// Each pairing of a VA and one client is a "job". The first job's key is the plain email, so payslips and client
// rates saved before this existed still match it; every other job's key is "email#id".

export function jobsOf(va) {
  if (!va) return [];
  const base = { email: va.email, name: va.name, role: va.role, active: va.active };
  const job = (key, x, extraId = null) => ({
    ...base, key, extraId, first: !extraId,
    clientName: x.clientName || '', position: x.position || '', phpRate: Number(x.phpRate) || 0, usdRate: Number(x.usdRate) || 0,
    startDate: x.startDate || '',
  });
  return [job(va.email, va), ...(va.extraClients ?? []).map((x) => job(`${va.email}#${x.id}`, x, x.id))];
}

// The job a shift counts toward: the one for the client saved on the shift. Anything else (no client, or a client
// the VA no longer has) counts toward their first client, the same as before VAs could have more than one.
export function jobForClient(va, client) {
  const jobs = jobsOf(va);
  return jobs.find((j) => !j.first && client && j.clientName === client) ?? jobs[0];
}

export const emailOfKey = (key) => key.split('#')[0];

export const newJobId = () => Math.random().toString(36).slice(2, 10);

// The allowed/{email} record with one job's fields changed. Only the fields given in changes are touched.
export function withJobChanges(va, key, changes) {
  if (key === va.email) return { ...va, ...changes };
  const id = key.slice(va.email.length + 1);
  return { ...va, extraClients: (va.extraClients ?? []).map((x) => (x.id === id ? { ...x, ...changes } : x)) };
}
