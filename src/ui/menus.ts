/** Context menus and pickers built on Obsidian's Menu / SuggestModal. */
import { openMoveGoal } from './modals/moveGoal';
import { linkedNoteOf } from '../core/label';
import { projectSongNote } from './songNote';
import { FuzzySuggestModal, Menu } from 'obsidian';
import type { Goal, HelmSettings, IsoDate, Project, Task, TaskStatus } from '../core/types';
import { addDays, humanDate, startOfWeek, WEEKDAY_NAMES, WEEKDAY_SHORT } from '../core/dates';
import type { UiContext } from './context';
import { addDrawingItems, targetForTask } from './drawings';
import { addNoteItems } from './notes';
import { addLinkItems } from './links';
import { openFollowUp } from './modals/followUp';
import { openSubtask } from './modals/subtask';
import { openRecurringDelete } from './modals/deleteRecurring';
import { openProjectForm } from './modals/projectForm';
import { plainLabel, shortLabel } from '../core/label';
import { goalTaskText } from '../core/goals';
import { formatRecurrence, parseRecurrence } from '../core/recurrence';
import { REPEAT_PRESETS } from './fields';
import { isOpen, nextOccurrenceOf } from '../data/planner';
import { baseName } from '../data/vault';
import { openDatePicker } from './modals/datePicker';
import { openTaskEditor } from './modals/taskEditor';
import { PRIORITY_ORDER } from '../core/taskLine';
import { DAY_PARTS, PART_LABEL, partOfTime, type DayPart } from '../core/dailyNote';
import { confirmModal } from './modals/confirm';
import { addColorItems } from './eventColors';

export interface ScheduleOption { label: string; date: IsoDate | undefined; icon: string; /** The first day of next week: a line goes above it. */ weekBreak?: boolean }

/** Days ahead the Move menu names, after Today: tomorrow and the five after it. */
export const NAMED_DAYS = 6;

/**
 * The days to move a task to, by name, so “Thursday afternoon” is two hovers instead of the date picker.
 * A rolling week — tomorrow and the five days after it — so the list never runs dry: on a Sunday it is
 * next week's days (a line marks where next week starts). Next week's first day is offered as such only
 * when it lies beyond that, which is on the first day of a week.
 */
export function scheduleOptions(today: IsoDate, weekStartsOn: 1 | 7): ScheduleOption[] {
  const nextWeek = addDays(startOfWeek(today, weekStartsOn), 7);
  const named = (d: IsoDate): string => {
    const [wd, ...rest] = humanDate(d).split(' ');
    const name = WEEKDAY_NAMES[WEEKDAY_SHORT.indexOf(wd!)]!;
    return `${name[0]!.toUpperCase()}${name.slice(1)} ${rest.join(' ')}`;
  };
  const days: ScheduleOption[] = [];
  for (let i = 1; i <= NAMED_DAYS; i++) {
    const d = addDays(today, i);
    days.push({ label: i === 1 ? 'Tomorrow' : named(d), date: d, icon: i === 1 ? 'sunrise' : 'calendar-range', ...(d === nextWeek ? { weekBreak: true } : {}) });
  }
  return [
    { label: 'Today', date: today, icon: 'sun' },
    ...days,
    ...(nextWeek > addDays(today, NAMED_DAYS) ? [{ label: `Next week (${humanDate(nextWeek)})`, date: nextWeek, icon: 'calendar', weekBreak: true }] : []),
    { label: 'Pick a date…', date: 'pick' as unknown as IsoDate, icon: 'calendar-days' },
    { label: 'Unschedule', date: undefined, icon: 'calendar-x' },
  ];
}

/**
 * Dates to move a task to. Each day opens onto the parts of the day, so “tomorrow morning” is one
 * hover away; the first entry keeps whatever part the task already has.
 */
