import { describe, expect, it } from 'vitest';
import { goalMinutes, goalTarget, goalTaskText, parseGoalList, suggestHabit } from '../../src/core/goals';
import { parseTaskLine, serialiseTaskLine } from '../../src/core/taskLine';
import { goalNumbers } from '../../src/data/goals';
import { defaultGoalYear, goalBoard, goalsInPlay, rollUpGoals, spreadDays } from '../../src/data/goalBoard';
import { goalProgress } from '../../src/data/planner';
import { monthPeriod } from '../../src/core/periods';
import { setup, TODAY } from './fixture';
import { GOAL_LIST } from './goalList';

async function goals(year = '2026') {
  const s = await setup();
  await s.m.importGoals(year, GOAL_LIST);
  const g = (text: string) => { const hit = s.index.allGoals().find((x) => x.text.includes(text)); if (!hit) throw new Error(`no goal ${text}`); return hit; };
  const board = (today = TODAY) => goalBoard(s.index.snapshot, Number(year), today, s.settings);
  const row = (text: string, today = TODAY) => board(today).lists.flatMap((l) => l.rows).find((r) => r.goal.text.includes(text))!;
  const tasks = (text: string) => goalNumbers(s.index.snapshot, g(text), TODAY).tasks;
  return { ...s, g, board, row, tasks };
}

describe('goal text', () => {
  it('reads how many, how long, and what the task is called', () => {
    expect(['2 x Songs singing', 'Watch 2 x movies in the cinéma', 'Solve 20 x tickets', 'Publish an article', 'Run 10 km'].map(goalTarget)).toEqual([2, 2, 20, 1, 1]);
    expect(goalMinutes('Learn the guitar 30 min per day')).toBe(30);
    expect(goalTaskText('2 x Songs on the Piano')).toBe('Songs on the Piano');
  });
  it('suggests the habit that means the same, not one that means the opposite', () => {
    const habits = [{ title: 'Guitar Practice' }, { title: 'Practice Piano' }, { title: 'Practice Singing' }, { title: 'Practice Notes' }, { title: 'Walk 10.000 steps' }, { title: 'Do not drink soda' }];
    expect(suggestHabit('Learn the piano 30 min per day', habits)?.title).toBe('Practice Piano');
    expect(suggestHabit('Learn the guitar 30 min per day', habits)?.title).toBe('Guitar Practice');
    expect(suggestHabit('Learn singing 30 min per day', habits)?.title).toBe('Practice Singing');
    expect(suggestHabit('Learn music production 30 min per day', habits)).toBeUndefined();
    expect(suggestHabit('Walk 8000 steps 60 min per day', habits)?.title).toBe('Walk 10.000 steps');
    expect(suggestHabit('Drink 2 L water per day', habits)).toBeUndefined();
  });
  it('sorts a pasted list by its headings', () => {
    const d = parseGoalList(GOAL_LIST);
    const by = new Map<string, number>();
    for (const x of d) by.set(x.group ?? 'year', (by.get(x.group ?? 'year') ?? 0) + 1);
    expect(d).toHaveLength(20);
    expect([...by.values()]).toEqual([5, 8, 3, 2, 2]);
  });
  it('keeps the goal and habit fields through a parse and a write', () => {
    const line = '- [ ] Songs [goal:: gol-abc123] [habit:: hab-abc123] 🔁 every month on the 10 ⏳ 2026-09-10';
    const t = parseTaskLine(line)!;
    expect(t).toMatchObject({ text: 'Songs', goalId: 'gol-abc123', habitId: 'hab-abc123' });
    const again = parseTaskLine(serialiseTaskLine(t))!;
    expect(again).toMatchObject({ text: 'Songs', goalId: 'gol-abc123', habitId: 'hab-abc123', scheduled: '2026-09-10' });
    expect(again.recurrence?.parsed).toBeTruthy();
  });
});

describe('goals in the year note', () => {
  it('imports into lists once: a second paste adds nothing', async () => {
    const s = await goals('2027');
    expect(s.board('2026-12-26').lists.map((l) => [l.title, l.rows.length])).toEqual([['Every day', 5], ['Every month', 8], ['This year', 3], ['Travel', 2], ['Buy', 2]]);
    expect(await s.m.importGoals('2027', GOAL_LIST)).toEqual({ added: 0, skipped: 20 });
    expect(s.board('2026-12-26')).toMatchObject({ startsIn: 6, elapsed: 0, focusMonth: 1 });
    expect(defaultGoalYear(s.index.snapshot, '2026-12-26')).toBe(2027);
  });
  it('adds to the list asked for and starts a new one when there is none', async () => {
    const s = await goals();
    await s.m.addGoal('2026', 'London', 'travel');
    await s.m.addGoal('2026', 'Read twelve books', 'Reading');
    expect(s.board().lists.map((l) => [l.title, l.rows.length]).slice(3)).toEqual([['Travel', 3], ['Buy', 2], ['Reading', 1]]);
  });
});

