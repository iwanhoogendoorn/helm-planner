/**
 * A task's subtasks on the calendar: a "1/3" chip on every block, and — on a block with the room, and
 * on the all-day row — the steps themselves, each with its own check. A line mirrored onto a day has no
 * children of its own; its steps are the source task's.
 */
import type { Task } from '../core/types';
import { plainLabel } from '../core/label';
import { h, icon } from './dom';
import type { UiContext } from './context';
import { isOpen as isOpenStep } from '../data/planner';

export function stepsOf(ctx: Pick<UiContext, 'index'>, t: Task): Task[] {
  const src = t.childKeys.length === 0 && t.mirrorOf ? ctx.index.task(t.mirrorOf) ?? t : t;
  return src.childKeys
    .map((k) => ctx.index.task(k))
    .filter((s): s is Task => s !== undefined && plainLabel(s.text).trim() !== '');
}

/** "1/3": done out of all, green once every step is done. Nothing for a task without steps. */
export function stepsChip(steps: Task[]): HTMLElement | null {
  if (steps.length === 0) return null;
  const done = steps.filter((s) => s.status === 'done').length;
  return h('span', {
    cls: ['helm-cal-steps-chip', done === steps.length && 'is-complete'],
    title: `${done} of ${steps.length} subtasks done`,
  }, icon('list-checks'), h('span', { text: `${done}/${steps.length}` }));
}

/** The steps, one per line, each ticked in one click; a click on a step's text opens it. */
export function stepsList(ctx: UiContext, steps: Task[], open: (t: Task) => void): HTMLElement | null {
  if (steps.length === 0) return null;
  return h('ul', { cls: 'helm-cal-steps' }, ...steps.map((s) => {
    const done = !isOpenStep(s);
    return h('li', { cls: ['helm-cal-step', done && 'is-done'], attr: { 'data-key': s.key } },
      h('button', {
        cls: ['helm-cal-check', 'helm-cal-step-check', done && 'is-done'],
        attr: { 'aria-label': `${done ? 'Open again' : 'Mark done'}: ${plainLabel(s.text)}`, draggable: 'false' },
        onClick: (ev) => { ev.stopPropagation(); void ctx.run(done ? 'Reopen' : 'Done', () => ctx.mutations.setStatus(s.key, done ? 'todo' : 'done')); },
      }, done ? icon('check') : null),
      h('span', {
        cls: 'helm-cal-step-text', text: plainLabel(s.text),
        onClick: (ev) => { ev.stopPropagation(); open(s); },
      }),
    );
  }));
}