export function addScheduleItems(menu: Menu, ctx: UiContext, task: Task, opts: { unschedule?: boolean } = {}): void {
  const today = ctx.today();
  const move = (date: IsoDate | undefined, part?: DayPart): void => void ctx.run(date ? 'Schedule' : 'Unschedule', () => ctx.mutations.schedule(task.key, date, part));
  // Where it belongs in a day: its time decides when it has one, whatever section its line sits in now.
  const lands = partItLandsIn(task, ctx.settings());
  const partIcon = (p: DayPart): string => (p === 'morning' ? 'sunrise' : p === 'afternoon' ? 'sun' : p === 'evening' ? 'moon' : 'clock');
  // The day it already sits on is not a move: its submenu would be the parts of that day, which is
  // exactly what “Part of …” below already offers. Offer each day once.
  const its = task.scheduled ?? task.noteDate;
  let days = 0;   // a line above next week only between days, never at the top
  for (const o of scheduleOptions(today, ctx.settings().weekStartsOn)) {
    if (o.date !== undefined && (o.date as unknown) !== 'pick' && o.date === its) continue;
    if ((o.date as unknown) === 'pick') {
      menu.addItem((i) => i.setTitle(o.label).setIcon(o.icon).onClick(() => openDatePicker(ctx, { title: `Schedule “${plainLabel(task.text)}”`, initial: task.scheduled ?? task.noteDate ?? today, parts: true, times: { ...(task.time ? { start: task.time.start } : {}), ...(task.time?.end ? { end: task.time.end } : {}), ...(task.effortMinutes ? { effortMinutes: task.effortMinutes } : {}) } }, (d, part, time) => { if (d && time) void ctx.run('Schedule', () => ctx.mutations.scheduleAt(task.key, d, time, part)); else move(d, part ?? lands); })));
      continue;
    }
    if (o.date === undefined) { if (opts.unschedule !== false) menu.addItem((i) => i.setTitle(o.label).setIcon(o.icon).onClick(() => move(undefined))); continue; }
    const date = o.date;
    if (o.weekBreak && days > 0) menu.addSeparator();
    days++;
    menu.addItem((i) => {
      i.setTitle(o.label).setIcon(o.icon);
      const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
      sub.addItem((j) => j.setTitle(lands && lands !== 'anytime' ? `Keep the ${lands}` : 'Just move it').setIcon('check').onClick(() => move(date, lands)));
      sub.addSeparator();
      for (const p of DAY_PARTS) sub.addItem((j) => j.setTitle(PART_LABEL[p]).setIcon(partIcon(p)).setChecked(lands === p).onClick(() => move(date, p)));
    });
  }
}

/**
 * The part of the day a task belongs to: its time decides when it has one, else the section its line
 * sits in. An 11:00 task is a morning task even if its line was left under Evening.
 */
export function partItLandsIn(task: Task, settings: HelmSettings): DayPart | undefined {
  if (task.time) return partOfTime(task.time.start, settings);
  return task.part;
}

export const STATUS_LABELS: Record<TaskStatus, { label: string; icon: string }> = {
  todo: { label: 'To do', icon: 'circle' },
  doing: { label: 'In progress', icon: 'circle-dot' },
  waiting: { label: 'Waiting on someone', icon: 'clock' },
  forwarded: { label: 'Forwarded', icon: 'arrow-right' },
  done: { label: 'Done', icon: 'check-circle' },
  cancelled: { label: 'Cancelled', icon: 'x-circle' },
};

export const PROGRESS_STEPS = [0, 10, 25, 50, 75, 90, 100];

/** Fill a menu with the percentages; 100 finishes the task, 0 takes the percentage off. */
export function addProgressItems(menu: Menu, ctx: UiContext, task: Task): void {
  for (const pct of PROGRESS_STEPS) {
    menu.addItem((i) => i
      .setTitle(pct === 0 ? 'No percentage' : pct === 100 ? '100% — done' : `${pct}%`)
      .setIcon(pct === 100 ? 'check' : 'trending-up')
      .setChecked(task.progress === pct || (pct === 0 && task.progress === undefined))
      .onClick(() => void ctx.run('Progress', () => ctx.mutations.setProgress(task.key, pct === 0 ? undefined : pct))));
  }
}

/** Right-clicking the checkbox: how far along is this? */
export function progressMenu(ctx: UiContext, task: Task, ev: MouseEvent): void {
  const menu = new Menu();
  menu.addItem((i) => i.setTitle(task.progress !== undefined ? `${task.progress}% done` : 'How far along?').setIcon('trending-up').setDisabled(true));
  addProgressItems(menu, ctx, task);
  menu.showAtMouseEvent(ev);
}

