// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { Menu, Modal, Notice } from '../stubs/obsidian';
import { TODAY } from '../data/fixture';
import { GOAL_LIST } from '../data/goalList';
import { ctxFor } from './helpers';
import { defaultGoalsState, goalsAt, renderGoals, type GoalScope, type GoalsState } from '../../src/ui/tabs/goals';
import { taskMenu } from '../../src/ui/menus';
import { openMoveGoal } from '../../src/ui/modals/moveGoal';

const click = (el: Element | null | undefined): void => { if (!el) throw new Error('element missing'); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); };
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
const btn = (root: Element, text: string): HTMLElement | undefined => [...root.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.trim() === text);
const titles = (root: Element): (string | null)[] => [...root.querySelectorAll('.helm-section-title')].map((e) => e.textContent);

async function page() {
  const s = await ctxFor();
  await s.m.importGoals('2026', GOAL_LIST);
  const state: GoalsState = { ...defaultGoalsState(), year: 2026 };
  const draw = (scope?: GoalScope): HTMLElement => { if (scope) state.scope = scope; const root = document.createElement('div'); renderGoals(s.ctx, root, state); return root; };
  const row = (text: string): HTMLElement => [...draw().querySelectorAll<HTMLElement>('.helm-goal-row, .helm-goal-step')].find((r) => r.querySelector('.helm-goal-name')?.textContent?.includes(text))!;
  const goal = (text: string) => [...s.index.snapshot.goals.values()].find((g) => g.text.includes(text))!;
  const type = async (root: Element, placeholder: string, value: string): Promise<void> => {
    const input = [...root.querySelectorAll<HTMLInputElement>('.helm-quickadd-input')].find((i) => i.placeholder.startsWith(placeholder))!;
    input.value = value;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await flush();
  };
  return { ...s, state, draw, row, goal, type };
}

beforeEach(() => { document.body.innerHTML = ''; Notice.messages = []; Modal.last = undefined; Menu.last = undefined; });

describe('Goals by period', () => {
  it('each tab shows its own kind of period', async () => {
    const p = await page();
    expect([...p.draw().querySelectorAll('.helm-goal-scopes button')].map((b) => b.textContent)).toEqual(['All', 'Day', 'Week', 'Month', 'Quarter', 'Half year', 'Year']);
    expect(titles(p.draw('day'))).toEqual(['Every day']);
    expect(titles(p.draw('quarter'))).toEqual(['For Q3 2026', 'Every quarter']);
    expect(titles(p.draw('half'))[1]).toBe('Every half year');
    click(p.draw('quarter').querySelector('[aria-label="Next quarter"]'));
    expect(titles(p.draw())[0]).toBe('For Q4 2026');
    click(btn(p.draw(), 'To Q3 2026'));
    expect(titles(p.draw())[0]).toBe('For Q3 2026');
  });

  it('adds a goal for a week, and something for every week', async () => {
    const p = await page();
    await p.type(p.draw('week'), 'Add a goal for', 'Finish the demo');
    expect(p.goal('Finish the demo')).toMatchObject({ cadence: 'once', periodKey: '2026-W35' });
    await p.type(p.draw(), 'Add something for every week', '2 x long walks');
    expect(p.goal('long walks')).toMatchObject({ cadence: 'week', target: 2 });
    click(p.row('long walks').querySelector('.helm-goal-plus')); await flush();
    expect(p.row('long walks').querySelector('.helm-goal-count')?.textContent).toBe('1/2');
  });

  it('moves a goal from the window: a period, a list that repeats, under another goal', async () => {
    const p = await page();
    p.draw('all');
    click(p.row('Lisbon').querySelector('[aria-label^="Move to"]'));
    click(btn(Modal.last!.contentEl, 'Half year')); click(btn(Modal.last!.contentEl, 'H2')); await flush();
    expect(p.goal('Lisbon').periodKey).toBe('2026-H2');
    openMoveGoal(p.ctx, { goal: p.goal('Songs on the Piano') });
    expect(btn(Modal.last!.contentEl, 'Every month')?.classList.contains('is-active')).toBe(true);
    click(btn(Modal.last!.contentEl, 'Every week')); await flush();
    expect(p.goal('Songs on the Piano').cadence).toBe('week');
    expect(p.draw('all').textContent).not.toContain('null');
  });

  it('holds sub-goals: add, tick, and they show under the goal only', async () => {
    const p = await page();
    click(p.row('Lisbon').querySelector('[aria-label="Add a sub-goal or task"]'));
    await p.type(p.draw(), 'Add a sub-goal', 'Book the flight');
    await p.type(p.draw(), 'Add a sub-goal', 'Find a hotel');
    const root = p.draw();
    expect([...root.querySelectorAll('.helm-goal-step .helm-goal-name')].map((e) => e.textContent)).toEqual(['Book the flight', 'Find a hotel']);
    click(p.row('Book the flight').querySelector('.helm-check')); await flush();
    expect(p.goal('Book the flight').status).toBe('done');
    expect(p.row('Lisbon').querySelector('.helm-goal-steps-toggle')?.textContent).toBe('1/2');
    expect(p.goal('Lisbon').status).toBe('todo');
  });

  it('a task becomes a goal from its menu; one that repeats says why not', async () => {
    const p = await page();
    await p.m.addTask({ text: 'Clear the shed', date: TODAY });
    const t = [...p.index.snapshot.tasks.values()].find((x) => x.text === 'Clear the shed')!;
    taskMenu(p.ctx, t, new MouseEvent('contextmenu'));
    Menu.last!.items.find((i) => i.title === 'Make it a goal…')!.click!();
    click(btn(Modal.last!.contentEl, 'Month')); click(btn(Modal.last!.contentEl, 'Oct')); await flush();
    expect(p.goal('Clear the shed').periodKey).toBe('2026-10');
    expect([...p.index.snapshot.tasks.values()].filter((x) => x.text === 'Clear the shed')).toHaveLength(1);
  });

  it('opens on the tab of a period', () => {
    expect(goalsAt('2026-H2')).toEqual({ scope: 'half', at: { half: '2026-H2' } });
    expect(goalsAt('2026-08')).toEqual({ scope: 'month', month: 8 });
    expect(goalsAt('2026')).toEqual({ scope: 'all' });
  });
});
