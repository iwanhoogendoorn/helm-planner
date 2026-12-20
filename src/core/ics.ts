/**
 * Reading a calendar feed (.ics) — Google, Outlook, iCloud, Fastmail all publish one.
 *
 * Read-only, and only what the calendar grid needs: each event's title, where, and when — on which day
 * and between which minutes, in this machine's time zone. Repeating events are expanded (daily, weekly,
 * monthly, yearly; INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, EXDATE) and a moved or cancelled single
 * turn (RECURRENCE-ID) replaces the turn it belongs to. Pure: no network, no Obsidian.
 */
import type { IsoDate } from './types';

export interface IcsEvent {
  uid: string;
  title: string;
  location?: string;
  /** All-day: a date with no time. */
  allDay: boolean;
  /** Epoch ms (UTC) — for an all-day event, midnight local of its first day. */
  start: number;
  end: number;
  rrule?: Rrule;
  exdates: number[];
  /** Set on a single changed turn of a repeating event: the start of the turn it replaces. */
  recurrenceId?: number;
  cancelled: boolean;
  /** Where the times were written, so a repeating event keeps its wall clock across a DST change. */
  tz?: string;
}

export interface Rrule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count?: number;
  until?: number;
  byDay?: { n?: number; day: number }[];   // day: 0 = Sunday … 6 = Saturday
  byMonthDay?: number[];
}

/** One turn of an event as the grid draws it: a day and, unless all-day, its minutes on that day. */
export interface Occurrence {
  uid: string;
  title: string;
  location?: string;
  date: IsoDate;
  allDay: boolean;
  /** Minutes from midnight local; absent when all-day. */
  start?: number;
  end?: number;
}

const WINDOWS_TZ: Record<string, string> = {
  'W. Europe Standard Time': 'Europe/Amsterdam', 'Romance Standard Time': 'Europe/Paris', 'Central Europe Standard Time': 'Europe/Budapest',
  'Central European Standard Time': 'Europe/Warsaw', 'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'E. Europe Standard Time': 'Europe/Chisinau', 'FLE Standard Time': 'Europe/Helsinki', 'GTB Standard Time': 'Europe/Bucharest',
  'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles', 'UTC': 'UTC', 'Coordinated Universal Time': 'UTC', 'India Standard Time': 'Asia/Kolkata',
  'Singapore Standard Time': 'Asia/Singapore', 'Tokyo Standard Time': 'Asia/Tokyo', 'AUS Eastern Standard Time': 'Australia/Sydney',
};
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** Unfold the lines (a line starting with a space or tab continues the one before) and split off params. */
function lines(text: string): { name: string; params: Record<string, string>; value: string }[] {
  const raw = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const out: { name: string; params: Record<string, string>; value: string }[] = [];
  for (const l of raw) {
    if (!l.trim()) continue;
    // The value starts at the first colon that is not inside a quoted parameter.
    let i = 0; let quoted = false;
    for (; i < l.length; i++) { const c = l[i]; if (c === '"') quoted = !quoted; else if (c === ':' && !quoted) break; }
    if (i >= l.length) continue;
    const [name, ...ps] = l.slice(0, i).split(';');
    const params: Record<string, string> = {};
    for (const p of ps) { const eq = p.indexOf('='); if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, ''); }
    out.push({ name: name!.toUpperCase(), params, value: l.slice(i + 1) });
  }
  return out;
}

const unescape = (v: string): string => v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();

/** The offset of a time zone from UTC at a moment, in ms (positive east of Greenwich). */
function tzOffset(tz: string, at: number): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second));
  return asUtc - Math.floor(at / 1000) * 1000;
}

function validTz(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  const name = WINDOWS_TZ[tz] ?? tz;
  try { new Intl.DateTimeFormat('en-US', { timeZone: name }); return name; } catch { return undefined; }
}