describe('planning a goal', () => {
  it('puts a task on each picked day, linked to the goal', async () => {
    const s = await goals();
    expect(await s.m.planGoal(s.g('Songs on the Piano').key, { dates: ['2026-08-28', '2026-09-05'], effortMinutes: 60 })).toBe(2);
    const t = s.tasks('Songs on the Piano');
    expect(t.map((x) => [x.text, x.noteDate, x.effortMinutes])).toEqual([['Songs on the Piano', '2026-08-28', 60], ['Songs on the Piano', '2026-09-05', 60]]);
    expect(s.row('Songs on the Piano').next?.noteDate).toBe('2026-08-28');
    expect(s.row('Songs on the Piano').months[7]).toMatchObject({ planned: 1, done: 0, target: 2 });
  });
  it('refuses a day gone by and a rule nobody can read', async () => {
    const s = await goals();
    await expect(s.m.planGoal(s.g('Lisbon').key, { dates: ['2026-08-01'] })).rejects.toThrow();
    await expect(s.m.planGoal(s.g('Lisbon').key, { recurrence: 'whenever' })).rejects.toThrow();
  });
  it('repeats: the next turn still counts toward the goal', async () => {
    const s = await goals();
    await s.m.planGoal(s.g('Songs singing').key, { recurrence: 'every month on the 26', start: TODAY });
    const first = s.tasks('Songs singing');
    expect(first).toHaveLength(1);
    await s.m.setStatus(first[0]!.key, 'done');
    const after = s.tasks('Songs singing');
    expect(after.map((t) => t.status).sort()).toEqual(['done', 'todo']);
    expect(s.row('Songs singing').months[7]!.done).toBe(1);
  });
  it('spreads days over a month from today, around the ones taken', () => {
    expect(spreadDays(monthPeriod(2027, 1), 2, '2026-12-26', [])).toEqual(['2027-01-08', '2027-01-24']);
    const late = spreadDays(monthPeriod(2026, 8), 3, TODAY, ['2026-08-27']);
    expect(late).toHaveLength(3);
    expect(late.every((d) => d >= TODAY && d !== '2026-08-27')).toBe(true);
    expect(spreadDays(monthPeriod(2026, 7), 2, TODAY, [])).toEqual([]);
  });
});

describe('counting', () => {
  it('+1 twice on a day makes one line, −1 takes it back', async () => {
    const s = await goals();
    const key = () => s.g('20 x tickets').key;
    await s.m.logGoal(key(), TODAY); await s.m.logGoal(key(), TODAY);
    expect(s.tasks('20 x tickets')).toHaveLength(1);
    expect(s.row('20 x tickets').months[7]).toMatchObject({ done: 2, target: 20 });
    await s.m.logGoal(key(), TODAY, { by: -1 });
    expect(s.row('20 x tickets').months[7]!.done).toBe(1);
    await s.m.logGoal(key(), TODAY, { by: -1 });
    expect(s.tasks('20 x tickets')).toHaveLength(0);
    await expect(s.m.logGoal(key(), '2027-01-01')).rejects.toThrow();
  });
  it('a month never counts for more than its target in the totals', async () => {
    const s = await goals();
    for (let i = 0; i < 5; i++) await s.m.logGoal(s.g('Songs singing').key, TODAY);
    expect(s.board().months[7]).toMatchObject({ monthDone: 2, met: 1 });
  });
  it('a daily goal is scored by its habit, whether linked or made for it', async () => {
    const s = await goals('2027');
    const id = await s.m.habitForGoal(s.g('guitar').key);
    expect(s.g('guitar').habitId).toBe(id);
    expect(s.index.snapshot.habits.get(id)).toMatchObject({ created: '2027-01-01' });
    await s.m.setHabitState(id, '2027-01-01', 'done');
    const r = s.row('guitar', '2027-01-02');
    expect([r.done, r.target, r.today]).toEqual([1, 1, 'pending']);
    expect(s.board('2027-01-02').totals).toMatchObject({ dayDone: 1, dayDue: 1, todayDone: 0, todayDue: 1 });
    await s.m.setGoalHabit(s.g('guitar').key, null);
    expect(s.g('guitar').habitId).toBeUndefined();
  });
  it('a start date later in the year leaves the months before it out', async () => {
    const s = await goals();
    await s.m.setGoalDates(s.g('IT exam').key, { start: '2026-09-01' });
    const r = s.row('IT exam');
    expect(r.months[7]!.state).toBe('before');
    expect(r.months[7]!.target).toBe(0);
    await s.m.setGoalDates(s.g('IT exam').key, { start: null });
    expect(s.g('IT exam').start).toBeUndefined();
  });
  it('a finished year goal lands in its month, and its line keeps its id', async () => {
    const s = await goals();
    const id = s.g('Lisbon').id;
    await s.m.setStatus(s.g('Lisbon').key, 'done');
    expect(s.g('Lisbon').id).toBe(id);
    expect(s.board().months[7]!.finished).toBe(1);
    expect(s.board().totals).toMatchObject({ onceDone: 1, onceTotal: 7 });
  });
  it('review shows what is under way, the dashboard one bar per list', async () => {
    const s = await goals();
    expect(goalsInPlay(s.index.snapshot, TODAY, s.settings).filter((g) => g.periodKey === '2026').every((g) => g.cadence === 'month')).toBe(true);
    await s.m.planGoal(s.g('Lisbon').key, { dates: ['2026-09-05'] });
    expect(goalsInPlay(s.index.snapshot, TODAY, s.settings).map((g) => g.text)).toContain('Lisbon');
    const roll = rollUpGoals(s.index.allGoals().filter((g) => g.periodKey === '2026').map((g) => goalProgress(s.index.snapshot, g, TODAY, s.settings)));
    expect(roll.map((r) => [r.label, r.count])).toEqual([['2026 · Every day', 5], ['2026 · Every month', 8], ['2026 · This year', 3], ['2026 · Travel', 2], ['2026 · Buy', 2]]);
  });
});
