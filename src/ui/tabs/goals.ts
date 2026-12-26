/**
 * Goals: one year on a page, or one kind of period at a time. What counts every day (through a habit), every
 * week, month, quarter or half year; what is for one week, month, quarter or half; and the lists for the year.
 * Any goal holds sub-goals and tasks, moves between all of these, and can be put on the calendar.
 */
import { FuzzySuggestModal, Menu } from 'obsidian';
import type { Habit, Task } from '../../core/types';
import { DAY_HEADING, MONTH_HEADING, REPEAT_HEADINGS, YEAR_HEADING, goalTaskText } from '../../core/goals';
import { humanDate } from '../../core/dates';
import { MONTH_NAMES } from '../../core/dates';
import { monthPeriod, parsePeriod, periodOf, periodsIn, shiftPeriod, yearPeriod, type Period } from '../../core/periods';
import { plainLabel, shortLabel } from '../../core/label';
import { formatRecurrence } from '../../core/recurrence';
import { isOpen } from '../../data/planner';
import { goalTaskDate, tallyLineOn, timesOf, type CellKind, type GoalCell } from '../../data/goals';
import { defaultGoalYear, focusPeriod, goalBoard, rollUp, turnIn, turnsIn, turnsOf, type GoalBoard, type GoalList, type GoalRow } from '../../data/goalBoard';
import { button, chip, empty, h, icon, iconButton, progressBar, richText, section } from '../dom';
import type { UiContext } from '../context';
import { crumbBar } from '../crumbs';
import { askText, habitBadge, wikilinkSuggest } from '../fields';
import { pickProject } from '../menus';
import { toggleHabitDay } from '../habitCard';
import { openTaskEditor } from '../modals/taskEditor';
import { openProjectForm } from '../modals/projectForm';
import { confirmModal } from '../modals/confirm';
import { openDatePicker } from '../modals/datePicker';
import { openMoveGoal } from '../modals/moveGoal';
import { openPlanGoal, type PlanGoalMode } from '../modals/planGoal';
import { openPasteGoals } from '../modals/pasteGoals';
import { targetForPeriod, drawingsButton } from '../drawings';
import { notesButton } from '../notes';

export type GoalFilter = 'all' | 'open' | 'planned' | 'done';
export type GoalScope = 'all' | 'day' | CellKind | 'year';
export interface GoalsState {
  year?: number;
  month?: number;
  filter: GoalFilter;
  collapsed: Map<string, boolean>;
  /** Everything, or one kind of period. */
  scope?: GoalScope;
  /** The week, quarter or half year last looked at, by key; the month is `month`. */
  at?: Partial<Record<CellKind, string>>;
  /** Goals whose sub-goals are open. */
  open?: Set<string>;
  /** Where the typing goes after the next paint: the add box of this goal. */
  typing?: string;
}

export function defaultGoalsState(): GoalsState { return { filter: 'all', collapsed: new Map(), scope: 'all', at: {}, open: new Set() }; }

