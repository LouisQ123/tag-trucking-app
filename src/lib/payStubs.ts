import { addDaysISO, workWeekStartOf } from "@/lib/workWeek";

export interface PayStubSheet {
  driver_name: string;
  date: string;
  truck_number: string | null;
  hours: number | null;
  hourly_pay: number | null;
  labor_cost: number | null;
}

export interface RosterContact {
  full_name: string;
  phone: string | null;
  hourly_pay: number | null;
}

// Something added to (+) or taken off (−) a driver's week that didn't come
// from a production sheet: either hours (priced at a rate) or a flat dollar
// amount — e.g. yard work, or $100 off for a ticket. Exactly one of `hours` /
// `amount` is set.
export interface PayAdjustment {
  id: string;
  driver_key: string;
  driver_name: string;
  week_start: string;
  hours: number | null;
  amount: number | null;
  rate: number | null;
  note: string | null;
}

// Every driver is guaranteed this many paid hours for a day they clocked in
// and out: a shorter clocked day is topped up to it with its own line on the
// stub. A job can guarantee more (the driver enters it at clock-out), and the
// larger of the two applies. This is only for the time clock — production
// sheets are paid exactly as entered.
export const MIN_PAID_HOURS = 8;

// A finished clock-in/clock-out shift from the time clock.
export interface PayStubPunch {
  driver_name: string;
  work_date: string;
  hours: number;
  truck: string | null;
  company: string | null;
  // Hours the job guaranteed for that shift, as the driver reported at clock-out.
  guaranteed: number | null;
}

export interface PayStubLine {
  // Set for a manual adjustment line (and null for a production-sheet shift).
  adjustmentId: string | null;
  // A flat-dollar adjustment: no hours or rate, just the amount.
  dollarOnly: boolean;
  // The top-up that brings a short day (under MIN_PAID_HOURS) to the minimum.
  guarantee: boolean;
  // Set for a time clock shift (the company they worked for that day).
  company: string | null;
  note: string | null;
  date: string;
  truck: string | null;
  hours: number;
  rate: number | null;
  amount: number | null;
}

export interface PayStub {
  driverName: string;
  driverKey: string;
  checkNumber: string;
  phone: string | null;
  weekStart: string;
  weekEnd: string;
  lines: PayStubLine[];
  totalHours: number;
  grossPay: number;
  // Sheets with hours but no pay rate can't be priced — they're listed on
  // the stub with a dash and left out of the gross, so the admin can see
  // exactly what's unpaid-for rather than a silently wrong total.
  missingRateCount: number;
  ytdHours: number;
  // Calculated from the production sheets, time clock shifts, and adjustments.
  ytdSheetsGross: number;
  // Paid earlier in the year, before the app tracked it (entered by hand).
  priorPayments: number;
  // ytdSheetsGross + priorPayments.
  ytdGross: number;
}

// Stable identity for a driver across sheets (and for saved check numbers).
export function driverKey(name: string): string {
  return normalizeName(name);
}

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// Same figure the dashboard's payroll uses (the labor_cost snapshot taken
// when the sheet was saved), falling back to hours × rate for a sheet that
// never got one.
function sheetAmount(s: PayStubSheet): number | null {
  if (s.labor_cost !== null) return s.labor_cost;
  if (s.hours !== null && s.hourly_pay !== null) return round2(s.hours * s.hourly_pay);
  return null;
}

// An adjustment's rate: the one typed on it, else the driver's rate from
// that week's sheets, else their default rate on the roster.
function adjustmentRate(
  adj: PayAdjustment,
  weekSheets: PayStubSheet[],
  contact: RosterContact | null
): number | null {
  if (adj.rate !== null) return adj.rate;
  const fromSheet = [...weekSheets]
    .sort((a, b) => b.date.localeCompare(a.date))
    .find((x) => x.hourly_pay !== null)?.hourly_pay;
  return fromSheet ?? contact?.hourly_pay ?? null;
}

function findContact(name: string, roster: RosterContact[]): RosterContact | null {
  const n = normalizeName(name);
  const exact = roster.find((r) => normalizeName(r.full_name) === n);
  if (exact) return exact;
  // Sheets often carry a suffix the roster omits ("… Nieves Sr" vs
  // "… Nieves") — fall back to one name containing the other.
  return (
    roster.find((r) => {
      const rn = normalizeName(r.full_name);
      return rn.length > 5 && (n.startsWith(rn) || rn.startsWith(n));
    }) ?? null
  );
}

// Sheets often carry a suffix the roster omits ("… Nieves Sr" vs "… Nieves")
// — treat one key starting with the other as the same driver.
function resolveKey(key: string, known: Iterable<string>): string {
  for (const k of known) {
    if (k === key) return k;
  }
  for (const k of known) {
    if (k.length > 5 && key.length > 5 && (k.startsWith(key) || key.startsWith(k))) return k;
  }
  return key;
}

