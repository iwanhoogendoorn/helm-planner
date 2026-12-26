/**
 * Move a goal, a sub-goal or a loose task: to one week, month, quarter, half year or year, to a list that
 * repeats, to a list of the year, or under another goal. One click moves it; what it is on now is marked.
 */
import { Modal } from 'obsidian';
import type { Goal, Task } from '../../core/types';
import { GOAL_REPEATS, REPEAT_HEADINGS, YEAR_HEADING, goalTaskText } from '../../core/goals';
import { MONTH_SHORT } from '../../core/dates';
import { parsePeriod, periodsIn, type AnyPeriodKind, type Period } from '../../core/periods';
import { shortLabel } from '../../core/label';
import { defaultGoalYear } from '../../data/goalBoard';
import type { GoalPlace } from '../../data/mutations';
import { button, h, iconButton } from '../dom';
import type { UiContext } from '../context';
import { pickGoal } from '../menus';

const KINDS: [AnyPeriodKind, string][] = [['week', 'Week'], ['month', 'Month'], ['quarter', 'Quarter'], ['half', 'Half year'], ['year', 'Year']];
const short = (p: Period): string => p.kind === 'week' ? `W${p.week}` : p.kind === 'month' ? MONTH_SHORT[p.month! - 1]! : p.kind === 'quarter' ? `Q${p.quarter}` : p.kind === 'half' ? `H${p.half}` : String(p.year);

export function openMoveGoal(ctx: UiContext, what: { goal?: Goal; task?: Task; year?: number }): void {
  const today = ctx.today();
  const g = what.goal;
  const at = g ? parsePeriod(g.periodKey) : undefined;
  let year = what.year ?? at?.year ?? defaultGoalYear(ctx.index.snapshot, today);
  let kind: AnyPeriodKind = at && at.kind !== 'year' ? at.kind : 'week';

  const m = new Modal(ctx.app);
  m.titleEl.setText(g ? 'Move this goal' : 'Make this a goal');
  const root = m.contentEl;
  root.addClass('helm-modal', 'helm-move-goal');
  const go = (to: GoalPlace): void => { m.close(); void ctx.run('Move goal', () => ctx.mutations.moveGoal(g?.id ?? what.task!.key, to, { year })); };
  const option = (label: string, active: boolean, to: () => void, title = ''): HTMLElement => h('button', { cls: ['helm-tag-toggle', active && 'is-active'], text: label, title, attr: { 'aria-pressed': String(active) }, onClick: to });

  const body = h('div', {});
  const draw = (): void => {
    const kinds = h('div', { cls: 'helm-segmented' }, ...KINDS.map(([k, label]) => h('button', { cls: ['helm-seg', kind === k && 'is-active'], text: label, attr: { 'aria-pressed': String(kind === k) }, onClick: () => { kind = k; draw(); } })));
    const periods = kind === 'year' ? [year - 1, year, year + 1, year + 2].flatMap((y) => periodsIn(y, 'year')) : periodsIn(year, kind);
    const open = periods.filter((p) => p.end >= today);
    const own = [...new Set(ctx.index.allGoals().filter((x) => x.cadence === 'once' && x.group && parsePeriod(x.periodKey)?.year === year).map((x) => x.group!))];
    const once = g?.cadence === 'once' && !g.nested && at?.kind === 'year';
    const parts: (HTMLElement | null)[] = [
      h('div', { cls: 'helm-move-goal-head' }, h('h4', { text: 'Once, in' }), h('span', { cls: 'helm-spacer' }), iconButton('chevron-left', 'Previous year', () => { year--; draw(); }), h('strong', { text: String(year) }), iconButton('chevron-right', 'Next year', () => { year++; draw(); })),
      kinds,
      h('div', { cls: ['helm-move-goal-periods', `is-${kind}`] }, ...open.map((p) => option(short(p), p.key === at?.key && g?.cadence === 'once', () => go({ period: p.key }), `${p.label}: ${p.start} to ${p.end}`))),
      open.length === 0 ? h('div', { cls: 'helm-hint', text: `${year} is over.` }) : null,
      h('h4', { text: 'Again and again' }),
      h('div', { cls: 'helm-row helm-move-goal-row' }, ...GOAL_REPEATS.map((c) => option(REPEAT_HEADINGS[c], g?.cadence === c, () => go({ every: c })))),
      h('div', { cls: 'helm-hint', text: 'Every day is scored by a habit: link one or make one after the move.' }),
      h('h4', { text: `On a list of ${year}` }),
      h('div', { cls: 'helm-row helm-move-goal-row' }, option(YEAR_HEADING, once && !g?.group, () => go({ list: null })), ...own.map((l) => option(l, once && g?.group === l, () => go({ list: l })))),
      h('h4', { text: 'Part of another goal' }),
      h('div', { cls: 'helm-row helm-move-goal-row' },
        button('Choose the goal…', { icon: 'target', onClick: () => { m.close(); pickGoal(ctx, (x) => { if (x) go({ parent: x.key }); }, { not: (x) => x.key === g?.key }); } }),
        g?.parentId ? button('Make it a goal of its own', { icon: 'corner-left-up', onClick: () => go({ parent: null }) }) : null)];
    body.replaceChildren(...parts.filter((x): x is HTMLElement => x !== null));
  };
  root.append(h('div', { cls: 'helm-goal-plan-title', text: shortLabel(goalTaskText(g?.text ?? what.task!.text), 90) }), body,
    h('div', { cls: 'helm-modal-buttons' }, h('span', { cls: 'helm-spacer' }), button('Cancel', { onClick: () => m.close() })));
  draw();
  m.open();
  ctx.trackModal(m);
}
