/**
 * What a goal has to show for itself, counted from the notes: tasks that carry `[goal:: gol-…]`, its
 * sub-goals, the habit behind a daily goal, and the goal's own checkbox. Nothing is stored apart from those lines.
 */
import type { Goal, GoalCadence, IsoDate, Snapshot, Task } from '../core/types';
import { splitItemCount } from '../core/habit';
import { goalTaskText } from '../core/goals';
import { parsePeriod, periodContains, periodsIn, type Period } from '../core/periods';
import { habitTally } from './habits';

/** One turn of a goal: a month of its year, or a week, quarter or half year for one that repeats that way. */
export interface GoalCell {
  /** `2027-03`, `2027-W12`, `2027-Q1`, `2027-H1`. */
  key: string;
  /** `before`: the goal had not started yet. */
  state: 'before' | 'past' | 'now' | 'future';
  /** Daily goals: days done. Others: times done (a task named `… ×3` counts three times). */
  done: number;
  /** Daily goals: days due so far. Repeating goals: how many the period asks for. Otherwise 0. */
  target: number;
  /** Times still planned in the period. */
  planned: number;
}
export interface GoalMonth extends GoalCell { month: number }

export interface GoalNumbers {
  /** Tasks that count towards the goal, by date; the undated ones last. */
  tasks: Task[];
  /** Its sub-goals: the lines under it in the note, then goals elsewhere that name it. */
  steps: Goal[];
  months: GoalMonth[];
  /** The turns a repeating goal is counted by; the months for the others. */
  cells: GoalCell[];
  /** Day: days done / due so far. Repeating: capped per turn, over the year. Once: times done / asked for. */
  done: number;
  target: number;
}

const byGoal = new WeakMap<Snapshot, Map<string, Task[]>>();

/** Every task that names this goal (sources only: a mirror on a day is not a second one). */
export function tasksOfGoal(snap: Snapshot, g: Goal): Task[] {
  let map = byGoal.get(snap);
  if (!map) {
    map = new Map();
    for (const t of snap.tasks.values()) {
      if (!t.goalId || t.origin === 'daily-mirror' || t.origin === 'goal') continue;
      const list = map.get(t.goalId);
      if (list) list.push(t); else map.set(t.goalId, [t]);
    }
    byGoal.set(snap, map);
  }
  return map.get(g.id) ?? [];
}

const byParent = new WeakMap<Snapshot, Map<string, Goal[]>>();

/** The parts of a goal: what is nested under it, in the order of the note, then goals elsewhere that belong to it. */
export function stepsOf(snap: Snapshot, g: Goal): Goal[] {
  let map = byParent.get(snap);
  if (!map) {
    map = new Map();
    for (const x of [...snap.goals.values()].sort((a, b) => Number(b.nested ?? false) - Number(a.nested ?? false) || a.path.localeCompare(b.path) || a.line - b.line)) {
      if (!x.parentId) continue;
      const list = map.get(x.parentId);
      if (list) list.push(x); else map.set(x.parentId, [x]);
    }
    byParent.set(snap, map);
  }
  return map.get(g.id) ?? [];
}

/** The kind of period a repeating goal is counted by. */
export type CellKind = Exclude<GoalCadence, 'day' | 'once'>;
export const repeats = (c: GoalCadence): c is CellKind => c !== 'day' && c !== 'once';

/** The day a goal's task counts on: when it was done, else the day it is planned on, else its due date. */
export function goalTaskDate(t: Task): IsoDate | undefined {
  return t.status === 'done' ? t.done ?? t.noteDate ?? t.scheduled : t.scheduled ?? t.noteDate ?? t.due;
}

export const timesOf = (t: Task): number => splitItemCount(t.text).count;
const openTask = (t: Task): boolean => t.status === 'todo' || t.status === 'doing' || t.status === 'waiting';

/** The months of the goal's year with its score in each. Empty for a goal that is not in a yearly note. */
export function goalNumbers(snap: Snapshot, g: Goal, today: IsoDate): GoalNumbers {
  const period = parsePeriod(g.periodKey);
  const tasks = [...tasksOfGoal(snap, g)].sort((a, b) => (goalTaskDate(a) ?? '9999').localeCompare(goalTaskDate(b) ?? '9999') || a.line - b.line);
  const steps = stepsOf(snap, g);
  // A finished sub-goal counts like a finished task. One that repeats is never finished, so it does not.
  const work = [...tasks, ...steps.filter((s) => s.cadence === 'once').map((s) => snap.tasks.get(s.key)!)];
  const inPeriod = (t: Task): boolean => { const d = goalTaskDate(t); return d !== undefined && period !== undefined && periodContains(period, d); };
  const doneTasks = work.filter((t) => t.status === 'done' && inPeriod(t));
  const planned = work.filter((t) => openTask(t) && inPeriod(t));
  const sum = (ts: Task[]): number => ts.reduce((n, t) => n + timesOf(t), 0);
  const periods: Period[] = period?.kind === 'year' ? periodsIn(period.year, 'month') : [];
  const habit = g.cadence === 'day' && g.habitId ? snap.habits.get(g.habitId) : undefined;
  const tally = habit ? habitTally(habit, snap.completions, periods.map((p) => ({ from: g.start && g.start > p.start ? g.start : p.start, to: p.end })), today) : [];
  const cell = (p: Period, asks: boolean): GoalCell => {
    const before = g.start !== undefined && g.start > p.end;
    const here = (t: Task): boolean => periodContains(p, goalTaskDate(t)!);
    return { key: p.key, state: before ? 'before' : p.end < today ? 'past' : p.start > today ? 'future' : 'now', done: sum(doneTasks.filter(here)), target: asks && !before ? g.target : 0, planned: sum(planned.filter(here)) };
  };
  const months = periods.map((p, i): GoalMonth => {
    const c = { ...cell(p, g.cadence === 'month'), month: p.month! };
    return g.cadence === 'day' ? { ...c, done: tally[i]?.done ?? 0, target: tally[i]?.due ?? 0, planned: 0 } : c;
  });
  const cells = period?.kind === 'year' && repeats(g.cadence) && g.cadence !== 'month' ? periodsIn(period.year, g.cadence).map((p) => cell(p, true)) : months;
  if (g.cadence === 'day') return { tasks, steps, months, cells, done: months.reduce((n, m) => n + m.done, 0), target: months.reduce((n, m) => n + m.target, 0) };
  if (g.cadence !== 'once') return { tasks, steps, months, cells, done: cells.reduce((n, m) => n + Math.min(m.done, m.target), 0), target: cells.reduce((n, m) => n + m.target, 0) };
  return { tasks, steps, months, cells, done: sum(doneTasks), target: g.target };
}

/** The line `+1` writes on: today's own tally of this goal, as opposed to a task planned with words of its own. */
export function tallyLineOn(snap: Snapshot, g: Goal, date: IsoDate, text = goalTaskText(g.text)): Task | undefined {
  return tasksOfGoal(snap, g).find((t) => t.origin === 'daily' && t.status === 'done' && !t.recurrence && t.noteDate === date && splitItemCount(t.text).text === text);
}
