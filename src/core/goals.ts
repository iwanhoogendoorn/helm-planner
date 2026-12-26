/**
 * Goals of a year, read from headings. Under `## Goals` in a yearly note a sub-heading says how often its
 * goals count: `### Every day`, `### Every week`, `### Every month`, `### Every quarter`, `### Every half year`,
 * `### This year`. Any other sub-heading (`### Travel`,
 * `### Buy`) is a list of its own for the year. Pure: no Obsidian, no index.
 */
import type { GoalCadence } from './types';

export const DAY_HEADING = 'Every day';
export const MONTH_HEADING = 'Every month';
export const YEAR_HEADING = 'This year';
export type GoalRepeat = Exclude<GoalCadence, 'once'>;
/** The list each repeating kind of goal is on, shortest first. */
export const REPEAT_HEADINGS: Record<GoalRepeat, string> = { day: DAY_HEADING, week: 'Every week', month: MONTH_HEADING, quarter: 'Every quarter', half: 'Every half year' };
export const GOAL_REPEATS = Object.keys(REPEAT_HEADINGS) as GoalRepeat[];

/** How often a goal under this heading counts; `once` for a plain list of the year. */
export function cadenceOf(heading: string | undefined): GoalCadence {
  const t = (heading ?? '').trim().toLowerCase();
  if (/^(every\s*day|each day|per day|days?|daily)$/.test(t)) return 'day';
  if (/^(every\s*month|each month|per month|months?|monthly)$/.test(t)) return 'month';
  if (/^(every\s*week|each week|per week|weeks?|weekly)$/.test(t)) return 'week';
  if (/^(every\s*quarter|each quarter|per quarter|quarters?|quarterly)$/.test(t)) return 'quarter';
  if (/^((every|each|per)\s*half([\s-]*year)?|(every|each) (6|six) months|half([\s-]*years?)?|halves|half[\s-]*yearly)$/.test(t)) return 'half';
  return 'once';
}

/** The name Helm writes for a heading as typed: `Month` becomes `Every month`; undefined for the year's own list. */
export function groupName(heading: string | undefined): string | undefined {
  const t = (heading ?? '').replace(/\s+/g, ' ').trim();
  const c = cadenceOf(t);
  if (c !== 'once') return REPEAT_HEADINGS[c];
  if (t === '' || /^(((this|every) )?years?|yearly|once|goals?|(\d{4})( goals?)?|(my )?goals? (for )?\d{4})$/i.test(t)) return undefined;
  return t;
}

/** Are two headings the same list? `Month`, `Monthly` and `Every month` are. */
export function sameGroup(a: string | undefined, b: string | undefined): boolean {
  return (groupName(a) ?? '').toLowerCase() === (groupName(b) ?? '').toLowerCase();
}

const COUNT_RE = /(^|\s)(\d{1,3})\s*[x×](?=\s)\s*/iu;

/** How many times it asks for: `2 x Songs` is 2, `Solve 20 x SRs` is 20, anything without a count is 1. */
export function goalTarget(text: string): number {
  const m = COUNT_RE.exec(text);
  return m ? Math.max(1, Number(m[2])) : 1;
}

/** The goal without its count, which is what one planned task or one tick of it is called. */
export function goalTaskText(text: string): string {
  const s = text.replace(COUNT_RE, '$1').replace(/\s+/g, ' ').trim();
  return s === '' ? text.trim() : s.charAt(0).toUpperCase() + s.slice(1);
}

/** Minutes a daily goal asks for (`30 min per day`, `1 hour`). */
export function goalMinutes(text: string): number | undefined {
  const m = /(\d{1,3})\s*(min(?:ute)?s?|h(?:ou)?rs?|h)\b/i.exec(text);
  if (!m) return undefined;
  return /^h/i.test(m[2]!) ? Number(m[1]) * 60 : Number(m[1]);
}

/** What a daily goal's habit is called: `Learn the guitar 30 min per day` is `Learn the guitar`. */
export function goalHabitTitle(text: string): string {
  const s = text
    .replace(/\s*[,(]?\s*\d{1,3}\s*(min(?:ute)?s?|h(?:ou)?rs?|h)\b\s*/i, ' ')
    .replace(/\s*\b(per|a|each|every)\s+day\b\s*\)?/i, ' ')
    .replace(/\s+/g, ' ').trim();
  return s === '' ? text.trim() : s;
}

const STOP = new Set(['learn', 'learning', 'practice', 'practise', 'play', 'playing', 'the', 'a', 'an', 'my', 'do', 'not', 'to', 'of', 'per', 'day', 'daily', 'every', 'min', 'mins', 'minute', 'minutes', 'hour', 'hours', 'and', 'for', 'with', 'in', 'on']);
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length > 1 && !STOP.has(w)));

/** Doing without: "do not drink" and "drink" share a word and mean opposite things. */
const negated = (s: string): boolean => /\b(not|no|never|stop|quit|without)\b|n['’]t\b/i.test(s);

/** The habit a daily goal most likely means, by the words they share; undefined when none do. */
export function suggestHabit<T extends { title: string }>(text: string, habits: T[]): T | undefined {
  const want = words(text);
  let best: T | undefined;
  let score = 0;
  for (const h of habits) {
    if (negated(h.title) !== negated(text)) continue;
    const n = [...words(h.title)].filter((w) => want.has(w)).length;
    if (n > score) { best = h; score = n; }
  }
  return best;
}

export interface GoalDraft { text: string; done: boolean; group?: string; /** Lines indented under it: its sub-goals. */ steps?: { text: string; done: boolean }[] }

/**
 * A pasted list of goals: headings name the lists, every bullet, checkbox or plain line is a goal, and a line
 * indented under a goal is a part of it. One stray space is not an indent.
 */
export function parseGoalList(raw: string): GoalDraft[] {
  const out: GoalDraft[] = [];
  let group: string | undefined;
  let last: { draft: GoalDraft; indent: number } | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;
    const hd = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (hd) { group = groupName(hd[1]); last = undefined; continue; }
    const m = /^\s*(?:(?:[-*+•]|\d+[.)])\s+)?(?:\[(.)\]\s*)?(.*)$/.exec(line)!;
    const text = m[2]!.replace(/\s+/g, ' ').trim();
    if (text === '') continue;
    const done = /x/i.test(m[1] ?? '');
    const indent = /^\s*/.exec(line)![0].replace(/\t/g, '    ').length;
    if (last && indent >= last.indent + 2) { (last.draft.steps ??= []).push({ text, done }); continue; }
    const draft: GoalDraft = { text, done, ...(group ? { group } : {}) };
    out.push(draft);
    last = { draft, indent };
  }
  return out;
}