/** Skip sits on every task's menu, one click away: greyed, with the reason, where there is nothing to skip. */
function addSkipItem(menu: Menu, ctx: UiContext, task: Task): void {
  const today = ctx.today();
  if (!task.recurrence?.parsed) { menu.addItem((i) => i.setTitle('Skip this one — doesn’t repeat').setIcon('skip-forward').setDisabled(true)); return; }
  const next = nextOccurrenceOf(task, today);
  const when = next ? ` — next ${humanDate(next, today)}` : '';
  // A closed turn has already made way for the next one: skipping it again would mean nothing.
  if (isOpen(task)) menu.addItem((i) => i.setTitle(`Skip this one${when}`).setIcon('skip-forward').onClick(() => void ctx.run('Skip', () => ctx.mutations.setStatus(task.key, 'cancelled'))));
  else menu.addItem((i) => i.setTitle(`${task.status === 'cancelled' ? 'Skipped' : 'Done'}${when}`).setIcon('skip-forward').setDisabled(true));
}

/** The Repeat submenu: stop for a repeating task, then the rules to pick from. */
function addRepeatItems(menu: Menu, ctx: UiContext, task: Task): void {
  const rec = task.recurrence?.parsed ? task.recurrence : undefined;
  if (rec) {
    menu.addItem((i) => i.setTitle(`Stop repeating (${formatRecurrence(rec)})`).setIcon('repeat-1').onClick(() => void ctx.run('Stop repeating', () => ctx.mutations.stopRepeating(task.key))));
    menu.addSeparator();
  }
  const same = (phrase: string): boolean => {
    if (!rec) return false;
    const b = parseRecurrence(phrase);
    return rec.frequency === b.frequency && rec.interval === b.interval
      && (rec.weekdays ?? []).join() === (b.weekdays ?? []).join() && (rec.monthDays ?? []).join() === (b.monthDays ?? []).join();
  };
  for (const [label, phrase] of REPEAT_PRESETS) {
    menu.addItem((i) => i.setTitle(label).setChecked(same(phrase)).onClick(() => {
      if (same(phrase)) return;
      const r = parseRecurrence(rec?.whenDone ? `${phrase} when done` : phrase);
      void ctx.run('Repeat', () => ctx.mutations.updateTask(task.key, { recurrence: { ...r, raw: formatRecurrence(r) } }));
    }));
  }
  menu.addItem((i) => i.setTitle('Another rule…').setIcon('pencil').onClick(() => openTaskEditor(ctx, task)));
}