const SCOPES: [GoalScope, string][] = [['all', 'All'], ['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['quarter', 'Quarter'], ['half', 'Half year'], ['year', 'Year']];

/** The state that shows a period: its own tab for a week, month, quarter or half, everything for a year. */
export function goalsAt(periodKey: string): Partial<GoalsState> {
  const p = parsePeriod(periodKey);
  if (!p) return {};
  if (p.kind === 'year') return { scope: 'all' };
  return { scope: p.kind, ...(p.kind === 'month' ? { month: p.month! } : { at: { [p.kind]: p.key } }) };
}

const FILTERS: [GoalFilter, string][] = [['all', 'All'], ['open', 'Not planned'], ['planned', 'Planned'], ['done', 'Done']];
const pct = (done: number, of: number): string => (of > 0 ? `${Math.round((done / of) * 100)}%` : '–');

export function renderGoals(ctx: UiContext, root: HTMLElement, state: GoalsState): void {
  const today = ctx.today();
  const thisYear = Number(today.slice(0, 4));
  const year = state.year ?? defaultGoalYear(ctx.index.snapshot, today);
  const b = goalBoard(ctx.index.snapshot, year, today, ctx.settings());
  const month = state.month ?? b.focusMonth;
  const go = (y: number): void => { state.year = y; state.month = undefined; ctx.refresh(); };
  const period = yearPeriod(year);

  root.appendChild(crumbBar(ctx, 'goals', [{ label: String(year), active: true }], { homeClick: () => { state.year = undefined; state.month = undefined; ctx.refresh(); } }));
  const when = b.startsIn !== undefined ? `starts in ${b.startsIn} day${b.startsIn === 1 ? '' : 's'}` : b.elapsed >= 1 ? 'the year is over' : `${Math.round(b.elapsed * 100)}% gone`;
  root.appendChild(h('div', { cls: 'helm-day-head' },
    h('div', { cls: 'helm-day-nav' },
      iconButton('chevron-left', 'Previous year', () => go(year - 1)),
      h('button', { cls: ['helm-day-title', year === thisYear && 'is-today'], title: 'Back to this year', onClick: () => go(thisYear) },
        h('span', { cls: 'helm-day-title-main', text: String(year) }),
        h('span', { cls: 'helm-day-title-sub', text: `${b.totals.goals} goal${b.totals.goals === 1 ? '' : 's'} · ${when}` })),
      iconButton('chevron-right', 'Next year', () => go(year + 1))),
    h('div', { cls: 'helm-day-actions' },
      notesButton(ctx, targetForPeriod(period)), drawingsButton(ctx, targetForPeriod(period)),
      button('Paste a list', { icon: 'clipboard-paste', title: 'Turn a list with headings into goals', onClick: () => openPasteGoals(ctx, year) }),
      button('Open year note', { icon: 'file-text', onClick: () => void ctx.run('Open note', async () => ctx.openFile(await ctx.mutations.ensurePeriodicNote(period))) }))));

  const scope = state.scope ?? 'all';
  root.appendChild(h('div', { cls: 'helm-segmented helm-goal-scopes', attr: { role: 'group', 'aria-label': 'Which goals' } }, ...SCOPES.map(([s, label]) => h('button', { cls: ['helm-seg', scope === s && 'is-active'], text: label, attr: { 'aria-pressed': String(scope === s) }, onClick: () => { state.scope = s; ctx.refresh(); } }))));
  if (scope !== 'all' && scope !== 'year' && scope !== 'day') { renderPeriod(ctx, root, b, scope, state); return; }

  if (b.lists.length === 0 && b.placed.length === 0) {
    root.appendChild(empty(`No goals for ${year} yet. Paste the list you already have, or type the first one below.`,
      button('Paste a list', { icon: 'clipboard-paste', primary: true, onClick: () => openPasteGoals(ctx, year) })));
    for (const [title, group, hint] of [[DAY_HEADING, DAY_HEADING, 'Learn the guitar 30 min per day'], [MONTH_HEADING, MONTH_HEADING, '2 x songs on the piano'], [YEAR_HEADING, undefined, 'Pass the exam']] as const) root.appendChild(section(title, {}, addRow(ctx, year, group, `e.g. ${hint}`)));
    return;
  }

  if (scope !== 'day') {
    root.appendChild(scoreTiles(b, month));
    root.appendChild(section('The year so far', { store: state.collapsed, key: 'months' }, yearTable(ctx, b, month, state)));
  }
  const day = b.lists.find((l) => l.cadence === 'day');
  const monthly = b.lists.find((l) => l.cadence === 'month');
  if (scope !== 'year') root.appendChild(section(DAY_HEADING, { count: day?.rows.length ?? 0, store: state.collapsed, key: 'day' },
    ...(day?.rows ?? []).map((r) => dayRow(ctx, b, r, state)), addRow(ctx, year, DAY_HEADING, 'Add something for every day…')));
  if (scope === 'day') return;
  const repeating = (kind: CellKind): void => {
    const l = b.lists.find((x) => x.cadence === kind);
    if (!l) return;
    const p = shownPeriod(ctx, b, kind, state);
    root.appendChild(section(REPEAT_HEADINGS[kind], { count: `${metIn(l, p)}/${l.rows.length} in ${p.label}`, store: state.collapsed, key: kind }, periodNav(ctx, kind, p, state), ...l.rows.map((r) => countRow(ctx, b, r, p, state)), addRow(ctx, year, REPEAT_HEADINGS[kind], `Add to ${REPEAT_HEADINGS[kind].toLowerCase()}…`)));
  };
  if (scope === 'all') {
  repeating('week');
  root.appendChild(section(MONTH_HEADING, { count: monthly ? `${b.months[month - 1]!.met}/${monthly.rows.length} in ${MONTH_NAMES[month - 1]}` : 0, store: state.collapsed, key: 'month' },
    monthly ? monthPicker(ctx, b, month, state) : null,
    ...(monthly?.rows ?? []).map((r) => countRow(ctx, b, r, monthPeriod(year, month), state)), addRow(ctx, year, MONTH_HEADING, 'Add something for every month, like “2 x songs on the piano”…')));
  repeating('quarter');
  repeating('half');
  // What is on a list of its own shows its period there; the rest would be nowhere else on this page.
  const loose = b.placed.flatMap((p) => p.rows).filter((r) => !r.goal.group || r.goal.nested);
  if (loose.length > 0) root.appendChild(section('For one period', { count: `${loose.filter((r) => r.state === 'done').length}/${loose.length}`, store: state.collapsed, key: 'placed' }, ...loose.map((r) => onceRow(ctx, b, r, state))));
  }

  const lists = b.lists.filter((l) => l.cadence === 'once');
  root.appendChild(h('div', { cls: 'helm-toolbar helm-goals-filter' },
    h('div', { cls: 'helm-segmented' }, ...FILTERS.map(([f, label]) => h('button', { cls: ['helm-seg', state.filter === f && 'is-active'], attr: { 'aria-pressed': String(state.filter === f) }, text: label, onClick: () => { state.filter = f; ctx.refresh(); } }))),
    h('span', { cls: 'helm-spacer' }),
    button('New list', { icon: 'list-plus', title: 'A list of its own, like Travel or Buy', onClick: () => newList(ctx, year) })));
  if (!lists.some((l) => l.key === 'year')) lists.unshift({ key: 'year', title: YEAR_HEADING, cadence: 'once', rows: [] });
  for (const l of lists) root.appendChild(listSection(ctx, b, l, state));
  if (scope === 'year') rolledUp(ctx, root, b, period, state);
}

/* ── One week, month, quarter or half year ────────────────────────────── */

const metIn = (l: Pick<GoalList, 'rows'>, p: Period): number => l.rows.filter((r) => { const c = turnIn(r, p); return c !== undefined && c.target > 0 && c.done >= c.target; }).length;
const KIND_NAMES: Record<CellKind, string> = { half: 'Half years', quarter: 'Quarters', month: 'Months', week: 'Weeks' };

/** The shorter periods inside this one, a section each: what is for one of them, then what comes back in each, added up. */
function rolledUp(ctx: UiContext, root: HTMLElement, b: GoalBoard, p: Period, state: GoalsState): void {
  for (const x of rollUp(b, p)) {
    const done = x.placed.filter((r) => r.state === 'done').length + metIn({ rows: x.repeating }, p);
    root.appendChild(section(`${KIND_NAMES[x.kind]} in ${p.label}`, { count: `${done}/${x.placed.length + x.repeating.length}`, store: state.collapsed, key: `in:${p.kind}:${x.kind}` },
      ...x.placed.map((r) => onceRow(ctx, b, r, state)), ...x.repeating.map((r) => countRow(ctx, b, r, p, state))));
  }
}

/** The period on screen: the one picked, as long as it is in the year on screen, else the one that matters now. */
function shownPeriod(ctx: UiContext, b: GoalBoard, kind: CellKind, state: GoalsState): Period {
  if (kind === 'month') return monthPeriod(b.year, state.month ?? b.focusMonth);
  const picked = parsePeriod(state.at?.[kind]);
  return picked?.year === b.year ? picked : focusPeriod(periodsIn(b.year, kind), ctx.today());
}

function showPeriod(ctx: UiContext, p: Period, state: GoalsState): void {
  if (state.year !== p.year) state.month = undefined;
  state.year = p.year;
  if (p.kind === 'month') state.month = p.month; else state.at = { ...state.at, [p.kind]: p.key };
  ctx.refresh();
}

function periodNav(ctx: UiContext, kind: CellKind, p: Period, state: GoalsState): HTMLElement {
  const today = ctx.today();
  const now = periodOf(today, kind);
  return h('div', { cls: 'helm-goal-period' },
    iconButton('chevron-left', `Previous ${kind === 'half' ? 'half year' : kind}`, () => showPeriod(ctx, shiftPeriod(p, -1), state)),
    h('span', { cls: 'helm-goal-period-name' }, h('strong', { text: p.label }), h('span', { cls: 'helm-hint', text: `${humanDate(p.start, today)} – ${humanDate(p.end, today)}` })),
    iconButton('chevron-right', `Next ${kind === 'half' ? 'half year' : kind}`, () => showPeriod(ctx, shiftPeriod(p, 1), state)),
    p.key !== now.key ? button(`To ${now.label}`, { cls: 'helm-btn-quiet', onClick: () => showPeriod(ctx, now, state) }) : chip('now', 'scheduled'));
}

function renderPeriod(ctx: UiContext, root: HTMLElement, b: GoalBoard, kind: CellKind, state: GoalsState): void {
  const p = shownPeriod(ctx, b, kind, state);
  const now = periodOf(ctx.today(), kind);
  const l = b.lists.find((x) => x.cadence === kind);
  const here = b.placed.find((x) => x.period.key === p.key)?.rows ?? [];
  const left = p.end < ctx.today() ? here.filter((r) => r.state !== 'done' && r.state !== 'cancelled') : [];
  root.appendChild(periodNav(ctx, kind, p, state));
  root.appendChild(section(`For ${p.label}`, { count: `${here.filter((r) => r.state === 'done').length}/${here.length}`, store: state.collapsed, key: `for:${kind}`,
    ...(left.length > 0 ? { actions: [button(`Move ${left.length} open to ${now.label}`, { icon: 'arrow-right', onClick: () => void ctx.run('Move goals', async () => { for (const r of left) await ctx.mutations.moveGoal(r.goal.id, { period: now.key }); }) })] } : {}) },
    ...here.map((r) => onceRow(ctx, b, r, state, p.key)), addRow(ctx, p.key, undefined, `Add a goal for ${p.label}…`)));
  root.appendChild(section(REPEAT_HEADINGS[kind], { count: l ? `${metIn(l, p)}/${l.rows.length} met` : 0, store: state.collapsed, key: kind },
    ...(l?.rows ?? []).map((r) => countRow(ctx, b, r, p, state)), addRow(ctx, b.year, REPEAT_HEADINGS[kind], `Add something for ${REPEAT_HEADINGS[kind].toLowerCase()}, like “2 x songs”…`)));
  rolledUp(ctx, root, b, p, state);
}

/* ── The year at a glance ────────────────────────────────────────────── */

function scoreTiles(b: GoalBoard, month: number): HTMLElement {
  const m = b.months[month - 1]!;
  const t = b.totals;
  const running = b.startsIn === undefined && b.elapsed < 1;
  const tile = (value: string, label: string, fraction: number | undefined, cls = ''): HTMLElement => h('div', { cls: ['helm-stat', 'helm-goal-tile', cls] },
    h('div', { cls: 'helm-stat-value', text: value }), h('div', { cls: 'helm-stat-label', text: label }), fraction !== undefined ? progressBar(fraction, 'is-thin') : null);
  return h('div', { cls: 'helm-stats' },
    running ? tile(`${t.todayDone}/${t.todayDue}`, 'done today', t.todayDue ? t.todayDone / t.todayDue : 0, t.todayDue > 0 && t.todayDone === t.todayDue ? 'is-good' : '') : null,
    tile(pct(t.dayDone, t.dayDue), 'of the daily goals kept', t.dayDue ? t.dayDone / t.dayDue : 0),
    tile(`${m.monthDone}/${m.monthTarget}`, `monthly goals in ${MONTH_NAMES[month - 1]}`, m.monthTarget ? m.monthDone / m.monthTarget : 0, m.monthTarget > 0 && m.monthDone === m.monthTarget ? 'is-good' : ''),
    tile(`${t.onceDone}/${t.onceTotal}`, `done this year · ${t.oncePlanned} under way or planned`, t.onceTotal ? t.onceDone / t.onceTotal : 0));
}

/** A cell that fills with colour as the score rises; the number is always there, so colour is never the only sign. */
function cell(text: string, fraction: number | undefined, title: string, cls: (string | false | undefined)[] = []): HTMLElement {
  const el = h('span', { cls: ['helm-goal-cell', ...cls, fraction === undefined && 'is-idle', fraction !== undefined && fraction >= 1 && 'is-full'], text, title });
  if (fraction !== undefined) el.style.setProperty('--fill', `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`);
  return el;
}

function yearTable(ctx: UiContext, b: GoalBoard, month: number, state: GoalsState): HTMLElement {
  const pick = (m: number): void => { state.month = m; ctx.refresh(); };
  const has = (c: GoalList['cadence']): boolean => b.lists.some((l) => l.cadence === c);
  const row = (label: string, of: (m: GoalBoard['months'][number]) => HTMLElement): HTMLElement => h('tr', {}, h('th', { text: label, attr: { scope: 'row' } }), ...b.months.map((m) => h('td', { cls: [m.month === month && 'is-selected'] }, of(m))));
  return h('div', { cls: 'helm-table-wrap' }, h('table', { cls: 'helm-goal-year' },
    h('thead', {}, h('tr', {}, h('th'), ...b.months.map((m) => h('th', { cls: [m.state === 'now' && 'is-current', m.month === month && 'is-selected'], attr: { scope: 'col' } }, h('button', { cls: 'helm-goal-month', text: m.label, title: `Show ${MONTH_NAMES[m.month - 1]}`, attr: { 'aria-pressed': String(m.month === month) }, onClick: () => pick(m.month) }))))),
    h('tbody', {},
      has('day') ? row(DAY_HEADING, (m) => cell(m.dayDue ? pct(m.dayDone, m.dayDue) : '', m.dayDue ? m.dayDone / m.dayDue : undefined, m.dayDue ? `${m.dayDone} of ${m.dayDue} habit days` : 'Nothing counted yet')) : null,
      has('month') ? row(MONTH_HEADING, (m) => cell(m.state === 'future' && m.monthDone === 0 ? '' : `${m.monthDone}/${m.monthTarget}`, m.monthTarget && (m.state !== 'future' || m.monthDone > 0) ? m.monthDone / m.monthTarget : undefined, `${m.monthDone} of ${m.monthTarget} · ${m.met} of ${m.goals} goals met`)) : null,
      has('once') ? row('Finished', (m) => cell(m.finished ? String(m.finished) : '', m.finished ? 1 : undefined, `${m.finished} goal${m.finished === 1 ? '' : 's'} of the year finished`)) : null)));
}

/** A goal's turns as small cells: its months, or the weeks around the one on screen, its quarters, its halves. */
function cellStrip(r: GoalRow, p?: Period): HTMLElement {
  const selected = p?.key;
  let cells = r.goal.cadence === 'once' || r.goal.cadence === 'day' ? r.months : turnsOf(r);
  // On the page of a longer period, only the turns inside it.
  if (p && !cells.some((c) => c.key === p.key)) cells = turnsIn(r, p);
  if (cells.length > 12) { const on = cells.findIndex((c) => c.key === selected); const i = on >= 0 ? on : Math.max(0, cells.findIndex((c) => c.state === 'now')); const from = Math.max(0, Math.min(cells.length - 12, i - 8)); cells = cells.slice(from, from + 12); }
  const word = (m: GoalCell): string => {
    const p = parsePeriod(m.key)!;
    const name = p.kind === 'month' ? MONTH_NAMES[p.month! - 1]! : p.label;
    if (m.state === 'before') return `${name}: not started`;
    if (r.goal.cadence === 'day') return m.target ? `${name}: ${m.done} of ${m.target} days` : `${name}: nothing counted yet`;
    return `${name}: ${m.done} of ${m.target}${m.planned ? `, ${m.planned} planned` : ''}`;
  };
  return h('div', { cls: 'helm-goal-strip', attr: { role: 'img', 'aria-label': cells.filter((m) => m.done > 0 || m.planned > 0).map(word).join('; ') || 'Nothing counted yet' } },
    ...cells.map((m) => {
      const counts = m.target > 0 && (m.state !== 'future' || m.done > 0);
      return cell(r.goal.cadence !== 'day' && m.done > 0 ? String(m.done) : '', counts ? m.done / m.target : undefined, word(m), [m.state === 'before' && 'is-before', m.key === selected && 'is-selected', m.planned > 0 && m.done < m.target && 'is-planned']);
    }));
}

/* ── Every day ───────────────────────────────────────────────────────── */

function dayRow(ctx: UiContext, b: GoalBoard, r: GoalRow, state: GoalsState): HTMLElement {
  const today = ctx.today();
  const live = today.startsWith(String(b.year)) && r.state !== 'cancelled';
  const hb = r.habit;
  const tick = hb && live && r.today !== 'off'
    ? h('button', { cls: ['helm-check', `mark-${r.today === 'done' ? 'done' : r.today === 'skipped' ? 'cancelled' : 'todo'}`], title: r.today === 'done' ? 'Take today’s tick off' : 'Done today', attr: { role: 'checkbox', 'aria-checked': String(r.today === 'done'), 'aria-label': `${plainLabel(r.goal.text)}, today` }, onClick: () => void ctx.run('Habit', () => toggleHabitDay(ctx, hb, today, r.today === 'done' ? 'done' : 'pending')) }, r.today === 'done' ? icon('check') : null)
    : h('span', { cls: 'helm-goal-mark' }, icon('repeat'));
  const meta = h('div', { cls: 'helm-task-meta' });
  if (hb) {
    const c = h('span', { cls: 'helm-chip habit', title: 'The habit that keeps the score' }, habitBadge(ctx, hb), h('span', { text: hb.title }));
    c.addEventListener('click', () => ctx.navigate('habits'));
    meta.append(c);
    if (r.streak > 0) meta.append(chip(`🔥 ${r.streak}`, 'streak', `${r.streak} day streak`));
    if (r.target > 0) meta.append(chip(`${r.done} of ${r.target} days`, 'count'));
    else if (hb.created && hb.created > today) meta.append(chip(`starts ${humanDate(hb.created, today)}`, 'scheduled'));
  } else if (r.state !== 'cancelled') {
    if (r.suggestion) meta.append(button(`Use “${r.suggestion.title}”`, { icon: 'link', cls: 'helm-goal-link', title: 'Let this habit keep the score', onClick: () => void ctx.run('Link habit', () => ctx.mutations.setGoalHabit(r.goal.key, r.suggestion!.id)) }));
    meta.append(button('Make it a habit', { icon: 'plus', cls: 'helm-goal-link', title: 'A new daily habit, starting with the goal', onClick: () => void ctx.run('New habit', () => ctx.mutations.habitForGoal(r.goal.key)) }));
  }
  startChip(ctx, r, meta);
  return goalLine(ctx, b, r, state, tick, meta, hb ? cellStrip(r) : null, []);
}

class HabitPicker extends FuzzySuggestModal<Habit> {
  constructor(private ctx: UiContext, private onPick: (h: Habit) => void) { super(ctx.app); this.setPlaceholder('Which habit keeps the score?'); }
  getItems(): Habit[] { return this.ctx.index.allHabits().filter((x) => !x.removed); }
  getItemText(x: Habit): string { return `${x.icon ? `${x.icon} ` : ''}${x.title}`; }
  onChooseItem(x: Habit): void { this.onPick(x); }
}

/* ── Every week, month, quarter, half year ─────────────────────────────────────────────────────── */

function monthPicker(ctx: UiContext, b: GoalBoard, month: number, state: GoalsState): HTMLElement {
  return h('div', { cls: 'helm-segmented helm-goal-months' }, ...b.months.map((m) => h('button', { cls: ['helm-seg', m.month === month && 'is-active', m.state === 'now' && 'is-current'], text: m.label, attr: { 'aria-pressed': String(m.month === month) }, onClick: () => { state.month = m.month; ctx.refresh(); } })));
}

function countRow(ctx: UiContext, b: GoalBoard, r: GoalRow, p: Period, state: GoalsState): HTMLElement {
  const today = ctx.today();
  const m: GoalCell = turnIn(r, p) ?? { key: p.key, state: 'before', done: 0, target: 0, planned: 0 };
  const full = m.target > 0 && m.done >= m.target;
  const badge = h('span', { cls: ['helm-goal-count', full && 'is-full'], text: m.target ? `${m.done}/${m.target}` : '–', title: `${p.kind === 'month' ? MONTH_NAMES[p.month! - 1] : p.label}: ${m.done} of ${m.target}` });
  const meta = h('div', { cls: 'helm-task-meta' }, ...taskChips(ctx, r.tasks.filter((t) => { const d = goalTaskDate(t); return d !== undefined && d >= p.start && d <= p.end; })));
  startChip(ctx, r, meta);
  // It is logged where it happened: today, or for a period gone by, on its last day. That day has to be in the year.
  const last = p.end > `${b.year}-12-31` ? `${b.year}-12-31` : p.end;
  const on = today >= p.start && today <= last ? today : last < today ? last : undefined;
  const canLog = on !== undefined && m.state !== 'before' && r.state !== 'cancelled';
  const tally = canLog ? tallyLineOn(ctx.index.snapshot, r.goal, on) : undefined;
  return goalLine(ctx, b, r, state, badge, meta, cellStrip(r, p), [
    canLog && tally ? iconButton('minus', `Take one off (${humanDate(on, today)})`, () => void ctx.run('Goal', () => ctx.mutations.logGoal(r.goal.key, on, { by: -1 }))) : null,
    canLog ? button('', { icon: 'plus', cls: 'helm-goal-plus', title: `Did one: count it on ${humanDate(on, today)}`, onClick: () => void ctx.run('Goal', () => ctx.mutations.logGoal(r.goal.key, on)) }) : null,
    planButton(ctx, b, r, Number((today >= p.start && today <= p.end ? today : p.start).slice(5, 7))),
  ], full);
}

/* ── Lists for the year ──────────────────────────────────────────────── */

function listSection(ctx: UiContext, b: GoalBoard, l: GoalList, state: GoalsState): HTMLElement {
  const show = (r: GoalRow): boolean => state.filter === 'all' || (state.filter === 'done' ? r.state === 'done' : state.filter === 'open' ? r.state === 'open' || r.state === 'later' : r.state === 'planned' || r.state === 'doing');
  const rows = l.rows.filter(show);
  const live = l.rows.filter((r) => r.state !== 'cancelled');
  return section(l.title, { count: `${live.filter((r) => r.state === 'done').length}/${live.length}`, store: state.collapsed, key: l.key },
    rows.length === 0 && l.rows.length > 0 ? h('div', { cls: 'helm-hint helm-goal-none', text: 'Nothing here with this filter.' }) : null,
    ...rows.map((r) => onceRow(ctx, b, r, state)),
    addRow(ctx, b.year, l.key === 'year' ? YEAR_HEADING : l.title, l.key === 'year' ? 'Add a goal for the year…' : `Add to ${l.title}…`));
}

/** The tick of a goal that is reached once. */
function goalTick(ctx: UiContext, g: GoalRow['goal']): HTMLElement {
  const done = g.status === 'done';
  return h('button', { cls: ['helm-check', `mark-${g.status}`], title: done ? 'Reopen' : 'Achieved', attr: { role: 'checkbox', 'aria-checked': String(done), 'aria-label': plainLabel(g.text) }, onClick: () => void ctx.run('Goal', () => ctx.mutations.setStatus(g.key, done || g.status === 'cancelled' ? 'todo' : 'done')) }, done ? icon('check') : g.status === 'cancelled' ? icon('x') : null);
}

/** What a goal is for, when that is not the year itself; a click goes there. */
function periodChip(ctx: UiContext, r: GoalRow, state: GoalsState): HTMLElement | null {
  const p = parsePeriod(r.goal.periodKey);
  if (!p || p.kind === 'year') return null;
  const c = h('button', { cls: ['helm-chip', 'helm-goal-task', r.state !== 'done' && p.end < ctx.today() ? 'due is-overdue' : 'period'], title: `For ${p.label}`, onClick: () => { state.scope = p.kind as CellKind; showPeriod(ctx, p, state); } }, icon('calendar-range'), h('span', { text: p.label }));
  return c;
}

function onceRow(ctx: UiContext, b: GoalBoard, r: GoalRow, state: GoalsState, on?: string): HTMLElement {
  const g = r.goal;
  const today = ctx.today();
  const done = r.state === 'done';
  const tick = goalTick(ctx, g);
  const meta = h('div', { cls: 'helm-task-meta' });
  const when = g.periodKey === on ? null : periodChip(ctx, r, state);
  if (when) meta.append(when);
  if (g.scheduled) meta.append(chip(humanDate(g.scheduled, today), !done && g.scheduled < today ? 'due is-overdue' : 'scheduled', g.scheduled));
  if (done && g.done) meta.append(chip(humanDate(g.done, today), 'done-date', 'Achieved'));
  if (g.target > 1) meta.append(chip(`${r.done} of ${g.target}`, r.done >= g.target ? 'done-count' : 'count'));
  startChip(ctx, r, meta);
  if (g.due && !done) meta.append(chip(`by ${humanDate(g.due, today)}`, g.due < today ? 'due is-overdue' : 'due', g.due));
  for (const p of r.projects) { const c = chip(p.project.title, 'project', `${p.done} of ${p.total} tasks done`); c.addEventListener('click', () => ctx.navigate('projects', { projectId: p.project.id })); meta.append(c); }
  meta.append(...taskChips(ctx, r.tasks));
  const bar = !done && r.state === 'doing' && r.progress > 0 ? h('div', { cls: 'helm-goal-bar' }, progressBar(r.progress, 'is-thin'), h('span', { cls: 'helm-hint', text: `${Math.round(r.progress * 100)}%` })) : null;
  return goalLine(ctx, b, r, state, tick, meta, bar, [done || g.status === 'cancelled' ? null : planButton(ctx, b, r)], done);
}

/* ── Shared pieces ───────────────────────────────────────────────────── */

/** Left out on a narrow pane, where the row's menu has it. */
const wide = (el: HTMLElement): HTMLElement => { el.classList.add('helm-goal-more-room'); return el; };

function goalLine(ctx: UiContext, b: GoalBoard, r: GoalRow, state: GoalsState, lead: HTMLElement, meta: HTMLElement, side: HTMLElement | null, actions: (HTMLElement | null | undefined | false)[], quiet = false): HTMLElement {
  const task = ctx.index.task(r.goal.key);
  if (r.parent) meta.prepend(h('span', { cls: 'helm-chip helm-goal-of', title: `Part of ${r.parent.text}` }, icon('corner-left-up'), h('span', { text: shortLabel(goalTaskText(r.parent.text), 28) })));
  if (r.steps.length > 0) meta.append(stepsToggle(ctx, r, state));
  const row = h('div', { cls: ['helm-goal-row', `is-${r.goal.cadence}`, r.state === 'done' && 'is-done', r.state === 'cancelled' && 'is-cancelled', `is-${r.goal.cadence === 'once' ? 'one' : r.goal.cadence === 'day' ? 'habit' : 'count'}`, quiet && 'is-quiet'], attr: { 'data-goal': r.goal.id }, onContextMenu: (ev) => { ev.preventDefault(); goalRowMenu(ctx, r, state, ev); } },
    h('div', { cls: 'helm-goal-lead' }, lead),
    h('div', { cls: 'helm-goal-body' },
      h('div', { cls: 'helm-goal-name', title: 'Edit', onActivate: (ev) => { if (!(ev.target as HTMLElement).closest('a') && task) openTaskEditor(ctx, task); } }, richText(r.goal.text, (t) => ctx.openLink(t, r.goal.path))),
      meta.childNodes.length > 0 ? meta : null),
    side ? h('div', { cls: 'helm-goal-side' }, side) : null,
    h('div', { cls: 'helm-goal-actions' }, ...actions,
      wide(iconButton('list-plus', 'Add a sub-goal or task', () => openSteps(ctx, r, state))),
      wide(iconButton('move', 'Move to another period or list…', () => openMoveGoal(ctx, { goal: r.goal, year: b.year }))),
      iconButton('more-horizontal', 'More…', (ev) => goalRowMenu(ctx, r, state, ev))));
  return h('div', { cls: 'helm-goal-item' }, row, state.open?.has(r.goal.id) ? stepsBlock(ctx, b, r, state) : null);
}

/* ── Sub-goals and tasks inside a goal ───────────────────────────────── */

function openSteps(ctx: UiContext, r: GoalRow, state: GoalsState): void {
  (state.open ??= new Set()).add(r.goal.id);
  state.typing = r.goal.id;
  ctx.refresh();
}

function stepsToggle(ctx: UiContext, r: GoalRow, state: GoalsState): HTMLElement {
  const open = state.open?.has(r.goal.id) ?? false;
  const live = r.steps.filter((s) => s.state !== 'cancelled' && s.goal.cadence === 'once');
  const label = live.length > 0 ? `${live.filter((s) => s.state === 'done').length}/${live.length}` : String(r.steps.length);
  return h('button', { cls: ['helm-chip', 'helm-goal-task', 'helm-goal-steps-toggle'], title: open ? 'Hide the sub-goals' : 'Show the sub-goals', attr: { 'aria-expanded': String(open) }, onClick: () => { const s = (state.open ??= new Set()); if (open) s.delete(r.goal.id); else s.add(r.goal.id); ctx.refresh(); } },
    icon(open ? 'chevron-down' : 'chevron-right'), h('span', { text: label }));
}

function stepsBlock(ctx: UiContext, b: GoalBoard, r: GoalRow, state: GoalsState): HTMLElement {
  const input = h('input', { cls: 'helm-quickadd-input', attr: { type: 'text', placeholder: 'Add a sub-goal or task…', 'aria-label': `Add a sub-goal or task to ${plainLabel(r.goal.text)}` } });
  const on = h('input', { cls: 'helm-goal-step-date', title: 'The day, if it is a task for one', attr: { type: 'date', 'aria-label': 'Day, optional' } });
  wikilinkSuggest(ctx, input);
  const add = (): void => {
    if (input.value.trim() === '') return;
    const text = input.value;
    const date = on.value;
    input.value = '';
    state.typing = r.goal.id;
    void ctx.run('Add sub-goal', () => ctx.mutations.addGoalStep(r.goal.key, text, date ? { date } : {}));
  };
  for (const el of [input, on]) el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) add(); });
  if (state.typing === r.goal.id) setTimeout(() => { if (input.isConnected) { input.focus(); state.typing = undefined; } }, 0);
  return h('div', { cls: 'helm-goal-steps' }, ...r.steps.map((s) => stepRow(ctx, b, s, r, state)), h('div', { cls: 'helm-quickadd' }, icon('plus'), input, on));
}

