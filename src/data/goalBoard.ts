/** The Goals page: one year's goals in their lists, each with its months, and the year added up. */
import type { Goal, Habit, HelmSettings, IsoDate, Snapshot, Task } from '../core/types';
import { cadenceOf, GOAL_REPEATS, REPEAT_HEADINGS, suggestHabit, YEAR_HEADING } from '../core/goals';
import { MONTH_SHORT, addDays, diffDays } from '../core/dates';
import { comparePeriods, parsePeriod, yearPeriod, periodOf, periodWithin, type AnyPeriodKind, type Period } from '../core/periods';
import { goalNumbers, goalTaskDate, type CellKind, type GoalCell, type GoalMonth, type GoalNumbers } from './goals';
import { goalProgress, isOpen, type ProjectHealth } from './planner';
import { habitStats } from './habits';

export type GoalState = 'done' | 'cancelled' | 'doing' | 'planned' | 'later' | 'open';

export interface GoalRow extends Omit<GoalNumbers, 'steps'> {
  goal: Goal;
  /** Its sub-goals, each with its own numbers. */
  steps: GoalRow[];
  /** The goal it is a part of. */
  parent?: Goal;
  progress: number;
  projects: ProjectHealth[];
  /** Where a goal for the year stands; daily and monthly goals are `doing` until the year is over. */
  state: GoalState;
  /** The next open task planned for it. */
  next?: Task;
  habit?: Habit;
  /** Daily goals without a habit: the one whose name fits. */
  suggestion?: Habit;
  streak: number;
  today: 'done' | 'skipped' | 'pending' | 'off';
}

export interface GoalList { key: string; title: string; cadence: Goal['cadence']; rows: GoalRow[] }

export interface YearMonth {
  key: string;
  month: number;
  label: string;
  state: 'past' | 'now' | 'future';
  /** Habit days done / due so far. */
  dayDone: number;
  dayDue: number;
  /** Monthly goals: times done (never more than asked) / asked for, and how many goals were met in full. */
  monthDone: number;
  monthTarget: number;
  met: number;
  goals: number;
  /** Goals of the year ticked off in this month. */
  finished: number;
}

export interface GoalBoard {
  year: number;
  lists: GoalList[];
  /** Goals for one half year, quarter, month or week of the year, in time order. */
  placed: { period: Period; rows: GoalRow[] }[];
  months: YearMonth[];
  /** The month the page opens on: this month in the current year, January in a year to come, December in one gone by. */
  focusMonth: number;
  /** Days until the year starts, when it has not. */
  startsIn?: number;
  /** How much of the year is behind us, 0–1. */
  elapsed: number;
  totals: { goals: number; dayDone: number; dayDue: number; todayDone: number; todayDue: number; onceDone: number; onceTotal: number; oncePlanned: number };
}

export function goalState(g: Goal, tasks: Task[], projects: ProjectHealth[], today: IsoDate, steps: Goal[] = []): GoalState {
  if (g.status === 'done' || g.status === 'cancelled') return g.status;
  if (g.cadence !== 'once') return g.start && g.start > today ? 'later' : 'doing';
  if (g.status === 'doing' || [...tasks, ...steps].some((t) => t.status === 'done' || t.status === 'doing') || projects.some((p) => p.done > 0)) return 'doing';
  if (projects.length > 0 || g.scheduled || steps.some((s) => s.status === 'todo' && (s.scheduled !== undefined || s.periodKey !== g.periodKey)) || tasks.some((t) => isOpen(t) && goalTaskDate(t) !== undefined)) return 'planned';
  return g.start && g.start > today ? 'later' : 'open';
}

const top = (snap: Snapshot): Goal[] => [...snap.goals.values()].filter((g) => !g.inside);

export function goalRow(snap: Snapshot, g: Goal, today: IsoDate, settings: HelmSettings): GoalRow {
  const n = goalNumbers(snap, g, today);
  const p = goalProgress(snap, g, today, settings);
  const habit = g.habitId ? snap.habits.get(g.habitId) : undefined;
  const next = n.tasks.find((t) => isOpen(t) && (goalTaskDate(t) ?? '') >= today) ?? n.tasks.find(isOpen);
  const st = habit ? habitStats(habit, snap.completions, today, settings.weekStartsOn, 30) : undefined;
  const skipped = st !== undefined && st.today.length > 0 && st.today.every((o) => o.state === 'skipped');
  const taken = new Set([...snap.goals.values()].filter((o) => o.periodKey === g.periodKey).map((o) => o.habitId));
  const suggestion = g.cadence === 'day' && !habit ? suggestHabit(g.text, [...snap.habits.values()].filter((h) => h.active && !h.removed && !taken.has(h.id))) : undefined;
  return {
    goal: g, ...n, steps: n.steps.map((s) => goalRow(snap, s, today, settings)), ...(g.parentId && snap.goals.get(g.parentId) ? { parent: snap.goals.get(g.parentId)! } : {}),
    progress: p.progress, projects: p.projects, state: goalState(g, n.tasks, p.projects, today, n.steps),
    ...(next ? { next } : {}), ...(habit ? { habit } : {}), ...(suggestion ? { suggestion } : {}),
    streak: st?.streak ?? 0,
    today: st?.doneToday ? 'done' : skipped ? 'skipped' : st?.dueToday ? 'pending' : 'off',
  };
}