export function taskMenu(ctx: UiContext, task: Task, ev: MouseEvent, opts: { onEdit?: () => void } = {}): void {
  const menu = new Menu();
  const today = ctx.today();
  menu.addItem((i) => i.setTitle('Edit…').setIcon('pencil').onClick(() => opts.onEdit ? opts.onEdit() : openTaskEditor(ctx, task)));
  // A step under a song (or any task under a linked item): jump straight to the note it belongs to.
  const snap = ctx.index.snapshot;
  const note = linkedNoteOf(task.text, (k) => snap.tasks.get(k)?.text, (k) => snap.tasks.get(k)?.parentKey, task.key) ?? projectSongNote(ctx, task);
  if (note) menu.addItem((i) => i.setTitle(`Open ${note.split('/').pop()}`).setIcon('file-text').onClick(() => ctx.openLink(note, task.path)));
  menu.addItem((i) => i.setTitle('Add subtask…').setIcon('list-plus').onClick(() => openSubtask(ctx, task)));
  menu.addItem((i) => { i.setTitle(task.progress !== undefined ? `Progress — ${task.progress}%` : 'Progress').setIcon('trending-up'); const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu(); addProgressItems(sub, ctx, task); });
  const hasSubtasks = task.childKeys.length > 0;
  menu.addItem((i) => hasSubtasks
    ? i.setTitle('Follow up… — move it instead (it has subtasks)').setIcon('corner-down-right').setDisabled(true)
    : i.setTitle('Follow up…').setIcon('corner-down-right').onClick(() => openFollowUp(ctx, task)));
  // Every task gets the same Skip and Repeat items, so the menu has one shape whatever you right-click.
  addSkipItem(menu, ctx, task);
  menu.addItem((i) => { i.setTitle(task.recurrence?.parsed ? `Repeat — ${formatRecurrence(task.recurrence)}` : 'Repeat').setIcon('repeat'); const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu(); addRepeatItems(sub, ctx, task); });
  addColorItems(menu, ctx, task);
  menu.addSeparator();
  // Everything that moves the task lives under one word, and the word says where it is now — so the
  // menu reads as a fact and an offer, not a scattering of dates.
  const onADay = task.noteDate !== undefined || task.scheduled !== undefined;
  const its = task.scheduled ?? task.noteDate;
  menu.addItem((i) => {
    // A turn of a repeating task moves on its own: say so, and that the series keeps its rhythm.
    const turn = task.recurrence?.parsed && !task.recurrence.whenDone && isOpen(task);
    i.setTitle(its ? `Move${turn ? ' this one' : ''} — on ${humanDate(its, today)}` : 'Move — not planned').setIcon('calendar');
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    if (turn) {
      const from = task.movedFrom ? ` (it is the ${humanDate(task.movedFrom.date, today)} one)` : '';
      sub.addItem((j) => j.setTitle(`Only this one moves${from} — the rest stay ${formatRecurrence(task.recurrence!)}`).setIcon('repeat').setDisabled(true));
      sub.addSeparator();
    }
    addScheduleItems(sub, ctx, task, { unschedule: false });
    if (turn) {
      // The other kind of move: the series itself, rule and all — every week on friday becomes thursday.
      const at = task.movedFrom?.date ?? its ?? today;
      sub.addItem((j) => j.setTitle('Move the whole series…').setIcon('repeat-2').onClick(() => openDatePicker(ctx, {
        title: `Move every “${plainLabel(task.text)}” (${formatRecurrence(task.recurrence!)})`,
        initial: at,
        parts: true,
        times: { ...(task.movedFrom?.time ?? task.time ? { start: (task.movedFrom?.time ?? task.time)!.start } : {}), ...((task.movedFrom?.time ?? task.time)?.end ? { end: (task.movedFrom?.time ?? task.time)!.end } : {}), ...(task.effortMinutes ? { effortMinutes: task.effortMinutes } : {}) },
      }, (d, part, time) => { if (d) void ctx.run('Move series', async () => { const moved = await ctx.mutations.moveSeries(task.key, d, time ? { start: time.start, ...(time.end ? { end: time.end } : {}) } : undefined, part); if (moved?.recurrence) ctx.notify(`Moved the series: ${formatRecurrence(moved.recurrence)}${moved.time ? ` at ${moved.time.start}` : ''}, from ${humanDate(d, today)}.`); }); })));
    }
    if (onADay && (!task.parentKey || task.scheduled)) {
      // Within the day it is already on — it never changes the date. Say which day that is, or
      // “Afternoon” reads as “this afternoon” and looks like it will drag the task back to today.
      const dayName = humanDate(its!, today);
      sub.addSeparator();
      for (const p of DAY_PARTS) sub.addItem((j) => j.setTitle(`${PART_LABEL[p]} of ${dayName}`).setIcon(p === 'morning' ? 'sunrise' : p === 'afternoon' ? 'sun' : p === 'evening' ? 'moon' : 'clock').setChecked(task.part === p).onClick(() => void ctx.run('Part', () => ctx.mutations.setPart(task.key, p))));
    }
    if (onADay) {
      sub.addSeparator();
      sub.addItem((j) => j.setTitle('Unschedule').setIcon('calendar-x').onClick(() => void ctx.run('Unschedule', () => ctx.mutations.schedule(task.key, undefined))));
    }
  });
  menu.addSeparator();
  menu.addItem((i) => {
    i.setTitle('Status').setIcon('list-checks');
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    for (const s of Object.keys(STATUS_LABELS) as TaskStatus[]) {
      sub.addItem((j) => j.setTitle(STATUS_LABELS[s].label).setIcon(STATUS_LABELS[s].icon).setChecked(task.status === s).onClick(() => void ctx.run('Status', () => ctx.mutations.setStatus(task.key, s))));
    }
  });
  menu.addItem((i) => {
    i.setTitle('Priority').setIcon('flag');
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    for (const p of PRIORITY_ORDER) {
      sub.addItem((j) => j.setTitle(p.charAt(0).toUpperCase() + p.slice(1)).setChecked(task.priority === p).onClick(() => void ctx.run('Priority', () => ctx.mutations.updateTask(task.key, { priority: p }))));
    }
  });
  menu.addItem((i) => {
    i.setTitle('Notes').setIcon('sticky-note');
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    addNoteItems(sub, ctx, targetForTask(task));
  });
  menu.addItem((i) => {
    i.setTitle('Drawings').setIcon('pen-tool');
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    addDrawingItems(sub, ctx, targetForTask(task));
  });
  menu.addItem((i) => {
    i.setTitle('Links').setIcon('link');
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    addLinkItems(sub, ctx, task);
  });
  addProjectItems(menu, ctx, task);
  if (task.origin !== 'goal' && task.origin !== 'daily-mirror' && ctx.index.allGoals().length > 0) {
    const goal = task.goalId ? ctx.index.goal(task.goalId) : undefined;
    menu.addItem((i) => i.setTitle(goal ? `Goal: ${shortLabel(goalTaskText(goal.text), 32)}…` : 'Count it toward a goal…').setIcon('target').onClick(() => pickGoal(ctx, (g) => void ctx.run('Goal', () => ctx.mutations.setTaskGoal(task.key, g?.key ?? null)), { none: goal !== undefined })));
  }
  const asGoal = task.origin === 'goal' ? ctx.index.goal(task.key) : undefined;
  if (asGoal) menu.addItem((i) => i.setTitle('Move among the goals…').setIcon('move').onClick(() => openMoveGoal(ctx, { goal: asGoal })));
  else if (['daily', 'inbox', 'note'].includes(task.origin) && task.section !== 'habits' && isOpen(task)) {
    menu.addItem((i) => i.setTitle('Make it a goal…').setIcon('goal').onClick(() => {
      if (task.recurrence) ctx.notify('It repeats, so it stays a task. Stop the repeat first, or count it toward a goal.');
      else openMoveGoal(ctx, { task });
    }));
  }
  menu.addSeparator();
  menu.addItem((i) => i.setTitle('Open in note').setIcon('file-text').onClick(() => void ctx.openFile(task.path, task.line)));
  if (task.origin === 'daily-mirror' && task.mirrorOf) {
    const src = ctx.index.task(task.mirrorOf);
    if (src) menu.addItem((i) => i.setTitle('Open source task').setIcon('file-symlink').onClick(() => void ctx.openFile(src.path, src.line)));
  }
  menu.addItem((i) => i.setTitle('Delete').setIcon('trash').setWarning(true).onClick(() => {
    // A repeating line is a series, not a line: ask which of the two things "delete" means.
    if (task.recurrence?.parsed && (task.noteDate ?? task.scheduled)) { openRecurringDelete(ctx, task); return; }
    void confirmModal(ctx, { title: 'Delete task', body: `Delete “${task.text}”${task.childKeys.length ? ` and ${task.childKeys.length} subtask(s)` : ''}?`, cta: 'Delete', warning: true })
      .then((ok) => { if (ok) void ctx.run('Delete', () => ctx.mutations.deleteTask(task.key)); });
  }));
  menu.showAtMouseEvent(ev);
}

