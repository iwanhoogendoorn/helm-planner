/**
 * Every write Helm performs goes through this module.
 *
 * Rules:
 *  - Read the file fresh, change only the lines the operation is about, write — one file at a time:
 *    every read-modify-write of a path (UI, API, reconcile alike) waits for the one before it, and goes
 *    through the vault's atomic `process` when it has one.
 *  - A line is found again in the fresh file by what it is (its 🆔, else its text), never trusted by the
 *    line number the index had: the index lags the disk.
 *  - After every write, update the index synchronously so the next step in the
 *    same operation sees fresh line numbers.
 *  - Past daily notes are a log: a line is marked `[>]` (forwarded) rather
 *    than removed; mirrors on past days are never rewritten.
 */
import { safeFolder } from '../core/paths';
import type { Goal, Habit, HabitColor, HabitItem, HabitPart, HelmSettings, IsoDate, Phase, Project, ProjectPriority, ProjectStatus, Recurrence, Task, TaskLine, TaskStatus, TimeBlock } from '../core/types';
import { parseTaskLine, serialiseTaskLine, withStatus, newTaskLine, STATUS_MARKER } from '../core/taskLine';
import { DAY_PARTS, emptyContent, findRegion, isEmptyRegion, partOfTime, readRegion, removeLines, writeRegion, type DayPart, type RegionContent, type Section } from '../core/dailyNote';
import { parseDocument, sectionInsertPoint, sectionRange, type DocHeading, type Document } from '../core/document';
import { addDays, diffDays, formatDate } from '../core/dates';
import { formatRecurrence, nextOccurrence, occursOn, parseRecurrence, shiftRecurrence } from '../core/recurrence';
import { cleanGroup, cleanItemLink, formatHistoryEntry, formatPauseEntry, itemLineText, itemsFrontmatter, itemsNeeded, splitItemCount } from '../core/habit';
import { derivedKey, uniqueId } from '../core/ids';
import { goalHabitTitle, goalTaskText, groupName, parseGoalList, REPEAT_HEADINGS, sameGroup, YEAR_HEADING, type GoalDraft, type GoalRepeat } from '../core/goals';
import { tallyLineOn } from './goals';
import { setFrontmatter, yamlScalar } from '../core/frontmatter';
import { parseProject, renderProjectNote } from '../core/project';
import { assignmentLine, type Assignment } from '../core/profiles';
import { renderHabitNote } from '../core/habit';
import { columnWidth } from '../core/tree';
import type { HelmIndex } from './index';
import { baseName, type VaultAdapter } from './vault';
import { dayPartOf, habitDue, habitOccurrences } from './habits';
import { misfiledDate, seriesDate } from './planner';
import { partWindow, preferredSlot } from './conflicts';
import { toHhmm, toMinutes } from './timegrid';
import { parsePeriod, periodContains, periodOf, yearPeriod, type Period, type PeriodKind } from '../core/periods';
import { bundledTemplate, bundledDailyTemplate, renderDailyTemplate, renderKnownTags, type TemplateConfig } from '../core/periodicTemplates';

// Pure template rendering lives with the templates; re-exported for the callers that import it from here.
export { renderDailyTemplate, renderKnownTags };
import { drawingTitle, renderExcalidrawDocument, type Drawing } from '../core/drawing';
import { noteTitle, renderNewNote, listValues, type NoteRef } from '../core/noteRef';
import { parseDaybook, renderEntry, renderReply, type DaybookEntry } from '../core/daybook';
import type { DrawingTarget } from '../core/types';
import { addLinkToText, linkLabel, linksIn, normaliseLink, removeLinkFromText, replaceLinkInText } from '../core/links';
import { plainLabel } from '../core/label';

export interface MutationDeps {
  vault: VaultAdapter;
  index: HelmIndex;
  settings: () => HelmSettings;
  today: () => IsoDate;
  /** Wall-clock time, HH:MM — what a daybook entry is stamped with. */
  now?: () => string;
  notify: (msg: string) => void;
  /** Daily-note template text, when configured. */
  dailyTemplate?: () => Promise<string | undefined>;
  /** Yearly / quarterly / monthly note template text, when configured. */
  periodicTemplate?: (kind: PeriodKind) => Promise<string | undefined>;
  /** How long a template engine gets to react to a new file before Helm re-asserts a template note's content (ms). */
  templateSettleMs?: number;
  /** The Excalidraw plugin's own folder for new drawings, when it is installed. */
  excalidrawFolder?: () => string | undefined;
  /**
   * Let a template engine (Templater) process a freshly created note that
   * holds the raw template. Returns true when it did; false to fall back to
   * Helm's own placeholder rendering.
   */
  processTemplate?: (path: string) => Promise<boolean>;
  /** Persist a change Helm made to its own settings — the list of skipped turns. */
  saveSettings?: () => Promise<void>;
  rng?: () => number;
}

/** Where a link lives: a project's own list, one phase of it, or a task's line. */
export interface LinkHolderRef { kind: 'project' | 'phase' | 'task'; id: string }

export interface AddTaskSpec {
  text: string;
  fields?: Partial<TaskLine>;
  projectId?: string;
  phaseId?: string;
  date?: IsoDate;
  /** Part of the day when `date` is given. */
  part?: DayPart;
  parentKey?: string;
  /** Force the inbox even when nothing else applies (default anyway). */
  toInbox?: boolean;
}

/** A line Helm meant to write is no longer where the index said, and cannot be told apart from the rest. */
export class LineMovedError extends Error {}

/** Where a goal can go: a list that repeats, one period, a list of the year, under another goal (or out of it), or a day. */
export type GoalPlace =
  | { every: GoalRepeat }
  | { period: string }
  | { list: string | null }
  | { parent: string | null }
  | { date: IsoDate };

export const STATUS_RANK: Record<TaskStatus, number> = { todo: 0, doing: 1, waiting: 2, forwarded: 3, cancelled: 4, done: 5 };

export class Mutations {
  constructor(private d: MutationDeps) {}

  private get index(): HelmIndex { return this.d.index; }
  private get settings(): HelmSettings { return this.d.settings(); }
  private get today(): IsoDate { return this.d.today(); }

  /* ── File primitives ────────────────────────────────────────────────── */

  /** The tail of the queue of writes per path. */
  private queues = new Map<string, Promise<void>>();

