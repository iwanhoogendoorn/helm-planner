import { describe, expect, it } from 'vitest';
import { parseGoalList } from '../../src/core/goals';
import { halfPeriod, parsePeriod, periodOf, periodWithin, periodsIn, quarterPeriod, shiftPeriod } from '../../src/core/periods';
import { parseTaskLine, serialiseTaskLine } from '../../src/core/taskLine';
import { goalBoard, goalsInPlay } from '../../src/data/goalBoard';
import { dayPlan, goalProgress } from '../../src/data/planner';
import { setup, TODAY } from './fixture';
import { GOAL_LIST } from './goalList';

const YEAR = 'Yearly Notes/2026.md';
async function goals(extra?: Record<string, string>) {
  const s = await setup(extra);
  if (!extra) await s.m.importGoals('2026', GOAL_LIST);
  const all = () => [...s.index.snapshot.goals.values()];
  const g = (text: string) => { const hit = all().filter((x) => x.text.includes(text)); if (hit.length !== 1) throw new Error(`${hit.length} goals ${text}`); return hit[0]!; };
  const board = (year = 2026, today = TODAY) => goalBoard(s.index.snapshot, year, today, s.settings);
  const titles = (year = 2026) => Object.fromEntries(board(year).lists.map((l) => [l.title, l.rows.map((r) => r.goal.text)]));
  const placed = (year = 2026) => Object.fromEntries(board(year).placed.map((p) => [p.period.key, p.rows.map((r) => r.goal.text)]));
  const year = () => s.vault.files.get(YEAR)!;
  const line = (text: string) => year().split('\n').find((l) => l.includes(text));
  return { ...s, all, g, board, titles, placed, year, line };
}

describe('half years', () => {
  it('parse, step and contain like the other periods', () => {
    expect(parsePeriod('H2 2026')).toEqual(halfPeriod(2026, 2));
    expect(parsePeriod('2026-h1')).toMatchObject({ key: '2026-H1', start: '2026-01-01', end: '2026-06-30' });
    expect(periodOf('2026-07-01', 'half').key).toBe('2026-H2');
    expect(shiftPeriod(halfPeriod(2026, 2), 1).key).toBe('2027-H1');
    expect(shiftPeriod(halfPeriod(2026, 1), -1).key).toBe('2025-H2');
    expect(periodWithin(quarterPeriod(2026, 3), halfPeriod(2026, 2))).toBe(true);
    expect(periodWithin(quarterPeriod(2026, 2), halfPeriod(2026, 2))).toBe(false);
    expect(['week', 'month', 'quarter', 'half', 'year'].map((k) => periodsIn(2026, k as 'week').length)).toEqual([53, 12, 4, 2, 1]);
  });
  it('the period field survives a parse and a write, and nonsense in it stays text', () => {
    const t = parseTaskLine('- [ ] Lisbon [for:: Q3 2026] 🆔 gol-abc123 🔁 every week [for:: 2026-Q3]')!;
    expect(t).toMatchObject({ text: 'Lisbon', forPeriod: '2026-Q3' });
    expect(parseTaskLine(serialiseTaskLine(parseTaskLine('- [ ] A [for:: 2026-H1] 🆔 gol-abc123')!, { force: true }))).toMatchObject({ text: 'A', forPeriod: '2026-H1' });
    expect(parseTaskLine('- [ ] A gift [for:: my mum]')!.text).toBe('A gift [for:: my mum]');
  });
});