class ProjectPicker extends FuzzySuggestModal<{ project: Project; phaseId?: string; label: string }> {
  constructor(ctx: UiContext, private items: { project: Project; phaseId?: string; label: string }[], private onPick: (p: Project, phaseId?: string) => void) {
    super(ctx.app);
    this.setPlaceholder('Project or phase…');
  }
  getItems(): { project: Project; phaseId?: string; label: string }[] { return this.items; }
  getItemText(item: { label: string }): string { return item.label; }
  onChooseItem(item: { project: Project; phaseId?: string }): void { this.onPick(item.project, item.phaseId); }
}

/** Pick a goal, or (for a task that has one) none. Daily goals are left out: their habit keeps the score. */
class GoalPicker extends FuzzySuggestModal<Goal | null> {
  constructor(ctx: UiContext, private items: (Goal | null)[], private onPick: (g: Goal | null) => void) { super(ctx.app); this.setPlaceholder('Which goal does it count toward?'); }
  getItems(): (Goal | null)[] { return this.items; }
  getItemText(g: Goal | null): string { return g ? `${plainLabel(goalTaskText(g.text))}  ·  ${g.group ? `${g.group}, ` : ''}${g.periodKey}` : 'No goal'; }
  onChooseItem(g: Goal | null): void { this.onPick(g); }
}