  /**
   * Run `fn` with `path` to itself: each read-modify-write of a file waits for the one before it, so two
   * operations on one note — a click, an API call, the reconcile — can never interleave and lose one.
   * `fn` must not wait on another write to the same path, or it waits for itself.
   */
  private async serial<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const before = this.queues.get(path) ?? Promise.resolve();
    let release!: () => void;
    const tail = before.then(() => new Promise<void>((r) => { release = r; }));
    this.queues.set(path, tail);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(path) === tail) this.queues.delete(path);
    }
  }

  /**
   * Transform a file's current content and save it, under the path's lock: through the vault's atomic
   * `process` when it has one (so an editor save in between is not lost), else read-then-write. Returns
   * the new content, or undefined when `fn` changed nothing.
   */
  private async transform(path: string, fn: (content: string) => string | undefined): Promise<string | undefined> {
    return this.serial(path, async () => {
      let out: string | undefined;
      const step = (content: string): string => { const next = fn(content); out = next !== undefined && next !== content ? next : undefined; return out ?? content; };
      if (this.d.vault.process) await this.d.vault.process(path, step);
      else { step(await this.d.vault.read(path)); if (out !== undefined) await this.d.vault.write(path, out); }
      if (out !== undefined) this.index.update(path, out);
      return out;
    });
  }

  private async editFile(path: string, fn: (lines: string[], doc: Document) => boolean | string[] | undefined): Promise<boolean> {
    const out = await this.transform(path, (content) => {
      const doc = parseDocument(content);
      const lines = [...doc.lines];
      const r = fn(lines, doc);
      if (r === undefined || r === false) return undefined;
      return (Array.isArray(r) ? r : lines).join(doc.eol);
    });
    return out !== undefined;
  }

  /** Write a whole file (new, or replaced outright) under the path's lock. */
  private async put(path: string, content: string): Promise<void> {
    await this.serial(path, async () => {
      await this.d.vault.write(path, content);
      this.index.update(path, content);
    });
  }

  private async createFile(path: string, content: string): Promise<void> {
    await this.put(path, content);
  }

  private fresh(key: string): Task {
    const t = this.index.task(key);
    if (!t) throw new Error(`Task no longer exists: ${key}`);
    return t;
  }

  /** After rewriting a line, the task's derived key may have changed: find it by position. */
  private freshAt(path: string, line: number, fallbackKey: string): Task {
    return this.index.tasksInFile(path).find((x) => x.line === line) ?? this.fresh(fallbackKey);
  }

  /**
   * Where `t` is in the fresh `lines`: the line the index had when that line is still the task, else
   * the line that is — by 🆔, or by text (the same occurrence of that text the index keyed it by) when it
   * has none. Throws when it cannot tell: writing on a guess would overwrite someone's line.
   */
  private at(lines: string[], t: Task): number {
    const mirror = t.mirrorLink !== undefined;
    const same = (l: TaskLine | undefined): l is TaskLine => l !== undefined && (l.mirrorLink !== undefined) === mirror && (t.id ? l.id === t.id : l.id === undefined && l.text === t.text);
    if (same(parseTaskLine(lines[t.line] ?? ''))) return t.line;
    const found = parseDocument(lines.join('\n')).tasks.filter((dt) => same(dt.task)).map((dt) => dt.line);
    if (found.length === 1) return found[0]!;
    if (!t.id && found.length > 1) {
      // Twins: the index told them apart by their order in the note, so the same order finds this one.
      const n = found.findIndex((_, i) => derivedKey(t.path, i, t.text) === t.key);
      if (n !== -1) return found[n]!;
    }
    throw new LineMovedError(`Line moved under us: ${t.path}:${t.line + 1}`);
  }

  /** The task's line, found by identity (see `at`), and where it is now. */
  private lineOf(lines: string[], t: Task): { tl: TaskLine; at: number } {
    const at = this.at(lines, t);
    return { tl: parseTaskLine(lines[at]!)!, at };
  }

  /** A project's phases as the fresh note has them: the index's line numbers may be behind the disk. */
  private phasesNow(p: Project, lines: string[]): Phase[] {
    return parseProject(p.path, lines.join('\n')).project.phases;
  }

  /** Line range of a task and its subtree (children by indentation). */
  private subtreeRange(lines: string[], t: Task): { start: number; end: number } {
    const start = this.at(lines, t);
    const w = columnWidth(/^[ \t]*/.exec(lines[start]!)![0]);
    let end = start + 1;
    while (end < lines.length) {
      const l = lines[end]!;
      if (l.trim() === '') { end++; continue; }
      const m = /^([ \t]*)\S/.exec(l);
      if (!m || columnWidth(m[1]!) <= w) break;
      end++;
    }
    while (end > start + 1 && lines[end - 1]!.trim() === '') end--;
    return { start, end };
  }

  private mirrorLink(t: Task): string {
    if (t.projectId) {
      const p = this.index.project(t.projectId);
      if (p) { const b = baseName(p.path); return b === p.title ? `[[${b}]]` : `[[${b}|${p.title}]]`; }
    }
    return `[[${baseName(t.path)}]]`;
  }

  /** What a mirror line for `source` on a daily note should look like. */
  mirrorLine(source: Task, existing?: TaskLine): TaskLine {
    const m = newTaskLine(source.text, {
      status: existing?.status ?? source.status,
      marker: existing?.marker ?? source.marker,
      id: source.id,
      priority: source.priority,
      ...(source.due ? { due: source.due } : {}),
      ...(source.recurrence ? { recurrence: source.recurrence } : {}),
      ...(source.effortRaw ? { effortRaw: source.effortRaw } : source.effortMinutes !== undefined ? { effortMinutes: source.effortMinutes } : {}),
      ...(source.time ? { time: source.time } : {}),
      mirrorLink: this.mirrorLink(source),
      ...(existing?.done ? { done: existing.done } : source.done ? { done: source.done } : {}),
      ...(existing?.cancelled ? { cancelled: existing.cancelled } : source.cancelled ? { cancelled: source.cancelled } : {}),
    });
    m.marker = STATUS_MARKER[m.status];
    return m;
  }

  /* ── Daily notes ────────────────────────────────────────────────────── */

  /** Daily notes being created right now, so two writes to a new day make it once. */
  private creating = new Map<string, Promise<void>>();

  async ensureDailyNote(date: IsoDate): Promise<string> {
    const path = this.index.dailyPath(date);
    const pending = this.creating.get(path);
    if (pending) { await pending; return path; }
    if (await this.d.vault.exists(path)) return path;
    if (this.creating.has(path)) { await this.creating.get(path); return path; }
    const make = (async () => {
      const tpl = this.d.dailyTemplate ? await this.d.dailyTemplate() : undefined;
      await this.createFromTemplate(path, tpl, date, baseName(path));
    })();
    this.creating.set(path, make);
    try { await make; } finally { this.creating.delete(path); }
    return path;
  }

  /** Create a note from a template: Templater first when available, else Helm's renderer. */
  private async createFromTemplate(path: string, tpl: string | undefined, date: IsoDate, title: string): Promise<void> {
    if (tpl && tpl.includes('<%') && this.d.processTemplate) {
      // Render everything Helm understands first — the title, dates, moment() chains — so the result
      // never depends on which file Templater thinks it is working on (its on-create trigger and
      // this hand-off can run concurrently). Only what Helm cannot do (scripts, tp.web…) is left.
      await this.createFile(path, renderKnownTags(tpl, date, title));
      let ok = false;
      try { ok = await this.d.processTemplate(path); } catch { ok = false; }
      if (ok) { const c = await this.d.vault.read(path); this.index.update(path, c); return; }
    }
    const content = renderDailyTemplate(tpl, date, title);
    await this.put(path, content);
  }

  private async editRegion(date: IsoDate, fn: (rc: RegionContent) => RegionContent | undefined): Promise<boolean> {
    const path = await this.ensureDailyNote(date);
    const out = await this.transform(path, (content) => {
      const doc = parseDocument(content);
      const scan = findRegion(doc.lines, this.settings);
      if (scan.broken) { this.d.notify(`Helm region in ${baseName(path)} is broken (no end marker) — not writing.`); return undefined; }
      const current: RegionContent = scan.region ? readRegion(doc.lines, scan.region) : emptyContent();
      const next = fn(current);
      if (!next) return undefined;
      if (!scan.region && isEmptyRegion(next)) return undefined;
      const w = writeRegion(content, next, this.settings);
      return w ? w.lines.join(w.eol) : undefined;
    });
    return out !== undefined;
  }

  /** Put the habits due on `date` into the note (keeping any existing ticks). */
  async syncHabitsForDay(date: IsoDate, habitIds?: string[]): Promise<boolean> {
    const habits = this.index.allHabits().filter((h) => (habitIds ? habitIds.includes(h.id) : habitDue(h, date))).sort((a, b) => a.title.localeCompare(b.title));
    if (habits.length === 0 && !habitIds) return false;
    const label = (h: Habit): string => `${h.icon ? h.icon + ' ' : ''}${h.title}`;
    return this.editRegion(date, (rc) => {
      const next: RegionContent = { ...rc, habits: [...rc.habits], morning: [...rc.morning], afternoon: [...rc.afternoon], evening: [...rc.evening] };
      // Day-level habits live in the Habits section, in title order; parted habits get one line at the top of each of their parts.
      const movedToday = new Set((['morning', 'afternoon', 'evening'] as const).flatMap((p) => rc[p].filter((l) => (l.id ?? '').startsWith('hab-')).map((l) => l.id)));
      const dayLevel = habits.filter((h) => habitOccurrences(h)[0] === undefined && !movedToday.has(h.id)); // moved into a part for this day: leave it there
      const byId = new Map(rc.habits.map((l) => [l.id, l]));
      const lines: TaskLine[] = dayLevel.map((h) => { const ex = byId.get(h.id); return ex ? { ...ex, text: label(h) } : newTaskLine(label(h), { id: h.id }); });
      for (const l of rc.habits) if (!dayLevel.some((h) => h.id === l.id) && (l.status === 'done' || !habits.some((h) => h.id === l.id))) if (!lines.some((x) => x.id === l.id)) lines.push(l);
      next.habits = lines;
      for (const h of habits) {
        for (const part of h.parts ?? []) {
          const sec = next[part];
          const idx = sec.findIndex((l) => l.id === h.id);
          if (idx >= 0) { sec[idx] = { ...sec[idx]!, text: label(h) }; continue; }
          const at = sec.findIndex((l) => !(l.id ?? '').startsWith('hab-'));
          sec.splice(at === -1 ? sec.length : at, 0, newTaskLine(label(h), { id: h.id }));
        }
      }
      return next;
    });
  }

  /**
   * Put a day-level habit's line into a part of the day (or back into the Habits section) for this
   * date only: the line moves, its tick state travels with it, and other days are untouched.
   */
  async moveHabitForDay(habitId: string, date: IsoDate, part: HabitPart | undefined): Promise<void> {
    const h = this.index.snapshot.habits.get(habitId);
    if (h?.parts?.length) throw new Error('This habit already has fixed parts of the day; edit the habit to change them.');
    const label = h ? `${h.icon ? h.icon + ' ' : ''}${h.title}` : habitId;
    await this.ensureDailyNote(date);
    await this.editRegion(date, (rc) => {
      const sections = ['habits', 'morning', 'afternoon', 'evening'] as const;
      let line: TaskLine | undefined;
      const next: RegionContent = { ...rc };
      for (const s of sections) { const found = rc[s].find((l) => l.id === habitId); if (found && !line) line = found; next[s] = rc[s].filter((l) => l.id !== habitId); }
      const moved = line ?? newTaskLine(label, { id: habitId });
      if (part === undefined) next.habits = [...next.habits, moved];
      else { const list = [...next[part]]; const at = list.findIndex((l) => !(l.id ?? '').startsWith('hab-')); list.splice(at === -1 ? list.length : at, 0, moved); next[part] = list; }
      return next;
    });
  }

  /** Trash a habit note and take its lines out of today's note; past notes keep their record. */
  async deleteHabit(id: string): Promise<void> {
    const h = this.index.snapshot.habits.get(id);
    if (!h) throw new Error(`Unknown habit ${id}`);
    if (!this.d.vault.trash) throw new Error('This vault cannot trash files');
    if (await this.d.vault.exists(this.index.dailyPath(this.today))) {
      await this.editRegion(this.today, (rc) => ({ ...rc, habits: rc.habits.filter((l) => l.id !== id), morning: rc.morning.filter((l) => l.id !== id), afternoon: rc.afternoon.filter((l) => l.id !== id), evening: rc.evening.filter((l) => l.id !== id) }));
    }
    await this.d.vault.trash(h.path);
    this.index.update(h.path, undefined);
  }

  /** Tick, skip or untick one occurrence of a habit: the day-level line, or the line in a part of the day. */
  /**
   * Tick, skip or clear a habit for a day. `part` names the occurrence of a habit that has parts;
   * `opts.placeIn` puts a day-level habit's line into that part of the day when it is ticked, so a
   * habit you did this morning shows up — checked — among the morning's work.
   */
  async setHabitState(habitId: string, date: IsoDate, state: 'done' | 'skipped' | 'missed', part?: HabitPart, opts: { placeIn?: HabitPart } = {}): Promise<void> {
    const status: TaskStatus = state === 'done' ? 'done' : state === 'skipped' ? 'cancelled' : 'todo';
    const h = this.index.snapshot.habits.get(habitId);
    const label = h ? `${h.icon ? h.icon + ' ' : ''}${h.title}` : habitId;
    const dayLevel = !(h?.parts?.length);
    await this.editRegion(date, (rc) => {
      const parts = ['morning', 'afternoon', 'evening'] as const;
      // A day-level habit moved into a part of the day for this date is ticked where it sits.
      const moved = part === undefined && dayLevel ? parts.find((p) => rc[p].some((l) => l.id === habitId) && !rc.habits.some((l) => l.id === habitId)) : undefined;
      const placeIn = part === undefined && dayLevel && moved === undefined && state === 'done' ? opts.placeIn : undefined;
      const sec: Section = part ?? moved ?? placeIn ?? 'habits';
      const from = placeIn ? rc.habits.find((l) => l.id === habitId) : undefined;
      const list = [...rc[sec]];
      const idx = list.findIndex((l) => l.id === habitId);
      const base = idx >= 0 ? list[idx]! : from ?? newTaskLine(label, { id: habitId });
      const next = withStatus(base, status, date);
      if (idx >= 0) list[idx] = next;
      else if (part || placeIn) { const at = list.findIndex((l) => !(l.id ?? '').startsWith('hab-')); list.splice(at === -1 ? list.length : at, 0, next); }
      else list.push(next);
      // Placing it in a part takes it out of the general Habits list; it goes back there tomorrow.
      return { ...rc, [sec]: list, ...(placeIn ? { habits: rc.habits.filter((l) => l.id !== habitId) } : {}) };
    });
  }

  /* ── Ids ────────────────────────────────────────────────────────────── */

  private newTaskId(): string {
    return uniqueId('tsk', (id) => this.index.snapshot.tasks.has(id), this.d.rng);
  }

  /** Make sure a source task carries a 🆔; returns the id (never the index key, which may carry a `~n` suffix). */
  async ensureId(key: string): Promise<string> {
    const t = this.fresh(key);
    if (t.id) return t.id;
    const id = this.newTaskId();
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      lines[at] = serialiseTaskLine({ ...tl, id }, { force: true });
      return true;
    });
    return id;
  }

  /* ── Status ─────────────────────────────────────────────────────────── */

  private async writeLineStatus(t: Task, status: TaskStatus, date: IsoDate): Promise<void> {
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      lines[at] = serialiseTaskLine(withStatus(tl, status, date), { force: true });
      return true;
    });
  }

  async setStatus(key: string, status: TaskStatus): Promise<void> {
    let t = this.fresh(key);
    const today = this.today;
    // Habit line?
    if (t.origin === 'daily-mirror' && t.mirrorOf) {
      const src = this.index.task(t.mirrorOf);
      if (src) { await this.setStatus(src.key, status); return; }
    }
    if (t.status === status) return;
    const doneDate = t.origin === 'daily' && t.noteDate ? t.noteDate : today;
    await this.writeLineStatus(t, status, doneDate);
    t = this.fresh(key);
    // Mirrors on today and later follow the source.
    for (const m of this.index.mirrorsOf(t.key)) {
      if (m.noteDate !== undefined && m.noteDate >= today && m.status !== status) await this.writeLineStatus(m, status, doneDate);
    }
    // Cancelling one occurrence is skipping it, not ending the series: the next one still comes. To stop
    // a repeat altogether, take the 🔁 off with `stopRepeating`.
    if ((status === 'done' || status === 'cancelled') && t.recurrence?.parsed) await this.spawnNextOccurrence(t);
  }

  /** Take the repeat off a task: this one stays, no further occurrence follows it. */
  /**
   * End a series. The repeat comes off this line, and off every finished line of the same series whose
   * next turn is still ahead — without that, deleting this line later would let the catch-up hand the
   * series straight back. Older records keep their 🔁: history is not edited. Returns how many of those
   * other lines changed.
   */
  async stopRepeating(key: string): Promise<number> {
    const t = this.fresh(key);
    if (!t.recurrence) return 0;
    const text = t.text.trim();
    let stopped = 0;
    for (const other of this.index.allTasks()) {
      if (other.origin !== 'daily' || other.key === t.key || other.path === t.path) continue;
      if (other.text.trim() !== text || !other.recurrence?.parsed) continue;
      const from = seriesDate(other);
      const next = from ? nextOccurrence(other.recurrence, from) : undefined;
      if (!next || next < this.today) continue; // its next turn is already behind us: nothing to spawn
      await this.updateTask(other.key, { recurrence: undefined });
      stopped++;
    }
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      const next: TaskLine = { ...tl };
      delete next.recurrence;
      lines[at] = serialiseTaskLine(next, { force: true });
      return true;
    });
    const fresh = this.index.task(t.key);
    if (fresh) await this.refreshMirrors(fresh);
    return stopped;
  }

  /**
   * Recurring lines ticked off outside Helm — in the note itself, or by another plugin — never got their
   * next occurrence, because that only happened when Helm set the status. Three weekly lessons ticked in
   * the editor and only the one ticked in Helm came back the following week.
   *
   * The same hole swallowed a skipped meeting: skip one Tuesday and the next Tuesday should still be
   * there, whichever way the skip was made.
   *
   * So the reconcile catches up on any repeating line whose **next turn is still to come** and missing.
   * Deliberately timid — nothing lands in the past, nothing beyond the horizon, and never a second copy
   * of a line already on that day — so it fills in what was missed without resurrecting old history.
   */
  async catchUpRecurring(aheadDays = 45): Promise<number> {
    const today = this.today;
    // The window that matters is the one in front: a turn still to come is worth having whether it was
    // finished last Tuesday or, for something monthly, three weeks ago. Anything whose next turn is
    // already behind us is history and stays there, which is what keeps an old weekly series quiet.
    const horizon = addDays(today, aheadDays);
    const ancient = addDays(today, -366);
    let made = 0;
    for (const t0 of this.index.allTasks()) {
      if (t0.origin !== 'daily' || !t0.recurrence?.parsed) continue;
      if (t0.status !== 'done' && t0.status !== 'cancelled') continue;
      const when = t0.done ?? t0.cancelled ?? t0.noteDate;
      if (!when || when < ancient || when > today) continue;
      const next = nextOccurrence(t0.recurrence, seriesDate(t0) ?? when);
      if (!next || next < today || next > horizon) continue;
      if (this.hasOccurrenceOn(t0, next)) continue;
      if (this.isSkipped(t0.text, next)) continue; // you deleted that turn on purpose
      const fresh = this.index.task(t0.key);
      if (!fresh) continue;
      await this.spawnNextOccurrence(fresh);
      made++;
    }
    return made;
  }

  /** Is this repeating line already sitting on that day, in whatever state? */
  /**
   * Deleting the next turn of a repeating task is not the same as losing it: without a record, the
   * catch-up would hand it straight back, which is why a deleted occurrence used to be impossible to
   * get rid of. So the day it would have fallen on is remembered, and the catch-up skips it.
   */
  private async rememberSkip(text: string, date: IsoDate): Promise<void> {
    const s = this.settings;
    const list = Array.isArray(s.skippedOccurrences) ? s.skippedOccurrences : [];
    const sig = text.trim();
    if (list.some((x) => x.text === sig && x.date === date)) return;
    // Yesterday's skips can never matter again — the catch-up never looks backwards.
    s.skippedOccurrences = [...list.filter((x) => x.date >= this.today), { text: sig, date }];
    await this.d.saveSettings?.();
  }

  private isSkipped(text: string, date: IsoDate): boolean {
    const sig = text.trim();
    return (this.settings.skippedOccurrences ?? []).some((x) => x.text === sig && x.date === date);
  }

  /** Forget a skip, so the turn can come back — what putting the task back should mean. */
  async unskipOccurrence(text: string, date: IsoDate): Promise<void> {
    const s = this.settings;
    const sig = text.trim();
    const list = (s.skippedOccurrences ?? []).filter((x) => !(x.text === sig && x.date === date));
    if (list.length === (s.skippedOccurrences ?? []).length) return;
    s.skippedOccurrences = list;
    await this.d.saveSettings?.();
  }

  /**
   * Delete one turn of a repeating task. `once` remembers the date so the catch-up does not put it
   * back; `series` also ends the repeat, so no later turn appears either.
   */
  async deleteOccurrence(key: string, mode: 'once' | 'series'): Promise<{ stopped: number; skipped?: IsoDate }> {
    const t = this.fresh(key);
    const date = t.noteDate ?? t.scheduled;
    const text = t.text;
    const stopped = mode === 'series' ? await this.stopRepeating(t.key) : 0;
    if (mode === 'once' && date) await this.rememberSkip(text, date);
    if (mode === 'once' && t.movedFrom && t.movedFrom.date !== date) await this.rememberSkip(text, t.movedFrom.date);   // and the day it was moved from
    const again = this.index.task(t.key) ?? this.index.taskById(t.id ?? '');
    await this.deleteTask(again?.key ?? t.key);
    return { stopped, ...(mode === 'once' && date ? { skipped: date } : {}) };
  }

  private hasOccurrenceOn(t: Task, date: IsoDate): boolean {
    const text = t.text.trim();
    for (const other of this.index.allTasks()) {
      if (other.key === t.key || other.text.trim() !== text) continue;
      if ((other.noteDate ?? other.scheduled) === date) return true;
      if (other.movedFrom?.date === date) return true;   // that turn is there, moved to another day
    }
    return false;
  }

  /**
   * One turn of a repeating task changing day or time on its own: write down, once, which turn it is —
   * the day and time it had in the series — so the series carries on from there. Moved back to exactly
   * that, the note comes off again. A series counted from its 📅 needs it as much — the catch-up would
   * otherwise refill the day it left, and a new time would spread to every later turn. Only a task that
   * repeats when done is counted from the day it is finished, so a move cannot throw it off.
   */
  private anchorTurn(old: TaskLine, next: TaskLine, oldDate: IsoDate | undefined, newDate: IsoDate | undefined): void {
    const rec = old.recurrence;
    if (!rec?.parsed || rec.whenDone || !oldDate) return;
    if (old.status === 'done' || old.status === 'cancelled') return;
    const same = (a?: TimeBlock, b?: TimeBlock): boolean => (a?.start ?? '') === (b?.start ?? '') && (a?.end ?? '') === (b?.end ?? '');
    if (newDate === oldDate && same(next.time, old.time)) return;
    const anchor = old.movedFrom ?? { date: oldDate, ...(old.time ? { time: { ...old.time } } : {}) };
    if (newDate === anchor.date && same(next.time, anchor.time)) delete next.movedFrom;
    else next.movedFrom = anchor;
  }

  private async spawnNextOccurrence(t: Task): Promise<void> {
    const rec = t.recurrence!;
    // A turn moved on its own does not move the series: count from the turn it stands for, at its time.
    const base = rec.whenDone ? this.today : (seriesDate(t) ?? this.today);
    const time = t.movedFrom && !rec.whenDone ? t.movedFrom.time : t.time;
    const next = nextOccurrence(rec, base);
    if (!next) return;
    const shift = diffDays(base, next);
    const fields: Partial<TaskLine> = { status: 'todo', priority: t.priority, recurrence: rec, blockedBy: [...t.blockedBy], unknown: [...t.unknown], tags: [...t.tags] };
    if (t.due) fields.due = addDays(t.due, shift);
    if (t.start) fields.start = addDays(t.start, shift);
    if (t.effortRaw) fields.effortRaw = t.effortRaw;
    if (t.effortMinutes !== undefined) fields.effortMinutes = t.effortMinutes;
    if (t.goalId) fields.goalId = t.goalId;
    if (time) fields.time = time;
    if (t.id) fields.id = this.newTaskId();
    if (t.origin === 'daily') {
      const part = t.movedFrom && !rec.whenDone && time ? this.partOfTime(time.start) : t.part ?? 'anytime';
      await this.editRegion(next, (rc) => ({ ...rc, [part]: [...rc[part], newTaskLine(t.text, fields)] }));
      return;
    }
    const sched = t.movedFrom && !rec.whenDone ? t.movedFrom.date : t.scheduled;
    if (sched) fields.scheduled = addDays(sched, shift);
    await this.editFile(t.path, (lines) => {
      lines.splice(this.at(lines, t), 0, serialiseTaskLine(newTaskLine(t.text, fields, t.raw.indent)));
      return true;
    });
  }

  /**
   * Move a repeating task's series, not just this turn: this turn goes to `date` (and `time`), and the
   * rule moves with it — every week on friday becomes every week on thursday — together with its 📅 and,
   * when given, its time. Later turns follow from this one; the day it left is remembered as skipped, so
   * the catch-up does not refill it from last week's record.
   */
  async moveSeries(key: string, date: IsoDate, time?: { start: string; end?: string }, part?: DayPart): Promise<Task | undefined> {
    const t = this.fresh(key);
    const rec = t.recurrence;
    if (!rec?.parsed) throw new Error('Only a repeating task has a series to move');
    const from = t.movedFrom?.date ?? (t.origin === 'daily' ? t.noteDate : t.scheduled) ?? t.scheduled ?? t.noteDate;
    if (!from) throw new Error('Plan the task onto a day first');
    const days = diffDays(from, date);
    const rule = shiftRecurrence(rec, days);
    if (!rule) throw new Error(`“${formatRecurrence(rec)}” cannot move ${days} days — a day of the month would fall off the month. Change the repeat in the editor instead.`);
    const text = t.text;
    // Not scheduleAt: that stamps an 🆔 on the line, and every later turn would then get one of its own.
    await this.schedule(t.key, date, part ?? (time ? this.partOfTime(time.start) : undefined));
    // Found again by what it is now: the line on its new day (or its project line) with this text, still open.
    const find = (): Task | undefined => this.index.allTasks().find((x) => x.text === text && x.status !== 'done' && x.status !== 'cancelled' && x.recurrence?.parsed
      && (t.origin === 'daily' ? x.origin === 'daily' && x.noteDate === date : x.path === t.path));
    const moved = find();
    if (!moved) return undefined;
    await this.updateTask(moved.key, { recurrence: rule, movedFrom: undefined, ...(time ? { time } : {}), ...(moved.due ? { due: addDays(moved.due, days) } : {}) });
    if (from >= this.today && from !== date) await this.rememberSkip(text, from);
    return find();
  }

  /* ── Scheduling: the heart of "plan my day" ──────────────────────────── */

  /** Plan a task onto a day and, optionally, a part of it (or take it off every day when `date` is undefined). */
  async schedule(key: string, date: IsoDate | undefined, part?: DayPart): Promise<void> {
    let t = this.fresh(key);
    const today = this.today;
    // A subtask stays in its task's list — planning one for another day writes the day on its own line,
    // so a step can be done tomorrow while the task it belongs to is still today's.
    if (t.parentKey && this.index.task(t.parentKey)) { await this.planSubtask(t, date, part); return; }
    if (t.origin === 'daily-mirror' && t.mirrorOf) {
      const src = this.index.task(t.mirrorOf);
      if (src) { await this.schedule(src.key, date, part ?? (date === t.noteDate ? undefined : t.part)); return; }
      // Orphan mirror: treat as a daily task.
    }
    if (t.origin === 'daily') { await this.moveDailyTask(t, date, part); return; }
    if (t.origin === 'inbox' && date !== undefined) { await this.moveLineToDay(t, date, part); return; }
    if (t.origin === 'inbox' && date === undefined) {
      await this.editFile(t.path, (lines) => { const { tl, at } = this.lineOf(lines, t); delete tl.scheduled; lines[at] = serialiseTaskLine(tl, { force: true }); return true; });
      return;
    }
    // Project or note task: ⏳ on the source + a mirror line in the day's note.
    if (date !== undefined) { const id = await this.ensureId(key); t = this.fresh(this.index.task(id)?.key ?? key); }
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      const before: TaskLine = { ...tl };
      if (date === undefined) delete tl.scheduled; else tl.scheduled = date;
      this.anchorTurn(before, tl, before.scheduled, date);
      lines[at] = serialiseTaskLine(tl, { force: true });
      return true;
    });
    t = this.fresh(t.key);
    // Remove mirrors on other days (today or later). Past days keep their record; remember the part it sat in.
    const days = new Set<IsoDate>();
    let previousPart: DayPart | undefined;
    const records: Task[] = [];
    for (const m of this.index.mirrorsOf(t.key)) {
      if (m.noteDate && m.noteDate !== date && m.noteDate >= today) { days.add(m.noteDate); previousPart ??= m.part; }
      // A past day keeps its line, as a record that the task moved on — left open it showed the live
      // task on that day as well as on the one it moved to.
      else if (m.noteDate && m.noteDate < today && m.noteDate !== date && (m.status === 'todo' || m.status === 'doing' || m.status === 'waiting')) records.push(m);
    }
    for (const d of days) await this.editRegion(d, (rc) => { removeLines(rc, (l) => l.id === t.id); return rc; });
    for (const r of records) {
      const now = this.index.task(r.key);
      if (now) { try { await this.writeLineStatus(now, 'forwarded', r.noteDate!); } catch (e) { if (!(e instanceof LineMovedError)) throw e; } }
    }
    if (date !== undefined) {
      const src = t;
      await this.editRegion(date, (rc) => {
        const existingPart = DAY_PARTS.find((p) => rc[p].some((l) => l.id === src.id));
        const existing = removeLines(rc, (l) => l.id === src.id);
        const line = this.mirrorLine(src, existing[0]);
        const target: DayPart = part ?? existingPart ?? previousPart ?? (src.time ? this.partOfTime(src.time.start) : 'anytime');
        rc[target] = [...rc[target], line];
        return rc;
      });
    }
  }

  /**
   * Plan a task for a day at a time. The time goes on first, so the move places the task in the part
   * that time falls in — unless a part is named. The task is given an id before it moves, because a
   * line without one gets a new key in its new note and could not be found again to set the time.
   */
  async scheduleAt(key: string, date: IsoDate, time: { start: string; end?: string }, part?: DayPart): Promise<string> {
    const t0 = this.fresh(key);
    // A line in a daily note or the inbox moves itself, so it needs no 🆔 to be found again: afterwards it
    // is the open line with this text on its new day. Stamping one used to put an id on every turn of a
    // repeating meeting moved this way, and a fresh one on each turn after it.
    if ((t0.origin === 'daily' || t0.origin === 'inbox') && !t0.id) {
      const text = t0.text;
      const timed = await this.updateLine(t0, { time });
      await this.schedule(timed.key, date, part ?? this.partOfTime(time.start));
      const open = (x: Task): boolean => x.text === text && x.status !== 'done' && x.status !== 'cancelled' && x.status !== 'forwarded';
      const landed = this.index.allTasks().filter((x) => open(x) && x.origin === 'daily' && x.noteDate === date);
      const found = landed.find((x) => x.time?.start === time.start) ?? landed[0]
        ?? this.index.tasksInFile(t0.path).find((x) => open(x) && x.line === timed.line);   // a step planned in place
      return found?.key ?? timed.key;
    }
    const id = await this.ensureId(key);
    const t = this.index.taskById(id) ?? this.fresh(key);
    await this.updateTask(t.key, { time });
    await this.schedule((this.index.taskById(id) ?? t).key, date, part ?? this.partOfTime(time.start));
    return id; // the task can only be found by this afterwards, if it had none before
  }

  private partOfTime(hhmm: string): DayPart {
    const s = this.settings;
    return hhmm < s.morningEnds ? 'morning' : hhmm < s.afternoonEnds ? 'afternoon' : 'evening';
  }

  /** Move a line that already sits on a day to another part of that day. */
  async setPart(key: string, part: DayPart): Promise<void> {
    const t = this.fresh(key);
    // A step keeps its place in its task: giving it a part is planning it, not moving the line.
    if (t.parentKey && this.index.task(t.parentKey)) { await this.planSubtask(t, t.scheduled ?? t.noteDate, part); return; }
    const settled = await this.settleTime(t, part);
    if (settled) { await this.setPart(settled, part); return; }
    if ((t.origin === 'daily' || t.origin === 'daily-mirror') && t.noteDate !== undefined && t.section !== 'outside') {
      const date = t.noteDate;
      await this.editRegion(date, (rc) => {
        const removed = removeLines(rc, (l) => (t.id ? l.id === t.id : l.text === t.text && l.id === undefined));
        if (removed.length === 0) return undefined;
        rc[part] = [...rc[part], ...removed];
        return rc;
      });
      return;
    }
    if (t.origin === 'daily' && t.section === 'outside' && t.noteDate !== undefined) {
      // A stray line elsewhere in the note: pull it (with its subtree) into the section.
      let carried: TaskLine[] = [];
      await this.editFile(t.path, (lines) => {
        const { start, end } = this.subtreeRange(lines, t);
        carried = lines.slice(start, end).map((l) => parseTaskLine(l)).filter((x): x is TaskLine => x !== undefined);
        lines.splice(start, end - start);
        return true;
      });
      const baseIndent = carried[0]?.raw.indent ?? '';
      const rebased = carried.map((l) => ({ ...l, raw: { ...l.raw, indent: l.raw.indent.slice(baseIndent.length), eol: '' } }));
      await this.editRegion(t.noteDate, (rc) => ({ ...rc, [part]: [...rc[part], ...rebased] }));
      return;
    }
    if (t.scheduled) { await this.schedule(t.key, t.scheduled, part); return; }
    const mirror = this.index.mirrorsOf(t.key).find((m) => m.noteDate !== undefined && m.noteDate >= this.today);
    if (mirror) { await this.setPart(mirror.key, part); return; }
    this.d.notify('Plan the task onto a day first, then pick a part of the day.');
  }

  /**
   * A part of the day is a time of day: a task that lands in the morning, the afternoon or the evening
   * gets the first free slot there, and one moved to Anytime gives its time back. So a row in a part
   * always says when, and a row in Anytime always means “today, whenever”.
   *
   * Returns the key to carry on with when the line was rewritten, or undefined when nothing was needed.
   */
  private async settleTime(t: Task, part: DayPart): Promise<string | undefined> {
    if (t.origin === 'daily-mirror' || t.section === 'outside') return undefined;
    const date = t.noteDate ?? t.scheduled;
    if (!date) return undefined;
    const keep = part === 'anytime' ? undefined : this.timeForPart(t, date, part);
    if (part === 'anytime' ? t.time === undefined : keep === undefined) return undefined;
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      const next: TaskLine = { ...tl };
      if (part === 'anytime') delete next.time; else next.time = keep!;
      this.anchorTurn(tl, next, date, date);
      lines[at] = serialiseTaskLine(next, { force: true });
      return true;
    });
    const fresh = this.index.task(t.key) ?? this.index.taskById(t.id ?? '');
    return fresh?.key ?? t.key;
  }

  /** The slot a task should take in this part: the one it already has when it fits, else the first free one. */
  private timeForPart(t: Task, date: IsoDate, part: Exclude<DayPart, 'anytime'>): { start: string; end?: string } | undefined {
    const w = partWindow(part, this.settings);
    if (t.time && t.time.start >= w.from && t.time.start < w.to) return undefined;   // already sitting in that part
    // Its own length when it has one, else what it is estimated to take, else the standard estimate —
    // a block in a part of the day always has a start and an end.
    const length = t.time?.end ? toMinutes(t.time.end) - toMinutes(t.time.start) : t.effortMinutes ?? this.settings.defaultEffortMinutes;
    const start = preferredSlot(this.index.snapshot, date, this.settings, {
      part,
      effortMinutes: length,
      excludeKeys: [t.key, ...(t.id ? [t.id] : []), ...(t.mirrorOf ? [t.mirrorOf] : [])],
    });
    return { start, end: toHhmm(Math.min(toMinutes(start) + length, 24 * 60 - 1)) };
  }

  /* ── The daybook: what happened, as it happens ─────────────────────── */

  /**
   * Write a moment into a day's diary. Entries stay in time order, the heading is made when the day has
   * none yet, and the shape written is the shape read — a plain markdown bullet.
   */
  async addDaybookEntry(date: IsoDate, text: string, opts: { time?: string; icon?: string } = {}): Promise<void> {
    const body = text.trim();
    if (body === '') return;
    const time = opts.time ?? this.d.now?.() ?? '00:00';
    const path = await this.ensureDailyNote(date);
    await this.editFile(path, (lines, doc) => {
      const db = parseDaybook(doc, this.settings.daybookHeading);
      const line = renderEntry(time, body, opts.icon);
      if (db.heading === -1) {
        // No diary in this note yet: start one at the end, with its own heading.
        while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
        lines.push('', `## ${this.settings.daybookHeading}`, '', line, '');
        return true;
      }
      // In time order: before the first entry that is later than this one, else at the end.
      const after = db.entries.find((e) => e.time > time);
      const at = after ? after.line : Math.max(db.start, ...db.entries.map((e) => e.endLine));
      const pad = at > db.start && lines[at - 1]!.trim() !== '' ? [''] : [];
      lines.splice(at, 0, ...pad, line, ...(after ? [''] : []));
      return true;
    });
  }

  /**
   * The entry the caller meant, found again in the fresh note. `entryLine` is where the caller saw it;
   * what it said there (`seen`, else the index's reading of that line) is what identifies it, so a line
   * added above it since can never send an edit or a delete to its neighbour.
   */
  private daybookEntry(date: IsoDate, entries: DaybookEntry[], entryLine: number, seen?: { time: string; text: string }): DaybookEntry | undefined {
    const was = seen ?? this.index.daybook(date).find((e) => e.line === entryLine);
    if (!was) return entries.find((e) => e.line === entryLine);
    const same = entries.filter((e) => e.time === was.time && e.text === was.text);
    if (same.length === 0) throw new LineMovedError('That diary entry changed under us — have another look and try again');
    return same.reduce((a, b) => (Math.abs(b.line - entryLine) < Math.abs(a.line - entryLine) ? b : a));
  }

  /** A note under an entry — what the bots write back, and what you can add yourself. */
  async addDaybookReply(date: IsoDate, entryLine: number, text: string, icon?: string, seen?: { time: string; text: string }): Promise<void> {
    const body = text.trim();
    if (body === '') return;
    const path = this.index.dailyPath(date);
    if (!path) throw new Error('That day has no note yet');
    await this.editFile(path, (lines, doc) => {
      const db = parseDaybook(doc, this.settings.daybookHeading);
      const entry = this.daybookEntry(date, db.entries, entryLine, seen);
      if (!entry) return false;
      lines.splice(entry.endLine, 0, renderReply(body, this.settings.indentUnit || '\t', icon));
      return true;
    });
  }

  /** Reword an entry, keeping its time and its replies. */
  async updateDaybookEntry(date: IsoDate, entryLine: number, text: string, seen?: { time: string; text: string }): Promise<void> {
    const path = this.index.dailyPath(date);
    if (!path) throw new Error('That day has no note yet');
    await this.editFile(path, (lines, doc) => {
      const db = parseDaybook(doc, this.settings.daybookHeading);
      const entry = this.daybookEntry(date, db.entries, entryLine, seen);
      if (!entry || text.trim() === '') return false;
      lines[entry.line] = renderEntry(entry.time, text, entry.icon || undefined);
      return true;
    });
  }

  /** Take an entry out, replies and all. */
  async removeDaybookEntry(date: IsoDate, entryLine: number, seen?: { time: string; text: string }): Promise<void> {
    const path = this.index.dailyPath(date);
    if (!path) throw new Error('That day has no note yet');
    await this.editFile(path, (lines, doc) => {
      const db = parseDaybook(doc, this.settings.daybookHeading);
      const entry = this.daybookEntry(date, db.entries, entryLine, seen);
      if (!entry) return false;
      let end = entry.endLine;
      while (end < lines.length && lines[end]!.trim() === '') end++;      // and the blank line after it
      lines.splice(entry.line, end - entry.line);
      return true;
    });
  }

  /** Give one subtask a day of its own, without taking it out of the list it belongs to. */
  private async planSubtask(t: Task, date: IsoDate | undefined, part?: DayPart): Promise<void> {
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      const next: TaskLine = { ...tl };
      if (date === undefined) { delete next.scheduled; delete next.time; }
      else {
        next.scheduled = date;
        // The same rule as anywhere else: a part of the day means a time of day.
        if (part && part !== 'anytime') {
          const w = partWindow(part, this.settings);
          if (!next.time || next.time.start < w.from || next.time.start >= w.to) {
            const length = next.time?.end ? toMinutes(next.time.end) - toMinutes(next.time.start) : next.effortMinutes ?? this.settings.defaultEffortMinutes;
            const start = preferredSlot(this.index.snapshot, date, this.settings, { part, effortMinutes: length });
            next.time = { start, end: toHhmm(Math.min(toMinutes(start) + length, 24 * 60 - 1)) };
          }
        } else if (part === 'anytime') delete next.time;
      }
      lines[at] = serialiseTaskLine(next, { force: true });
      return true;
    });
  }

  /** A daily-owned task moves between notes; leaving a past note marks it forwarded. */
  private async moveDailyTask(t: Task, date: IsoDate | undefined, part?: DayPart): Promise<void> {
    if (t.noteDate === date) { if (part && part !== t.part) await this.setPart(t.key, part); return; }
    const today = this.today;
    let carried: TaskLine[] = [];
    await this.editFile(t.path, (lines) => {
      const { start, end } = this.subtreeRange(lines, t);
      carried = lines.slice(start, end).map((l) => parseTaskLine(l)).filter((x): x is TaskLine => x !== undefined);
      if (t.noteDate !== undefined && t.noteDate < today) {
        // A past day keeps a record of what moved on: the task and its subtasks are marked forwarded,
        // never left open, or they would come back as carried-over work of their own. The record gives
        // up its 🆔 — the task itself has moved on with it, and two lines wearing one id send every
        // lookup, every subtask and every attachment to whichever note the index happened to read first.
        for (let i = start; i < end; i++) {
          const tl = parseTaskLine(lines[i]!);
          if (!tl) continue;
          const record = withStatus(tl, 'forwarded', t.noteDate);
          delete record.id;
          lines[i] = serialiseTaskLine(record, { force: true });
        }
      } else lines.splice(start, end - start);
      return true;
    });
    if (carried.length === 0) return;
    if (t.noteDate !== undefined && t.noteDate >= today && t.section !== 'outside') await this.editRegion(t.noteDate, (rc) => rc); // drop an emptied section heading
    const baseIndent = carried[0]!.raw.indent;
    // A moved task starts the new day fresh — unless it is part-done, in which case it keeps both its
    // percentage and its “in progress”: a line reading “to do, 75%” is a contradiction.
    const rebased = carried.map((l) => ({
      ...l,
      status: l === carried[0] ? (l.progress !== undefined ? 'doing' as TaskStatus : 'todo' as TaskStatus) : l.status,
      marker: l === carried[0] ? (l.progress !== undefined ? '/' : ' ') : l.marker,
      raw: { ...l.raw, indent: l.raw.indent.slice(baseIndent.length), eol: '' },
    }));
    delete rebased[0]!.done;
    delete rebased[0]!.cancelled;
    // The note it lands in is its day now. A ⏳ from before would pull it onto that old day (and leave it
    // listed there as well as here); a 📅 later than the new day would do the same, so that one is held
    // to the new day with a ⏳ of its own.
    delete rebased[0]!.scheduled;
    if (date !== undefined && rebased[0]!.due !== undefined && rebased[0]!.due > date) rebased[0]!.scheduled = date;
    if (date !== undefined) {
      // With no part named, a timed task goes where its time falls — the old section can be stale (an
      // 11:00 task left sitting under Evening), and carrying that forward only spreads the mistake.
      const bySection: DayPart = t.section && t.section !== 'outside' && t.section !== 'habits' ? t.section : 'anytime';
      const target: DayPart = part ?? (t.time ? this.partOfTime(t.time.start) : bySection);
      // A part of the day is a time of day, on the day you are moving to as much as on the day you are
      // leaving: asked for Anytime, the line gives up its time; asked for a part, it takes a free slot
      // in that part of the new day. Without this a task moved to another day's Anytime kept 09:00 and
      // was drawn straight back into that morning.
      if (part === 'anytime') delete rebased[0]!.time;
      else if (part && part !== t.part) {
        // Only when the part actually changes: carrying yesterday's afternoon into today's afternoon is
        // not a decision about when, and should not invent a time nobody asked for.
        const slot = this.timeForPart(t, date, part);
        if (slot) rebased[0]!.time = slot;
      }
      this.anchorTurn(carried[0]!, rebased[0]!, t.noteDate, date);
      await this.editRegion(date, (rc) => ({ ...rc, [target]: [...rc[target], ...rebased] }));
    } else {
      this.anchorTurn(carried[0]!, rebased[0]!, t.noteDate, undefined);
      await this.appendToInbox(rebased);
    }
  }

  /**
   * How far along a task is, 0–100. A percentage means “I am on this”, so it puts the task in progress;
   * 100 finishes it outright, and clearing it leaves the task where it stands.
   */
  async setProgress(key: string, percent: number | undefined): Promise<void> {
    const t = this.fresh(key);
    if (t.origin === 'daily-mirror' && t.mirrorOf) {
      const src = this.index.task(t.mirrorOf);
      if (src) { await this.setProgress(src.key, percent); return; }
    }
    if (percent !== undefined && (!Number.isFinite(percent) || percent < 0 || percent > 100)) throw new Error('Progress runs from 0 to 100');
    const pct = percent === undefined ? undefined : Math.round(percent);
    if (pct === 100) { await this.setStatus(key, 'done'); return; }
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      const next: TaskLine = { ...tl };
      if (pct === undefined || pct === 0) delete next.progress;
      else { next.progress = pct; next.status = 'doing'; next.marker = STATUS_MARKER['doing']; }
      lines[at] = serialiseTaskLine(next, { force: true });
      return true;
    });
    const fresh = this.index.task(t.key);
    if (fresh) await this.refreshMirrors(fresh);
  }

  /**
   * Put one subtask before another, or last when there is nothing to put it before. Both have to be
   * children of the same task in the same note — this reorders a list, it does not re-parent anything.
   * The subtask takes its own children with it, and the lines are moved verbatim, so ids, times and
   * everything else on them are untouched.
   */
  async reorderSubtask(key: string, beforeKey?: string): Promise<void> {
    const t = this.fresh(key);
    if (!t.parentKey) throw new Error('Only a subtask can be reordered among its siblings');
    if (beforeKey === key) return;
    const before = beforeKey ? this.fresh(beforeKey) : undefined;
    if (before && (before.parentKey !== t.parentKey || before.path !== t.path)) throw new Error('Those two are not siblings');
    await this.editFile(t.path, (lines) => {
      const cut = this.subtreeRange(lines, t);
      const block = lines.slice(cut.start, cut.end);
      if (block.length === 0) return false;
      // Where it lands, in the file as it stands *before* the cut.
      let at = before ? this.at(lines, before) : this.subtreeRange(lines, this.fresh(t.parentKey!)).end;
      lines.splice(cut.start, cut.end - cut.start);
      if (at > cut.start) at -= block.length;                  // the cut moved everything below it up
      if (at === cut.start) return false;                      // already there
      lines.splice(at, 0, ...block);
      return true;
    });
  }

  /** An inbox line moves into the day's note. */
  private async moveLineToDay(t: Task, date: IsoDate, part: DayPart = 'anytime'): Promise<void> {
    let carried: TaskLine[] = [];
    await this.editFile(t.path, (lines) => {
      const { start, end } = this.subtreeRange(lines, t);
      carried = lines.slice(start, end).map((l) => parseTaskLine(l)).filter((x): x is TaskLine => x !== undefined);
      lines.splice(start, end - start);
      return true;
    });
    const baseIndent = carried[0]?.raw.indent ?? '';
    const rebased = carried.map((l) => ({ ...l, raw: { ...l.raw, indent: l.raw.indent.slice(baseIndent.length), eol: '' } }));
    if (rebased[0]) delete rebased[0].scheduled;
    await this.editRegion(date, (rc) => ({ ...rc, [part]: [...rc[part], ...rebased] }));
  }

  private async appendToInbox(lines: TaskLine[]): Promise<void> {
    const path = this.settings.inboxNote;
    if (!(await this.d.vault.exists(path))) await this.createFile(path, `# Inbox\n\nCapture here, triage in Helm.\n\n`);
    await this.editFile(path, (ls) => {
      let p = ls.length;
      while (p > 0 && ls[p - 1]!.trim() === '') p--;
      ls.splice(p, ls.length - p, ...lines.map((l) => serialiseTaskLine({ ...l, raw: { ...l.raw, eol: '' } })), '');
      return true;
    });
  }

  /* ── Creating tasks ─────────────────────────────────────────────────── */

  async addTask(spec: AddTaskSpec): Promise<void> {
    const fields: Partial<TaskLine> = { ...(this.settings.writeCreatedDate ? { created: this.today } : {}), ...spec.fields };
    const part: DayPart = spec.part ?? (spec.fields?.time ? this.partOfTime(spec.fields.time.start) : 'anytime');
    const unit = this.settings.indentUnit || '\t';
    if (spec.parentKey) {
      const parent = this.fresh(spec.parentKey);
      const line = newTaskLine(spec.text, fields, parent.raw.indent + unit);
      await this.editFile(parent.path, (lines) => {
        const { end } = this.subtreeRange(lines, parent);
        lines.splice(end, 0, serialiseTaskLine(line));
        return true;
      });
      return;
    }
    if (spec.projectId) {
      const p = this.index.project(spec.projectId);
      if (!p) throw new Error('Project not found');
      let id: string | undefined;
      if (spec.date) { id = fields.id ?? this.newTaskId(); fields.id = id; fields.scheduled = spec.date; }
      const line = newTaskLine(spec.text, fields);
      await this.editFile(p.path, (lines, doc) => {
        const at = this.projectInsertPoint(lines, doc, p, spec.phaseId);
        lines.splice(at.index, 0, ...at.prefix, serialiseTaskLine(line));
        return true;
      });
      if (spec.date && id) {
        const src = this.index.task(id);
        if (src) await this.editRegion(spec.date, (rc) => ({ ...rc, [part]: [...rc[part], this.mirrorLine(src)] }));
      }
      return;
    }
    if (spec.date) {
      delete fields.scheduled;
      await this.editRegion(spec.date, (rc) => ({ ...rc, [part]: [...rc[part], newTaskLine(spec.text, fields)] }));
      return;
    }
    await this.appendToInbox([newTaskLine(spec.text, fields)]);
  }

  /** Add a task and hand back what was written — the id lets a caller act on it straight away. */
  async addTaskReturning(spec: AddTaskSpec): Promise<Task> {
    const id = spec.fields?.id ?? this.newTaskId();
    await this.addTask({ ...spec, fields: { ...spec.fields, id } });
    const made = [...this.index.snapshot.tasks.values()].find((t) => t.id === id && t.origin !== 'daily-mirror');
    if (!made) throw new Error('The task was written but could not be found again — reindex and try once more');
    return made;
  }

  /** Where a new task goes in a project note: end of the phase, else under `## Tasks` (created when missing). */
  private projectInsertPoint(lines: string[], doc: Document, p: Project, phaseId?: string): { index: number; prefix: string[] } {
    const phase = phaseId ? this.phasesNow(p, lines).find((ph) => ph.id === phaseId) : undefined;
    if (phase) {
      const h = doc.headings.find((x) => x.line === phase.headingLine);
      if (h) return { index: sectionInsertPoint(doc, h), prefix: [] };
    }
    const th = doc.headings.find((h) => /^tasks$/i.test(h.text.trim()));
    if (th) return { index: sectionInsertPoint(doc, th), prefix: [] };
    let p2 = lines.length;
    while (p2 > 0 && lines[p2 - 1]!.trim() === '') p2--;
    return { index: p2, prefix: ['', '## Tasks', ''] };
  }

  /* ── Editing ────────────────────────────────────────────────────────── */

  /**
   * Put a task on a day and give it its stretch of that day, in one go. Moving a task between notes can
   * change the key it is known by, so the task is found again afterwards — by its id where it has one,
   * else by its words on the day it just landed on.
   */
  async planInto(key: string, date: IsoDate, time: { start: string; end: string }, effortMinutes: number): Promise<void> {
    const before = this.fresh(key);
    const where = before.noteDate ?? before.scheduled;
    if (where !== date) await this.schedule(key, date);
    const after = this.index.task(key)
      ?? (before.id ? this.index.taskById(before.id) : undefined)
      ?? this.index.allTasks().find((t) => t.text === before.text && (t.noteDate ?? t.scheduled) === date);
    if (!after) throw new Error(`Task no longer exists: ${key}`);
    await this.updateTask(after.key, { time, effortMinutes });
  }

  async updateTask(key: string, patch: Partial<TaskLine> & { scheduled?: IsoDate | undefined }): Promise<void> {
    let t = this.fresh(key);
    if (t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf)) { await this.updateTask(t.mirrorOf, patch); return; }
    const { scheduled, ...rest } = patch;
    const hasSched = Object.prototype.hasOwnProperty.call(patch, 'scheduled');
    if (Object.keys(rest).length > 0) t = await this.updateLine(t, rest);
    if (hasSched && (t.scheduled ?? (t.origin === 'daily' ? t.noteDate : undefined)) !== scheduled) await this.schedule(t.key, scheduled);
  }

  /** Rewrite a task's own line with `rest`, then its mirrors; returns the task as it is afterwards. */
  private async updateLine(t: Task, rest: Partial<TaskLine>): Promise<Task> {
    let wrote = t.line;
    await this.editFile(t.path, (lines) => {
      const { tl, at } = this.lineOf(lines, t);
      wrote = at;
      const next: TaskLine = { ...tl, ...rest };
      for (const [k, v] of Object.entries(rest)) if (v === undefined) delete (next as unknown as Record<string, unknown>)[k];
      if (rest.status && rest.status !== tl.status) Object.assign(next, withStatus(next, rest.status, this.today));
      if (Object.prototype.hasOwnProperty.call(rest, 'time') && !Object.prototype.hasOwnProperty.call(rest, 'movedFrom')) this.anchorTurn(tl, next, t.noteDate ?? t.scheduled, t.noteDate ?? t.scheduled);
      lines[at] = serialiseTaskLine(next, { force: true });
      return true;
    });
    const fresh = this.freshAt(t.path, wrote, t.key);
    await this.refreshMirrors(fresh);
    return fresh;
  }

  /** Rewrite the mirrors of a source on today and later from the source. */
  async refreshMirrors(src: Task): Promise<void> {
    const today = this.today;
    for (const m of this.index.mirrorsOf(src.key)) {
      if (!m.noteDate || m.noteDate < today) continue;
      await this.rewriteMirror(m, src);
    }
  }

  /**
   * Make one mirror line read as its source says, keeping its own status and indent. The line is found
   * again by identity in the fresh note. Returns whether anything was written.
   */
  private async rewriteMirror(m: Task, src: Task): Promise<boolean> {
    const want = serialiseTaskLine(this.mirrorLine(src, m));
    if (want === serialiseTaskLine({ ...m, raw: { ...m.raw, indent: '', eol: '' } }, { force: true })) return false;
    return this.editFile(m.path, (lines) => {
      const at = this.at(lines, m);
      const next = /^[ \t]*/.exec(lines[at]!)![0] + want;
      if (lines[at] === next) return false;
      lines[at] = next;
      return true;
    });
  }

  /**
   * Delete a task the way a person means it: a turn of a repeating task is skipped (the series goes on,
   * and the catch-up does not hand the turn straight back); anything else is simply removed, with its
   * subtasks. What a bulk delete does to each picked task.
   */
  async removeTask(key: string): Promise<void> {
    const t = this.fresh(key);
    if (t.recurrence?.parsed && !t.recurrence.whenDone && t.status !== 'done' && t.status !== 'cancelled') { await this.deleteOccurrence(key, 'once'); return; }
    await this.deleteTask(key);
  }

  async deleteTask(key: string): Promise<void> {
    const t = this.fresh(key);
    if (t.origin === 'daily-mirror' || (t.origin === 'daily' && t.section !== 'outside')) {
      await this.editFile(t.path, (lines) => { const r = this.subtreeRange(lines, t); lines.splice(r.start, r.end - r.start); return true; });
      if (t.noteDate !== undefined && t.noteDate >= this.today) await this.editRegion(t.noteDate, (rc) => rc);
      return;
    }
    const days = new Set<IsoDate>();
    for (const m of this.index.mirrorsOf(t.key)) if (m.noteDate && m.noteDate >= this.today) days.add(m.noteDate);
    await this.editFile(t.path, (lines) => { const r = this.subtreeRange(lines, t); lines.splice(r.start, r.end - r.start); return true; });
    for (const d of days) await this.editRegion(d, (rc) => { removeLines(rc, (l) => l.id === t.id); return rc; });
  }

  /** Move a task (with subtree) into a project phase. Keeps its plan date, adding a mirror. */
  /**
   * Everything a task had comes with it when it joins a project: its notes and drawings are attached to
   * the project as well, and the addresses in its text are listed in the project note. The task itself
   * keeps its own attachments — a note can belong to both.
   */
  async carryAttachmentsToProject(taskKey: string, projectId: string): Promise<{ notes: number; drawings: number; links: number }> {
    const t = this.fresh(taskKey);
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    const from: DrawingTarget = { kind: 'task', key: t.key, ...(t.id ? { id: t.id } : {}), title: t.text };
    const to: DrawingTarget = { kind: 'project', id: p.id, title: p.title };
    const notes = this.index.notesFor(from);
    const drawings = this.index.drawingsFor(from).filter((d) => d.kind === 'excalidraw');
    for (const n of notes) await this.linkNote(to, n.path);
    for (const d of drawings) await this.linkDrawing(to, d.path);
    const links = linksIn(t.text);
    if (links.length > 0) await this.addLinksToNote(p.path, links);
    return { notes: notes.length, drawings: drawings.length, links: links.length };
  }

  /**
   * Point a project at a task that lives somewhere else. The task does not move and stays out of the
   * project's own counts — the project note simply lists it under `## Related tasks`, by id so the
   * reference survives the task being reworded.
   */
  async linkTaskToProject(projectId: string, taskKey: string): Promise<string> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    let t = this.fresh(taskKey);
    if (t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf)) t = this.fresh(t.mirrorOf);
    if (t.origin === 'project' && t.projectId === projectId) throw new Error('That task already belongs to this project');
    const id = await this.ensureId(t.key);
    const fresh = this.index.task(id) ?? t;
    const where = baseName(fresh.path);
    const line = `- ${id} · ${plainLabel(fresh.text) || fresh.text} · [[${where}]]`;
    await this.editFile(p.path, (lines, doc) => {
      if (lines.some((l) => l.includes(id))) return false;
      const h = doc.headings.find((x) => /^related( tasks?)?$/i.test(x.text.trim()));
      if (h) { lines.splice(sectionInsertPoint(doc, h), 0, line); return true; }
      let e = lines.length;
      while (e > 0 && lines[e - 1]!.trim() === '') e--;
      lines.splice(e, lines.length - e, '', '## Related tasks', '', line, '');
      return true;
    });
    return id;
  }

  async unlinkTaskFromProject(projectId: string, taskId: string): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    await this.editFile(p.path, (lines) => {
      const at = lines.findIndex((l) => /^\s*-\s/.test(l) && l.includes(taskId));
      if (at === -1) return false;
      lines.splice(at, 1);
      return true;
    });
  }

  /** Put an address in a project's `## Links` list. */
  async addProjectLink(projectId: string, url: string, label?: string): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    const r = normaliseLink(url, label ?? ''); // an address without its https:// is still an address
    if (!r) throw new Error(`Not a web address: ${url}`);
    await this.addLinksToNote(p.path, [{ url: r.url, label: r.label ?? linkLabel(r.url) }]);
  }

  /** A web address that belongs to one phase, written under its heading rather than the project's list. */
  async addPhaseLink(phaseId: string, url: string, label?: string): Promise<void> {
    const project = this.index.project(phaseId.split('#')[0]!);
    const phase = project?.phases.find((x) => x.id === phaseId);
    if (!project || !phase) throw new Error('Phase not found');
    const r = normaliseLink(url, label ?? '');
    if (!r) throw new Error(`Not a web address: ${url}`);
    const line = `- [${r.label ?? linkLabel(r.url)}](${r.url})`;
    await this.editFile(project.path, (lines) => {
      if (lines.slice(phase.startLine, phase.endLine).some((l) => l.includes(r.url))) return false;
      const at = this.phaseInsertPoint(lines, phaseId);
      if (at === undefined) return false;
      lines.splice(at, 0, line);
      return true;
    });
  }

  async removePhaseLink(phaseId: string, url: string): Promise<void> {
    const project = this.index.project(phaseId.split('#')[0]!);
    const phase = project?.phases.find((x) => x.id === phaseId);
    if (!project || !phase) throw new Error('Phase not found');
    await this.editFile(project.path, (lines) => {
      const at = lines.findIndex((l, i) => i >= phase.startLine && i < phase.endLine && /^\s*-\s/.test(l) && l.includes(url));
      if (at === -1) return false;
      lines.splice(at, 1);
      return true;
    });
  }

  /**
   * A `- [label](url)` line in a note, rewritten in place: the first list line holding `oldUrl` in the
   * range. `label` undefined keeps the title it has; empty gives it the address's own short name.
   */
  private async editLinkLine(path: string, oldUrl: string, url: string, label: string | undefined, range: (lines: string[]) => { from: number; to: number } | undefined): Promise<void> {
    const r = normaliseLink(url, '');
    if (!r) throw new Error(`Not a web address: ${url}`);
    let found = false;
    await this.editFile(path, (lines) => {
      const span = range(lines);
      if (!span) return false;
      const at = lines.findIndex((l, i) => i >= span.from && i < span.to && /^\s*[-*]\s/.test(l) && linksIn(l).some((x) => x.url === oldUrl));
      if (at === -1) return false;
      found = true;
      const head = /^\s*[-*]\s+/.exec(lines[at]!)![0];
      const body = lines[at]!.slice(head.length);
      const cur = linksIn(body).find((x) => x.url === oldUrl)!;
      const keep = cur.raw !== cur.url ? cur.label : undefined;
      lines[at] = head + replaceLinkInText(body, oldUrl, r.url, label === undefined ? keep : label);
      return true;
    });
    if (!found) throw new Error(`No link to ${oldUrl} there`);
  }

  async editProjectLink(projectId: string, oldUrl: string, url: string, label?: string): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    await this.editLinkLine(p.path, oldUrl, url, label, (lines) => ({ from: 0, to: lines.length }));
  }

  async editPhaseLink(phaseId: string, oldUrl: string, url: string, label?: string): Promise<void> {
    const project = this.index.project(phaseId.split('#')[0]!);
    if (!project) throw new Error('Phase not found');
    await this.editLinkLine(project.path, oldUrl, url, label, (lines) => {
      const ph = this.phasesNow(project, lines).find((x) => x.id === phaseId);
      return ph ? { from: ph.startLine, to: ph.endLine } : undefined;
    });
  }

  async removeProjectLink(projectId: string, url: string): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    await this.editFile(p.path, (lines) => {
      const at = lines.findIndex((l) => /^\s*-\s/.test(l) && l.includes(url));
      if (at === -1) return false;
      lines.splice(at, 1);
      return true;
    });
  }

  /**
   * Take a link off one holder and put it on another — a phase's link onto the sub-project it really
   * belongs to, a project's onto one of its phases, a task's onto a project. It is written at the
   * destination first: if that fails the link is still where it was, which is the safer way round.
   */
  async moveLink(from: LinkHolderRef, to: LinkHolderRef, url: string, label?: string): Promise<void> {
    if (from.kind === to.kind && from.id === to.id) return;
    const text = label ?? this.linkLabelOf(from, url) ?? linkLabel(url);
    if (to.kind === 'project') await this.addProjectLink(to.id, url, text);
    else if (to.kind === 'phase') await this.addPhaseLink(to.id, url, text);
    else await this.addLink(to.id, url, text);
    if (from.kind === 'project') await this.removeProjectLink(from.id, url);
    else if (from.kind === 'phase') await this.removePhaseLink(from.id, url);
    else await this.removeLink(from.id, url);
  }

  /** What a link is called where it currently sits, so moving it does not lose its name. */
  private linkLabelOf(from: LinkHolderRef, url: string): string | undefined {
    if (from.kind === 'project') return this.index.project(from.id)?.links.find((l) => l.url === url)?.label;
    if (from.kind === 'phase') {
      const project = this.index.project(from.id.split('#')[0]!);
      return project?.phases.find((x) => x.id === from.id)?.links.find((l) => l.url === url)?.label;
    }
    const t = this.index.task(from.id);
    return t ? linksIn(t.text).find((l) => l.url === url)?.label : undefined;
  }

  /** List addresses under a `## Links` heading in a note, skipping any that are already there. */
  private async addLinksToNote(path: string, links: { url: string; label: string }[]): Promise<void> {
    await this.editFile(path, (lines, doc) => {
      const fresh = links.filter((l) => !lines.some((x) => x.includes(l.url)));
      if (fresh.length === 0) return false;
      const rendered = fresh.map((l) => `- [${l.label}](${l.url})`);
      const h = doc.headings.find((x) => /^links?$/i.test(x.text.trim()));
      if (h) { lines.splice(sectionInsertPoint(doc, h), 0, ...rendered); return true; }
      let e = lines.length;
      while (e > 0 && lines[e - 1]!.trim() === '') e--;
      lines.splice(e, lines.length - e, '', '## Links', '', ...rendered, '');
      return true;
    });
  }

  /**
   * Promote a task to a project of its own: the project is created, the task (with its subtasks) moves
   * in, and its notes, drawings and links come along. A task that was planned for a day stays on that
   * day as a mirror, so nothing disappears from your plan.
   */
  async projectFromTask(key: string, spec: Omit<Parameters<Mutations['createProject']>[0], 'title'> & { title?: string }): Promise<{ project: Project; carried: { notes: number; drawings: number; links: number } }> {
    const t = this.fresh(key);
    const src = t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf) ? this.fresh(t.mirrorOf) : t;
    if (src.origin === 'project') throw new Error('That task already lives in a project — move it instead.');
    const title = (spec.title ?? plainLabel(src.text)).trim();
    if (title === '') throw new Error('A project needs a name');
    const id = await this.ensureId(src.key);
    const project = await this.createProject({ ...spec, title });
    const fresh = this.index.task(id) ?? this.fresh(src.key);
    const carried = { notes: this.index.notesFor({ kind: 'task', key: fresh.key, id, title: fresh.text }).length, drawings: this.index.drawingsFor({ kind: 'task', key: fresh.key, id, title: fresh.text }).filter((d) => d.kind === 'excalidraw').length, links: linksIn(fresh.text).length };
    await this.moveToProject(fresh.key, project.id); // the move carries them
    return { project, carried };
  }

  async moveToProject(key: string, projectId: string, phaseId?: string): Promise<void> {
    let t = this.fresh(key);
    if (t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf)) t = this.fresh(t.mirrorOf);
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    // Notes, drawings and addresses come along, whichever way the task got here.
    if (!(t.origin === 'project' && t.projectId === projectId)) {
      await this.carryAttachmentsToProject(t.key, projectId);
      t = this.fresh(this.index.task(t.id ?? '')?.key ?? t.key);
    }
    const planned = t.scheduled ?? (t.origin === 'daily' ? t.noteDate : undefined);
    if (t.origin === 'project' && t.projectId === projectId) {
      // Same project, different phase: cut the block, then paste it at the phase's end.
      await this.editFile(t.path, (lines, doc) => {
        const r = this.subtreeRange(lines, t);
        const block = lines.slice(r.start, r.end).map((l) => l.replace(/^[ \t]*/, (m) => m.slice(t.raw.indent.length)));
        lines.splice(r.start, r.end - r.start);
        const doc2 = parseDocument(lines.join(doc.eol));
        const ph = phaseId ? p.phases.find((x) => x.id === phaseId) : undefined;
        const heading = ph ? doc2.headings.find((h) => new RegExp(`^(phase|fase|stage|milestone)\\s*[:\\-–—]\\s*${escapeRe(ph.title)}`, 'i').test(h.text)) : undefined;
        const at = heading ? { index: sectionInsertPoint(doc2, heading), prefix: [] as string[] } : this.projectInsertPoint(lines, doc2, p, undefined);
        lines.splice(at.index, 0, ...at.prefix, ...block);
        return true;
      });
      return;
    }
    let carried: TaskLine[] = [];
    await this.editFile(t.path, (lines) => {
      const r = this.subtreeRange(lines, t);
      carried = lines.slice(r.start, r.end).map((l) => parseTaskLine(l)).filter((x): x is TaskLine => x !== undefined);
      if (t.origin === 'daily' && t.noteDate !== undefined && t.noteDate < this.today) {
        lines[r.start] = serialiseTaskLine(withStatus(this.lineOf(lines, t).tl, 'forwarded', t.noteDate), { force: true });
      } else lines.splice(r.start, r.end - r.start);
      return true;
    });
    if (carried.length === 0) return;
    const baseIndent = carried[0]!.raw.indent;
    const head = carried[0]!;
    if (planned) { head.scheduled = planned; head.id = head.id ?? this.newTaskId(); }
    delete head.mirrorLink;
    const rebased = carried.map((l) => ({ ...l, raw: { ...l.raw, indent: l.raw.indent.slice(baseIndent.length), eol: '' } }));
    await this.editFile(p.path, (lines, doc) => {
      const at = this.projectInsertPoint(lines, doc, p, phaseId);
      lines.splice(at.index, 0, ...at.prefix, ...rebased.map((l) => serialiseTaskLine(l, { force: true })));
      return true;
    });
    if (planned && head.id) {
      const src = this.index.task(head.id);
      if (src) await this.editRegion(planned, (rc) => {
        const wasIn = DAY_PARTS.find((p) => rc[p].some((l) => (l.id && l.id === head.id) || l.text === head.text));
        removeLines(rc, (l) => (l.id !== undefined && l.id === head.id) || l.text === head.text);
        const target = wasIn ?? 'anytime';
        rc[target] = [...rc[target], this.mirrorLine(src)];
        return rc;
      });
    }
  }

  /* ── Day rituals ────────────────────────────────────────────────────── */

  /** Pull a set of tasks onto a day (each into a part of it) and sync the habits. */
  async planDay(date: IsoDate, items: (string | { key: string; part?: DayPart })[]): Promise<void> {
    await this.ensureDailyNote(date);
    await this.syncHabitsForDay(date);
    for (const it of items) {
      const key = typeof it === 'string' ? it : it.key;
      const part = typeof it === 'string' ? undefined : it.part;
      await this.schedule(key, date, part);
    }
  }

  /** Carry unfinished work from `from` to `to` (or off the calendar). */
  async rollover(from: IsoDate, to: IsoDate | undefined): Promise<{ moved: number; unscheduled: number }> {
    const snap = this.index.snapshot;
    const open = [...snap.tasks.values()].filter((t) => (t.origin === 'daily' || t.origin === 'daily-mirror') && t.noteDate === from && !['done', 'cancelled', 'forwarded'].includes(t.status) && t.depth === 0 && t.section !== 'outside' && misfiledDate(t) === undefined);
    let moved = 0;
    let unscheduled = 0;
    for (const t of open) {
      const cur = this.index.task(t.key);
      if (!cur) continue;
      if (cur.origin === 'daily-mirror') {
        const src = cur.mirrorOf ? this.index.task(cur.mirrorOf) : undefined;
        if (from < this.today) await this.writeLineStatus(cur, 'forwarded', from);
        if (src) await this.schedule(src.key, to, cur.part); else if (to) await this.moveDailyTask(this.fresh(cur.key), to, cur.part);
      } else {
        await this.moveDailyTask(cur, to, cur.part);
      }
      if (to) moved++; else unscheduled++;
    }
    return { moved, unscheduled };
  }

  /* ── Projects ───────────────────────────────────────────────────────── */

  async createProject(spec: { title: string; status: ProjectStatus; priority: ProjectPriority; area?: string; parentId?: string; period?: string; goal?: string; start?: IsoDate; due?: IsoDate; tags?: string[]; profile?: string; people?: string[]; modes?: string[]; phases?: { title: string; due?: IsoDate; tasks?: string[] }[]; tasks?: string[]; objective?: string; notes?: string[] }): Promise<Project> {
    const title = spec.title.trim().replace(/[\\/:*?"<>|]/g, '-');
    if (title === '') throw new Error('A project needs a name');
    const parent = spec.parentId ? this.index.project(spec.parentId) : undefined;
    const root = parent ? this.index.projectFolderOf(parent) : this.settings.projectsFolder.replace(/\/+$/, '');
    const folder = `${root ? root + '/' : ''}${title}`;
    const path = `${folder}/${title}.md`;
    if (await this.d.vault.exists(path)) throw new Error(`A project note already exists at ${path}`);
    const id = uniqueId('prj', (x) => this.index.snapshot.projects.has(x), this.d.rng);
    const content = renderProjectNote({ id, title: spec.title.trim(), status: spec.status, priority: spec.priority, today: this.today, ...(spec.area ? { area: spec.area } : {}), ...(parent ? { parent: parent.title } : {}), ...(spec.period ? { period: spec.period } : {}), ...(spec.goal ? { goal: spec.goal } : {}), ...(spec.start ? { start: spec.start } : {}), ...(spec.due ? { due: spec.due } : {}), ...(spec.tags ? { tags: spec.tags } : {}), ...(spec.profile ? { profile: spec.profile } : {}), ...(spec.people ? { people: spec.people } : {}), ...(spec.modes ? { modes: spec.modes } : {}), ...(spec.phases ? { phases: spec.phases } : {}), ...(spec.tasks ? { tasks: spec.tasks } : {}), ...(spec.objective ? { objective: spec.objective } : {}), ...(spec.notes ? { notes: spec.notes } : {}) });
    await this.createFile(path, content);
    // Assign ids to the created tasks so they can be planned right away.
    const p = this.index.project(id);
    if (!p) throw new Error('Project did not index');
    return p;
  }

  /** Drop every future mirror of the project's tasks (past notes stay as a record). */
  private async dropFutureMirrors(p: Project): Promise<void> {
    const keys = new Set([...p.phases.flatMap((ph) => ph.taskKeys), ...p.looseTaskKeys]);
    const days = new Map<IsoDate, Set<string>>();
    for (const m of this.index.allTasks()) if (m.origin === 'daily-mirror' && m.mirrorOf && keys.has(m.mirrorOf) && m.noteDate && m.noteDate >= this.today && m.id) days.set(m.noteDate, new Set([...(days.get(m.noteDate) ?? []), m.id]));
    for (const [d, ids] of days) await this.editRegion(d, (rc) => { removeLines(rc, (l) => l.id !== undefined && ids.has(l.id)); return rc; });
  }

  /** Move the project (its folder when it has one) into the archive folder; it leaves the index. */
  async archiveProject(id: string): Promise<string> {
    const p = this.index.project(id);
    if (!p) throw new Error('Project not found');
    if (!this.d.vault.rename) throw new Error('This vault cannot move files');
    await this.dropFutureMirrors(p);
    const src = p.folderNote ? p.folder : p.path;
    const dest = `${this.settings.archiveFolder.replace(/\/+$/, '')}/${baseName(src.endsWith('.md') ? src : src + '.md')}${src.endsWith('.md') ? '.md' : ''}`;
    if (await this.d.vault.exists(dest)) throw new Error(`Already in the archive: ${dest}`);
    await this.d.vault.rename(src, dest);
    // The archive is out of Helm's scope: the project, its notes and drawings just leave — in one step.
    this.index.forgetUnder(src);
    return dest;
  }

  /** Move the project (its folder when it has one) to the trash. */
  async deleteProject(id: string): Promise<void> {
    const p = this.index.project(id);
    if (!p) throw new Error('Project not found');
    if (!this.d.vault.trash) throw new Error('This vault cannot delete files');
    await this.dropFutureMirrors(p);
    const target = p.folderNote ? p.folder : p.path;
    await this.d.vault.trash(target);
    this.index.forgetUnder(target);
  }

  async setProjectFields(id: string, fields: { status?: ProjectStatus; priority?: ProjectPriority; area?: string; due?: IsoDate | null; start?: IsoDate | null; title?: string; pinned?: boolean | null; order?: number | null; period?: string | null; goal?: string | null }): Promise<void> {
    const p = this.index.project(id);
    if (!p) throw new Error('Project not found');
    await this.editFile(p.path, (lines, doc) => {
      const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(doc.frontmatter.values, k);
      const pick = (cands: string[]): string => cands.find(has) ?? cands[0]!;
      const updates: Record<string, string | string[] | null | undefined> = {};
      if (fields.status) updates['status'] = fields.status;
      if (fields.priority) updates['priority'] = fields.priority;
      if (fields.area !== undefined) updates['area'] = fields.area;
      if (fields.title !== undefined) updates['title'] = fields.title;
      if (fields.due !== undefined) updates[pick(['due_date', 'due', 'deadline', 'target_date'])] = fields.due ?? '';
      if (fields.start !== undefined) updates[pick(['start_date', 'start'])] = fields.start ?? '';
      if (fields.period !== undefined) updates[pick(['period', 'horizon', 'quarter', 'month', 'year'])] = fields.period ?? '';
      if (fields.goal !== undefined) updates[pick(['goal', 'goals'])] = fields.goal ?? '';
      // Unpinning and un-ordering take the key out again rather than leaving an empty one behind.
      if (fields.pinned !== undefined) updates['pinned'] = fields.pinned ? 'true' : undefined;
      if (fields.order !== undefined) updates['order'] = fields.order === null ? undefined : String(fields.order);
      return setFrontmatter(lines, updates);
    });
  }

  /** Pin a project to the top of the list, or let it settle back into place. */
  async setProjectPinned(id: string, pinned: boolean): Promise<void> {
    await this.setProjectFields(id, { pinned: pinned ? true : null });
  }

  /**
   * Put a project where you dragged it: everything in `orderedIds` is numbered from 1, so the list
   * keeps that order until you move something again.
   */
  async setProjectOrder(orderedIds: string[]): Promise<void> {
    let n = 0;
    for (const id of orderedIds) {
      n += 1;
      const p = this.index.project(id);
      if (!p) continue;
      if (p.order === n) continue;
      await this.setProjectFields(id, { order: n });
    }
  }

  /** Move one project up or down among the ones it is listed with. */
  async moveProjectBy(id: string, delta: number, siblingIds: string[]): Promise<void> {
    const at = siblingIds.indexOf(id);
    if (at === -1) return;
    const to = Math.min(siblingIds.length - 1, Math.max(0, at + delta));
    if (to === at) return;
    const next = [...siblingIds];
    next.splice(to, 0, ...next.splice(at, 1));
    await this.setProjectOrder(next);
  }

  /**
   * Add one item of a profiled project — a song, a chapter, a topic — into its group, with a subtask for
   * each person-and-way it is being worked on. Everything it writes is an ordinary task line: the profile
   * is a way of reading them, so a song added here is still a task Obsidian Tasks understands.
   */
  async addProfileItem(projectId: string, spec: { title: string; group: string; note?: string; assignments: (Assignment & { steps?: string[] })[]; due?: IsoDate; stepEffortMinutes?: number }): Promise<Task> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    const group = spec.group.trim();
    if (group !== '' && !p.phases.some((ph) => ph.title.trim().toLowerCase() === group.toLowerCase())) {
      await this.addPhase(projectId, group);
    }
    const fresh = this.index.project(projectId)!;
    const phase = group === '' ? undefined : fresh.phases.find((ph) => ph.title.trim().toLowerCase() === group.toLowerCase());
    // A linked note carries the title, so the line reads as the song and opens as the note.
    const title = spec.title.trim();
    const text = spec.note ? (spec.note === title ? `[[${spec.note}]]` : `[[${spec.note}|${title}]]`) : title;
    const item = await this.addTaskReturning({
      text, projectId,
      ...(phase ? { phaseId: phase.id } : {}),
      ...(spec.due ? { fields: { due: spec.due } } : {}),
    });
    // Writing a child rewrites the parent's line, and a derived key does not survive that. An id is
    // stamped on the item first so every assignment after the first can still find the task it belongs to.
    const id = await this.ensureId(item.key);
    // Three ways to find the line again, because a project's files can be moving under us — its id, the
    // key it had, or the line in the file that still says what it says.
    const relocate = (): Task | undefined =>
      this.index.taskById(id) ?? this.index.task(item.key) ?? this.index.tasksInFile(item.path).find((t) => t.id === id || t.text === item.text);
    for (const a of spec.assignments) {
      const parent = relocate();
      if (!parent) throw new Error(`The ${spec.title} line went missing while its steps were written`);
      const made = await this.addTaskReturning({ text: assignmentLine(a), parentKey: parent.key });
      // The practice steps for this way of working, under the assignment — each an ordinary task line.
      for (const step of a.steps ?? []) {
        const text = step.trim();
        if (text === '') continue;
        const holder = this.index.taskById(made.id!) ?? this.index.task(made.key);
        if (!holder) throw new Error(`The ${assignmentLine(a)} line went missing while its steps were written`);
        await this.addTaskReturning({ text, parentKey: holder.key, ...(spec.stepEffortMinutes ? { fields: { effortMinutes: spec.stepEffortMinutes, effortRaw: `${spec.stepEffortMinutes}m` } } : {}) });
      }
    }
    return relocate() ?? item;
  }

  /**
   * A song as a project of its own under the board: the month as its `period`, one phase per
   * assignment (`Iwan · Piano solo`), the practice steps as that phase's tasks, and the song note
   * linked under `## Notes`. The board reads it back as an item like any other.
   */
  async addProfileSubproject(projectId: string, spec: { title: string; group: string; note?: string; assignments: (Assignment & { steps?: string[] })[]; stepEffortMinutes?: number; area?: string }): Promise<Project> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    const period = parsePeriod(spec.group);
    const people = [...new Set(spec.assignments.map((a) => a.person).filter((x): x is string => !!x))];
    const modes = [...new Set(spec.assignments.map((a) => a.mode))];
    const eff = spec.stepEffortMinutes ? ` ⏱️ ${spec.stepEffortMinutes}m` : '';
    const made = await this.createProject({
      title: spec.title, status: 'active', priority: 'normal', parentId: p.id,
      ...(period ? { period: period.key } : {}),
      ...(spec.area ?? p.area ? { area: (spec.area ?? p.area)! } : {}),
      ...(people.length ? { people } : {}), ...(modes.length ? { modes } : {}),
      phases: spec.assignments.map((a) => ({ title: assignmentLine(a), tasks: (a.steps ?? []).map((s) => s.trim()).filter(Boolean).map((s) => `${s}${eff}`) })),
      ...(spec.note ? { notes: [spec.note] } : {}),
    });
    // The steps need ids from the start: they are planned, ticked and addressed by id right away.
    // One line at a time, re-reading the file between writes: a key computed before a write can
    // point at a line that write has since moved.
    for (let i = 0; i < 200; i++) {
      const next = this.index.tasksInFile(made.path).find((t) => !t.id);
      if (!next) break;
      await this.ensureId(next.key);
    }
    return this.index.project(made.id) ?? made;
  }

  /** A phase with its tasks in one go (an assignment with its steps on a song project). */
  async addPhaseWithTasks(projectId: string, title: string, tasks: string[], effortMinutes?: number): Promise<{ phaseId: string; tasks: Task[] }> {
    await this.addPhase(projectId, title);
    const p = this.index.project(projectId);
    const phase = p?.phases.find((ph) => ph.title.trim().toLowerCase() === title.trim().toLowerCase());
    if (!p || !phase) throw new Error('The phase was written but could not be found again');
    const out: Task[] = [];
    for (const text of tasks.map((t) => t.trim()).filter(Boolean)) {
      out.push(await this.addTaskReturning({ text, projectId: p.id, phaseId: phase.id, ...(effortMinutes ? { fields: { effortMinutes, effortRaw: `${effortMinutes}m` } } : {}) }));
    }
    return { phaseId: phase.id, tasks: out };
  }

  /** Steps under an existing assignment (or any task): the same lines the board and the day show. */
  async addSteps(parentKey: string, steps: string[], effortMinutes?: number): Promise<Task[]> {
    const out: Task[] = [];
    let holderKey = await this.ensureId(parentKey);
    for (const step of steps) {
      const text = step.trim();
      if (text === '') continue;
      const holder = this.index.taskById(holderKey) ?? this.index.task(holderKey);
      if (!holder) throw new Error('The line went missing while its steps were written');
      out.push(await this.addTaskReturning({ text, parentKey: holder.key, ...(effortMinutes ? { fields: { effortMinutes, effortRaw: `${effortMinutes}m` } } : {}) }));
      holderKey = holder.id ?? holder.key;
    }
    return out;
  }

  async addPhase(projectId: string, title: string, due?: IsoDate): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    const heading = `## Phase: ${title.trim()}${due ? ` 📅 ${due}` : ''}`;
    await this.editFile(p.path, (lines, doc) => {
      // After the last phase, else before `## Tasks`, else at end.
      const phases = this.phasesNow(p, lines);
      const last = phases[phases.length - 1];
      let at: number;
      if (last) at = last.endLine;
      else {
        const th = doc.headings.find((h) => /^tasks$/i.test(h.text.trim()));
        at = th ? th.line : lines.length;
      }
      while (at > 0 && at <= lines.length && lines[at - 1]!.trim() === '') at--;
      const after = at < lines.length && lines[at]!.trim() !== '' ? [''] : [];
      lines.splice(at, 0, '', heading, ...after);
      return true;
    });
  }

  async renamePhase(projectId: string, phaseId: string, title: string, due?: IsoDate | null): Promise<void> {
    const p = this.index.project(projectId);
    const ph = p?.phases.find((x) => x.id === phaseId);
    if (!p || !ph) throw new Error('Phase not found');
    await this.editFile(p.path, (lines) => {
      const now = this.phasesNow(p, lines).find((x) => x.id === phaseId);
      if (!now) throw new Error('Phase not found');
      const m = /^(#+)\s+(phase|fase|stage|milestone)\s*[:\-–—]\s*/i.exec(lines[now.headingLine] ?? '');
      const hashes = m ? m[1] : '##';
      const word = m ? m[2] : 'Phase';
      const d = due === null ? undefined : due ?? ph.due;
      lines[now.headingLine] = `${hashes} ${word}: ${title.trim()}${d ? ` 📅 ${d}` : ''}`;
      return true;
    });
  }

/**
   * Drop a phase without losing what was under it: the heading goes, and everything it held moves to
   * the project's own task list. Returns how many lines were carried over.
   */
  async deletePhase(projectId: string, phaseId: string): Promise<number> {
    const p = this.index.project(projectId);
    const ph = p?.phases.find((x) => x.id === phaseId);
    if (!p || !ph) throw new Error('Phase not found');
    let carried = 0;
    await this.editFile(p.path, (lines, doc) => {
      const now = this.phasesNow(p, lines).find((x) => x.id === phaseId);
      if (!now) throw new Error('Phase not found');
      const body = lines.slice(now.startLine, now.endLine);
      const keep = body.filter((l) => l.trim() !== '');
      carried = keep.length;
      lines.splice(now.headingLine, now.endLine - now.headingLine);
      if (keep.length === 0) return true;
      // Put what it held under `## Tasks`, making that heading if the project has none.
      const doc2 = parseDocument(lines.join(doc.eol));
      const th = doc2.headings.find((h) => /^tasks$/i.test(h.text.trim()));
      if (th) lines.splice(sectionInsertPoint(doc2, th), 0, ...keep);
      else {
        let e = lines.length;
        while (e > 0 && lines[e - 1]!.trim() === '') e--;
        lines.splice(e, lines.length - e, '', '## Tasks', '', ...keep, '');
      }
      return true;
    });
    return carried;
  }

  async appendLog(projectId: string, text: string): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    const entry = `- ${this.today} — ${text.trim()}`;
    await this.editFile(p.path, (lines, doc) => {
      const h = doc.headings.find((x) => /^(log|journal|notes)$/i.test(x.text.trim()));
      if (h) { lines.splice(sectionInsertPoint(doc, h), 0, entry); return true; }
      let e = lines.length;
      while (e > 0 && lines[e - 1]!.trim() === '') e--;
      lines.splice(e, lines.length - e, '', '## Log', '', entry, '');
      return true;
    });
  }

  async createHabit(spec: { title: string; schedule: string; targetPerWeek?: number; graceDays?: number; icon?: string; iconImage?: string; parts?: HabitPart[]; color?: HabitColor; items?: string[]; itemsPerDay?: number; start?: IsoDate }): Promise<string> {
    const folder = this.settings.habitsFolder.replace(/\/+$/, '');
    const title = spec.title.trim().replace(/[\\/:*?"<>|]/g, '-');
    const path = `${folder ? folder + '/' : ''}${title}.md`;
    if (await this.d.vault.exists(path)) throw new Error(`A note already exists at ${path}`);
    const id = uniqueId('hab', (x) => this.index.snapshot.habits.has(x), this.d.rng);
    await this.createFile(path, renderHabitNote({ id, title: spec.title.trim(), schedule: spec.schedule, today: spec.start ?? this.today, ...(spec.targetPerWeek ? { targetPerWeek: spec.targetPerWeek } : {}), ...(spec.graceDays !== undefined ? { graceDays: spec.graceDays } : {}), ...(spec.icon ? { icon: spec.icon } : {}), ...(spec.iconImage ? { iconImage: spec.iconImage } : {}) , ...(spec.parts && spec.parts.length ? { parts: spec.parts } : {}), ...(spec.color ? { color: spec.color } : {}), ...(spec.items && spec.items.length ? { items: this.newItems(spec.items, []) } : {}), ...(spec.itemsPerDay !== undefined ? { itemsPerDay: spec.itemsPerDay } : {}) }));
    return id;
  }

  /** Store an uploaded icon next to the habit notes: `<habitsFolder>/icons/<name>.png`. Returns the vault path. */
  async saveHabitIcon(name: string, data: ArrayBuffer, ext = 'png'): Promise<string> {
    if (!this.d.vault.writeBinary) throw new Error('This vault cannot store images');
    const folder = `${this.settings.habitsFolder.replace(/\/+$/, '')}/icons`;
    const base = name.trim().replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ') || 'habit';
    let path = `${folder}/${base}.${ext}`;
    for (let i = 2; await this.d.vault.exists(path); i++) path = `${folder}/${base} ${i}.${ext}`;
    await this.d.vault.writeBinary(path, data);
    return path;
  }

  async setHabitFields(id: string, fields: { active?: boolean; schedule?: string; title?: string; targetPerWeek?: number | null; graceDays?: number; icon?: string; iconImage?: string | null; parts?: HabitPart[]; color?: HabitColor | null; itemsPerDay?: number }): Promise<void> {
    const h = this.index.snapshot.habits.get(id);
    if (!h) throw new Error('Habit not found');
    const u: Record<string, string | null> = {};
    if (fields.active !== undefined) u['active'] = String(fields.active);
    if (fields.schedule) u['schedule'] = fields.schedule;
    if (fields.title) u['title'] = fields.title;
    if (fields.targetPerWeek !== undefined) u['target_per_week'] = fields.targetPerWeek === null ? '' : String(fields.targetPerWeek);
    if (fields.graceDays !== undefined) u['grace_days'] = String(fields.graceDays);
    if (fields.icon !== undefined) u['icon'] = fields.icon;
    if (fields.iconImage !== undefined) u['icon_image'] = fields.iconImage ?? '';
    if (fields.parts !== undefined) (u as Record<string, string | string[] | null | undefined>)['parts'] = fields.parts.length ? fields.parts : undefined;
    // A changed schedule or parts closes the old definition at yesterday, so history is judged by the rules of its day.
    const newSchedule = fields.schedule !== undefined ? fields.schedule : formatRecurrence(h.schedule);
    const newParts = fields.parts !== undefined ? fields.parts : h.parts ?? [];
    const sameParts = newParts.length === (h.parts ?? []).length && newParts.every((x) => (h.parts ?? []).includes(x));
    if ((newSchedule !== formatRecurrence(h.schedule) || !sameParts) && (h.created === undefined || h.created < this.today)) {
      (u as Record<string, string | string[] | null | undefined>)['history'] = [...(h.history ?? []), { until: addDays(this.today, -1), schedule: h.schedule, ...(h.parts && h.parts.length ? { parts: h.parts } : {}) }].map(formatHistoryEntry);
    }
    // Pausing opens a span at today; resuming closes it at yesterday (a same-day flip leaves no span).
    if (fields.active !== undefined && fields.active !== h.active) {
      const spans = [...(h.pauses ?? [])];
      if (!fields.active) spans.push({ from: this.today });
      else { const open = spans.findIndex((s) => s.to === undefined); if (open !== -1) { if (spans[open]!.from >= this.today) spans.splice(open, 1); else spans[open] = { from: spans[open]!.from, to: addDays(this.today, -1) }; } }
      (u as Record<string, string | string[] | null | undefined>)['paused'] = spans.length ? spans.map(formatPauseEntry) : undefined;
    }
    if (fields.color !== undefined) (u as Record<string, string | string[] | null | undefined>)['color'] = fields.color ?? undefined;
    if (fields.itemsPerDay !== undefined) u['items_per_day'] = String(fields.itemsPerDay);
    await this.editFile(h.path, (lines) => setFrontmatter(lines, u));
  }

  /* ── Sub-habits ─────────────────────────────────────────────────────── */

  /** Fresh sub-habits for these titles, with ids no habit already uses. */
  private newItems(titles: string[], existing: HabitItem[]): HabitItem[] {
    const taken = new Set([...existing.map((i) => i.id), ...[...this.index.snapshot.habits.values()].flatMap((h) => (h.items ?? []).map((i) => i.id))]);
    const out: HabitItem[] = [];
    for (const raw of titles) {
      const title = raw.replace(/[🆔📂🔗]/gu, '').trim();
      if (!title) continue;
      const id = uniqueId('hsi', (x) => taken.has(x), this.d.rng);
      taken.add(id);
      out.push({ id, title });
    }
    return out;
  }

  private habitOrThrow(id: string): Habit {
    const h = this.index.snapshot.habits.get(id);
    if (!h) throw new Error('Habit not found');
    return h;
  }

  private async writeItems(h: Habit, items: HabitItem[]): Promise<void> {
    await this.editFile(h.path, (lines) => setFrontmatter(lines, itemsFrontmatter(items)));
  }

  /**
   * A once-a-day habit's line in one part of the day, beside any it already has: a second session.
   * The day still counts once; the note shows when each session was.
   */
  private async addHabitSession(h: Habit, date: IsoDate, part: HabitPart): Promise<void> {
    const label = `${h.icon ? h.icon + ' ' : ''}${h.title}`;
    await this.editRegion(date, (rc) => {
      if (rc[part].some((l) => l.id === h.id)) return undefined;
      const list = [...rc[part]];
      const at = list.findIndex((l) => !(l.id ?? '').startsWith('hab-'));
      list.splice(at === -1 ? list.length : at, 0, newTaskLine(label, { id: h.id }));
      return { ...rc, [part]: list };
    });
  }

  /** Add a sub-habit (a song to Guitar). Returns it. */
  async addHabitItem(habitId: string, title: string): Promise<HabitItem> {
    const h = this.habitOrThrow(habitId);
    const t = title.trim();
    if (!t) throw new Error('A sub-habit needs a title');
    const items = h.items ?? [];
    if (items.some((i) => !i.retired && i.title.toLowerCase() === t.toLowerCase())) throw new Error(`${h.title} already has “${t}”`);
    const [item] = this.newItems([t], items);
    // A new one goes after the active ones, before the retired.
    const active = items.filter((i) => !i.retired);
    await this.writeItems(h, [...active, item!, ...items.filter((i) => i.retired)]);
    return item!;
  }

  /** Rename, retire or bring back a sub-habit. Its lines in past notes keep their id, so history follows it. */
  async setHabitItem(habitId: string, itemId: string, fields: { title?: string; retired?: boolean; group?: string | null; links?: string[]; addLink?: string; removeLink?: string }): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const items = [...(h.items ?? [])];
    const i = items.findIndex((x) => x.id === itemId);
    if (i === -1) throw new Error('Sub-habit not found');
    const cur = items[i]!;
    const title = fields.title?.replace(/[🆔📂🔗]/gu, '').trim();
    const group = fields.group === undefined ? cur.group : fields.group === null ? undefined : cleanGroup(fields.group) || undefined;
    // Links: `links` replaces the list, `addLink` appends one (once), `removeLink` takes one off.
    let links = (fields.links ?? cur.links ?? []).map(cleanItemLink).filter(Boolean);
    if (fields.addLink !== undefined) { const a = cleanItemLink(fields.addLink); if (!a) throw new Error('Nothing to link'); links.push(a); }
    if (fields.removeLink !== undefined) { const r = cleanItemLink(fields.removeLink); links = links.filter((x) => x !== r); }
    links = [...new Set(links)];
    const next: HabitItem = { id: cur.id, title: title || cur.title, ...((fields.retired ?? cur.retired) ? { retired: true } : {}), ...(group ? { group } : {}), ...(links.length ? { links } : {}) };
    items.splice(i, 1);
    if (!!next.retired === !!cur.retired) items.splice(i, 0, next);
    else if (next.retired) items.push(next);
    else items.splice(items.filter((x) => !x.retired).length, 0, next);
    // A group named here for the first time joins the list.
    if (group && !(h.itemGroups ?? []).includes(group)) await this.editFile(h.path, (lines) => setFrontmatter(lines, { ...itemsFrontmatter(items), item_groups: [...(h.itemGroups ?? []), group] }));
    else await this.writeItems(h, items);
  }

  /** Where a sub-habit's new note goes by default: a folder named after its habit in the notes folder. */
  itemNoteFolder(habitId: string): string {
    const h = this.habitOrThrow(habitId);
    const base = (this.settings.notesFolder.trim() || 'Notes').replace(/\/+$/, '');
    return `${base}/${this.safeName(h.title) || 'Habit'}`;
  }

  /** The path a sub-habit's new note (or drawing) would get, before it is made unique. */
  itemNotePathFor(habitId: string, title: string, name?: string, folder?: string, kind: 'note' | 'drawing' = 'note'): string {
    const dir = (folder ?? this.itemNoteFolder(habitId)).trim().replace(/\/+$/, '');
    const stem = this.safeName(name?.trim() || title).slice(0, 120) || 'Untitled';
    return `${dir ? dir + '/' : ''}${stem}${kind === 'drawing' ? '.excalidraw.md' : '.md'}`;
  }

  /**
   * Make a note or an Excalidraw drawing for a sub-habit (the song's chords and tabs, a fretboard
   * sketch) and link the sub-habit to it. It names the habit it belongs to. Returns its path.
   */
  async createItemNote(habitId: string, itemId: string, opts: { name?: string; folder?: string; kind?: 'note' | 'drawing' } = {}): Promise<string> {
    const h = this.habitOrThrow(habitId);
    const item = (h.items ?? []).find((x) => x.id === itemId);
    if (!item) throw new Error('Sub-habit not found');
    const kind = opts.kind ?? 'note';
    const want = this.itemNotePathFor(habitId, item.title, opts.name, opts.folder, kind);
    const habitLink = `[[${noteTitle(h.path)}]]`;
    let path: string;
    if (kind === 'drawing') {
      path = await this.uniquePath(want);
      const fm = { habit: yamlScalar(habitLink), sub_habit: item.id };
      const tplPath = this.settings.drawingTemplate.trim();
      const tpl = tplPath ? await this.d.vault.read(tplPath.endsWith('.md') ? tplPath : `${tplPath}.md`).catch(() => undefined) : undefined;
      await this.put(path, tpl !== undefined ? setFrontmatter(tpl.split('\n'), { habit: habitLink, sub_habit: item.id }).join('\n') : renderExcalidrawDocument({ frontmatter: fm }));
    } else {
      path = await this.uniqueNotePath(want);
      await this.put(path, ['---', `habit: ${yamlScalar(habitLink)}`, `sub_habit: ${item.id}`, `created: ${this.today}`, '---', '', `# ${noteTitle(path)}`, '', `Part of ${habitLink}.`, '', ''].join('\n'));
    }
    await this.setHabitItem(habitId, itemId, { addLink: `[[${path.replace(/\.md$/, '')}]]` });
    return path;
  }

  /** Put the sub-habits in this order (ids; any left out keep their place after the named ones). */
  async orderHabitItems(habitId: string, order: string[]): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const items = h.items ?? [];
    const rank = new Map(order.map((id, i) => [id, i]));
    const bad = order.find((id) => !items.some((x) => x.id === id));
    if (bad) throw new Error(`${h.title} has no sub-habit ${bad}`);
    const sorted = [...items].sort((a, b) => (rank.get(a.id) ?? order.length + items.indexOf(a)) - (rank.get(b.id) ?? order.length + items.indexOf(b)));
    if (sorted.every((x, i) => x.id === items[i]!.id)) return;
    await this.writeItems(h, sorted);
  }

  /** Add a group to sort sub-habits into (a key, a scale). Returns its name as stored. */
  async addItemGroup(habitId: string, name: string): Promise<string> {
    const h = this.habitOrThrow(habitId);
    const g = cleanGroup(name);
    if (!g) throw new Error('A group needs a name');
    const groups = h.itemGroups ?? [];
    if (groups.some((x) => x.toLowerCase() === g.toLowerCase())) throw new Error(`${h.title} already has a group “${g}”`);
    await this.editFile(h.path, (lines) => setFrontmatter(lines, { item_groups: [...groups, g] }));
    return g;
  }

  /** Rename a group; its sub-habits go along. */
  async renameItemGroup(habitId: string, from: string, to: string): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const groups = h.itemGroups ?? [];
    if (!groups.includes(from)) throw new Error(`${h.title} has no group “${from}”`);
    const g = cleanGroup(to);
    if (!g) throw new Error('A group needs a name');
    if (g !== from && groups.some((x) => x !== from && x.toLowerCase() === g.toLowerCase())) throw new Error(`${h.title} already has a group “${g}”`);
    const items = (h.items ?? []).map((i) => (i.group === from ? { ...i, group: g } : i));
    await this.editFile(h.path, (lines) => setFrontmatter(lines, { ...itemsFrontmatter(items), item_groups: groups.map((x) => (x === from ? g : x)) }));
  }

  /** Take a group away; its sub-habits stay, without a group. */
  async removeItemGroup(habitId: string, name: string): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const groups = h.itemGroups ?? [];
    if (!groups.includes(name)) throw new Error(`${h.title} has no group “${name}”`);
    const items = (h.items ?? []).map((i) => { if (i.group !== name) return i; const { group: _g, ...rest } = i; return rest; });
    const left = groups.filter((x) => x !== name);
    await this.editFile(h.path, (lines) => setFrontmatter(lines, { ...itemsFrontmatter(items), item_groups: left.length ? left : undefined }));
  }

  /** Put the groups in this order (every one, once). */
  async orderItemGroups(habitId: string, order: string[]): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const groups = h.itemGroups ?? [];
    if (order.length !== groups.length || !groups.every((g) => order.includes(g))) throw new Error('Name every group once');
    await this.editFile(h.path, (lines) => setFrontmatter(lines, { item_groups: order.length ? order : undefined }));
  }

  /**
   * What you mean to practise on a day: these sub-habits, in place of any earlier plan. It lives on the
   * habit note, apart from the log, so taking a log off leaves it planned. An empty list clears it.
   */
  async setItemPlan(habitId: string, date: IsoDate, itemIds: string[]): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const known = new Set((h.items ?? []).filter((i) => !i.retired).map((i) => i.id));
    const bad = itemIds.find((x) => !known.has(x));
    if (bad) throw new Error(`${h.title} has no active sub-habit ${bad}`);
    const ids = [...new Set(itemIds)];
    await this.editFile(h.path, (lines) => setFrontmatter(lines, ids.length ? { items_plan_date: date, items_plan: ids } : { items_plan_date: undefined, items_plan: undefined }));
  }

  /** Take a sub-habit off the habit. The lines already in daily notes stay as they are. */
  async removeHabitItem(habitId: string, itemId: string): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const items = h.items ?? [];
    if (!items.some((x) => x.id === itemId)) throw new Error('Sub-habit not found');
    await this.writeItems(h, items.filter((x) => x.id !== itemId));
  }

  /**
   * Tick, skip or clear one sub-habit for a day: a line indented under the habit's line (the
   * occurrence `part` names, for a habit with parts). `done` writes `×count` when practised more
   * than once; `missed` takes the line out. The habit's own line follows the items-per-day rule: it
   * is ticked when enough sub-habits are done, and unticked again when that rule stops holding.
   */
  async setHabitItemState(habitId: string, itemId: string, date: IsoDate, state: 'done' | 'skipped' | 'missed', opts: { part?: HabitPart | null; count?: number } = {}): Promise<void> {
    const h = this.habitOrThrow(habitId);
    const item = (h.items ?? []).find((x) => x.id === itemId);
    if (!item) throw new Error('Sub-habit not found');
    if (item.retired && state !== 'missed') throw new Error(`“${item.title}” is retired; bring it back first`);
    if (opts.count !== undefined && (!Number.isInteger(opts.count) || opts.count < 1)) throw new Error('count must be a whole number, 1 or more');
    const parted = !!h.parts?.length;
    if (parted && !opts.part) throw new Error(`This habit is done per part of the day; name the part: ${h.parts!.join(' | ')}`);
    if (parted && opts.part && !h.parts!.includes(opts.part)) throw new Error(`${h.title} is done in the ${h.parts!.join(', ')}, not the ${opts.part}`);
    // A once-a-day habit is logged by session: the part of the day it is practised in. Today that is the
    // part named, else the part of the day it is now; another day, the part named, else where its line sits.
    // `part: null` names the line in the Habits list; taking a log off without a part takes it from wherever it is.
    const now = this.d.now?.();
    const logged = this.index.snapshot.itemCompletions.filter((c) => c.habitId === h.id && c.date === date && (c.itemId === item.id || (!c.itemId && c.text.toLowerCase() === item.title.toLowerCase())));
    const part: HabitPart | undefined = parted ? opts.part ?? undefined
      : opts.part === null ? undefined
      : opts.part ?? (state === 'missed' && logged.length ? logged[logged.length - 1]!.part
        : date === this.today && now ? partOfTime(now, this.settings) as HabitPart : dayPartOf(h, this.index.snapshot.completions, date));
    const findParent = () => this.index.snapshot.completions.find((c) => c.habitId === h.id && c.date === date && c.part === part);
    let parent = findParent();
    if (!parent) {
      if (state === 'missed') return;
      if (parted || part === undefined) await this.syncHabitsForDay(date, [h.id]);
      else {
        // The first session takes the day's open line along from the Habits list (as ticking it does);
        // a later one gets a line of its own.
        const lines = this.index.snapshot.completions.filter((c) => c.habitId === h.id && c.date === date);
        const only = lines.length === 1 ? lines[0]! : undefined;
        const bare = only && only.part === undefined && only.state !== 'done' && !this.index.snapshot.itemCompletions.some((x) => x.path === only.path && x.parentLine === only.line);
        if (bare) await this.moveHabitForDay(h.id, date, part);
        else await this.addHabitSession(h, date, part);
      }
      parent = findParent();
      if (!parent) throw new Error(`Could not put ${h.title} into the note for ${date}`);
    }
    const need = itemsNeeded(h);
    const unit = this.settings.indentUnit || '\t';
    const titleKey = item.title.toLowerCase();
    const p = parent;
    await this.editFile(p.path, (lines) => {
      let at = p.line;
      if (parseTaskLine(lines[at] ?? '')?.id !== h.id) {
        // The note moved on since it was read: the habit's line is wherever its id is now.
        const found = lines.findIndex((l) => parseTaskLine(l)?.id === h.id);
        if (found === -1) throw new Error(`${h.title} is no longer in the note for ${date}`);
        at = found;
      }
      const parentTl = parseTaskLine(lines[at]!)!;
      const pw = columnWidth(parentTl.raw.indent);
      // The parent's subtree: the list lines indented deeper than it.
      let end = at + 1;
      while (end < lines.length) {
        const l = lines[end]!;
        if (l.trim() === '') break;
        const m = /^([ \t]*)/.exec(l)!;
        if (columnWidth(m[1]!) <= pw) break;
        end++;
      }
      const kids: { i: number; tl: TaskLine }[] = [];
      let childWidth: number | undefined;
      for (let i = at + 1; i < end; i++) {
        const tl = parseTaskLine(lines[i]!);
        if (!tl) continue;
        const w = columnWidth(tl.raw.indent);
        if (childWidth === undefined) childWidth = w;
        if (w === childWidth) kids.push({ i, tl });
      }
      const doneSet = (ks: { tl: TaskLine }[]): number => new Set(ks.filter((k) => k.tl.status === 'done').map((k) => k.tl.id ?? `t:${splitItemCount(k.tl.text).text.toLowerCase()}`)).size;
      const wasMet = doneSet(kids) >= need;
      const mine = kids.find((k) => k.tl.id === item.id || (!k.tl.id && splitItemCount(k.tl.text).text.toLowerCase() === titleKey));
      const indent = kids[0]?.tl.raw.indent ?? parentTl.raw.indent + unit;
      let after = kids;
      if (state === 'missed') {
        if (!mine) return false;
        lines.splice(mine.i, 1);
        after = kids.filter((k) => k !== mine);
      } else {
        const curCount = mine && mine.tl.status === 'done' ? splitItemCount(mine.tl.text).count : 0;
        const count = state === 'done' ? opts.count ?? (curCount || 1) : 1;
        const base = mine ? { ...mine.tl, raw: { ...mine.tl.raw, eol: '' } } : newTaskLine(item.title, { id: item.id }, indent);
        const tl = withStatus({ ...base, text: itemLineText(item.title, count), id: item.id }, state === 'done' ? 'done' : 'cancelled', date);
        const text = serialiseTaskLine(tl, { force: true });
        if (mine) { lines[mine.i] = text; after = kids.map((k) => (k === mine ? { i: k.i, tl } : k)); }
        else { lines.splice(end, 0, text); after = [...kids, { i: end, tl }]; }
      }
      // An extra session emptied of its last song goes: the habit's other line that day still holds the day.
      if (state === 'missed' && after.length === 0 && !parted && lines.some((l, i) => i !== at && parseTaskLine(l)?.id === h.id && !/^[ \t]/.test(l))) {
        lines.splice(at, 1);
        return true;
      }
      const nowMet = doneSet(after) >= need;
      if (nowMet && parentTl.status !== 'done') lines[at] = serialiseTaskLine(withStatus(parentTl, 'done', date), { force: true });
      else if (!nowMet && wasMet && parentTl.status === 'done') lines[at] = serialiseTaskLine(withStatus(parentTl, 'todo', date), { force: true });
      return true;
    });
  }

  /* ── Follow-ups ────────────────────────────────────────────────────── */

  /**
   * Continue a task another day: a new task on `date` carrying the follow-up tag and
   * `⛔ <original id>` (blocked until the original is done), in the original's project and
   * phase when it has one, else in the day's note. Optionally ticks the original now.
   */
  async followUp(key: string, opts: { text?: string; date: IsoDate; part?: DayPart; markOriginalDone?: boolean; addTag?: boolean; fields?: Partial<TaskLine> }): Promise<{ id: string; date: IsoDate; followUpId: string }> {
    const id = await this.ensureId(key);
    const orig = this.fresh(this.index.task(id)?.key ?? key);
    const src = orig.mirrorOf ? this.fresh(orig.mirrorOf) : orig;
    // A task with subtasks is moved, never followed up: two copies of the same subtree is a mess nobody can reconcile.
    if (src.childKeys.length > 0) throw new Error('This task has subtasks — move it to another day instead of following it up.');
    const tag = (this.settings.followupTag.trim() || 'followup').replace(/^#/, '');
    let text = (opts.text?.trim() || src.text).trim();
    // The tag is only ever added when asked for; the ⛔ link is what makes it a follow-up.
    if (opts.addTag && !new RegExp(`(^|\\s)#${tag}(\\s|$)`).test(text)) text = `${text} #${tag}`;
    const followUpId = this.newTaskId();
    const fields: Partial<TaskLine> = { ...(opts.fields ?? {}), id: followUpId, blockedBy: [...new Set([...(opts.fields?.blockedBy ?? []), id])], priority: opts.fields?.priority ?? src.priority };
    if (src.projectId && src.origin === 'project') await this.addTask({ text, projectId: src.projectId, ...(src.phaseId ? { phaseId: src.phaseId } : {}), date: opts.date, ...(opts.part ? { part: opts.part } : {}), fields });
    else {
      const part = opts.part ?? (fields.time ? undefined : src.part && src.part !== 'anytime' ? src.part : undefined);
      await this.addTask({ text, date: opts.date, ...(part ? { part } : {}), fields });
    }
    // Whatever was attached to the original travels along: the same notes and drawings, now tied to both tasks.
    const from: DrawingTarget = { kind: 'task', key: src.key, id, title: src.text };
    const created = [...this.index.snapshot.tasks.values()].find((t) => t.id === followUpId && t.origin !== 'daily-mirror');
    if (created) {
      const to: DrawingTarget = { kind: 'task', key: created.key, id: followUpId, title: created.text };
      for (const d of this.index.drawingsFor(from)) if (d.kind === 'excalidraw') await this.linkDrawing(to, d.path);
      for (const n of this.index.notesFor(from)) await this.linkNote(to, n.path);
    }
    if (opts.markOriginalDone) await this.setStatus(src.key, 'done');
    return { id, date: opts.date, followUpId };
  }

  /* ── Links ─────────────────────────────────────────────────────────── */

  /** Add a `[label](url)` to the task text (a bare copy of the URL is upgraded in place). */
  async addLink(key: string, url: string, label?: string): Promise<void> {
    const r = normaliseLink(url, label ?? '');
    if (!r) throw new Error(`Not a web address: ${url}`);
    url = r.url; label = r.label;
    const t = this.fresh(key);
    const src = t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf) ? this.fresh(t.mirrorOf) : t;
    await this.updateTask(src.key, { text: addLinkToText(src.text, url, label) });
  }

  /**
   * Rename a link on a task, or point it at another address, where it stands in the text. `label`
   * undefined keeps the title it has; empty gives it the address's own short name.
   */
  async editLink(key: string, oldUrl: string, url: string, label?: string): Promise<void> {
    const r = normaliseLink(url, '');
    if (!r) throw new Error(`Not a web address: ${url}`);
    const t = this.fresh(key);
    const src = t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf) ? this.fresh(t.mirrorOf) : t;
    const cur = linksIn(src.text).find((l) => l.url === oldUrl);
    if (!cur) throw new Error(`The task has no link to ${oldUrl}`);
    const keep = cur.raw !== cur.url ? cur.label : undefined;                // a bare address has no title of its own
    const next = replaceLinkInText(src.text, oldUrl, r.url, label === undefined ? keep : label);
    if (next !== src.text) await this.updateTask(src.key, { text: next });
  }

  async removeLink(key: string, url: string): Promise<void> {
    const t = this.fresh(key);
    const src = t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf) ? this.fresh(t.mirrorOf) : t;
    await this.updateTask(src.key, { text: removeLinkFromText(src.text, url) });
  }

  /* ── Drawings ──────────────────────────────────────────────────────── */

  private safeName(s: string): string { return s.replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim(); }

  /** A caller's folder for a new file, checked to be inside the vault; empty means the default for the target. */
  private folderOrDefault(folder: string | undefined, target: DrawingTarget, kind: 'drawing' | 'note'): string {
    const r = safeFolder(folder);
    if (!r.ok) throw new Error(r.error);
    return (r.folder ?? this.defaultFolderFor(target, kind)).replace(/\/+$/, '');
  }

  /** Frontmatter that ties a drawing to its target. */
  private drawingFrontmatter(target: DrawingTarget, id?: string): Record<string, string | string[] | boolean> {
    switch (target.kind) {
      case 'task': return { 'helm-task': id ?? target.id ?? target.key };
      case 'project': return { 'helm-project': target.id };
      case 'date': return { 'helm-date': target.date };
      case 'period': return { 'helm-period': target.key };
      case 'habit': return { 'helm-habit': target.id };
      case 'phase': return { 'helm-phase': target.id };
    }
  }

  /**
   * The line to write a phase's own attachment on: the end of the phase's block, after its tasks and
   * whatever else it already holds, so an embed or a link sits with the phase and not with the project.
   */
  private phaseInsertPoint(lines: string[], phaseId: string): number | undefined {
    const projectId = phaseId.split('#')[0]!;
    const p = this.index.project(projectId);
    const ph = p ? this.phasesNow(p, lines).find((x) => x.id === phaseId) : undefined;
    if (!ph) return undefined;
    let at = Math.min(ph.endLine, lines.length);
    while (at > ph.startLine && lines[at - 1]!.trim() === '') at--;
    return at;
  }

  /** The note a target is, or lives in, as a wikilink for a `related` property: the daily note, the periodic note, the project note, or the note holding the task. */
  relatedLink(target: DrawingTarget): string | undefined {
    if (target.kind === 'date') return `[[${formatDate(target.date, this.templateConfig().dailyTitleFormat)}]]`;
    if (target.kind === 'period') { const p = parsePeriod(target.key); return p ? `[[${baseName(this.index.periodicPath(p))}]]` : undefined; }
    if (target.kind === 'project') { const p = this.index.project(target.id); return p ? `[[${baseName(p.path)}]]` : undefined; }
    if (target.kind === 'habit') { const hb = this.index.snapshot.habits.get(target.id); return hb ? `[[${baseName(hb.path)}]]` : undefined; }
    if (target.kind === 'phase') { const p = this.index.project(target.projectId); return p ? `[[${baseName(p.path)}]]` : undefined; }
    const t = this.index.task(target.key) ?? (target.id ? [...this.index.snapshot.tasks.values()].find((x) => x.id === target.id && x.origin !== 'daily-mirror') : undefined);
    return t ? `[[${baseName(t.path)}]]` : undefined;
  }

  /** Frontmatter for a new attachment: the helm-* key plus `related` pointing back at the target's note. */
  private attachmentFrontmatter(target: DrawingTarget, id?: string): Record<string, string> {
    const fm = Object.fromEntries(Object.entries(this.drawingFrontmatter(target, id)).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]));
    const rel = this.relatedLink(target);
    return rel ? { ...fm, related: `"${rel}"` } : fm;
  }

  /** Add or remove a `related` wikilink on a note's frontmatter (a quoted link, or a list of them, as Obsidian expects). */
  private relatedUpdate(lines: string[], doc: Document, link: string | undefined, add: boolean): boolean {
    if (!link) return false;
    // A wikilink starts with `[[`, which must not be read as an inline YAML list.
    const raw = doc.frontmatter.values['related'];
    const cur = (Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' && raw.trim() !== '' ? [raw] : []).map((x) => x.trim().replace(/^"|"$/g, ''));
    const next = add ? (cur.includes(link) ? cur : [...cur, link]) : cur.filter((x) => x !== link);
    if (next.length === cur.length) return false;
    lines.splice(0, lines.length, ...setFrontmatter(lines, { related: next.length === 0 ? undefined : next.length === 1 ? next[0]! : next }));
    return true;
  }

  /** Where an attachment of a target goes by default: the project's folder for a project or a task in one, else the general folder. */
  defaultFolderFor(target: DrawingTarget, kind: 'drawing' | 'note'): string {
    const s = this.settings;
    const general = kind === 'drawing' ? (s.drawingsFolder.trim() || this.d.excalidrawFolder?.() || 'Excalidraw') : (s.notesFolder.trim() || 'Notes');
    const inProject = kind === 'drawing' ? s.projectDrawingsInProjectFolder : s.projectNotesInProjectFolder;
    if (!inProject) return general.replace(/\/+$/, '');
    let project: Project | undefined;
    if (target.kind === 'project') project = this.index.project(target.id);
    if (target.kind === 'phase') project = this.index.project(target.projectId);   // a phase belongs to its project's folder
    if (target.kind === 'task') { const t = this.index.task(target.key) ?? (target.id ? [...this.index.snapshot.tasks.values()].find((x) => x.id === target.id && x.origin !== 'daily-mirror') : undefined); const src = t?.mirrorOf ? this.index.task(t.mirrorOf) : t; if (src?.projectId) project = this.index.project(src.projectId); }
    return (project ? this.index.projectFolderOf(project) || general : general).replace(/\/+$/, '');
  }

  /** The file stem: a name as given, else the target's own title (a task's text cut to 60 characters). */
  defaultStemFor(target: DrawingTarget, name?: string): string {
    if (name?.trim()) return this.safeName(name).slice(0, 120);
    const raw = target.kind === 'date' ? formatDate(target.date, this.templateConfig().dailyTitleFormat) : target.kind === 'period' ? target.key : target.title;
    // `[[Note|label]]` → label, `[[Note]]` → Note, `#tag` stays readable; then squash whitespace.
    const base = raw.replace(/!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_m, t: string, l?: string) => (l ?? t).trim()).replace(/\s+/g, ' ').trim();
    const cut = base.length > 60 ? base.slice(0, 57).replace(/\s+\S*$/, '').trim() + '…' : base;
    return this.safeName(cut);
  }

  /** Folder and file name for a new drawing attached to a target; `folder` overrides the default. */
  drawingPathFor(target: DrawingTarget, name?: string, folder?: string): string {
    const dir = this.folderOrDefault(folder, target, 'drawing');
    return `${dir ? dir + '/' : ''}${this.defaultStemFor(target, name)}.excalidraw.md`;
  }

  private async uniquePath(path: string): Promise<string> {
    if (!(await this.d.vault.exists(path))) return path;
    const stem = path.replace(/\.excalidraw\.md$/, '');
    for (let i = 2; ; i++) { const p = `${stem} ${i}.excalidraw.md`; if (!(await this.d.vault.exists(p))) return p; }
  }

  /** Create a blank drawing for a target (through Excalidraw when present, else a minimal file) and embed it in the target's note. */
  async createDrawing(target: DrawingTarget, opts: { name?: string; folder?: string } = {}): Promise<string> {
    let id: string | undefined;
    if (target.kind === 'task') id = await this.ensureId(target.key);
    const path = await this.uniquePath(this.drawingPathFor(target, opts.name, opts.folder));
    const frontmatter: Record<string, string> = this.attachmentFrontmatter(target, id);
    const tplPath = this.settings.drawingTemplate.trim();
    let content: string | undefined;
    if (tplPath) {
      const p = tplPath.endsWith('.md') ? tplPath : `${tplPath}.md`;
      const tpl = await this.d.vault.read(p).catch(() => undefined);
      if (tpl !== undefined) content = setFrontmatter(tpl.split('\n'), Object.fromEntries(Object.entries(frontmatter).map(([k, v]) => [k, v.replace(/^"|"$/g, '')]))).join('\n');
    }
    content ??= renderExcalidrawDocument({ frontmatter });
    await this.put(path, content);
    await this.embedDrawing(target, path);
    return path;
  }

  /** Put `![[X.excalidraw]]` under a Diagrams heading in the note the target lives in (project, daily or periodic note). */
  async embedDrawing(target: DrawingTarget, drawingPath: string): Promise<void> {
    if (!this.settings.embedDrawings || target.kind === 'task') return;
    let notePath: string | undefined;
    if (target.kind === 'project') notePath = this.index.project(target.id)?.path;
    else if (target.kind === 'phase') notePath = this.index.project(target.projectId)?.path;
    else if (target.kind === 'habit') notePath = this.index.snapshot.habits.get(target.id)?.path;
    else if (target.kind === 'date') notePath = await this.ensureDailyNote(target.date);
    else { const p = parsePeriod(target.key); if (p) notePath = await this.ensurePeriodicNote(p); }
    if (!notePath) return;
    const embed = `![[${drawingTitle(drawingPath)}.excalidraw]]`;
    await this.editFile(notePath, (lines, doc) => {
      if (lines.some((l) => l.includes(embed))) return false;
      if (target.kind === 'phase') { const at = this.phaseInsertPoint(lines, target.id); if (at === undefined) return false; lines.splice(at, 0, embed); return true; }
      const h = doc.headings.find((x) => /^(diagrams?|drawings?|visuals?)$/i.test(x.text.trim()));
      if (h) { lines.splice(sectionInsertPoint(doc, h), 0, embed); return true; }
      let e = lines.length;
      while (e > 0 && lines[e - 1]!.trim() === '') e--;
      lines.splice(e, lines.length - e, '', '## Diagrams', '', embed, '');
      return true;
    });
  }

  drawingsFor(target: DrawingTarget): Drawing[] { return this.index.drawingsFor(target); }

  /** Take a drawing's embed line (and a Diagrams heading left empty) out of a note. */
  private async removeEmbed(notePath: string, drawingPath: string): Promise<void> {
    const needle = `[[${drawingTitle(drawingPath)}.excalidraw`;
    await this.editFile(notePath, (lines) => {
      let changed = false;
      for (let i = lines.length - 1; i >= 0; i--) { if (lines[i]!.includes(needle)) { lines.splice(i, 1); changed = true; } }
      for (let i = lines.length - 1; i >= 0; i--) {
        if (/^#{1,6}\s+diagrams?\s*$/i.test(lines[i]!)) {
          let j = i + 1; while (j < lines.length && lines[j]!.trim() === '') j++;
          if (j >= lines.length || /^#{1,6}\s/.test(lines[j]!)) { lines.splice(i, j - i); changed = true; }
        }
      }
      return changed;
    });
  }

  /** Trash a drawing and take its embed lines out of the notes that carried them. */
  async deleteDrawing(path: string): Promise<void> {
    if (!this.d.vault.trash) throw new Error('This vault cannot trash files');
    for (const notePath of this.index.filesEmbedding(drawingTitle(path))) await this.removeEmbed(notePath, path);
    await this.d.vault.trash(path);
    this.index.update(path, undefined);
  }

  /** The note a target lives in (project note, daily note, periodic note); tasks have none of their own. */
  private async noteOf(target: DrawingTarget): Promise<string | undefined> {
    if (target.kind === 'project') return this.index.project(target.id)?.path;
    if (target.kind === 'habit') return this.index.snapshot.habits.get(target.id)?.path;
    if (target.kind === 'date') return this.index.dailyPath(target.date);
    if (target.kind === 'period') { const p = parsePeriod(target.key); return p ? this.index.periodicPath(p) : undefined; }
    return undefined;
  }

  /** Attach an existing drawing to a target: a helm-* frontmatter key on the drawing, plus the embed in the target's note. */
  async linkDrawing(target: DrawingTarget, drawingPath: string): Promise<void> {
    if (drawingPath.endsWith('.canvas')) throw new Error('A canvas is attached by its folder or its name, not linked');
    if (!drawingPath.endsWith('.md')) throw new Error(`“${drawingTitle(drawingPath)}” is a raw .excalidraw file. Helm attaches a drawing through its frontmatter, which only the Obsidian format has — run the command “Excalidraw: Convert *.excalidraw to *.md files”, then link it`);
    let id: string | undefined;
    if (target.kind === 'task') id = await this.ensureId(target.key);
    const [key, value] = Object.entries(this.drawingFrontmatter(target, id))[0]! as [string, string];
    await this.editFile(drawingPath, (lines, doc) => {
      const cur = doc.frontmatter.values[key];
      const have = Array.isArray(cur) ? cur.map(String) : typeof cur === 'string' && cur.trim() !== '' ? cur.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean) : [];
      if (have.includes(value)) return false;
      const next = [...have, value];
      lines.splice(0, lines.length, ...setFrontmatter(lines, { [key]: next.length === 1 ? next[0]! : next }));
      this.relatedUpdate(lines, parseDocument(lines.join('\n')), this.relatedLink(target), true);
      return true;
    });
    await this.embedDrawing(target, drawingPath);
  }

  /** Detach a drawing from a target: drop the helm-* key value and the embed line. Attachments by folder or name stay. */
  async unlinkDrawing(target: DrawingTarget, drawingPath: string): Promise<void> {
    const id = target.kind === 'task' ? (target.id ?? this.index.task(target.key)?.id) : undefined;
    const [key, value] = Object.entries(this.drawingFrontmatter(target, id))[0]! as [string, string];
    if (drawingPath.endsWith('.md')) {
      await this.editFile(drawingPath, (lines, doc) => {
        const cur = doc.frontmatter.values[key];
        const have = Array.isArray(cur) ? cur.map(String) : typeof cur === 'string' && cur.trim() !== '' ? cur.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean) : [];
        const own = 'key' in target ? target.key : '';
        const next = have.filter((x) => x !== value && x !== own);
        if (next.length === have.length) return false;
        lines.splice(0, lines.length, ...setFrontmatter(lines, { [key]: next.length === 0 ? undefined : next.length === 1 ? next[0]! : next }));
        this.relatedUpdate(lines, parseDocument(lines.join('\n')), this.relatedLink(target), false);
        return true;
      });
    }
    const note = await this.noteOf(target);
    if (note && (await this.d.vault.exists(note))) await this.removeEmbed(note, drawingPath);
  }

  /* ── Setup helpers ─────────────────────────────────────────────────── */

  /** Create a folder when it is missing. Returns true when something was created. */
  async ensureFolder(path: string): Promise<boolean> {
    const p = path.replace(/\/+$/, '');
    if (p === '' || (await this.d.vault.exists(p))) return false;
    if (this.d.vault.createFolder) await this.d.vault.createFolder(p);
    else await this.d.vault.write(`${p}/.keep.md`, '');
    return true;
  }

  /** Create the inbox note when it is missing. */
  async ensureInboxNote(): Promise<boolean> {
    const p = this.settings.inboxNote;
    if (await this.d.vault.exists(p)) return false;
    await this.createFile(p, '# Inbox\n\n');
    return true;
  }

  /** Write Helm's daily note template to a path (never over an existing note unless told to). */
  async writeDailyTemplate(path: string, opts: { replace?: boolean } = {}): Promise<'created' | 'replaced' | 'skipped'> {
    const exists = await this.d.vault.exists(path);
    if (exists && !opts.replace) return 'skipped';
    const content = bundledDailyTemplate(this.templateConfig());
    await this.d.vault.write(path, content);
    if (!exists && this.d.processTemplate) {
      const settle = this.d.templateSettleMs ?? 2000;
      for (let i = 0; i < 2; i++) { await new Promise((r) => setTimeout(r, settle)); if ((await this.d.vault.read(path)) === content) break; await this.d.vault.write(path, content); }
    }
    return exists ? 'replaced' : 'created';
  }

  /* ── Notes attached to tasks / projects / days / periods ──────────── */

  notesFor(target: DrawingTarget): NoteRef[] { return this.index.notesFor(target); }

  /** Folder and file name for a new note attached to a target; `folder` overrides the default. */
  notePathFor(target: DrawingTarget, name?: string, folder?: string): string {
    const dir = this.folderOrDefault(folder, target, 'note');
    return `${dir ? dir + '/' : ''}${this.defaultStemFor(target, name)}.md`;
  }

  private async uniqueNotePath(path: string): Promise<string> {
    if (!(await this.d.vault.exists(path))) return path;
    const stem = path.replace(/\.md$/, '');
    for (let i = 2; ; i++) { const p = `${stem} ${i}.md`; if (!(await this.d.vault.exists(p))) return p; }
  }

  /** What a note's "For:" line points at. */
  private async forLabel(target: DrawingTarget): Promise<string> {
    if (target.kind === 'task') return target.title;
    const note = await this.noteOf(target);
    return note ? `[[${noteTitle(note)}]]` : target.title;
  }

  /** Create a note for a target, with the attachment key in its frontmatter, and link it from the target's note. */
  async createNote(target: DrawingTarget, opts: { name?: string; folder?: string } = {}): Promise<string> {
    let id: string | undefined;
    if (target.kind === 'task') { id = await this.ensureId(target.key); target = { ...target, key: this.index.task(id)?.key ?? id, id }; }
    const path = await this.uniqueNotePath(this.notePathFor(target, opts.name, opts.folder));
    const fm = this.attachmentFrontmatter(target, id);
    const content = renderNewNote({ title: noteTitle(path), target: fm, forLabel: await this.forLabel(target), today: this.today });
    await this.put(path, content);
    await this.linkInTargetNote(target, path);
    return path;
  }

  /** `- [[Note]]` under a Notes heading in the target's own note (project, daily, periodic); tasks keep their line as is. */
  private async linkInTargetNote(target: DrawingTarget, notePath: string): Promise<void> {
    if (!this.settings.linkNotes || target.kind === 'task') return;
    let host: string | undefined;
    if (target.kind === 'project') host = this.index.project(target.id)?.path;
    else if (target.kind === 'phase') host = this.index.project(target.projectId)?.path;
    else if (target.kind === 'habit') host = this.index.snapshot.habits.get(target.id)?.path;
    else if (target.kind === 'date') host = await this.ensureDailyNote(target.date);
    else { const p = parsePeriod(target.key); if (p) host = await this.ensurePeriodicNote(p); }
    if (!host || host === notePath) return;
    const link = `- [[${noteTitle(notePath)}]]`;
    await this.editFile(host, (lines, doc) => {
      if (lines.some((l) => l.includes(`[[${noteTitle(notePath)}]]`) || l.includes(`[[${noteTitle(notePath)}|`))) return false;
      if (target.kind === 'phase') { const at = this.phaseInsertPoint(lines, target.id); if (at === undefined) return false; lines.splice(at, 0, link); return true; }
      const h = doc.headings.find((x) => /^(notes?|related|links?)$/i.test(x.text.trim()));
      if (h) { lines.splice(sectionInsertPoint(doc, h), 0, link); return true; }
      let e = lines.length;
      while (e > 0 && lines[e - 1]!.trim() === '') e--;
      lines.splice(e, lines.length - e, '', '## Notes', '', link, '');
      return true;
    });
  }

  private async removeNoteLink(host: string, notePath: string): Promise<void> {
    const t = noteTitle(notePath);
    await this.editFile(host, (lines) => {
      let changed = false;
      for (let i = lines.length - 1; i >= 0; i--) { if (/^\s*[-*]\s+!?\[\[/.test(lines[i]!) && (lines[i]!.includes(`[[${t}]]`) || lines[i]!.includes(`[[${t}|`))) { lines.splice(i, 1); changed = true; } }
      for (let i = lines.length - 1; i >= 0; i--) {
        if (/^#{1,6}\s+(notes?|related|links?)\s*$/i.test(lines[i]!)) {
          let j = i + 1; while (j < lines.length && lines[j]!.trim() === '') j++;
          if (j >= lines.length || /^#{1,6}\s/.test(lines[j]!)) { lines.splice(i, j - i); changed = true; }
        }
      }
      return changed;
    });
  }

  /** Attach an existing note: the key on the note's frontmatter (created when missing), plus the link in the target's note. */
  async linkNote(target: DrawingTarget, notePath: string): Promise<void> {
    let id: string | undefined;
    if (target.kind === 'task') { id = await this.ensureId(target.key); target = { ...target, key: this.index.task(id)?.key ?? id, id }; }
    const [key, value] = Object.entries(this.drawingFrontmatter(target, id))[0]! as [string, string];
    await this.editFile(notePath, (lines, doc) => {
      const have = listValues(doc.frontmatter.values[key]);
      if (have.includes(value)) return false;
      const next = [...have, value];
      lines.splice(0, lines.length, ...setFrontmatter(lines, { [key]: next.length === 1 ? next[0]! : next }));
      this.relatedUpdate(lines, parseDocument(lines.join('\n')), this.relatedLink(target), true);
      return true;
    });
    await this.linkInTargetNote(target, notePath);
  }

  /** Detach a note from a target: drop the key value and the link line. A link inside the task's own text is left alone. */
  async unlinkNote(target: DrawingTarget, notePath: string): Promise<void> {
    const id = target.kind === 'task' ? (target.id ?? this.index.task(target.key)?.id) : undefined;
    const [key, value] = Object.entries(this.drawingFrontmatter(target, id))[0]! as [string, string];
    await this.editFile(notePath, (lines, doc) => {
      const have = listValues(doc.frontmatter.values[key]);
      const own = 'key' in target ? target.key : '';
      const next = have.filter((x) => x !== value && x !== own);
      if (next.length === have.length) return false;
      lines.splice(0, lines.length, ...setFrontmatter(lines, { [key]: next.length === 0 ? undefined : next.length === 1 ? next[0]! : next }));
      this.relatedUpdate(lines, parseDocument(lines.join('\n')), this.relatedLink(target), false);
      return true;
    });
    const host = await this.noteOf(target);
    if (host && (await this.d.vault.exists(host))) await this.removeNoteLink(host, notePath);
  }

  /** Trash a note and take its link lines out of the notes that carried them. */
  async deleteNote(path: string): Promise<void> {
    if (!this.d.vault.trash) throw new Error('This vault cannot trash files');
    for (const host of this.index.filesLinkingNote(noteTitle(path))) await this.removeNoteLink(host, path);
    await this.d.vault.trash(path);
    this.index.update(path, undefined);
  }

  /* ── Horizons: goals in yearly / quarterly / monthly notes ───────────── */

  /** What the built-in templates need to know about this vault. */
  templateConfig(): TemplateConfig {
    const df = this.index.dailyFormat();
    return {
      formats: { year: this.index.periodicConfig('year').format, quarter: this.index.periodicConfig('quarter').format, month: this.index.periodicConfig('month').format, week: this.index.periodicConfig('week').format },
      dailyTitleFormat: df.slice(df.lastIndexOf('/') + 1),
      goalsHeading: this.settings.goalsHeading,
    };
  }

  /** The template text used for a kind: the configured one, else Helm's built-in. */
  async periodicTemplate(kind: PeriodKind): Promise<string> {
    const configured = this.d.periodicTemplate ? await this.d.periodicTemplate(kind) : undefined;
    return configured ?? bundledTemplate(kind, this.templateConfig());
  }

  async ensurePeriodicNote(period: Period): Promise<string> {
    const path = this.index.periodicPath(period);
    if (await this.d.vault.exists(path)) return path;
    const own = period.kind === 'half' ? yearPeriod(period.year) : period;
    await this.createFromTemplate(path, await this.periodicTemplate(own.kind as PeriodKind), own.start, baseName(path));
    return path;
  }

  /** Make sure the notes for today's week, month, quarter and year exist. Returns the paths created. */
  async ensureCurrentPeriodicNotes(date: IsoDate = this.today): Promise<string[]> {
    const created: string[] = [];
    for (const kind of ['year', 'quarter', 'month', 'week'] as PeriodKind[]) {
      const p = periodOf(date, kind);
      const path = this.index.periodicPath(p);
      if (await this.d.vault.exists(path)) continue;
      await this.ensurePeriodicNote(p);
      created.push(path);
    }
    return created;
  }

  /** Write Helm's built-in template for a kind to a note. Skips an existing note unless told to replace it. */
  async writeTemplateNote(kind: PeriodKind, path: string, opts: { replace?: boolean } = {}): Promise<'created' | 'replaced' | 'skipped'> {
    const exists = await this.d.vault.exists(path);
    if (exists && !opts.replace) return 'skipped';
    const content = bundledTemplate(kind, this.templateConfig());
    await this.d.vault.write(path, content);
    if (!exists && this.d.processTemplate) {
      // Templater's "trigger on new file creation" renders any new file holding <% %> tags — including a
      // template note, which would destroy it. Let it have its go, then put the template back (a modify,
      // which it leaves alone), and check once more.
      const settle = this.d.templateSettleMs ?? 2000;
      for (let i = 0; i < 2; i++) {
        await new Promise((r) => setTimeout(r, settle));
        if ((await this.d.vault.read(path)) === content) break;
        await this.d.vault.write(path, content);
      }
    }
    return exists ? 'replaced' : 'created';
  }

  /**
   * Append a goal line under the Goals heading of the period's note (note and heading created when missing).
   * `group` is the list it goes on in a yearly note: `Every day`, `Every week`, or one of your own (`Travel`).
   */
  async addGoal(periodKey: string, text: string, group?: string): Promise<string> {
    const [id] = await this.writeGoals(periodKey, [{ text: text.trim(), done: false, ...(group ? { group } : {}) }]);
    return id!;
  }

  /** Put a pasted list of goals into a year's note. A goal already on its list is left alone, so pasting twice adds nothing. */
  async importGoals(periodKey: string, raw: string): Promise<{ added: number; skipped: number }> {
    const period = parsePeriod(periodKey);
    if (!period) throw new Error(`Not a period: ${periodKey}`);
    const drafts = parseGoalList(raw);
    if (drafts.length === 0) throw new Error('No goals in that text: put one on each line');
    const sig = (text: string, group: string | undefined): string => `${(period.kind === 'year' ? groupName(group) ?? '' : '').toLowerCase()}|${text.replace(/\s+/g, ' ').trim().toLowerCase()}`;
    const have = new Set(this.index.allGoals().filter((g) => g.periodKey === period.key).map((g) => sig(g.text, g.group)));
    const fresh = drafts.filter((d) => { const k = sig(d.text, d.group); if (have.has(k)) return false; have.add(k); return true; });
    if (fresh.length > 0) await this.writeGoals(period.key, fresh);
    const size = (ds: GoalDraft[]): number => ds.reduce((n, d) => n + 1 + (d.steps?.length ?? 0), 0);
    return { added: size(fresh), skipped: size(drafts) - size(fresh) };
  }

  /** Write goal lines onto their lists in one save. Only a yearly note has lists; elsewhere they go under the heading itself. */
  private async writeGoals(periodKey: string, drafts: GoalDraft[]): Promise<string[]> {
    const period = parsePeriod(periodKey);
    if (!period) throw new Error(`Not a period: ${periodKey}`);
    const path = await this.ensurePeriodicNote(period);
    const ids: string[] = [];
    const taken = new Set<string>();
    const lineOf = (d: { text: string; done: boolean }, indent = ''): string => {
      const id = this.newGoalId(taken);
      if (indent === '') ids.push(id);
      return serialiseTaskLine(newTaskLine(d.text, { id, created: this.today, ...(period.kind === 'half' && indent === '' ? { forPeriod: period.key } : {}), ...(d.done ? { status: 'done', marker: 'x', done: this.today } : {}) }, indent));
    };
    const unit = this.settings.indentUnit || '\t';
    const items = drafts.map((d) => ({ group: period.kind === 'year' ? groupName(d.group) : undefined, lines: [lineOf(d), ...(d.steps ?? []).map((s) => lineOf(s, unit))] }));
    const groups = [...new Set(items.map((x) => x.group))];
    await this.editFile(path, (lines) => {
      for (const group of groups) this.insertGoals(lines, group, items.filter((x) => x.group === group).flatMap((x) => x.lines), groups.length > 1);
      return true;
    });
    return ids;
  }

  /** Splice goal lines into `lines` at the end of their list, making the heading (and the list's own) when missing. */
  private insertGoals(lines: string[], group: string | undefined, add: string[], named: boolean): void {
    const want = this.settings.goalsHeading.replace(/^#+\s*/, '').trim().toLowerCase();
    const find = (): { doc: Document; h: DocHeading | undefined } => {
      const doc = parseDocument(lines.join('\n'));
      return { doc, h: doc.headings.find((x) => x.text.trim().toLowerCase() === want) ?? doc.headings.find((x) => /^(goals?|objectives?|okrs?)$/i.test(x.text.trim())) };
    };
    let { doc, h } = find();
    if (!h) {
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
      lines.push('', this.settings.goalsHeading, '');
      ({ doc, h } = find());
      if (!h) throw new Error('The goals heading in the settings is not a heading');
    }
    const { end } = sectionRange(doc, h);
    const lists = doc.headings.filter((x) => x.line > h!.line && x.line < end);
    const list = lists.find((x) => sameGroup(x.text, group));
    const back = (from: number, to: number): number => { let i = to; while (i > from && lines[i - 1]!.trim() === '') i--; return i; };
    if (!list && (group !== undefined || named)) {
      lines.splice(back(h.line + 1, end), 0, '', `${'#'.repeat(Math.min(6, h.level + 1))} ${group ?? YEAR_HEADING}`, '', ...add);
      return;
    }
    // On its own list, up to the next heading; the period's own goals sit above the first list.
    const from = (list ?? h).line + 1;
    const next = lists.find((x) => x.line >= from)?.line ?? end;
    const at = back(from, next);
    lines.splice(at, 0, ...(at === from ? [''] : []), ...add, ...(at === from && lines[at] !== undefined && lines[at]!.trim() !== '' ? [''] : []));
  }

  private goalOrThrow(key: string): Goal {
    const g = this.index.goal(key) ?? this.index.allGoals().find((x) => x.id === key);
    if (!g) throw new Error('Goal not found');
    return g;
  }

  /** The goal with a 🆔 on its line, so tasks can point at it. A goal typed by hand gets one here. */
  private async goalWithId(key: string): Promise<Goal> {
    const g = this.goalOrThrow(key);
    const t = this.fresh(g.key);
    if (t.id) return g;
    const id = this.newGoalId();
    await this.updateTask(t.key, { id });
    return this.goalOrThrow(id);
  }

  private newGoalId(taken: Set<string> = new Set()): string {
    const id = uniqueId('gol', (x) => taken.has(x) || this.index.snapshot.tasks.has(x), this.d.rng);
    taken.add(id);
    return id;
  }

  /**
   * Add a part to a goal: a line nested under it, on a day (`date`) when it is a task, for a period of its own
   * when it is a goal, or neither. Returns its id.
   */
  async addGoalStep(key: string, text: string, opts: { date?: IsoDate; period?: string } = {}): Promise<string> {
    const g = this.goalOrThrow(key);
    if (text.trim() === '') throw new Error('A sub-goal needs text');
    const period = opts.period ? parsePeriod(opts.period) : undefined;
    if (opts.period && !period) throw new Error(`Not a period: ${opts.period}`);
    const id = this.newGoalId();
    await this.addTask({ text: text.trim(), parentKey: g.key, fields: { id, created: this.today, ...(opts.date ? { scheduled: opts.date } : {}), ...(period && period.key !== g.periodKey ? { forPeriod: period.key } : {}) } });
    return id;
  }

  /**
   * Move a goal, a sub-goal or a loose task (Today, Inbox, a note) to another place among the goals. Its 🆔 and
   * everything indented under it come along. A goal that changes period stays on its line, which then says
   * `[for:: …]`; only a change of list, of parent, or a task becoming a goal moves the line itself.
   * `year` is whose lists are meant, for a task or a goal from another year. Returns the id it now has.
   */
  async moveGoal(key: string, to: GoalPlace, opts: { year?: number } = {}): Promise<string> {
    let t = this.fresh(this.index.goal(key)?.key ?? this.index.taskById(key)?.key ?? key);
    if (t.origin === 'daily-mirror' && t.mirrorOf && this.index.task(t.mirrorOf)) t = this.fresh(t.mirrorOf);
    const isGoal = this.index.goal(t.key) !== undefined;
    if (!isGoal) {
      if (t.origin === 'project') throw new Error('This task belongs to a project. Count it toward a goal instead, so it stays in the project');
      if (t.origin === 'daily-mirror' || t.section === 'habits') throw new Error('Only a task of its own can become a goal');
      if (t.recurrence) throw new Error('This task repeats. Count it toward a goal instead');
      if (t.status === 'done' || t.status === 'cancelled' || t.status === 'forwarded') throw new Error('Only an open task can become a goal');
    }
    const period = 'period' in to ? parsePeriod(to.period) : undefined;
    if ('period' in to && !period) throw new Error(`Not a period: ${to.period}`);
    const parent = 'parent' in to && to.parent !== null ? await this.goalWithId(to.parent) : undefined;
    if (parent) for (let up: Goal | undefined = parent; up; up = up.parentId ? this.index.goal(up.parentId) : undefined) if (up.key === t.key) throw new Error('A goal cannot be a part of itself');

    if ('date' in to) {
      if (isGoal && !this.goalOrThrow(t.key).nested) { await this.planGoal(t.key, { dates: [to.date] }); return this.goalOrThrow(t.id ?? t.key).id; }
      if (t.forPeriod) t = await this.updateLine(t, { forPeriod: undefined });
      const id = await this.ensureId(t.key);
      await this.schedule(this.index.taskById(id)?.key ?? id, to.date);
      return id;
    }

    // From here on the line may leave its note, so it needs an id to be the same goal afterwards.
    const id = isGoal ? (await this.goalWithId(t.key)).id : t.id ?? this.newGoalId();
    if (isGoal) t = this.fresh(this.goalOrThrow(id).key);
    const g = isGoal ? this.goalOrThrow(id) : undefined;
    const home = isGoal ? this.index.periodOfPath(t.path) : undefined;
    const year = opts.year ?? (g ? parsePeriod(g.periodKey)!.year : period?.year ?? Number(this.today.slice(0, 4)));
    const over = g?.nested && g.parentId ? await this.goalWithId(g.parentId) : undefined;
    // A sub-goal that gets a list of its own still says whose part it is. A habit scores daily goals only.
    const base: Partial<TaskLine> = { id, scheduled: undefined, time: undefined, goalId: over?.id ?? t.goalId };
    const off: Partial<TaskLine> = { habitId: undefined };
    if (g) t = this.fresh(this.goalOrThrow(id).key);

    if ('every' in to) {
      if (g && !g.nested && g.cadence === to.every && parsePeriod(g.periodKey)!.year === year) return id;
      await this.relocate(t, { ...base, forPeriod: undefined, ...(to.every === 'day' ? {} : off) }, { period: yearPeriod(year), group: REPEAT_HEADINGS[to.every] });
    } else if ('list' in to) {
      if (g && !g.nested && g.cadence === 'once' && home?.key === String(year) && sameGroup(g.group, to.list ?? undefined)) { await this.updateLine(t, { forPeriod: undefined }); return id; }
      await this.relocate(t, { ...base, ...off, forPeriod: undefined }, { period: yearPeriod(year), group: to.list ? groupName(to.list) : undefined });
    } else if (period) {
      const whole = period.kind === 'year';
      if (g?.nested) await this.updateLine(t, { scheduled: undefined, time: undefined, forPeriod: period.key === over?.periodKey ? undefined : period.key });
      else if (!g) await this.relocate(t, { ...base, ...(period.kind === 'half' ? { forPeriod: period.key } : {}) }, { period });
      else if (g.cadence !== 'once') await this.relocate(t, { ...base, ...off, forPeriod: whole ? undefined : period.key }, { period: yearPeriod(whole ? period.year : year), group: whole && period.year !== home?.year ? g.group : undefined });
      else if (whole && period.key !== home?.key) await this.relocate(t, { ...base, forPeriod: undefined }, { period, group: g.group });
      else await this.updateLine(t, { forPeriod: period.key === home?.key ? undefined : period.key });
    } else if (parent) {
      if (g && g.cadence !== 'once') await this.updateLine(t, { goalId: parent.id });
      else await this.relocate(t, { ...base, goalId: undefined, scheduled: t.scheduled, time: t.scheduled ? t.time : undefined, forPeriod: g && g.periodKey !== parent.periodKey && parsePeriod(g.periodKey)?.kind !== 'year' ? g.periodKey : undefined }, { under: parent });
    } else if (g?.nested) {
      await this.relocate(t, { ...base, goalId: undefined, forPeriod: g.periodKey === home!.key ? undefined : g.periodKey }, { period: home! });
    } else if (g) await this.updateLine(t, { goalId: undefined });
    return id;
  }

  /**
   * Cut a line with everything under it and put it on a goal list, or under a goal, with `patch` applied to the
   * line itself. Into another note it is written before it is cut, so a failure halfway leaves two, never none.
   */
  private async relocate(t: Task, patch: Partial<TaskLine>, dest: { period: Period; group?: string } | { under: Goal }): Promise<void> {
    const under = 'under' in dest ? this.fresh(dest.under.key) : undefined;
    const path = under ? under.path : await this.ensurePeriodicNote((dest as { period: Period }).period);
    const take = (lines: string[]): { start: number; end: number; block: string[] } => {
      const r = this.subtreeRange(lines, t);
      const old = parseTaskLine(lines[r.start]!)!;
      const indent = under ? under.raw.indent + (this.settings.indentUnit || '\t') : '';
      const head: TaskLine = { ...old, ...patch, raw: { ...old.raw, indent, eol: '' } };
      delete head.mirrorLink; delete head.movedFrom;
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (head as unknown as Record<string, unknown>)[k];
      const rest = lines.slice(r.start + 1, r.end).map((l) => (l.trim() === '' ? l : l.replace(/^[ \t]*/, (m) => indent + m.slice(old.raw.indent.length))));
      return { ...r, block: [serialiseTaskLine(head, { force: true }), ...rest] };
    };
    const put = (lines: string[], block: string[]): void => {
      if (under) lines.splice(this.subtreeRange(lines, under).end, 0, ...block);
      else this.insertGoals(lines, (dest as { group?: string }).group, block, false);
    };
    if (path === t.path) {
      await this.editFile(path, (lines) => { const { start, end, block } = take(lines); lines.splice(start, end - start); put(lines, block); return true; });
      return;
    }
    const { block } = take(parseDocument(await this.d.vault.read(t.path)).lines.slice());
    await this.editFile(path, (lines) => { put(lines, block); return true; });
    await this.editFile(t.path, (lines) => {
      const { start, end } = this.subtreeRange(lines, t);
      const past = t.origin === 'daily' && t.noteDate !== undefined && t.noteDate < this.today;
      if (!past) { lines.splice(start, end - start); return true; }
      // A day gone by keeps the line as the record that it moved on. The id went with the goal.
      const { id: _id, ...old } = withStatus(parseTaskLine(lines[start]!)!, 'forwarded', t.noteDate!);
      void _id;
      lines.splice(start, end - start, serialiseTaskLine(old, { force: true }));
      return true;
    });
    if (t.origin === 'daily' && t.section !== 'outside' && t.noteDate !== undefined && t.noteDate >= this.today) await this.editRegion(t.noteDate, (rc) => rc);
  }

  /**
   * Plan work for a goal: one task on each of `dates`, or one that repeats from `start` on. Each task names
   * the goal, so ticking it is what moves the goal along.
   */
  async planGoal(key: string, spec: { text?: string; dates?: IsoDate[]; recurrence?: string; start?: IsoDate; time?: TimeBlock; part?: DayPart; effortMinutes?: number }): Promise<number> {
    let days = [...new Set(spec.dates ?? [])].sort();
    let rule: Recurrence | undefined;
    if (spec.recurrence) {
      rule = parseRecurrence(spec.recurrence);
      if (!rule.parsed) throw new Error(`Not a repeat Helm knows: “${spec.recurrence}”. Try “every week on monday” or “every month on the 10th, 24th”`);
      const from = spec.start ?? days[0] ?? this.today;
      const first = occursOn(rule, from, from) ? from : nextOccurrence(rule, from, from);
      if (!first) throw new Error(`“${spec.recurrence}” never comes round`);
      days = [first];
    }
    if (days.length === 0) throw new Error('Pick at least one day');
    if (days.length > 60) throw new Error('That is more than 60 days at once: use a repeat instead');
    if (days[0]! < this.today) throw new Error('That day has passed: pick today or later');
    const g = await this.goalWithId(key);
    const text = spec.text?.trim() || goalTaskText(g.text);
    for (const date of days) {
      await this.addTask({
        text, date, ...(spec.part ? { part: spec.part } : {}),
        fields: { goalId: g.id, ...(rule ? { recurrence: rule } : {}), ...(spec.time ? { time: spec.time } : {}), ...(spec.effortMinutes ? { effortMinutes: spec.effortMinutes } : {}) },
      });
    }
    return days.length;
  }

  /**
   * Count a goal once more on a day: a ticked line in that day's note. Doing it again the same day counts up
   * the same line (`Songs singing ×2`) instead of adding another. `by: -1` takes one off again.
   */
  async logGoal(key: string, date: IsoDate, opts: { by?: 1 | -1; text?: string } = {}): Promise<void> {
    const found = this.goalOrThrow(key);
    const period = parsePeriod(found.periodKey);
    if (period && !periodContains(period, date)) throw new Error(`${date} is not in ${period.label}, so it would not count`);
    if (date > this.today) throw new Error('That day is still to come: plan it instead');
    const text = opts.text?.trim() || goalTaskText(found.text);
    const line = tallyLineOn(this.index.snapshot, found, date, text);
    const n = line ? splitItemCount(line.text).count : 0;
    if (opts.by === -1) {
      if (!line) throw new Error('Nothing was logged for it on that day');
      if (n <= 1) await this.deleteTask(line.key); else await this.updateTask(line.key, { text: itemLineText(text, n - 1) });
      return;
    }
    if (line) { await this.updateTask(line.key, { text: itemLineText(text, n + 1) }); return; }
    const g = await this.goalWithId(key);
    await this.addTask({ text, date, fields: { goalId: g.id, status: 'done', marker: STATUS_MARKER.done, done: date } });
  }

  /** Not before / by: written on the goal's own line. `null` takes a date off. */
  async setGoalDates(key: string, dates: { start?: IsoDate | null; due?: IsoDate | null }): Promise<void> {
    const patch: Partial<TaskLine> = {};
    if (dates.start !== undefined) patch.start = dates.start ?? undefined;
    if (dates.due !== undefined) patch.due = dates.due ?? undefined;
    await this.updateTask(this.goalOrThrow(key).key, patch);
  }

  /** Let a habit keep the score of a daily goal, or (null) no longer. */
  async setGoalHabit(key: string, habitId: string | null): Promise<void> {
    if (habitId !== null && !this.index.snapshot.habits.has(habitId)) throw new Error('Habit not found');
    await this.updateTask(this.goalOrThrow(key).key, { habitId: habitId ?? undefined });
  }

  /** Make the habit for a daily goal and link it. It starts with the goal, or with its year when that is still to come. */
  async habitForGoal(key: string): Promise<string> {
    const g = this.goalOrThrow(key);
    const start = [this.today, g.start ?? parsePeriod(g.periodKey)?.start ?? this.today].sort().pop()!;
    const id = await this.createHabit({ title: goalHabitTitle(g.text), schedule: 'every day', start });
    await this.setGoalHabit(g.key, id);
    return id;
  }

  /** Count a task towards a goal, or (null) no longer. */
  async setTaskGoal(taskKey: string, goalKey: string | null): Promise<void> {
    const goalId = goalKey === null ? undefined : (await this.goalWithId(goalKey)).id;
    await this.updateTask(taskKey, { goalId });
  }

  /** Bind a project to a goal (and to the goal's period when the project has none). */
  async linkProjectToGoal(projectId: string, goalKey: string | null): Promise<void> {
    const p = this.index.project(projectId);
    if (!p) throw new Error('Project not found');
    if (goalKey === null) { await this.setProjectFields(projectId, { goal: null }); return; }
    const g = this.index.goal(goalKey);
    if (!g) throw new Error('Goal not found');
    await this.setProjectFields(projectId, { goal: g.id, ...(p.period ? {} : { period: g.periodKey }) });
  }

  /**
   * Move every daily line that is dated later than its note — the next
   * occurrence Obsidian Tasks spawns when a recurring task is ticked — into
   * the note of that date, same part of the day, text untouched. Returns the
   * number of lines moved.
   */
  async moveMisfiled(opts: { onlyFuture?: boolean } = {}): Promise<number> {
    let moved = 0;
    for (const t0 of this.index.allTasks()) {
      const target = misfiledDate(t0);
      if (!target) continue;
      if (opts.onlyFuture && target < this.today) continue;
      const t = this.index.task(t0.key);
      if (!t || misfiledDate(t) !== target) continue;
      const part: DayPart = t.part ?? (t.time ? this.partOfTime(t.time.start) : 'anytime');
      let carried: TaskLine[] = [];
      await this.editFile(t.path, (lines) => {
        const { start, end } = this.subtreeRange(lines, t);
        carried = lines.slice(start, end).map((l) => parseTaskLine(l)).filter((x): x is TaskLine => x !== undefined);
        lines.splice(start, end - start);
        return true;
      });
      if (carried.length === 0) continue;
      const baseIndent = carried[0]!.raw.indent;
      const rebased = carried.map((l) => ({ ...l, raw: { ...l.raw, indent: l.raw.indent.slice(baseIndent.length), eol: '' } }));
      await this.editRegion(target, (rc) => ({ ...rc, [part]: [...rc[part], ...rebased] }));
      moved++;
    }
    return moved;
  }

  /* ── Reconcile: mirrors vs sources after outside edits ──────────────── */

  /**
   * Bring mirrors and sources back in line. Status: the more advanced wins.
   * Everything else flows source → mirror, for today and later only.
   * Returns the number of lines written.
   */
  async reconcile(): Promise<number> {
    const today = this.today;
    let writes = 0;
    if (this.settings.autoMoveRecurring) writes += await this.moveMisfiled({ onlyFuture: true });
    writes += await this.catchUpRecurring();
    const mirrors = this.index.allTasks().filter((t) => t.origin === 'daily-mirror' && t.mirrorOf);
    for (const m0 of mirrors) {
      const m = this.index.task(m0.key);
      const src = m?.mirrorOf ? this.index.task(m.mirrorOf) : undefined;
      if (!m || !src || !m.noteDate) continue;
      try {
        writes += await this.reconcileMirror(m, src, today);
      } catch (e) {
        // The index is behind the disk for this line: the next pass, after it catches up, deals with it.
        if (!(e instanceof LineMovedError)) throw e;
      }
    }
    return writes;
  }

  /** One mirror against its source; returns how many lines were written. */
  private async reconcileMirror(m: Task, src: Task, today: IsoDate): Promise<number> {
    if (m.noteDate === undefined) return 0;
    if (m.status !== src.status) {
      const mr = STATUS_RANK[m.status];
      const sr = STATUS_RANK[src.status];
      if (mr > sr && m.status !== 'forwarded') {
        await this.writeLineStatus(src, m.status, m.done ?? m.cancelled ?? m.noteDate);
        if (m.status === 'done' && src.recurrence?.parsed) await this.spawnNextOccurrence(this.fresh(src.key));
        return 1;
      }
      if (sr > mr && m.noteDate >= today) { await this.writeLineStatus(m, src.status, src.done ?? src.cancelled ?? today); return 1; }
      return 0;
    }
    if (m.noteDate < today) return 0;
    return (await this.rewriteMirror(m, this.fresh(src.key))) ? 1 : 0;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