/** A wall-clock time in a zone (or local, with no zone) to epoch ms. */
export function wallToEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, tz?: string): number {
  if (!tz) return new Date(y, mo - 1, d, h, mi, s).getTime();
  if (tz === 'UTC') return Date.UTC(y, mo - 1, d, h, mi, s);
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let t = guess - tzOffset(tz, guess);
  t = guess - tzOffset(tz, t);                 // once more, for the hour around a DST change
  return t;
}

function parseWhen(value: string, params: Record<string, string>): { at: number; allDay: boolean; tz?: string } | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!m[4] || params['VALUE'] === 'DATE') return { at: new Date(y, mo - 1, d).getTime(), allDay: true };
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (m[7]) return { at: Date.UTC(y, mo - 1, d, h, mi, s), allDay: false, tz: 'UTC' };
  const tz = validTz(params['TZID']);
  return { at: wallToEpoch(y, mo, d, h, mi, s, tz), allDay: false, ...(tz ? { tz } : {}) };
}

function parseDuration(v: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return 0;
  const ms = (((Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0)) * 24 + Number(m[4] ?? 0)) * 60 + Number(m[5] ?? 0)) * 60000 + Number(m[6] ?? 0) * 1000;
  return m[1] === '-' ? -ms : ms;
}

function parseRrule(v: string): Rrule | undefined {
  const parts = Object.fromEntries(v.split(';').map((p) => { const [k, x] = p.split('='); return [k!.toUpperCase(), x ?? '']; }));
  const freq = parts['FREQ'] as Rrule['freq'];
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return undefined;
  const until = parts['UNTIL'] ? parseWhen(parts['UNTIL'], {}) : undefined;
  const byDay = parts['BYDAY'] ? parts['BYDAY'].split(',').map((x) => { const mm = /^([+-]?\d+)?([A-Z]{2})$/.exec(x.trim()); return mm ? { ...(mm[1] ? { n: Number(mm[1]) } : {}), day: DAYS.indexOf(mm[2]!) } : undefined; }).filter((x): x is { n?: number; day: number } => !!x && x.day >= 0) : undefined;
  const byMonthDay = parts['BYMONTHDAY'] ? parts['BYMONTHDAY'].split(',').map(Number).filter((n) => Number.isFinite(n) && n !== 0) : undefined;
  return {
    freq, interval: Math.max(1, Number(parts['INTERVAL'] || 1)),
    ...(parts['COUNT'] ? { count: Number(parts['COUNT']) } : {}),
    ...(until ? { until: until.allDay ? until.at + 86400000 - 1 : until.at } : {}),
    ...(byDay?.length ? { byDay } : {}), ...(byMonthDay?.length ? { byMonthDay } : {}),
  };
}

export function parseIcs(text: string): IcsEvent[] {
  const out: IcsEvent[] = [];
  let cur: Partial<IcsEvent> & { exdates: number[]; durationMs?: number } | undefined;
  let depth = 0;      // VALARM and friends nest inside a VEVENT; their lines are not the event's
  for (const l of lines(text)) {
    if (l.name === 'BEGIN' && l.value.toUpperCase() === 'VEVENT') { cur = { exdates: [], cancelled: false }; depth = 0; continue; }
    if (!cur) continue;
    if (l.name === 'BEGIN') { depth++; continue; }
    if (l.name === 'END' && l.value.toUpperCase() !== 'VEVENT') { depth = Math.max(0, depth - 1); continue; }
    if (l.name === 'END') {
      if (cur.start !== undefined) {
        const end = cur.end ?? (cur.durationMs !== undefined ? cur.start + cur.durationMs : cur.allDay ? cur.start + 86400000 : cur.start);
        out.push({ uid: cur.uid ?? `${cur.title}-${cur.start}`, title: cur.title ?? '(no title)', ...(cur.location ? { location: cur.location } : {}), allDay: !!cur.allDay, start: cur.start, end, ...(cur.rrule ? { rrule: cur.rrule } : {}), exdates: cur.exdates, ...(cur.recurrenceId !== undefined ? { recurrenceId: cur.recurrenceId } : {}), cancelled: !!cur.cancelled, ...(cur.tz ? { tz: cur.tz } : {}) });
      }
      cur = undefined;
      continue;
    }
    if (depth > 0) continue;
    switch (l.name) {
      case 'UID': cur.uid = l.value.trim(); break;
      case 'SUMMARY': cur.title = unescape(l.value); break;
      case 'LOCATION': { const loc = unescape(l.value); if (loc) cur.location = loc; break; }
      case 'STATUS': cur.cancelled = l.value.trim().toUpperCase() === 'CANCELLED'; break;
      case 'DTSTART': { const w = parseWhen(l.value, l.params); if (w) { cur.start = w.at; cur.allDay = w.allDay; if (w.tz) cur.tz = w.tz; } break; }
      case 'DTEND': { const w = parseWhen(l.value, l.params); if (w) cur.end = w.at; break; }
      case 'DURATION': cur.durationMs = parseDuration(l.value); break;
      case 'RRULE': { const r = parseRrule(l.value); if (r) cur.rrule = r; break; }
      case 'EXDATE': for (const v of l.value.split(',')) { const w = parseWhen(v, l.params); if (w) cur.exdates.push(w.at); } break;
      case 'RECURRENCE-ID': { const w = parseWhen(l.value, l.params); if (w) cur.recurrenceId = w.at; break; }
    }
  }
  return out;
}