describe('moving between periods', () => {
  it('a year goal goes to a quarter, a half, a week and back without leaving its line', async () => {
    const s = await goals();
    const id = s.g('half marathon').id;
    for (const p of ['2026-Q4', '2026-H2', '2026-W40', '2026-11']) {
      expect(await s.m.moveGoal(id, { period: p })).toBe(id);
      expect(s.placed()).toEqual({ [p]: ['Run a half marathon'] });
      expect(s.titles()['This year']).toEqual(['Read 12 books', 'Paint the house']);
    }
    expect(s.line('half marathon')).toContain('[for:: 2026-11]');
    await s.m.moveGoal(id, { period: '2026' });
    expect(s.placed()).toEqual({});
    expect(s.line('half marathon')).not.toContain('[for::');
  });
  it('one on a list of its own stays on it, and says when', async () => {
    const s = await goals();
    await s.m.moveGoal(s.g('Lisbon').key, { period: '2026-Q4' });
    expect(s.titles()['Travel']).toEqual(['Lisbon', 'Japan (Kyoto)']);
    expect(s.placed()).toEqual({ '2026-Q4': ['Lisbon'] });
    expect(s.board().totals.goals).toBe(20);
  });
  it('between the repeating lists, and out of them', async () => {
    const s = await goals();
    const id = s.g('Songs singing').id;
    await s.m.moveGoal(id, { every: 'week' });
    expect(s.titles()['Every week']).toEqual(['2 x Songs singing']);
    expect(s.year()).toContain('### Every week');
    expect(s.g('Songs singing')).toMatchObject({ id, cadence: 'week' });
    await s.m.moveGoal(id, { every: 'half' });
    expect(s.titles()['Every half year']).toEqual(['2 x Songs singing']);
    await s.m.moveGoal(id, { period: '2026-W40' });
    expect(s.g('Songs singing')).toMatchObject({ id, cadence: 'once', periodKey: '2026-W40' });
    await s.m.moveGoal(id, { list: 'Reading' });
    expect(s.titles()['Reading']).toEqual(['2 x Songs singing']);
    expect(s.g('Songs singing').periodKey).toBe('2026');
  });
  it('to every day it is up to a habit, and leaving takes the link off but not the habit', async () => {
    const s = await goals();
    const id = s.g('half marathon').id;
    await s.m.moveGoal(id, { every: 'day' });
    const hab = await s.m.habitForGoal(id);
    expect(s.g('half marathon')).toMatchObject({ cadence: 'day', habitId: hab });
    await s.m.moveGoal(id, { every: 'month' });
    expect(s.g('half marathon').habitId).toBeUndefined();
    expect(s.index.snapshot.habits.has(hab)).toBe(true);
  });
  it('to another year, keeping its list', async () => {
    const s = await goals();
    await s.m.moveGoal(s.g('Lisbon').key, { period: '2027' });
    expect(s.titles(2027)).toEqual({ Travel: ['Lisbon'] });
    expect(s.titles()['Travel']).toEqual(['Japan (Kyoto)']);
    await s.m.moveGoal(s.g('Paint the house').key, { period: '2027-Q1' });
    expect(s.placed(2027)).toEqual({ '2027-Q1': ['Paint the house'] });
  });
  it('a goal in a note of its own period can be carried to the next one', async () => {
    const s = await goals();
    const id = await s.m.addGoal('2026-W35', 'Clean the garage');
    expect(s.placed()).toEqual({ '2026-W35': ['Clean the garage'] });
    await s.m.moveGoal(id, { period: '2026-W36' });
    expect(s.placed()).toEqual({ '2026-W36': ['Clean the garage'] });
    await s.m.moveGoal(id, { period: '2026-W35' });
    expect(s.g('garage')).toMatchObject({ id, periodKey: '2026-W35' });
    await s.m.moveGoal(id, { period: '2026' });
    expect(s.titles()['This year']).toContain('Clean the garage');
  });
  it('a half-year goal is written in the year note', async () => {
    const s = await goals();
    await s.m.addGoal('2026-H2', 'Ship the book');
    expect(s.line('Ship the book')).toContain('[for:: 2026-H2]');
    expect(s.placed()).toEqual({ '2026-H2': ['Ship the book'] });
  });
});

describe('counting by the week, quarter and half year', () => {
  it('scores each turn against the number asked for', async () => {
    const s = await goals();
    const id = await s.m.addGoal('2026', '3 x runs', 'weekly');
    await s.m.logGoal(id, TODAY); await s.m.logGoal(id, TODAY);
    const row = s.board().lists.find((l) => l.cadence === 'week')!.rows[0]!;
    expect(row.cells).toHaveLength(53);
    expect(row.cells.find((c) => c.state === 'now')).toMatchObject({ key: periodOf(TODAY, 'week').key, done: 2, target: 3 });
    expect(row.months.every((m) => m.target === 0)).toBe(true);
    const q = await s.m.addGoal('2026', 'Visit the dentist', 'Quarter');
    expect(s.board().lists.find((l) => l.cadence === 'quarter')!.rows.find((r) => r.goal.id === q)!.cells.map((c) => c.key)).toEqual(['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']);
  });
  it('the review has the goals of this week, quarter and half', async () => {
    const s = await goals();
    for (const k of ['week', 'quarter', 'half'] as const) await s.m.addGoal(periodOf(TODAY, k).key, `This ${k}`);
    expect(goalsInPlay(s.index.snapshot, TODAY, s.settings).map((g) => g.text)).toEqual(expect.arrayContaining(['This week', 'This quarter', 'This half']));
  });
});