function stepRow(ctx: UiContext, b: GoalBoard, r: GoalRow, over: GoalRow, state: GoalsState): HTMLElement {
  const g = r.goal;
  const today = ctx.today();
  const done = r.state === 'done';
  const task = ctx.index.task(g.key);
  const meta = h('div', { cls: 'helm-task-meta' });
  if (g.cadence !== 'once') meta.append(chip(REPEAT_HEADINGS[g.cadence].toLowerCase(), 'count'));
  const when = g.periodKey !== over.goal.periodKey ? periodChip(ctx, r, state) : null;
  if (when) meta.append(when);
  if (g.scheduled) meta.append(chip(humanDate(g.scheduled, today), !done && g.scheduled < today ? 'due is-overdue' : 'scheduled', g.scheduled));
  if (done && g.done) meta.append(chip(humanDate(g.done, today), 'done-date'));
  meta.append(...taskChips(ctx, r.tasks));
  if (r.steps.length > 0) meta.append(stepsToggle(ctx, r, state));
  return h('div', { cls: 'helm-goal-step-item' },
    h('div', { cls: ['helm-goal-step', done && 'is-done', r.state === 'cancelled' && 'is-cancelled'], attr: { 'data-goal': g.id }, onContextMenu: (ev) => { ev.preventDefault(); goalRowMenu(ctx, r, state, ev); } },
      h('div', { cls: 'helm-goal-lead' }, g.cadence === 'once' ? goalTick(ctx, g) : h('span', { cls: 'helm-goal-mark' }, icon('repeat'))),
      h('div', { cls: 'helm-goal-body' },
        h('div', { cls: 'helm-goal-name', title: 'Edit', onActivate: (ev) => { if (!(ev.target as HTMLElement).closest('a') && task) openTaskEditor(ctx, task); } }, richText(g.text, (t) => ctx.openLink(t, g.path))),
        meta.childNodes.length > 0 ? meta : null),
      h('div', { cls: 'helm-goal-actions' }, iconButton('move', 'Move to another period or list…', () => openMoveGoal(ctx, { goal: g, year: b.year })), iconButton('more-horizontal', 'More…', (ev) => goalRowMenu(ctx, r, state, ev)))),
    state.open?.has(g.id) ? stepsBlock(ctx, b, r, state) : null);
}

