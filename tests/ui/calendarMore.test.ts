// @vitest-environment jsdom
/** Calendar round two: the check on a block, the series question, the backlog, filters, feeds, status bar. */
import { describe, expect, it } from 'vitest';
import { Modal } from '../stubs/obsidian';
import { TODAY } from '../data/fixture';
import { ctxFor } from './helpers';
import { renderCalendar } from '../../src/ui/tabs/calendar';
import { passes } from '../../src/ui/calendarExtras';
import { ExternalCalendars, externalTask } from '../../src/data/external';
import { blocksOf, dueReminders, nowLine } from '../../src/data/nowNext';
import type { Task } from '../../src/core/types';

const render = (fn: (root: HTMLElement) => void): HTMLElement => { const root = document.createElement('div'); fn(root); document.body.appendChild(root); return root; };
const state = (over: Record<string, unknown> = {}): Parameters<typeof renderCalendar>[2] =>
  ({ scope: 'day', anchor: TODAY, collapsed: new Map(), view: 'calendar', ...over }) as Parameters<typeof renderCalendar>[2];
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const find = (ctx: Awaited<ReturnType<typeof ctxFor>>['ctx'], text: string): Task => ctx.index.allTasks().find((t) => t.text.includes(text))!;
const box = (root: HTMLElement, text: string): HTMLElement => [...root.querySelectorAll<HTMLElement>('.helm-cal-event')].find((b) => b.textContent?.includes(text))!;
const dropEv = (keys: string, y?: number): Event => {
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: { types: ['text/helm-task'], getData: (k: string) => (k === 'text/helm-task' ? keys : '') } });
  if (y !== undefined) Object.defineProperty(ev, 'clientY', { value: y });
  return ev;
};

describe('a check on every block', () => {
  it('one click marks it done, and another opens it again', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Call the bank', date: TODAY, part: 'morning', fields: { time: { start: '10:00', end: '10:30' } } });
    let root = render((r) => renderCalendar(ctx, r, state()));
    box(root, 'Call the bank').querySelector<HTMLElement>('.helm-cal-check')!.click();
    await flush();
    expect(find(ctx, 'Call the bank').status).toBe('done');
    expect(Modal.last?.opened ?? false).toBe(false);                     // the editor did not open
    root = render((r) => renderCalendar(ctx, r, state()));
    box(root, 'Call the bank').querySelector<HTMLElement>('.helm-cal-check')!.click();
    await flush();
    expect(find(ctx, 'Call the bank').status).toBe('todo');
  });
});

describe('moving one turn of a repeating task asks about the series', () => {
  it('“Only this one” moves the turn; the rule stays', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Weekly sync 🔁 every week', date: TODAY, part: 'morning', fields: { time: { start: '09:00', end: '09:30' } } });
    const t = find(ctx, 'Weekly sync');
    expect(t.recurrence?.parsed).toBeTruthy();
    const root = render((r) => renderCalendar(ctx, r, state()));
    const col = root.querySelector<HTMLElement>('.helm-cal-col')!;
    col.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 1344, right: 100, width: 100, height: 1344, x: 0, y: 0, toJSON: () => ({}) });
    col.dispatchEvent(dropEv(t.key, 11 * 56));
    await flush();
    const ask = Modal.last!;
    expect(ask.titleEl.textContent).toContain('Weekly sync');
    const btn = [...ask.contentEl.querySelectorAll('button')].find((b) => b.textContent?.includes('Only this one'))!;
    btn.click();
    await flush(); await flush();
    const after = find(ctx, 'Weekly sync');
    expect(after.time?.start).toBe('11:00');
    expect(after.recurrence?.parsed).toBeTruthy();
  });

  it('Cancel leaves it where it was', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Gym 🔁 every week', date: TODAY, part: 'morning', fields: { time: { start: '07:00', end: '08:00' } } });
    const t = find(ctx, 'Gym');
    const root = render((r) => renderCalendar(ctx, r, state()));
    const col = root.querySelector<HTMLElement>('.helm-cal-col')!;
    col.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 1344, right: 100, width: 100, height: 1344, x: 0, y: 0, toJSON: () => ({}) });
    col.dispatchEvent(dropEv(t.key, 12 * 56));
    await flush();
    [...Modal.last!.contentEl.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click();
    await flush();
    expect(find(ctx, 'Gym').time?.start).toBe('07:00');
  });
});

describe('the backlog beside the grid', () => {
  it('lists unplanned work, draggable, and a block dropped on it loses its day', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Pick paint colours', date: TODAY, part: 'morning', fields: { time: { start: '13:00', end: '13:30' } } });
    const root = render((r) => renderCalendar(ctx, r, state({ backlog: true })));
    const panel = root.querySelector<HTMLElement>('.helm-backlog')!;
    expect(panel).toBeTruthy();
    const rows = panel.querySelectorAll<HTMLElement>('.helm-backlog-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.getAttribute('draggable')).toBe('true');
    const key = find(ctx, 'Pick paint colours').key;
    panel.dispatchEvent(dropEv(key));
    await flush(); await flush();
    const t = find(ctx, 'Pick paint colours');
    expect(t.time).toBeUndefined();
    expect(t.scheduled ?? (t.origin === 'daily' ? t.noteDate : undefined)).toBeUndefined();
  });
});

