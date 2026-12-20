// @vitest-environment jsdom
/** The calendar's Full Calendar-style moves (resize, all-day ↔ timed, month drag) and its colours. */
import { describe, expect, it } from 'vitest';
import { TODAY } from '../data/fixture';
import { ctxFor } from './helpers';
import { renderCalendar } from '../../src/ui/tabs/calendar';
import { eventColor, tagsOf, textOn } from '../../src/core/eventColor';
import type { Task } from '../../src/core/types';

const render = (fn: (root: HTMLElement) => void): HTMLElement => { const root = document.createElement('div'); fn(root); document.body.appendChild(root); return root; };
const state = (over: Record<string, unknown> = {}): Parameters<typeof renderCalendar>[2] =>
  ({ scope: 'day', anchor: TODAY, collapsed: new Map(), view: 'calendar', ...over }) as Parameters<typeof renderCalendar>[2];
const rect = (top: number, height: number) => () => ({ top, left: 0, bottom: top + height, right: 100, width: 100, height, x: 0, y: top, toJSON: () => ({}) });
const at = (type: string, y: number): PointerEvent => { const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }) as PointerEvent; Object.defineProperty(ev, 'clientY', { value: y }); Object.defineProperty(ev, 'pointerId', { value: 1 }); return ev; };
const find = (ctx: Awaited<ReturnType<typeof ctxFor>>['ctx'], text: string): Task => ctx.index.allTasks().find((t) => t.text.includes(text))!;

describe('Calendar: resizing a block', () => {
  it('pulling the bottom edge changes when it ends, snapped to the quarter hour', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Standup', date: TODAY, part: 'morning', fields: { time: { start: '09:00', end: '09:30' } } });
    const root = render((r) => renderCalendar(ctx, r, state()));
    const col = root.querySelector<HTMLElement>('.helm-cal-col')!;
    col.getBoundingClientRect = rect(0, 24 * 56);
    const box = [...root.querySelectorAll<HTMLElement>('.helm-cal-event.is-placed')].find((b) => b.textContent?.includes('Standup'))!;
    const handle = box.querySelector<HTMLElement>('.helm-cal-resize')!;
    expect(handle).toBeTruthy();

    handle.dispatchEvent(at('pointerdown', 9.5 * 56));
    handle.dispatchEvent(at('pointermove', 10.2 * 56));          // 10:12 → snaps to 10:15
    expect(box.dataset.resizeLabel).toBe('09:00–10:15');
    expect(box.style.height).toBe(`${1.25 * 56 - 2}px`);
    handle.dispatchEvent(at('pointerup', 10.2 * 56));
    await new Promise((r) => setTimeout(r, 0));
    expect(find(ctx, 'Standup').time).toEqual({ start: '09:00', end: '10:15' });
    // Never shorter than a quarter: pulled above its own start it stays fifteen minutes long.
  });

  it('cannot end before it starts', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Budget huddle', date: TODAY, part: 'morning', fields: { time: { start: '11:00', end: '12:00' } } });
    const root = render((r) => renderCalendar(ctx, r, state()));
    const col = root.querySelector<HTMLElement>('.helm-cal-col')!;
    col.getBoundingClientRect = rect(0, 24 * 56);
    const box = [...root.querySelectorAll<HTMLElement>('.helm-cal-event.is-placed')].find((b) => b.textContent?.includes('Budget huddle'))!;
    const handle = box.querySelector<HTMLElement>('.helm-cal-resize')!;
    handle.dispatchEvent(at('pointerdown', 12 * 56));
    handle.dispatchEvent(at('pointermove', 8 * 56));
    handle.dispatchEvent(at('pointerup', 8 * 56));
    await new Promise((r) => setTimeout(r, 0));
    expect(find(ctx, 'Budget huddle').time).toEqual({ start: '11:00', end: '11:15' });
  });

  it('a finished task has no handle', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Old call', date: TODAY, part: 'morning', fields: { time: { start: '08:00', end: '08:30' } } });
    await m.setStatus(find(ctx, 'Old call').key, 'done');
    const root = render((r) => renderCalendar(ctx, r, state()));
    const box = [...root.querySelectorAll<HTMLElement>('.helm-cal-event')].find((b) => b.textContent?.includes('Old call'))!;
    expect(box.querySelector('.helm-cal-resize')).toBeNull();
  });
});

describe('Calendar: timed ↔ all-day', () => {
  it('dropping a timed block on the all-day row takes its hour off', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Dentist', date: TODAY, part: 'afternoon', fields: { time: { start: '14:00', end: '15:00' } } });
    const root = render((r) => renderCalendar(ctx, r, state()));
    const cell = root.querySelector<HTMLElement>('.helm-cal-allday-cell')!;
    const key = find(ctx, 'Dentist').key;
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['text/helm-task'], getData: (k: string) => (k === 'text/helm-task' ? key : '') } });
    cell.dispatchEvent(drop);
    await new Promise((r) => setTimeout(r, 0));
    const t = find(ctx, 'Dentist');
    expect(t.time).toBeUndefined();
    expect(t.noteDate ?? t.scheduled).toBe(TODAY);
  });
});

describe('Calendar: month lines can be picked up', () => {
  it('each task in a month cell is draggable', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Pay rent', date: TODAY });
    const root = render((r) => renderCalendar(ctx, r, state({ scope: 'month', view: 'list' })));
    const item = [...root.querySelectorAll<HTMLElement>('.helm-month-item')].find((i) => i.textContent?.includes('Pay rent'))!;
    expect(item.getAttribute('draggable')).toBe('true');
  });
});

describe('Calendar colours', () => {
  it('reads tags out of the text', () => {
    expect(tagsOf('Call Bob #meeting and #work/oracle, not a#hash')).toEqual(['meeting', 'work/oracle']);
  });

  it('a tag colour wins over a project colour, which wins over the tone', () => {
    const colors = { tags: { meeting: '#0090ff' }, projects: { p1: '#e5484d' }, style: 'tinted' as const };
    const t = (text: string, projectId?: string) => ({ text, ...(projectId ? { projectId, projectTitle: 'Book' } : {}) }) as Task;
    expect(eventColor(t('Sync #meeting', 'p1'), colors)?.color).toBe('#0090ff');
    expect(eventColor(t('Draft chapter', 'p1'), colors)).toEqual({ color: '#e5484d', source: 'project', name: 'Book' });
    expect(eventColor(t('Groceries'), colors)).toBeUndefined();
  });

  it('picks black or white text, whichever reads', () => {
    expect(textOn('#ffc53d')).toBe('#000000');   // yellow
    expect(textOn('#8e4ec6')).toBe('#ffffff');   // purple
    expect(textOn('#0090ff')).toBe('#000000');   // a bright blue still reads better with black
  });

  it('paints the block on the grid, solid with readable text when asked', async () => {
    const { ctx, m, settings } = await ctxFor();
    settings.calendarColors = { tags: { meeting: '#8e4ec6' }, projects: {}, style: 'solid' };
    await m.addTask({ text: 'Planning #meeting', date: TODAY, part: 'morning', fields: { time: { start: '10:00', end: '11:00' } } });
    const root = render((r) => renderCalendar(ctx, r, state()));
    const box = [...root.querySelectorAll<HTMLElement>('.helm-cal-event')].find((b) => b.textContent?.includes('Planning'))!;
    expect(box.classList.contains('has-color')).toBe(true);
    expect(box.classList.contains('is-solid')).toBe(true);
    expect(box.style.getPropertyValue('--ev-color')).toBe('#8e4ec6');
    expect(box.style.getPropertyValue('--ev-text')).toBe('#ffffff');
  });
});