export function goalBoard(snap: Snapshot, year: number, today: IsoDate, settings: HelmSettings): GoalBoard {
  const period = yearPeriod(year);
  const rows = top(snap).filter((g) => parsePeriod(g.periodKey)?.year === year).sort((a, b) => a.line - b.line).map((g) => goalRow(snap, g, today, settings));
  const lists: GoalList[] = [
    ...GOAL_REPEATS.map((c): GoalList => ({ key: c, title: REPEAT_HEADINGS[c], cadence: c, rows: [] })),
    { key: 'year', title: YEAR_HEADING, cadence: 'once', rows: [] },
  ];
  const placed = new Map<string, { period: Period; rows: GoalRow[] }>();
  for (const r of rows) {
    const p = parsePeriod(r.goal.periodKey)!;
    if (p.kind !== 'year') {
      const at = placed.get(p.key);
      if (at) at.rows.push(r); else placed.set(p.key, { period: p, rows: [r] });
      if (!r.goal.group || r.goal.nested) continue;            // one from Travel or Buy stays on that list too
    }
    const key = r.goal.cadence !== 'once' ? r.goal.cadence : r.goal.group ? `list:${r.goal.group.toLowerCase()}` : 'year';
    let list = lists.find((l) => l.key === key);
    if (!list) { list = { key, title: r.goal.group!, cadence: cadenceOf(r.goal.group), rows: [] }; lists.push(list); }
    list.rows.push(r);
  }
  const live = rows.filter((r) => r.goal.status !== 'cancelled');
  const day = live.filter((r) => r.goal.cadence === 'day');
  const month = live.filter((r) => r.goal.cadence === 'month');
  const once = live.filter((r) => r.goal.cadence === 'once');
  const at = (r: GoalRow, i: number): GoalMonth => r.months[i]!;
  const months = Array.from({ length: 12 }, (_, i): YearMonth => {
    const key = `${year}-${String(i + 1).padStart(2, '0')}`;
    const now = periodOf(today, 'month').key;
    const asked = month.filter((r) => at(r, i).target > 0);
    return {
      key, month: i + 1, label: MONTH_SHORT[i]!, state: key < now ? 'past' : key > now ? 'future' : 'now',
      dayDone: day.reduce((n, r) => n + at(r, i).done, 0), dayDue: day.reduce((n, r) => n + at(r, i).target, 0),
      monthDone: asked.reduce((n, r) => n + Math.min(at(r, i).done, at(r, i).target), 0), monthTarget: asked.reduce((n, r) => n + at(r, i).target, 0),
      met: asked.filter((r) => at(r, i).done >= at(r, i).target).length, goals: asked.length,
      finished: once.filter((r) => r.goal.status === 'done' && (r.goal.done ?? '').startsWith(key)).length,
    };
  });
  const dueToday = day.filter((r) => r.today !== 'off' && r.today !== 'skipped');
  return {
    year, lists: lists.filter((l) => l.rows.length > 0), placed: [...placed.values()].sort((a, b) => comparePeriods(a.period, b.period)), months,
    focusMonth: today < period.start ? 1 : today > period.end ? 12 : Number(today.slice(5, 7)),
    ...(today < period.start ? { startsIn: diffDays(today, period.start) } : {}),
    elapsed: today < period.start ? 0 : today > period.end ? 1 : (diffDays(period.start, today) + 1) / (diffDays(period.start, period.end) + 1),
    totals: {
      goals: live.length,
      dayDone: day.reduce((n, r) => n + r.done, 0), dayDue: day.reduce((n, r) => n + r.target, 0),
      todayDone: dueToday.filter((r) => r.today === 'done').length, todayDue: dueToday.length,
      onceDone: once.filter((r) => r.state === 'done').length, onceTotal: once.length,
      oncePlanned: once.filter((r) => r.state === 'planned' || r.state === 'doing').length,
    },
  };
}

/** The year the Goals page opens on: this one when it has goals, else next year when that has them or the year is nearly out. */
export function defaultGoalYear(snap: Snapshot, today: IsoDate): number {
  const y = Number(today.slice(0, 4));
  const has = (key: number): boolean => top(snap).some((g) => g.periodKey === String(key));
  if (has(y)) return y;
  return has(y + 1) || today.slice(5, 7) >= '11' ? y + 1 : y;
}

/** The period of a kind the Goals page opens on: today's when it is in the year, else the year's first or last. */
export function focusPeriod(periods: Period[], today: IsoDate): Period {
  return periods.find((p) => today >= p.start && today <= p.end) ?? (today < periods[0]!.start ? periods[0]! : periods[periods.length - 1]!);
}

/**
 * The goals worth looking at in a review: the week's, month's, quarter's and half year's own, and from the year the monthly
 * ones plus those you are working on. A year whose goals are not sorted into lists shows them all, as before.
 */