describe('sub-goals', () => {
  it('sit under their goal, count toward it, and are not goals of the year', async () => {
    const s = await goals();
    const key = () => s.g('Paint the house').key;
    const a = await s.m.addGoalStep(key(), 'Buy the paint', { date: '2026-08-28' });
    await s.m.addGoalStep(key(), 'Do the front', { period: '2026-Q4' });
    await s.m.addGoalStep(key(), 'Pick a colour');
    const row = () => s.board().lists.find((l) => l.key === 'year')!.rows.find((r) => r.goal.text === 'Paint the house')!;
    expect(row().steps.map((x) => [x.goal.text, x.goal.scheduled, x.goal.periodKey])).toEqual([['Buy the paint', '2026-08-28', '2026'], ['Do the front', undefined, '2026-Q4'], ['Pick a colour', undefined, '2026']]);
    expect(row().state).toBe('planned');
    expect(s.titles()['This year']).toHaveLength(3);
    expect(s.placed()).toEqual({ '2026-Q4': ['Do the front'] });
    expect(dayPlan(s.index.snapshot, '2026-08-28', s.settings).subtasks.map((t) => t.text)).toContain('Buy the paint');
    await s.m.setStatus(s.g('Buy the paint').key, 'done');
    expect(s.g('Buy the paint').id).toBe(a);
    expect(goalProgress(s.index.snapshot, s.g('Paint the house'), TODAY, s.settings)).toMatchObject({ taskDone: 1, taskTotal: 3 });
    expect(row().state).toBe('doing');
  });
  it('count toward a goal that asks for a number', async () => {
    const s = await goals();
    await s.m.addGoal('2026', '2 x books', 'Reading');
    for (const t of ['Dune', 'Emma']) { const id = await s.m.addGoalStep(s.g('2 x books').key, t); await s.m.setStatus(id, 'done'); }
    expect(goalProgress(s.index.snapshot, s.g('2 x books'), TODAY, s.settings)).toMatchObject({ taskDone: 2, taskTotal: 2, progress: 1 });
  });
  it('a goal moves under another with its own parts, and out again', async () => {
    const s = await goals();
    const sub = await s.m.addGoalStep(s.g('Lisbon').key, 'Book the flight');
    const lisbon = s.g('Lisbon').id;
    await s.m.moveGoal(lisbon, { parent: s.g('Japan').key });
    expect(s.g('Lisbon')).toMatchObject({ nested: true, inside: true, parentId: s.g('Japan').id });
    expect(s.g('Book the flight')).toMatchObject({ id: sub, parentId: lisbon });
    await expect(s.m.moveGoal(s.g('Japan').key, { parent: sub })).rejects.toThrow(/part of itself/);
    await s.m.moveGoal(lisbon, { parent: null });
    expect(s.g('Lisbon').parentId).toBeUndefined();
    expect(s.titles()['This year']).toContain('Lisbon');
    expect(s.g('Book the flight').parentId).toBe(lisbon);
  });
  it('one that gets a list of its own still belongs to its goal', async () => {
    const s = await goals();
    const id = await s.m.addGoalStep(s.g('half marathon').key, '2 x short runs');
    await s.m.moveGoal(id, { every: 'week' });
    expect(s.titles()['Every week']).toEqual(['2 x short runs']);
    const parent = s.board().lists.find((l) => l.key === 'year')!.rows.find((r) => r.goal.text.includes('marathon'))!;
    expect(parent.steps.map((x) => x.goal.id)).toEqual([id]);
    expect(parent.progress).toBe(0);
    await s.m.moveGoal(id, { parent: null });
    expect(s.g('short runs').parentId).toBeUndefined();
  });
  it('two goals that name each other do not go round in circles', async () => {
    const s = await goals({ [YEAR]: '## Goals\n\n- [ ] A [goal:: gol-bbbbbb] 🆔 gol-aaaaaa\n- [ ] B [goal:: gol-aaaaaa] 🆔 gol-bbbbbb\n' });
    expect(s.board().lists[0]!.rows).toHaveLength(2);
  });
  it('a pasted list keeps what is indented under a goal', async () => {
    expect(parseGoalList('- Move house\n  - Find a flat\n\t- Pack\n - Read')).toEqual([{ text: 'Move house', done: false, steps: [{ text: 'Find a flat', done: false }, { text: 'Pack', done: false }] }, { text: 'Read', done: false }]);
    const s = await goals();
    expect(await s.m.importGoals('2026', '# Year\n- Move house\n  - Find a flat\n  - Pack')).toEqual({ added: 3, skipped: 0 });
    expect(s.g('Pack').parentId).toBe(s.g('Move house').id);
    expect(await s.m.importGoals('2026', '# Year\n- Move house\n  - Find a flat\n  - Pack')).toEqual({ added: 0, skipped: 3 });
  });
});

