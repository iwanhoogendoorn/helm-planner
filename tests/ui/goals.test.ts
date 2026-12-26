// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { Menu, Modal, Notice } from '../stubs/obsidian';
import { TODAY } from '../data/fixture';
import { GOAL_LIST } from '../data/goalList';
import { ctxFor } from './helpers';
import { defaultGoalsState, renderGoals, type GoalsState } from '../../src/ui/tabs/goals';
import { openPlanGoal } from '../../src/ui/modals/planGoal';
import { openPasteGoals } from '../../src/ui/modals/pasteGoals';
import { renderHorizons } from '../../src/ui/tabs/horizons';
import { renderReview } from '../../src/ui/tabs/review';
import { taskMenu } from '../../src/ui/menus';
import { taskRow } from '../../src/ui/taskRow';

const click = (el: Element | null | undefined): void => { if (!el) throw new Error('element missing'); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); };
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
const btn = (root: Element, text: string | RegExp): HTMLElement | undefined => [...root.querySelectorAll<HTMLElement>('button')].find((b) => (typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? '')));

async function page(list = GOAL_LIST, today = TODAY, year = '2026') {
  const s = await ctxFor(undefined, { today: () => today });
  if (list) await s.m.importGoals(year, list);
  const state: GoalsState = { ...defaultGoalsState(), year: Number(year) };
  const draw = (): HTMLElement => { const root = document.createElement('div'); renderGoals(s.ctx, root, state); return root; };
  const row = (text: string): HTMLElement => [...draw().querySelectorAll<HTMLElement>('.helm-goal-row')].find((r) => r.textContent?.includes(text))!;
  const goal = (text: string) => s.index.allGoals().find((g) => g.text.includes(text))!;
  return { ...s, state, draw, row, goal };
}

beforeEach(() => { document.body.innerHTML = ''; Notice.messages = []; Modal.last = undefined; Menu.last = undefined; });

