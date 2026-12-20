// @vitest-environment jsdom
/** Subtasks on the calendar: a count on the block, the steps under it, each ticked in one click. */
import { describe, expect, it } from 'vitest';
import { TODAY } from '../data/fixture';
import { ctxFor } from './helpers';
import { renderCalendar } from '../../src/ui/tabs/calendar';
import { stepsOf } from '../../src/ui/calendarSteps';
import type { Task } from '../../src/core/types';

const render = (fn: (root: HTMLElement) => void): HTMLElement => { const root = document.createElement('div'); fn(root); document.body.appendChild(root); return root; };
const state = (over: Record<string, unknown> = {}): Parameters<typeof renderCalendar>[2] =>
  ({ scope: 'day', anchor: TODAY, collapsed: new Map(), view: 'calendar', ...over }) as Parameters<typeof renderCalendar>[2];
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
const box = (root: HTMLElement, text: string): HTMLElement => [...root.querySelectorAll<HTMLElement>('.helm-cal-event')].find((b) => b.querySelector('.helm-cal-event-title')?.textContent?.includes(text))!;

async function withSteps(fields: Record<string, unknown> = {}): Promise<{ ctx: Awaited<ReturnType<typeof ctxFor>>['ctx']; parent: () => Task }> {
  const { ctx, m } = await ctxFor();
  await m.addTask({ text: 'Move house', date: TODAY, part: 'morning', fields });
  const parent = (): Task => ctx.index.allTasks().find((t) => t.text.includes('Move house') && t.origin !== 'daily-mirror')!;
  await m.addTask({ text: 'Book the van', parentKey: parent().key });
  await m.addTask({ text: 'Pack the books', parentKey: parent().key });
  return { ctx, parent };
}

describe('subtasks on the calendar', () => {
  it('a timed block shows its count and its steps', async () => {
    const { ctx } = await withSteps({ time: { start: '10:00', end: '12:00' } });
    const root = render((r) => renderCalendar(ctx, r, state()));
    const b = box(root, 'Move house');
    expect(b.classList.contains('has-steps')).toBe(true);
    expect(b.querySelector('.helm-cal-steps-chip')?.textContent).toBe('0/2');
    expect([...b.querySelectorAll('.helm-cal-step-text')].map((e) => e.textContent)).toEqual(['Book the van', 'Pack the books']);
  });

  it('one click on a step’s check finishes that step, not the task', async () => {
    const { ctx, parent } = await withSteps({ time: { start: '10:00', end: '12:00' } });
    let root = render((r) => renderCalendar(ctx, r, state()));
    box(root, 'Move house').querySelector<HTMLElement>('.helm-cal-step-check')!.click();
    await settle();
    expect(stepsOf(ctx, parent()).map((s) => s.status)).toEqual(['done', 'todo']);
    expect(parent().status).toBe('todo');
    root = render((r) => renderCalendar(ctx, r, state()));
    expect(box(root, 'Move house').querySelector('.helm-cal-steps-chip')?.textContent).toBe('1/2');
  });

  it('an untimed task on the all-day row lists its steps too', async () => {
    const { ctx } = await withSteps();
    const root = render((r) => renderCalendar(ctx, r, state()));
    const b = box(root, 'Move house');
    expect(b.classList.contains('is-compact')).toBe(true);
    expect(b.querySelectorAll('.helm-cal-step')).toHaveLength(2);
  });

  it('a project task planned onto a day shows the project line’s steps', async () => {
    const { ctx, m } = await ctxFor();
    const p = ctx.index.allProjects()[0]!;
    await m.addTask({ text: 'Draft the outline', projectId: p.id });
    const src = (): Task => ctx.index.allTasks().find((t) => t.text.includes('Draft the outline') && t.origin !== 'daily-mirror')!;
    await m.addTask({ text: 'Collect notes', parentKey: src().key });
    await m.schedule(src().key, TODAY, 'morning');
    const root = render((r) => renderCalendar(ctx, r, state()));
    const b = box(root, 'Draft the outline');
    expect(b).toBeTruthy();
    expect(b.querySelector('.helm-cal-steps-chip')?.textContent).toBe('0/1');
    expect(b.querySelector('.helm-cal-step-text')?.textContent).toBe('Collect notes');
  });

  it('the month view counts them', async () => {
    const { ctx } = await withSteps();
    const root = render((r) => renderCalendar(ctx, r, state({ scope: 'month' })));
    const item = [...root.querySelectorAll<HTMLElement>('.helm-month-item')].find((e) => e.textContent?.includes('Move house'))!;
    expect(item.querySelector('.helm-cal-steps-chip')?.textContent).toBe('0/2');
  });
});