describe('filters', () => {
  it('keeps a task in a chosen project or with a chosen tag', () => {
    const t = (text: string, projectId?: string) => ({ text, ...(projectId ? { projectId } : {}) }) as Task;
    const f = { projects: ['book'], tags: ['meeting'] };
    expect(passes(f, t('Draft', 'book'))).toBe(true);
    expect(passes(f, t('Sync #meeting'))).toBe(true);
    expect(passes(f, t('Groceries'))).toBe(false);
    expect(passes(undefined, t('Groceries'))).toBe(true);
  });

  it('hides the rest from the grid', async () => {
    const { ctx, m } = await ctxFor();
    await m.addTask({ text: 'Board call #meeting', date: TODAY, part: 'morning', fields: { time: { start: '10:00', end: '11:00' } } });
    await m.addTask({ text: 'Laundry', date: TODAY, part: 'morning', fields: { time: { start: '12:00', end: '12:30' } } });
    const root = render((r) => renderCalendar(ctx, r, state({ filter: { projects: [], tags: ['meeting'] } })));
    expect(box(root, 'Board call')).toBeTruthy();
    expect(box(root, 'Laundry')).toBeUndefined();
    expect(root.querySelector('.helm-cal-filter')!.textContent).toContain('#meeting');
  });
});

describe('calendar feeds', () => {
  const ICS = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:1', 'SUMMARY:Dentist', `DTSTART:${TODAY.replace(/-/g, '')}T150000`, `DTEND:${TODAY.replace(/-/g, '')}T160000`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');

  it('fetches, keeps and draws a feed read-only in its colour', async () => {
    let fetched = 0;
    const ext = new ExternalCalendars(() => [{ id: 'f1', name: 'Family', url: 'webcal://example.com/cal.ics', color: '#30a46c', enabled: true }], async (url) => { fetched++; expect(url).toBe('https://example.com/cal.ics'); return ICS; }, () => undefined);
    await ext.refresh();
    expect(ext.status('f1').events).toBe(1);
    const { ctx } = await ctxFor(undefined, { external: ext });
    const root = render((r) => renderCalendar(ctx, r, state()));
    const b = box(root, 'Dentist');
    expect(b.classList.contains('is-feed')).toBe(true);
    expect(b.getAttribute('draggable')).toBeNull();
    expect(b.querySelector('.helm-cal-check')).toBeNull();
    expect(b.style.getPropertyValue('--ev-color')).toBe('#30a46c');
    expect(fetched).toBe(1);                                            // not fetched again while fresh
  });

  it('a bad address says why and keeps the last good events', async () => {
    let ok = true;
    const ext = new ExternalCalendars(() => [{ id: 'f', name: 'W', url: 'https://x/y.ics', color: '#000000', enabled: true }], async () => { if (ok) return ICS; throw new Error('404'); }, () => undefined);
    await ext.refresh();
    ok = false;
    await ext.refresh(true);
    expect(ext.status('f')).toMatchObject({ events: 1, error: '404' });
  });
});

describe('status bar and reminders', () => {
  const settings = { defaultEffortMinutes: 30 } as never;
  const t = (text: string, start: string, end: string): Task => ({ key: text, text, status: 'todo', time: { start, end } }) as unknown as Task;
  const blocks = blocksOf([t('Standup', '09:00', '09:15'), t('Deep work', '09:30', '11:00'), externalTask({ id: 'f', name: 'Work', color: '#000' }, { uid: 'u', title: 'Lunch', date: '2026-08-26', allDay: false, start: 12 * 60, end: 13 * 60 })], settings);

  it('says what is on now and what is next', () => {
    expect(nowLine(blocks, '09:05')).toBe('Now: Standup · 10 min left · next 09:30');
    expect(nowLine(blocks, '09:20')).toBe('Next: Deep work at 09:30 (in 10 min)');
    expect(nowLine(blocks, '11:30')).toBe('Next: Lunch at 12:00 (in 30 min)');
    expect(nowLine(blocks, '14:00')).toBe('');
  });

  it('reminds once, within the lead time', () => {
    const seen = new Set<string>();
    expect(dueReminders(blocks, '09:20', 10, seen).map((b) => b.task.text)).toEqual(['Deep work']);
    seen.add('Deep work@570');
    expect(dueReminders(blocks, '09:22', 10, seen)).toEqual([]);
    expect(dueReminders(blocks, '09:20', 0, new Set())).toEqual([]);
  });
});