const planButton = (ctx: UiContext, b: GoalBoard, r: GoalRow, month?: number): HTMLElement | null =>
  (r.state === 'cancelled' || b.elapsed >= 1 ? null : button('Plan', { icon: 'calendar-plus', cls: 'helm-goal-plan', title: 'Put it on a day, several days, or let it repeat', onClick: () => openPlanGoal(ctx, r.goal, { ...(month ? { month } : {}) }) }));

function startChip(ctx: UiContext, r: GoalRow, meta: HTMLElement): void {
  const s = r.goal.start;
  if (s && s > ctx.today() && r.state !== 'done') meta.append(chip(`starts ${humanDate(s, ctx.today())}`, 'scheduled', s));
}

/** The goal's tasks as chips: what is planned first, then what is done, each opening the task. */
function taskChips(ctx: UiContext, tasks: Task[]): HTMLElement[] {
  const today = ctx.today();
  const list = [...tasks.filter(isOpen), ...tasks.filter((t) => t.status === 'done').reverse()];
  const MAX = 5;
  const chips = list.slice(0, MAX).map((t) => {
    const d = goalTaskDate(t);
    const n = timesOf(t);
    const late = isOpen(t) && d !== undefined && d < today;
    const label = `${d ? humanDate(d, today) : 'no date'}${n > 1 ? ` ×${n}` : ''}`;
    return h('button', { cls: ['helm-chip', 'helm-goal-task', t.status === 'done' ? 'done' : late ? 'due is-overdue' : 'scheduled'], title: `${plainLabel(t.text)}${t.recurrence ? ` · ${formatRecurrence(t.recurrence)}` : ''}`, onClick: () => { const now = ctx.index.task(t.key); if (now) openTaskEditor(ctx, now); } },
      icon(t.status === 'done' ? 'check' : t.recurrence ? 'repeat' : 'calendar'), h('span', { text: label }));
  });
  if (list.length > MAX) chips.push(h('button', { cls: 'helm-chip helm-goal-task', text: `+${list.length - MAX}`, title: list.slice(MAX).map((t) => plainLabel(t.text)).join('\n') }));
  return chips;
}