describe('a task becomes a goal', () => {
  it('from today into a week, with its subtasks, and leaves the day', async () => {
    const s = await goals();
    await s.m.addTask({ text: 'Fix the shed', date: TODAY, fields: { id: 'tsk-shed00', time: { start: '14:00', end: '15:00' } } });
    await s.m.addTask({ text: 'Buy nails', parentKey: 'tsk-shed00' });
    const id = await s.m.moveGoal('tsk-shed00', { period: '2026-W40' });
    expect(id).toBe('tsk-shed00');
    expect(s.placed()).toEqual({ '2026-W40': ['Fix the shed'] });
    expect(s.index.taskById(id)).toMatchObject({ origin: 'goal' });
    expect(s.index.taskById(id)!.time).toBeUndefined();
    expect(s.g('Buy nails').parentId).toBe(id);
    expect([...s.index.snapshot.tasks.values()].filter((t) => t.text === 'Fix the shed')).toHaveLength(1);
  });
  it('from a day gone by it leaves a record, and never two tasks with one id', async () => {
    const s = await goals();
    await s.m.addTask({ text: 'Old idea', date: '2026-08-20', fields: { id: 'tsk-old000' } });
    await s.m.moveGoal('tsk-old000', { parent: s.g('Lisbon').key });
    expect(s.g('Old idea')).toMatchObject({ id: 'tsk-old000', inside: true });
    expect(s.index.allTasks().filter((t) => t.text === 'Old idea').map((t) => [t.origin, t.status]).sort()).toEqual([['daily', 'forwarded'], ['goal', 'todo']]);
    expect(s.index.snapshot.diagnostics.filter((d) => d.code === 'HELM-T01')).toEqual([]);
  });
  it('not one of a project, and not one that repeats', async () => {
    const s = await goals();
    const project = s.index.allTasks().find((t) => t.origin === 'project' && !t.recurrence)!;
    await expect(s.m.moveGoal(project.key, { period: '2026-Q4' })).rejects.toThrow(/project/);
    await s.m.addTask({ text: 'Water the plants', date: TODAY, fields: { id: 'tsk-plant0', recurrence: { raw: 'every day', parsed: true, frequency: 'daily', interval: 1 } } });
    await expect(s.m.moveGoal('tsk-plant0', { period: '2026-Q4' })).rejects.toThrow(/repeats/);
  });
  it('a sub-goal goes on a day, a goal gets a task there', async () => {
    const s = await goals();
    const id = await s.m.addGoalStep(s.g('Lisbon').key, 'Pack', { period: '2026-Q4' });
    await s.m.moveGoal(id, { date: '2026-08-30' });
    expect(s.g('Pack')).toMatchObject({ scheduled: '2026-08-30', periodKey: '2026' });
    await s.m.moveGoal(id, { period: '2026-Q4' });
    expect(s.g('Pack').scheduled).toBeUndefined();
    await s.m.moveGoal(s.g('Lisbon').key, { date: '2026-08-30' });
    expect(s.index.allTasks().some((t) => t.goalId === s.g('Lisbon').id && t.noteDate === '2026-08-30')).toBe(true);
  });
});
