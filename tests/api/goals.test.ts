import { describe, expect, it } from 'vitest';
import { api } from './v2.test';
import { TODAY } from '../data/fixture';
import { GOAL_LIST } from '../data/goalList';

/* eslint-disable @typescript-eslint/no-explicit-any */
async function board() {
  const a = await api();
  const r = await a.call('POST', 'goals/import', { year: 2026, text: GOAL_LIST });
  const id = (b: any, name: string): string => b.lists.flatMap((l: any) => l.goals).find((g: any) => g.text.includes(name)).id;
  return { ...a, r, id: (name: string) => id(r.body.board, name), find: (b: any, name: string) => b.lists.flatMap((l: any) => l.goals).find((g: any) => g.text.includes(name)) };
}

describe('goals over the API', () => {
  it('imports a pasted list and answers with the board', async () => {
    const { r, call } = await board();
    expect(r.body).toMatchObject({ added: 20, skipped: 0 });
    expect(r.body.board.lists.map((l: any) => l.title)).toEqual(['Every day', 'Every month', 'This year', 'Travel', 'Buy']);
    const got = await call('GET', 'goals/board', undefined, { year: '2026' });
    expect(got.body).toMatchObject({ year: 2026, today: TODAY, focusMonth: 8 });
    expect(got.body.months).toHaveLength(12);
    expect((await call('GET', 'goals/board', undefined, { year: 'x' })).status).toBe(400);
    expect((await call('POST', 'goals/import', { year: 2026, text: '   ' })).status).toBe(400);
  });
  it('plans, counts, links a habit and sets dates', async () => {
    const { call, id, find } = await board();
    const piano = id('Songs on the Piano');
    const plan = await call('POST', `goals/${piano}/plan`, { dates: ['2026-08-28', '2026-08-30'], time: '19:00', effortMinutes: 45 });
    expect(plan.body.planned).toBe(2);
    expect(find(plan.body.board, 'Songs on the Piano').tasks.map((t: any) => [t.date, t.time])).toEqual([['2026-08-28', expect.anything()], ['2026-08-30', expect.anything()]]);
    const log = await call('POST', `goals/${piano}/log`, {});
    expect(find(log.body.board, 'Songs on the Piano').months[7]).toMatchObject({ done: 1, target: 2 });
    const hab = await call('POST', `goals/${id('guitar')}/habit`, { create: true });
    expect(find(hab.body.board, 'guitar').habit.id).toBe(hab.body.habitId);
    expect((await call('PATCH', `goals/${id('Lisbon')}`, { start: '2026-09-01', due: '2026-12-01' })).body.goal).toMatchObject({ start: '2026-09-01', due: '2026-12-01' });
    expect((await call('PATCH', `goals/${id('Lisbon')}`, { start: null })).body.goal.start ?? null).toBeNull();
    expect((await call('POST', `goals/${piano}/plan`, { dates: ['2020-01-01'] })).status).toBeGreaterThanOrEqual(400);
    expect((await call('POST', 'goals/gol-nope00/plan', { dates: ['2026-08-28'] })).status).toBe(404);
  });
  it('adds to a list, and rolls the lists up in the stats', async () => {
    const { call } = await board();
    expect((await call('POST', 'goals', { periodKey: '2026', text: 'London', group: 'Travel' })).body.goal).toMatchObject({ group: 'Travel', cadence: 'once' });
    const st = await call('GET', 'stats');
    expect(st.status).toBe(200);
    expect(st.body.goalLists.find((g: any) => g.label === '2026 · Travel')).toMatchObject({ count: 3 });
  });
  it('moves a goal between periods and lists, and one place at a time', async () => {
    const { call, id, find } = await board();
    const lisbon = id('Lisbon');
    const q = await call('POST', `goals/${lisbon}/move`, { periodKey: '2026-Q4' });
    expect(q.body).toMatchObject({ id: lisbon });
    expect(q.body.board.placed).toMatchObject([{ period: { key: '2026-Q4' }, goals: [{ id: lisbon, periodKey: '2026-Q4' }] }]);
    const w = await call('POST', `goals/${id('Songs on the Piano')}/move`, { every: 'week' });
    expect(w.body.board.repeats).toMatchObject([{ cadence: 'week', title: 'Every week' }]);
    // Apps from before this read `lists` strictly: only day, month and once go there.
    expect(new Set(w.body.board.lists.map((l: any) => l.cadence))).toEqual(new Set(['day', 'month', 'once']));
    const back = await call('POST', `goals/${lisbon}/move`, { list: null });
    expect(find(back.body.board, 'Lisbon')).toMatchObject({ periodKey: '2026' });
    expect(back.body.board.placed).toEqual([]);
    expect((await call('POST', `goals/${lisbon}/move`, {})).status).toBe(400);
    expect((await call('POST', `goals/${lisbon}/move`, { every: 'week', list: 'Buy' })).status).toBe(400);
    expect((await call('POST', `goals/${lisbon}/move`, { periodKey: '2026-H3' })).status).toBe(400);
    expect((await call('POST', 'goals/gol-nope00/move', { every: 'week' })).status).toBe(404);
  });
  it('adds sub-goals, nests them, and refuses a circle', async () => {
    const { call, id, find } = await board();
    const lisbon = id('Lisbon');
    const one = await call('POST', `goals/${lisbon}/steps`, { text: 'Book the flight', date: '2026-08-28' });
    expect(find(one.body.board, 'Lisbon').steps).toMatchObject([{ id: one.body.id, date: '2026-08-28', nested: true, parentId: lisbon }]);
    const two = await call('POST', `goals/${one.body.id}/steps`, { text: 'Renew the passport' });
    expect(find(two.body.board, 'Lisbon').steps[0].steps).toMatchObject([{ text: 'Renew the passport' }]);
    expect((await call('POST', `goals/${lisbon}/move`, { parentId: two.body.id })).status).toBeGreaterThanOrEqual(400);
    const out = await call('POST', `goals/${one.body.id}/move`, { parentId: null });
    expect(find(out.body.board, 'Lisbon').steps).toEqual([]);
    expect((await call('POST', `goals/${lisbon}/steps`, { text: '  ' })).status).toBe(400);
  });
});