function addRow(ctx: UiContext, period: number | string, group: string | undefined, placeholder: string): HTMLElement {
  const input = h('input', { cls: 'helm-quickadd-input', attr: { type: 'text', placeholder, 'aria-label': placeholder } });
  wikilinkSuggest(ctx, input);
  input.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.isComposing || input.value.trim() === '') return;
    const v = input.value;
    input.value = '';
    void ctx.run('Add goal', () => ctx.mutations.addGoal(String(period), v, group));
  });
  return h('div', { cls: 'helm-quickadd' }, icon('plus'), input);
}

function newList(ctx: UiContext, year: number): void {
  askText(ctx, { title: 'New list', label: 'Name', placeholder: 'Travel', cta: 'Next', onDone: (name) => {
    if (!name) return;
    askText(ctx, { title: name, label: 'First goal on it', cta: 'Add', onDone: (text) => { if (text) void ctx.run('Add goal', () => ctx.mutations.addGoal(String(year), text, name)); } });
  } });
}

function goalRowMenu(ctx: UiContext, r: GoalRow, state: GoalsState, ev: MouseEvent): void {
  const g = r.goal;
  const menu = new Menu();
  const task = ctx.index.task(g.key);
  const plan = (title: string, ic: string, mode: PlanGoalMode): void => { menu.addItem((i) => i.setTitle(title).setIcon(ic).onClick(() => openPlanGoal(ctx, g, { mode }))); };
  if (task) menu.addItem((i) => i.setTitle('Edit…').setIcon('pencil').onClick(() => openTaskEditor(ctx, task)));
  menu.addItem((i) => i.setTitle('Add a sub-goal or task…').setIcon('list-plus').onClick(() => openSteps(ctx, r, state)));
  menu.addItem((i) => i.setTitle('Move to…').setIcon('move').onClick(() => openMoveGoal(ctx, { goal: g, year: parsePeriod(g.periodKey)!.year })));
  if (g.nested) {
    menu.addItem((i) => i.setTitle(g.scheduled ? `On ${humanDate(g.scheduled, ctx.today())}, change the day…` : 'Do it on a day…').setIcon('calendar').onClick(() => openDatePicker(ctx, { title: shortLabel(g.text, 60), ...(g.scheduled ? { initial: g.scheduled } : {}) }, (d) => { if (d) void ctx.run('Plan', () => ctx.mutations.moveGoal(g.id, { date: d })); })));
    if (g.scheduled) menu.addItem((i) => i.setTitle('Take it off that day').setIcon('calendar-x').onClick(() => void ctx.run('Unschedule', () => ctx.mutations.schedule(g.key, undefined))));
  } else if (g.cadence !== 'day') { plan('Plan it on a day…', 'calendar-plus', 'days'); plan('Let it repeat…', 'repeat', 'repeat'); }
  plan('Start and target date…', 'flag', 'dates');
  if (g.cadence === 'day') {
    menu.addSeparator();
    menu.addItem((i) => i.setTitle(r.habit ? 'Change the habit…' : 'Link a habit…').setIcon('link').onClick(() => new HabitPicker(ctx, (hb) => void ctx.run('Link habit', () => ctx.mutations.setGoalHabit(g.key, hb.id))).open()));
    if (r.habit) menu.addItem((i) => i.setTitle('Unlink the habit').setIcon('unlink').onClick(() => void ctx.run('Unlink habit', () => ctx.mutations.setGoalHabit(g.key, null))));
    else menu.addItem((i) => i.setTitle('Make it a habit').setIcon('plus').onClick(() => void ctx.run('New habit', () => ctx.mutations.habitForGoal(g.key))));
  }
  if (g.cadence === 'once') {
    menu.addSeparator();
    if (g.target > 1) menu.addItem((i) => i.setTitle('Did one today').setIcon('plus').onClick(() => void ctx.run('Goal', () => ctx.mutations.logGoal(g.key, ctx.today()))));
    menu.addItem((i) => i.setTitle('Link a project…').setIcon('folder').onClick(() => pickProject(ctx, (p) => void ctx.run('Link', () => ctx.mutations.linkProjectToGoal(p.id, g.key)))));
    menu.addItem((i) => i.setTitle('New project for this goal…').setIcon('folder-plus').onClick(() => openProjectForm(ctx, { period: g.periodKey, goalKey: g.key, onCreated: (p) => ctx.navigate('projects', { projectId: p.id }) })));
  }
  menu.addSeparator();
  menu.addItem((i) => i.setTitle('Open in note').setIcon('file-text').onClick(() => void ctx.openFile(g.path, g.line)));
  menu.addItem((i) => i.setTitle(g.status === 'cancelled' ? 'Pick it up again' : 'Drop this goal').setIcon(g.status === 'cancelled' ? 'undo' : 'x-circle').onClick(() => void ctx.run('Goal', () => ctx.mutations.setStatus(g.key, g.status === 'cancelled' ? 'todo' : 'cancelled'))));
  menu.addItem((i) => i.setTitle('Delete goal').setIcon('trash').setWarning(true).onClick(() => { void confirmModal(ctx, { title: 'Delete goal', body: `Delete “${shortLabel(goalTaskText(g.text), 80)}”? ${r.steps.some((s) => s.goal.nested) ? 'Everything under it goes with it. ' : ''}Its planned and finished tasks on your days stay where they are.`, cta: 'Delete', warning: true }).then((ok) => { if (ok) void ctx.run('Delete goal', () => ctx.mutations.deleteTask(g.key)); }); }));
  menu.showAtMouseEvent(ev);
}