describe('Goals tab', () => {
  it('an empty year offers to paste a list, and the first goal can be typed', async () => {
    const p = await page('');
    const root = p.draw();
    expect(btn(root.querySelector('.helm-empty')!, 'Paste a list')).toBeTruthy();
    const input = root.querySelector<HTMLInputElement>('.helm-quickadd-input')!;
    input.value = 'Stretch 10 min';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await flush();
    expect(p.goal('Stretch')).toMatchObject({ cadence: 'day' });
  });

  it('shows the tiles, the twelve months and every list', async () => {
    const p = await page();
    const root = p.draw();
    expect([...root.querySelectorAll('.helm-section-title')].map((e) => e.textContent)).toEqual(['The year so far', 'Every day', 'Every month', 'This year', 'Travel', 'Buy']);
    expect(root.querySelectorAll('.helm-goal-year thead .helm-goal-month')).toHaveLength(12);
    expect(root.querySelectorAll('.helm-goal-row')).toHaveLength(20);
    click(root.querySelectorAll('.helm-goal-month')[8]);
    expect(p.state.month).toBe(9);
  });

  it('+1 counts this month, − takes it off, and a month to come has neither', async () => {
    const p = await page();
    click(p.row('Songs singing').querySelector('.helm-goal-plus')); await flush();
    expect(p.row('Songs singing').querySelector('.helm-goal-count')?.textContent).toBe('1/2');
    click(p.row('Songs singing').querySelector('[aria-label^="Take one off"]')); await flush();
    expect(p.row('Songs singing').querySelector('.helm-goal-count')?.textContent).toBe('0/2');
    p.state.month = 11;
    expect(p.row('Songs singing').querySelector('.helm-goal-plus')).toBeNull();
    expect(btn(p.row('Songs singing'), 'Plan')).toBeTruthy();
  });

  it('a daily goal becomes a habit, then ticks from the page', async () => {
    const p = await page();
    click(btn(p.row('guitar'), 'Make it a habit')); await flush();
    const box = p.row('guitar').querySelector('[role="checkbox"]');
    expect(box?.getAttribute('aria-checked')).toBe('false');
    click(box); await flush();
    expect(p.row('guitar').querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('ticks a goal of the year and filters the lists', async () => {
    const p = await page();
    click(p.row('Lisbon').querySelector('[role="checkbox"]')); await flush();
    expect(p.goal('Lisbon').status).toBe('done');
    p.state.filter = 'done';
    const names = [...p.draw().querySelectorAll('.helm-goal-row.is-once .helm-goal-name')].map((e) => e.textContent);
    expect(names).toEqual(['Lisbon']);
  });
});

describe('planning window', () => {
  it('takes several days, over more than one month', async () => {
    const p = await page();
    openPlanGoal(p.ctx, p.goal('Songs on the Piano'));
    const el = Modal.last!.contentEl;
    const day = (n: string): HTMLButtonElement => [...el.querySelectorAll<HTMLButtonElement>('.helm-goal-cal-day')].find((b) => b.textContent === n)!;
    expect(day('25').disabled).toBe(true);
    click(day('28'));
    click(el.querySelector('[aria-label="Next month"]'));
    click(day('5'));
    click(btn(el, 'Plan 2 days')); await flush();
    const dates = [...p.index.snapshot.tasks.values()].filter((t) => t.goalId === p.goal('Songs on the Piano').id).map((t) => t.noteDate).sort();
    expect(dates).toEqual(['2026-08-28', '2026-09-05']);
  });
  it('spreads what is left of the month', async () => {
    const p = await page();
    openPlanGoal(p.ctx, p.goal('Songs on the Piano'), { month: 10 });
    const el = Modal.last!.contentEl;
    click(btn(el, /^Spread 2 over October/));
    expect(el.querySelectorAll('.is-picked')).toHaveLength(2);
  });
  it('repeats by the month, with the first date shown', async () => {
    const p = await page();
    openPlanGoal(p.ctx, p.goal('IT exam'), { mode: 'repeat' });
    const el = Modal.last!.contentEl;
    expect(el.querySelector('.helm-goal-repeat')?.textContent).toMatch(/first on/);
    click(btn(el, 'Plan the repeat')); await flush();
    const t = [...p.index.snapshot.tasks.values()].find((x) => x.goalId === p.goal('IT exam').id)!;
    expect(t.recurrence?.parsed).toBeTruthy();
  });
  it('sets a start and a target date on the goal, and refuses them the wrong way round', async () => {
    const p = await page();
    openPlanGoal(p.ctx, p.goal('Lisbon'), { mode: 'dates' });
    const el = Modal.last!.contentEl;
    const [a, b] = [...el.querySelectorAll<HTMLInputElement>('input[type="date"]')].slice(-2) as [HTMLInputElement, HTMLInputElement];
    a.value = '2026-11-01'; b.value = '2026-10-01';
    click(btn(el, 'Save')); await flush();
    expect(p.goal('Lisbon').start).toBeUndefined();
    b.value = '2026-12-01';
    click(btn(el, 'Save')); await flush();
    expect(p.goal('Lisbon')).toMatchObject({ start: '2026-11-01', due: '2026-12-01' });
  });
  it('pasting shows what each heading becomes before it writes', async () => {
    const p = await page('');
    openPasteGoals(p.ctx, 2026);
    const el = Modal.last!.contentEl;
    const area = el.querySelector('textarea')!;
    area.value = GOAL_LIST; area.dispatchEvent(new Event('input'));
    expect(el.querySelector('.helm-paste-goals-preview')?.textContent).toBe('Every day: 5Every month: 8This year: 3Travel: 2Buy: 2');
    click(btn(el, 'Add 20 goals')); await flush();
    expect(p.index.allGoals().filter((g) => g.periodKey === '2026')).toHaveLength(20);
  });
});

describe('goals elsewhere', () => {
  it('a linked task names its goal, and the task menu offers the choice', async () => {
    const p = await page();
    await p.m.setTaskGoal('tsk-0001', p.goal('Lisbon').key);
    const t = p.index.task('tsk-0001')!;
    expect(taskRow(p.ctx, t).querySelector('.helm-chip.goal')?.textContent).toBe('Lisbon');
    taskMenu(p.ctx, t, new MouseEvent('contextmenu'));
    expect(Menu.last!.items.some((i) => i.title.startsWith('Goal: Lisbon'))).toBe(true);
  });
  it('Horizons and Review speak of the lists', async () => {
    const p = await page();
    const root = document.createElement('div');
    renderHorizons(p.ctx, root, { year: 2026, selected: '2026', collapsed: new Map() } as never);
    expect(btn(root, 'Open Goals')).toBeTruthy();
    const rev = document.createElement('div');
    renderReview(p.ctx, rev, { checks: new Set() } as never);
    expect(rev.textContent).toContain('Goals in play');
    expect(rev.textContent).not.toContain('Learn the guitar');
  });
});