// `sheets` must cover Jan 1 of the week's ending year (or the week's start,
// if earlier) through the week's end, and `adjustments` every adjustment from
// then through this week, so the year-to-date totals come from the same lists.
export function buildPayStubs(
  sheets: PayStubSheet[],
  roster: RosterContact[],
  weekStart: string,
  checks: Record<string, string> = {},
  priors: Record<string, number> = {},
  adjustments: PayAdjustment[] = [],
  punches: PayStubPunch[] = []
): PayStub[] {
  const weekEnd = addDaysISO(weekStart, 6);

  interface DriverEntry {
    name: string;
    sheets: PayStubSheet[];
    adjustments: PayAdjustment[];
    punches: PayStubPunch[];
  }
  const byDriver = new Map<string, DriverEntry>();
  const entryFor = (rawKey: string, rawName: string): DriverEntry => {
    const key = resolveKey(rawKey, byDriver.keys());
    let entry = byDriver.get(key);
    if (!entry) {
      entry = { name: rawName.trim(), sheets: [], adjustments: [], punches: [] };
      byDriver.set(key, entry);
    }
    return entry;
  };
  for (const s of sheets) {
    if (s.date > weekEnd) continue;
    entryFor(normalizeName(s.driver_name), s.driver_name).sheets.push(s);
  }
  for (const a of adjustments) {
    if (a.week_start > weekStart) continue;
    entryFor(a.driver_key, a.driver_name).adjustments.push(a);
  }
  for (const p of punches) {
    if (p.work_date > weekEnd) continue;
    entryFor(normalizeName(p.driver_name), p.driver_name).punches.push(p);
  }

  const year = weekEnd.slice(0, 4);
  const stubs: PayStub[] = [];
  for (const [key, { name, sheets: driverSheets, adjustments: driverAdjs, punches: driverPunches }] of byDriver.entries()) {
    const weekSheets = driverSheets.filter((s) => s.date >= weekStart && s.date <= weekEnd);
    const weekAdjs = driverAdjs.filter((a) => a.week_start === weekStart);

    // A day that already has a production sheet is paid from the sheet, so
    // the clock punch for that same day isn't counted a second time.
    const sheetDates = new Set(driverSheets.map((s) => s.date));
    const usablePunches = driverPunches.filter((p) => !sheetDates.has(p.work_date));
    const weekPunches = usablePunches.filter((p) => p.work_date >= weekStart && p.work_date <= weekEnd);
    if (!weekSheets.length && !weekAdjs.length && !weekPunches.length) continue;

    const contact = findContact(name, roster);

    // Clocked time is paid at the driver's rate that week (from their
    // sheets), else their default rate on the roster.
    const punchRate = (workDate: string): number | null => {
      const wk = workWeekStartOf(workDate) ?? workDate;
      const fromSheet = driverSheets
        .filter((x) => x.date >= wk && x.date <= addDaysISO(wk, 6) && x.hourly_pay !== null)
        .sort((a, b) => b.date.localeCompare(a.date))[0]?.hourly_pay;
      return fromSheet ?? contact?.hourly_pay ?? null;
    };

    const sheetLines: PayStubLine[] = weekSheets
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((s) => ({
        adjustmentId: null,
        dollarOnly: false,
        guarantee: false,
        company: null,
        note: null,
        date: s.date,
        truck: s.truck_number,
        hours: s.hours ?? 0,
        rate: s.hourly_pay,
        amount: sheetAmount(s),
      }));
    const adjLines: PayStubLine[] = weekAdjs.map((a) => {
      if (a.hours === null || a.hours === 0) {
        return {
          adjustmentId: a.id,
          dollarOnly: true,
          guarantee: false,
          company: null,
          note: a.note,
          date: weekEnd,
          truck: null,
          hours: 0,
          rate: null,
          amount: a.amount ?? 0,
        };
      }
      const rate = adjustmentRate(a, weekSheets, contact);
      return {
        adjustmentId: a.id,
        dollarOnly: false,
        guarantee: false,
        company: null,
        note: a.note,
        date: weekEnd,
        truck: null,
        hours: a.hours,
        rate,
        amount: rate !== null ? round2(a.hours * rate) : null,
      };
    });
    const clockLines: PayStubLine[] = weekPunches
      .sort((a, b) => a.work_date.localeCompare(b.work_date))
      .map((p) => {
        const rate = punchRate(p.work_date);
        return {
          adjustmentId: null,
          dollarOnly: false,
          guarantee: false,
          company: p.company,
          note: null,
          date: p.work_date,
          truck: p.truck,
          hours: p.hours,
          rate,
          amount: rate !== null ? round2(p.hours * rate) : null,
        };
      });

    // Minimum-hours guarantee, worked out per day for clocked shifts only: all
    // of a driver's clock shifts on the same day count together, and a day
    // under MIN_PAID_HOURS is topped up with its own line. (usablePunches
    // already leaves out any day that has a production sheet, and those
    // sheets are never topped up.)
    const dayWorked = new Map<string, { worked: number; rate: number | null; guaranteed: number }>();
    for (const p of usablePunches) {
      if (p.hours <= 0 && !p.guaranteed) continue;
      const e = dayWorked.get(p.work_date) ?? { worked: 0, rate: null, guaranteed: 0 };
      e.worked += Math.max(p.hours, 0);
      e.guaranteed = Math.max(e.guaranteed, p.guaranteed ?? 0);
      e.rate = e.rate ?? punchRate(p.work_date);
      dayWorked.set(p.work_date, e);
    }
    const topUps = [...dayWorked.entries()]
      .map(([date, v]) => {
        const target = Math.max(MIN_PAID_HOURS, v.guaranteed);
        const jobGuarantee = v.guaranteed > MIN_PAID_HOURS;
        return {
          date,
          worked: round2(v.worked),
          hours: round2(target - v.worked),
          rate: v.rate,
          label: `${jobGuarantee ? `Job guarantee of ${round2(v.guaranteed)} hrs` : `${MIN_PAID_HOURS}-hour minimum`} (worked ${round2(v.worked)} hrs)`,
        };
      })
      .filter((t) => t.hours > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    const topUpAmount = (t: { hours: number; rate: number | null }) =>
      t.rate !== null ? round2(t.hours * t.rate) : null;

    const guaranteeLines: PayStubLine[] = topUps
      .filter((t) => t.date >= weekStart && t.date <= weekEnd)
      .map((t) => ({
        adjustmentId: null,
        dollarOnly: false,
        guarantee: true,
        company: null,
        note: t.label,
        date: t.date,
        truck: null,
        hours: t.hours,
        rate: t.rate,
        amount: topUpAmount(t),
      }));
    const lines = [...sheetLines, ...clockLines, ...guaranteeLines, ...adjLines];

    // Year-to-date: calendar year of the pay period's end (when it's paid).
    const ytdSheets = driverSheets.filter((s) => s.date.slice(0, 4) === year);
    const ytdAdjs = driverAdjs.filter((a) => addDaysISO(a.week_start, 6).slice(0, 4) === year);
    const ytdAdjAmounts = ytdAdjs.map((a) => {
      if (a.hours === null || a.hours === 0) return a.amount ?? 0;
      const wk = driverSheets.filter((s) => s.date >= a.week_start && s.date <= addDaysISO(a.week_start, 6));
      const rate = adjustmentRate(a, wk, contact);
      return rate !== null ? round2((a.hours ?? 0) * rate) : 0;
    });

    const ytdPunches = usablePunches.filter((p) => p.work_date.slice(0, 4) === year);
    const ytdPunchAmount = ytdPunches.reduce((acc, p) => {
      const rate = punchRate(p.work_date);
      return acc + (rate !== null ? round2(p.hours * rate) : 0);
    }, 0);

    const ytdTopUps = topUps.filter((t) => t.date.slice(0, 4) === year);

    const ytdSheetsGross = round2(
      ytdSheets.reduce((acc, s) => acc + (sheetAmount(s) ?? 0), 0) +
        ytdAdjAmounts.reduce((acc, n) => acc + n, 0) +
        ytdPunchAmount +
        ytdTopUps.reduce((acc, t) => acc + (topUpAmount(t) ?? 0), 0)
    );
    const priorPayments = priors[key] ?? 0;

    stubs.push({
      driverName: name,
      driverKey: key,
      checkNumber: checks[key] ?? "",
      phone: contact?.phone ?? null,
      weekStart,
      weekEnd,
      lines,
      totalHours: round2(lines.reduce((acc, l) => acc + l.hours, 0)),
      grossPay: round2(lines.reduce((acc, l) => acc + (l.amount ?? 0), 0)),
      missingRateCount: lines.filter((l) => l.hours !== 0 && l.amount === null).length,
      ytdHours: round2(
        ytdSheets.reduce((acc, s) => acc + (s.hours ?? 0), 0) +
          ytdAdjs.reduce((acc, a) => acc + (a.hours ?? 0), 0) +
          ytdPunches.reduce((acc, p) => acc + p.hours, 0) +
          ytdTopUps.reduce((acc, t) => acc + t.hours, 0)
      ),
      ytdSheetsGross,
      priorPayments,
      ytdGross: round2(ytdSheetsGross + priorPayments),
    });
  }

  return stubs.sort((a, b) => a.driverName.localeCompare(b.driverName));
}