export function pickGoal(ctx: UiContext, onPick: (g: Goal | null) => void, opts: { none?: boolean; not?: (g: Goal) => boolean } = {}): void {
  const year = ctx.today().slice(0, 4);
  const goals = ctx.index.allGoals().filter((g) => g.cadence !== 'day' && g.status !== 'done' && g.status !== 'cancelled' && g.periodKey.slice(0, 4) >= year && !opts.not?.(g))
    .sort((a, b) => a.periodKey.localeCompare(b.periodKey) || a.line - b.line);
  if (goals.length === 0 && !opts.none) { ctx.notify('No open goals to pick from.'); return; }
  new GoalPicker(ctx, [...(opts.none ? [null] : []), ...goals], onPick).open();
}

/** Pick any task in the vault. `exclude` keeps the ones already spoken for out of the list. */
class TaskPicker extends FuzzySuggestModal<Task> {
  constructor(ctx: UiContext, private items: Task[], private onPick: (t: Task) => void) { super(ctx.app); this.setPlaceholder('Task to link…'); }
  getItems(): Task[] { return this.items; }
  getItemText(t: Task): string { return `${plainLabel(t.text)}  ·  ${t.projectTitle ?? baseName(t.path)}${isOpen(t) ? '' : '  ·  done'}`; }
  onChooseItem(t: Task): void { this.onPick(t); }
}

export function pickTask(ctx: UiContext, onPick: (t: Task) => void, opts: { exclude?: (t: Task) => boolean } = {}): void {
  const items = [...ctx.index.snapshot.tasks.values()]
    .filter((t) => t.origin !== 'daily-mirror' && t.text.trim() !== '' && !(opts.exclude?.(t) ?? false))
    .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || plainLabel(a.text).localeCompare(plainLabel(b.text)));
  if (items.length === 0) { ctx.notify('No tasks left to link.'); return; }
  new TaskPicker(ctx, items, onPick).open();
}

/**
 * What a task can do with a project, in one place so the menu, the editor, the inbox and the commands
 * all offer the same three things under the same names: move it in, make one from it, or point one at
 * it without moving it.
 */
export function addProjectItems(menu: Menu, ctx: UiContext, task: Task, opts: { before?: () => void } = {}): void {
  const go = (fn: () => void): void => { opts.before?.(); fn(); };
  menu.addItem((i) => i.setTitle('Move to project…').setIcon('folder-input').onClick(() => go(() => pickProject(ctx, (p, phaseId) => void ctx.run('Move', () => ctx.mutations.moveToProject(task.key, p.id, phaseId)), { phases: true }))));
  if (task.origin !== 'project' && task.origin !== 'daily-mirror') {
    menu.addItem((i) => i.setTitle('Make a project from this…').setIcon('folder-plus').onClick(() => go(() => openProjectForm(ctx, { title: plainLabel(task.text), fromTask: task, onCreated: (p) => ctx.navigate('projects', { projectId: p.id }) }))));
  }
  menu.addItem((i) => i.setTitle('Link to a project…').setIcon('link').onClick(() => go(() => pickProject(ctx, (p) => void ctx.run('Link', () => ctx.mutations.linkTaskToProject(p.id, task.key))))));
}

/** The same three, as a menu at the pointer. */
export function projectMenuForTask(ctx: UiContext, task: Task, ev: MouseEvent, opts: { before?: () => void } = {}): void {
  const menu = new Menu();
  addProjectItems(menu, ctx, task, opts);
  menu.showAtMouseEvent(ev);
}

export function pickProject(ctx: UiContext, onPick: (p: Project, phaseId?: string) => void, opts: { phases?: boolean; includeInactive?: boolean } = {}): void {
  const projects = ctx.index.allProjects().filter((p) => opts.includeInactive || !['done', 'cancelled', 'archived'].includes(p.status)).sort((a, b) => a.title.localeCompare(b.title));
  const items: { project: Project; phaseId?: string; label: string }[] = [];
  for (const p of projects) {
    items.push({ project: p, label: p.title });
    if (opts.phases) for (const ph of p.phases) items.push({ project: p, phaseId: ph.id, label: `${p.title} › ${ph.title}` });
  }
  new ProjectPicker(ctx, items, onPick).open();
}
