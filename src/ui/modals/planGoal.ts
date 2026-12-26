/**
 * Put a goal on the calendar: click one day or several, let it repeat from a start date, or give the goal
 * itself a start and a target date. Every task made here names the goal, so ticking it moves the goal along.
 */
import { Modal, Notice } from 'obsidian';
import type { Goal, IsoDate } from '../../core/types';
import { DAY_PARTS, PART_LABEL, type DayPart } from '../../core/dailyNote';
import { MONTH_NAMES, WEEKDAY_NAMES, WEEKDAY_SHORT, addDays, humanDate, isIsoDate, isoWeekday, startOfWeek } from '../../core/dates';
import { goalMinutes, goalTaskText } from '../../core/goals';
import { monthPeriod, parsePeriod, periodOf } from '../../core/periods';
import { formatRecurrence, nextOccurrence, occursOn, parseRecurrence } from '../../core/recurrence';
import { goalNumbers, goalTaskDate } from '../../data/goals';
import { spreadDays } from '../../data/goalBoard';
import { shortLabel } from '../../core/label';
import { button, h, iconButton, setShown } from '../dom';
import { effortField, linkTimes } from '../fields';
import type { UiContext } from '../context';

export type PlanGoalMode = 'days' | 'repeat' | 'dates';

export function openPlanGoal(ctx: UiContext, goal: Goal, opts: { mode?: PlanGoalMode; month?: number } = {}): void {
  const today = ctx.today();
  const year = parsePeriod(goal.periodKey)?.year ?? Number(today.slice(0, 4));
  const numbers = goalNumbers(ctx.index.snapshot, goal, today);
  const taken = new Set(numbers.tasks.map(goalTaskDate).filter((d): d is IsoDate => d !== undefined));
  // Open on the month asked for, else where the goal can begin: today, its start date, or its year.
  const earliest = [today, goal.start ?? '', `${year}-01-01`].sort().pop()!;
  let shown = opts.month ? monthPeriod(year, opts.month) : periodOf(earliest, 'month');
  if (shown.end < today) shown = periodOf(today, 'month');
  let mode: PlanGoalMode = opts.mode ?? 'days';
  const picked = new Set<IsoDate>();

  const m = new Modal(ctx.app);
  m.titleEl.setText('Plan this goal');
  const root = m.contentEl;
  root.addClass('helm-modal', 'helm-plan-goal');

  const tabs = h('div', { cls: 'helm-segmented' });
  const text = h('input', { cls: 'helm-input-wide', attr: { type: 'text', value: goalTaskText(goal.text) } });

  // ── On days ──
  const grid = h('div', { cls: 'helm-goal-cal' });
  const left = (): number => { const s = numbers.months.find((x) => x.key === shown.key); return Math.max(0, (goal.cadence === 'month' ? goal.target : 1) - (s?.done ?? 0) - (s?.planned ?? 0) - [...picked].filter((d) => d >= shown.start && d <= shown.end).length); };
  const toggle = (d: IsoDate): void => { if (picked.has(d)) picked.delete(d); else picked.add(d); draw(); };
  const drawGrid = (): void => {
    const ws = ctx.settings().weekStartsOn;
    const first = startOfWeek(shown.start, ws);
    const cells: HTMLElement[] = [];
    for (let i = 0; i < 7; i++) cells.push(h('span', { cls: 'helm-goal-cal-wd', text: WEEKDAY_SHORT[isoWeekday(addDays(first, i)) - 1]! }));
    for (let d = first; d <= shown.end || isoWeekday(d) !== isoWeekday(first); d = addDays(d, 1)) {
      const out = d < shown.start || d > shown.end;
      cells.push(out ? h('span') : h('button', { cls: ['helm-goal-cal-day', picked.has(d) && 'is-picked', d === today && 'is-today', taken.has(d) && 'is-taken'], text: String(Number(d.slice(8))), title: taken.has(d) ? 'Already on this day' : '', attr: { disabled: d < today, 'aria-pressed': String(picked.has(d)), 'aria-label': humanDate(d, today, { year: true }) }, onClick: () => toggle(d) }));
    }
    const n = left();
    const step = (by: number): void => { shown = periodOf(by < 0 ? addDays(shown.start, -1) : addDays(shown.end, 1), 'month'); draw(); };
    const back = iconButton('chevron-left', 'Previous month', () => step(-1));
    back.disabled = shown.start <= today;
    grid.replaceChildren(
      h('div', { cls: 'helm-goal-cal-head' }, back, h('strong', { text: shown.label }), iconButton('chevron-right', 'Next month', () => step(1)), h('span', { cls: 'helm-spacer' }),
        goal.cadence === 'month' && n > 0 ? button(`Spread ${n} over ${MONTH_NAMES[shown.month! - 1]}`, { icon: 'wand-2', onClick: () => { for (const d of spreadDays(shown, n, today, [...taken, ...picked])) picked.add(d); draw(); } }) : null),
      h('div', { cls: 'helm-goal-cal-grid' }, ...cells));
  };

  // ── Repeating ──
  let freq: 'week' | 'month' = goal.cadence === 'month' ? 'month' : 'week';
  let interval = 1;
  const weekdays = new Set<number>([isoWeekday(earliest)]);
  const monthDays = new Set<number>(spreadDays(monthPeriod(year, 1), goal.cadence === 'month' ? Math.min(goal.target, 8) : 1, '0000-00-00', []).map((d) => Number(d.slice(8))));
  const from = h('input', { attr: { type: 'date', value: earliest, min: today } });
  const repeat = h('div', { cls: 'helm-goal-repeat' });
  const phrase = (): string => {
    const days = [...(freq === 'week' ? weekdays : monthDays)].sort((a, b) => a - b);
    const every = interval === 1 ? `every ${freq}` : `every ${interval} ${freq}s`;
    if (days.length === 0) return '';
    return freq === 'week' ? `${every} on ${days.map((d) => WEEKDAY_NAMES[d - 1]).join(', ')}` : `${every} on the ${days.join(', ')}`;
  };
  const drawRepeat = (): void => {
    const set = freq === 'week' ? weekdays : monthDays;
    const opt = (n: number, label: string): HTMLElement => h('button', { cls: ['helm-tag-toggle', set.has(n) && 'is-active'], text: label, attr: { 'aria-pressed': String(set.has(n)) }, onClick: () => { if (set.has(n)) set.delete(n); else set.add(n); draw(); } });
    const every = h('select', { attr: { 'aria-label': 'How often' }, onChange: () => { const [f, n] = every.value.split(':'); freq = f as 'week' | 'month'; interval = Number(n); draw(); } },
      ...([['week:1', 'Every week'], ['week:2', 'Every 2 weeks'], ['month:1', 'Every month'], ['month:2', 'Every 2 months'], ['month:3', 'Every 3 months']] as const).map(([v, label]) => h('option', { text: label, attr: { value: v, selected: v === `${freq}:${interval}` } })));
    const p = phrase();
    const start = isIsoDate(from.value) ? from.value : earliest;
    const rule = p ? parseRecurrence(p) : undefined;
    const first = rule?.parsed ? (occursOn(rule, start, start) ? start : nextOccurrence(rule, start, start)) : undefined;
    repeat.replaceChildren(
      h('div', { cls: 'helm-grid2' }, h('label', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Repeats' }), every), h('label', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'From' }), from)),
      h('div', { cls: ['helm-goal-daypick', `is-${freq}`] }, ...(freq === 'week' ? WEEKDAY_SHORT.map((w, i) => opt(i + 1, w)) : Array.from({ length: 31 }, (_, i) => opt(i + 1, String(i + 1))))),
      h('div', { cls: 'helm-hint', text: rule && first ? `Repeats ${formatRecurrence(rule)}, first on ${humanDate(first, today, { year: true })}. The next turn appears when you tick this one.` : 'Pick at least one day.' }));
  };
  from.addEventListener('change', () => draw());

  // ── Dates of the goal itself ──
  const start = h('input', { attr: { type: 'date', value: goal.start ?? '' } });
  const due = h('input', { attr: { type: 'date', value: goal.due ?? '' } });
  const dates = h('div', {}, h('div', { cls: 'helm-grid2' },
    h('label', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Start on' }), start),
    h('label', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Reach it by' }), due)),
    h('div', { cls: 'helm-hint', text: goal.cadence === 'once' ? 'These go on the goal itself. No task is planned.' : 'Months before the start do not count against you.' }));

  // ── What the tasks carry ──
  let part: DayPart = 'anytime';
  const partSel = h('select', { attr: { 'aria-label': 'Part of the day' }, onChange: () => { part = partSel.value as DayPart; } }, ...DAY_PARTS.map((p) => h('option', { text: PART_LABEL[p], attr: { value: p, selected: p === 'anytime' } })));
  const t0 = h('input', { attr: { type: 'time', 'aria-label': 'Start time' } });
  const t1 = h('input', { attr: { type: 'time', 'aria-label': 'End time' } });
  const effort = effortField(goalMinutes(goal.text));
  linkTimes(t0, t1, effort);
  const extras = h('div', {},
    h('label', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Task' }), text),
    h('div', { cls: 'helm-grid3' },
      h('label', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Part of the day' }), partSel),
      h('div', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Time' }), h('div', { cls: 'helm-row' }, t0, t1)),
      h('div', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Effort' }), effort.el)));

  const ok = button('Plan', { primary: true, onClick: () => void save() });
  const save = async (): Promise<void> => {
    if (mode === 'dates') {
      if (start.value && due.value && due.value < start.value) { ctx.notify('The target date is before the start.'); return; }
      m.close();
      await ctx.run('Goal dates', () => ctx.mutations.setGoalDates(goal.key, { start: start.value || null, due: due.value || null }));
      return;
    }
    const time = /^\d{2}:\d{2}$/.test(t0.value) ? { start: t0.value, ...(/^\d{2}:\d{2}$/.test(t1.value) ? { end: t1.value } : {}) } : undefined;
    const base = { text: text.value, ...(time ? { time } : {}), ...(part !== 'anytime' ? { part } : {}), ...(effort.get() ? { effortMinutes: effort.get()! } : {}) };
    m.close();
    await ctx.run('Plan goal', async () => {
      const n = await ctx.mutations.planGoal(goal.key, mode === 'repeat' ? { ...base, recurrence: phrase(), start: isIsoDate(from.value) ? from.value : earliest } : { ...base, dates: [...picked] });
      new Notice(mode === 'repeat' ? `Planned: ${phrase()}.` : `Planned on ${n} day${n === 1 ? '' : 's'}.`);
    });
  };

  const draw = (): void => {
    tabs.replaceChildren(...([['days', 'On days'], ['repeat', 'Repeat'], ['dates', 'Start and target']] as const).filter(([k]) => goal.cadence !== 'day' || k === 'dates').map(([k, label]) => h('button', { cls: ['helm-seg', mode === k && 'is-active'], text: label, attr: { 'aria-pressed': String(mode === k) }, onClick: () => { mode = k; draw(); } })));
    setShown(grid, mode === 'days'); setShown(repeat, mode === 'repeat'); setShown(dates, mode === 'dates'); setShown(extras, mode !== 'dates');
    drawGrid(); drawRepeat();
    ok.disabled = mode === 'days' ? picked.size === 0 : mode === 'repeat' ? phrase() === '' : false;
    ok.lastElementChild!.textContent = mode === 'dates' ? 'Save' : mode === 'repeat' ? 'Plan the repeat' : picked.size === 0 ? 'Pick a day' : `Plan ${picked.size} day${picked.size === 1 ? '' : 's'}`;
  };
  root.append(h('div', { cls: 'helm-goal-plan-title', text: shortLabel(goal.text, 90) }), tabs, grid, repeat, dates, extras,
    h('div', { cls: 'helm-modal-buttons' }, h('span', { cls: 'helm-spacer' }), button('Cancel', { onClick: () => m.close() }), ok));
  if (goal.cadence === 'day') mode = 'dates';
  draw();
  m.open();
  ctx.trackModal(m);
}