export function goalsInPlay(snap: Snapshot, today: IsoDate, settings: HelmSettings): Goal[] {
  const all = top(snap).sort((a, b) => a.line - b.line);
  const of = (kind: AnyPeriodKind): Goal[] => all.filter((g) => g.periodKey === periodOf(today, kind).key);
  const year = of('year');
  const sorted = year.some((g) => g.group !== undefined || g.cadence !== 'once');
  const inPlay = (g: Goal): boolean => {
    if (g.cadence === 'day') return false;                      // the habits section has those
    const s = goalRow(snap, g, today, settings).state;
    return s === 'doing' || s === 'planned';
  };
  return [...of('week'), ...of('month'), ...of('quarter'), ...of('half'), ...(sorted ? year.filter(inPlay) : year)];
}

/** Goals rolled into one line per list, for charts that would otherwise draw sixty bars. Loose goals stay themselves. */
export function rollUpGoals(goals: { goal: Goal; progress: number }[]): { key: string; label: string; progress: number; count: number; periodKey: string; goal?: Goal }[] {
  const out: { key: string; label: string; progress: number; count: number; periodKey: string; goal?: Goal }[] = [];
  const sum = new Map<string, number>();
  const sorted = new Set(goals.filter((g) => g.goal.group || g.goal.cadence !== 'once').map((g) => g.goal.periodKey));
  for (const { goal, progress } of goals) {
    if (goal.status === 'cancelled') continue;
    if (!sorted.has(goal.periodKey)) { out.push({ key: goal.key, label: `${goal.periodKey} ${goal.text}`, progress, count: 1, periodKey: goal.periodKey, goal }); continue; }
    const key = `${goal.periodKey}|${goal.group ?? YEAR_HEADING}`;
    let row = out.find((r) => r.key === key);
    if (!row) { row = { key, label: `${goal.periodKey} · ${goal.group ?? YEAR_HEADING}`, progress: 0, count: 0, periodKey: goal.periodKey }; out.push(row); }
    row.count++;
    sum.set(key, (sum.get(key) ?? 0) + progress);
    row.progress = sum.get(key)! / row.count;
  }
  return out;
}

/** `n` days spread evenly over a month, from today on, stepping aside for days already taken. */
export function spreadDays(month: Period, n: number, today: IsoDate, taken: IsoDate[]): IsoDate[] {
  const from = month.start < today ? today : month.start;
  if (from > month.end || n < 1) return [];
  const used = new Set(taken);
  const free: IsoDate[] = [];
  for (let d = from; d <= month.end; d = addDays(d, 1)) if (!used.has(d)) free.push(d);
  const k = Math.min(n, free.length);
  return Array.from({ length: k }, (_, i) => free[Math.floor(((i + 0.5) * free.length) / k)]!);
}

/** The turns of a goal that comes back: months for a monthly one, else the weeks, quarters or halves. */
export const turnsOf = (r: GoalRow): GoalCell[] => (r.goal.cadence === 'month' ? r.months : r.cells);

/** The turns inside a period; the period itself when that is how often the goal counts. A week goes where its Thursday falls. */
export const turnsIn = (r: GoalRow, p: Period): GoalCell[] => turnsOf(r).filter((c) => c.key === p.key || periodWithin(parsePeriod(c.key)!, p));

/** How a goal stands in a period: its own turn, or every shorter turn inside added up (two a month is six a quarter). */
export function turnIn(r: GoalRow, p: Period): GoalCell | undefined {
  const cells = turnsIn(r, p);
  if (cells.length <= 1) return cells[0];
  const sum = (of: (c: GoalCell) => number): number => cells.reduce((n, c) => n + of(c), 0);
  const all = (s: GoalCell['state']): boolean => cells.every((c) => c.state === s);
  return { key: p.key, state: all('before') ? 'before' : all('future') ? 'future' : cells.some((c) => c.state === 'now' || c.state === 'future') ? 'now' : 'past', done: sum((c) => c.done), target: sum((c) => c.target), planned: sum((c) => c.planned) };
}

export interface RolledUp { kind: CellKind; placed: GoalRow[]; repeating: GoalRow[] }

/** What the shorter periods add to a longer one: weeks into the month, months into the quarter, and so on up to the year. */
export function rollUp(b: GoalBoard, p: Period): RolledUp[] {
  const kinds: CellKind[] = ['half', 'quarter', 'month', 'week'];
  // A goal on a list of its own (Travel) is already on the year's page, under that list.
  const shown = (r: GoalRow): boolean => p.kind !== 'year' || !r.goal.group || r.goal.nested === true;
  return kinds.slice(p.kind === 'year' ? 0 : kinds.indexOf(p.kind as CellKind) + 1).map((kind) => ({
    kind,
    placed: b.placed.filter((x) => x.period.kind === kind && periodWithin(x.period, p)).flatMap((x) => x.rows).filter(shown),
    repeating: b.lists.find((l) => l.cadence === kind)?.rows ?? [],
  })).filter((x) => x.placed.length + x.repeating.length > 0);
}
