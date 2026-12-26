/**
 * What a goal has to show for itself, counted from the notes: tasks that carry `[goal:: gol-…]`, the habit
 * behind a daily goal, and the goal's own checkbox. Nothing is stored apart from those lines.
 */
import type { Goal, IsoDate, Snapshot, Task } from '../core/types';
import { splitItemCount } from '../core/habit';
import { goalTaskText } from '../core/goals';
import { monthPeriod, parsePeriod, periodContains, type Period } from '../core/periods';
import { habitTally } from './habits';

export interface GoalMonth {
  /** `2027-03`. */
  key: string;
  month: number;
  /** `before`: the goal had not started yet. */
  state: 'before' | 'past' | 'now' | 'future';
  /** Daily goals: days done. Others: times done (a task named `… ×3` counts three times). */
  done: number;
  /** Daily goals: days due so far. Monthly goals: how many the month asks for. Otherwise 0. */
  target: number;
  /** Times still planned in the month. */
  planned: number;
}

export interface GoalNumbers {
  /** Tasks that count towards the goal, by date; the undated ones last. */
  tasks: Task[];
  months: GoalMonth[];
  /** Day: days done / due so far. Month: capped per month, over the year. Once: times done / asked for. */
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
  const inPeriod = (t: Task): boolean => { const d = goalTaskDate(t); return d !== undefined && period !== undefined && periodContains(period, d); };
  const doneTasks = tasks.filter((t) => t.status === 'done' && inPeriod(t));
  const planned = tasks.filter((t) => openTask(t) && inPeriod(t));
  const sum = (ts: Task[]): number => ts.reduce((n, t) => n + timesOf(t), 0);
  const periods: Period[] = period?.kind === 'year' ? Array.from({ length: 12 }, (_, i) => monthPeriod(period.year, i + 1)) : [];
  const habit = g.cadence === 'day' && g.habitId ? snap.habits.get(g.habitId) : undefined;
  const tally = habit ? habitTally(habit, snap.completions, periods.map((p) => ({ from: g.start && g.start > p.start ? g.start : p.start, to: p.end })), today) : [];
  const months = periods.map((p, i): GoalMonth => {
    const before = g.start !== undefined && g.start > p.end;
    const base = { key: p.key, month: p.month!, state: before ? 'before' as const : p.end < today ? 'past' as const : p.start > today ? 'future' as const : 'now' as const };
    const here = (t: Task): boolean => periodContains(p, goalTaskDate(t)!);
    if (g.cadence === 'day') return { ...base, done: tally[i]?.done ?? 0, target: tally[i]?.due ?? 0, planned: 0 };
    return { ...base, done: sum(doneTasks.filter(here)), target: g.cadence === 'month' && !before ? g.target : 0, planned: sum(planned.filter(here)) };
  });
  if (g.cadence === 'day') return { tasks, months, done: months.reduce((n, m) => n + m.done, 0), target: months.reduce((n, m) => n + m.target, 0) };
  if (g.cadence === 'month') return { tasks, months, done: months.reduce((n, m) => n + Math.min(m.done, m.target), 0), target: months.reduce((n, m) => n + m.target, 0) };
  return { tasks, months, done: sum(doneTasks), target: g.target };
}

/** The line `+1` writes on: today's own tally of this goal, as opposed to a task planned with words of its own. */
export function tallyLineOn(snap: Snapshot, g: Goal, date: IsoDate, text = goalTaskText(g.text)): Task | undefined {
  return tasksOfGoal(snap, g).find((t) => t.origin === 'daily' && t.status === 'done' && !t.recurrence && t.noteDate === date && splitItemCount(t.text).text === text);
}