/* ── Expanding into the days the grid shows ─────────────────────────────── */

const pad = (n: number): string => String(n).padStart(2, '0');
const isoOf = (d: Date): IsoDate => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromIso = (d: IsoDate): Date => new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));

/** The wall clock of `at` in `tz` (or local). */
function wallOf(at: number, tz?: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  if (!tz) { const x = new Date(at); return { y: x.getFullYear(), mo: x.getMonth() + 1, d: x.getDate(), h: x.getHours(), mi: x.getMinutes(), s: x.getSeconds() }; }
  const x = new Date(at + (tz === 'UTC' ? 0 : tzOffset(tz, at)));
  return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), s: x.getUTCSeconds() };
}

/** The starts (epoch ms) of every turn of a repeating event up to `until`, DTSTART first. */
export function expandStarts(e: IcsEvent, until: number, limit = 2000, from?: number): number[] {
  if (!e.rrule) return [e.start];
  const r = e.rrule;
  const w = wallOf(e.start, e.allDay ? undefined : e.tz);
  const at = (y: number, mo: number, d: number): number => (e.allDay ? new Date(y, mo - 1, d).getTime() : wallToEpoch(y, mo, d, w.h, w.mi, w.s, e.tz));
  const out: number[] = [];
  const stop = Math.min(until, r.until ?? Infinity);
  const push = (t: number): boolean => {
    if (t < e.start) return true;
    if (t > stop || (r.count !== undefined && out.length >= r.count) || out.length >= limit) return false;
    out.push(t);
    return true;
  };
  const base = new Date(Date.UTC(w.y, w.mo - 1, w.d));
  const dayAt = (offsetDays: number): Date => new Date(base.getTime() + offsetDays * 86400000);
  const daysIn = (y: number, mo: number): number => new Date(Date.UTC(y, mo, 0)).getUTCDate();
  // Without a COUNT nothing before `from` matters, so start a step or two before it instead of at DTSTART:
  // a daily stand-up that began in 2015 would otherwise use up the limit long before today.
  let i0 = 0;
  if (from !== undefined && r.count === undefined && from > e.start) {
    const days = (from - e.start) / 86400000;
    const step = r.freq === 'DAILY' ? r.interval : r.freq === 'WEEKLY' ? 7 * r.interval : r.freq === 'MONTHLY' ? 31 * r.interval : 366 * r.interval;
    i0 = Math.max(0, Math.floor(days / step) - 2);
  }
  for (let i = i0; i < i0 + limit * 2; i++) {
    let batch: number[] = [];
    if (r.freq === 'DAILY') { const d = dayAt(i * r.interval); batch = [at(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())]; }
    else if (r.freq === 'WEEKLY') {
      const weekStart = dayAt(i * 7 * r.interval - base.getUTCDay());   // the Sunday of that week
      const days = r.byDay?.map((b) => b.day) ?? [base.getUTCDay()];
      batch = [...days].sort((a, b) => a - b).map((dd) => { const d = new Date(weekStart.getTime() + dd * 86400000); return at(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); });
    } else if (r.freq === 'MONTHLY' || r.freq === 'YEARLY') {
      const months = r.freq === 'MONTHLY' ? [(w.mo - 1 + i * r.interval)] : [(w.mo - 1) + 12 * i * r.interval];
      for (const m0 of months) {
        const y = w.y + Math.floor(m0 / 12);
        const mo = (m0 % 12) + 1;
        const n = daysIn(y, mo);
        const days: number[] = [];
        if (r.byMonthDay) for (const md of r.byMonthDay) { const d = md > 0 ? md : n + md + 1; if (d >= 1 && d <= n) days.push(d); }
        else if (r.byDay) {
          for (const b of r.byDay) {
            const all: number[] = [];
            for (let d = 1; d <= n; d++) if (new Date(Date.UTC(y, mo - 1, d)).getUTCDay() === b.day) all.push(d);
            if (b.n === undefined) days.push(...all);
            else { const pick = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]; if (pick) days.push(pick); }
          }
        } else if (w.d <= n) days.push(w.d);
        batch.push(...[...new Set(days)].sort((a, b) => a - b).map((d) => at(y, mo, d)));
      }
    }
    for (const t of batch) if (!push(t)) return out;
    if (batch.length && Math.min(...batch) > stop) break;
  }
  return out;
}

/**
 * Every turn of every event that touches `from`…`to` (inclusive), split into days: an all-day event on
 * each day it covers, a timed one on its start day, cut at midnight.
 */
export function occurrences(events: IcsEvent[], from: IsoDate, to: IsoDate): Occurrence[] {
  const lo = fromIso(from).getTime();
  const hi = fromIso(to).getTime() + 86400000;
  // A changed turn replaces the turn it was moved from.
  const overrides = new Map<string, IcsEvent>();
  for (const e of events) if (e.recurrenceId !== undefined) overrides.set(`${e.uid}|${e.recurrenceId}`, e);
  const out: Occurrence[] = [];
  const emit = (e: IcsEvent, start: number, length: number): void => {
    if (e.cancelled) return;
    const end = start + length;
    if (end <= lo || start >= hi) return;
    if (e.allDay) {
      for (let d = new Date(Math.max(start, lo)); d.getTime() < Math.min(end, hi); d.setDate(d.getDate() + 1)) {
        out.push({ uid: e.uid, title: e.title, ...(e.location ? { location: e.location } : {}), date: isoOf(d), allDay: true });
      }
      return;
    }
    const s = new Date(start);
    const date = isoOf(s);
    const sm = s.getHours() * 60 + s.getMinutes();
    const sameDay = isoOf(new Date(end - 1)) === date;
    const em = sameDay ? Math.max(sm + 15, sm + Math.round(length / 60000)) : 24 * 60;
    out.push({ uid: e.uid, title: e.title, ...(e.location ? { location: e.location } : {}), date, allDay: false, start: sm, end: Math.min(em, 24 * 60) });
  };
  for (const e of events) {
    if (e.recurrenceId !== undefined) { emit(e, e.start, e.end - e.start); continue; }
    const length = Math.max(0, e.end - e.start);
    for (const start of expandStarts(e, hi, 2000, lo - Math.max(0, e.end - e.start))) {
      if (e.exdates.some((x) => Math.abs(x - start) < 60000 || (e.allDay && isoOf(new Date(x)) === isoOf(new Date(start))))) continue;
      if (overrides.has(`${e.uid}|${start}`)) continue;
      emit(e, start, length);
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || (a.start ?? -1) - (b.start ?? -1));
}
