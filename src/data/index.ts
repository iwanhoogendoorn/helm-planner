/**
 * The index: a Snapshot built from markdown, kept fresh per file.
 * Never a source of truth — delete it and rebuild at any time.
 */
import type { DrawingTarget } from '../core/types';
import type { DailyNoteInfo, Diagnostic, Goal, Habit, HabitCompletion, HabitItemCompletion, HelmSettings, IsoDate, Project, Snapshot, Task, TaskOrigin } from '../core/types';
import { DEFAULT_PERIOD_FORMATS, formatPeriod, parsePeriod, parsePeriodFromPath, yearPeriod, type Period, type PeriodKind } from '../core/periods';
import { sectionRange } from '../core/document';
import { parseDocument } from '../core/document';
import { isProjectNote, parseProject } from '../core/project';
import { itemsNeeded, parseHabit, splitItemCount } from '../core/habit';
import { findRegion, partOfLine, type Section } from '../core/dailyNote';
import { derivedKey, hash } from '../core/ids';
import { cadenceOf, goalTarget, groupName } from '../core/goals';
import { formatDate, parseDateFromPath } from '../core/dates';
import { isDrawingPath, parseDrawing, type Drawing } from '../core/drawing';
import { contentHasHelmKeys, hasHelmKeys, notePreview, notesSectionLinks, noteTitle, parseNoteRef, wikilinksIn, type NotePreview, type NoteRef } from '../core/noteRef';
import { parseDaybook, type DaybookEntry } from '../core/daybook';
import { parseDayPictures, type DayPictureKind, type DayPictureLink } from '../core/dayPictures';
import { baseName, folderOf, isUnder, type VaultAdapter } from './vault';

export const DAILY_FALLBACK = { folder: 'Daily Notes', format: 'YYYY-MM-DD' };

export type FileKind = 'project' | 'habit' | 'daily' | 'inbox' | 'note' | 'periodic' | 'drawing';

/**
 * A song note, as the Maestro plugin writes them: `type: song` in the frontmatter, with the key, the
 * tempo, the time signature and who wrote it. Helm does not parse the music — it just knows which notes
 * are songs, so a music project can offer them instead of asking you to type a name twice.
 */
export interface SongNote {
  path: string;
  title: string;
  artist?: string;
  key?: string;
  tempo?: number;
  time?: string;
  status?: string;
}

export type PeriodicConfig = Record<PeriodKind, { folder: string; format: string }>;
export const PERIODIC_FALLBACK: PeriodicConfig = { year: { folder: 'Yearly Notes', format: 'YYYY' }, quarter: { folder: 'Quarterly Notes', format: 'YYYY-[Q]Q' }, month: { folder: 'Monthly Notes', format: 'YYYY-MM' }, week: { folder: 'Weekly Notes', format: 'gggg-[W]ww' } };

interface FileEntry {
  path: string;
  kind: FileKind;
  /** Content hash, so an event that changed nothing is a no-op. */
  hash: string;
  tasks: Task[];
  project?: Project;
  habit?: Habit;
  drawing?: Drawing;
  /** Attachment keys, for any note that carries them. */
  noteRef?: NoteRef;
  /** A daily note's diary entries. */
  daybook?: DaybookEntry[];
  /** The diary heading's line, when the note has one. */
  daybookHeading?: number;
  /** The quote card and comics a daily note embeds. */
  pictures?: DayPictureLink[];
  /** A song, when the note says it is one — Maestro's `type: song` and what it carries. */
  song?: SongNote;
  /** Basenames linked under this note's Notes heading. */
  noteLinks?: string[];
  /** First heading, first prose line, size and open work — what the Notes list shows. */
  preview?: NotePreview;
  /** Basenames of drawings this note embeds or links (`![[X.excalidraw]]`). */
  drawingLinks?: string[];
  date?: IsoDate;
  period?: Period;
  hasRegion: boolean;
  completions: HabitCompletion[];
  itemCompletions: HabitItemCompletion[];
  diagnostics: Diagnostic[];
}

export interface IndexOptions {
  settings: () => HelmSettings;
  today: () => IsoDate;
  /** Resolved daily-note config (folder/format), from Obsidian when the settings are empty. */
  dailyConfig: () => { folder: string; format: string };
  /** Resolved periodic-note config, from the Periodic Notes plugin when the settings are empty. */
  periodicConfig?: () => PeriodicConfig;
}

export class HelmIndex {
  snapshot: Snapshot = emptySnapshot();
  private files = new Map<string, FileEntry>();
  private listeners = new Set<() => void>();
  building = false;
  ready = false;

  constructor(private vault: VaultAdapter, private opts: IndexOptions) {}

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Goes up on every change to the snapshot (rebuild, re-parse, mutation) — a client polls it to know when to refresh. */
  revision = 0;

  private emit(): void {
    this.revision++;
    for (const fn of this.listeners) fn();
  }

  get settings(): HelmSettings { return this.opts.settings(); }
  get today(): IsoDate { return this.opts.today(); }

  dailyFolder(): string {
    const s = this.settings.dailyNoteFolder.trim();
    return (s !== '' ? s : this.opts.dailyConfig().folder).replace(/\/+$/, '');
  }

  dailyFormat(): string {
    const s = this.settings.dailyNoteFormat.trim();
    return s !== '' ? s : this.opts.dailyConfig().format;
  }

  dailyPath(date: IsoDate): string {
    const folder = this.dailyFolder();
    return `${folder ? folder + '/' : ''}${formatDate(date, this.dailyFormat())}.md`;
  }

  dateOfPath(path: string): IsoDate | undefined {
    if (!path.endsWith('.md') || !isUnder(path, this.dailyFolder())) return undefined;
    return parseDateFromPath(path.replace(/\.md$/, ''), this.dailyFormat());
  }

  /** Folder + format for yearly / quarterly / monthly notes: settings override, else the Periodic Notes plugin, else a fallback. */
  periodicConfig(kind: PeriodKind): { folder: string; format: string } {
    const s = this.settings;
    const ov = kind === 'year' ? { folder: s.yearlyFolder, format: s.yearlyFormat } : kind === 'quarter' ? { folder: s.quarterlyFolder, format: s.quarterlyFormat } : kind === 'month' ? { folder: s.monthlyFolder, format: s.monthlyFormat } : { folder: s.weeklyFolder, format: s.weeklyFormat };
    const ext = this.opts.periodicConfig?.()[kind];
    const folder = (ov.folder.trim() || ext?.folder || PERIODIC_FALLBACK[kind].folder).replace(/\/+$/, '');
    const format = ov.format.trim() || ext?.format || DEFAULT_PERIOD_FORMATS[kind];
    return { folder, format };
  }

  periodicPath(p: Period): string {
    if (p.kind === 'half') return this.periodicPath(yearPeriod(p.year));   // no note of its own: the year's
    const c = this.periodicConfig(p.kind);
    return `${c.folder ? c.folder + '/' : ''}${formatPeriod(p, c.format)}.md`;
  }

  periodOfPath(path: string): Period | undefined {
    if (!path.endsWith('.md')) return undefined;
    for (const kind of ['week', 'month', 'quarter', 'year'] as PeriodKind[]) {
      const c = this.periodicConfig(kind);
      if (!isUnder(path, c.folder)) continue;
      const p = parsePeriodFromPath(path.replace(/\.md$/, ''), c.format, kind);
      if (p) return p;
    }
    return undefined;
  }

  inScope(path: string, content?: string): boolean {
    const s = this.settings;
    if (s.excludePaths.some((x) => x.trim() !== '' && isUnder(path, x.trim()))) return false;
    if (isDrawingPath(path)) return true;
    if (!path.endsWith('.md')) return false;
    if (isUnder(path, s.notesFolder)) return true;
    // A note anywhere in the vault that carries helm-* keys is attached to something and belongs in the index.
    if (content !== undefined ? contentHasHelmKeys(content) : hasHelmKeys(this.vault.frontmatter?.(path))) return true;
    // So does a song: Maestro's songbook can live anywhere, and the music board wants to offer it.
    if (content !== undefined ? /^type:\s*song\s*$/im.test(content.slice(0, 2000)) : isSongFm(this.vault.frontmatter?.(path))) return true;
    if (path === s.inboxNote) return true;
    if (isUnder(path, s.projectsFolder) || isUnder(path, s.habitsFolder)) return true;
    if (this.dateOfPath(path) !== undefined) return true;
    if (this.periodOfPath(path) !== undefined) return true;
    return s.extraFolders.some((f) => f.trim() !== '' && isUnder(path, f.trim()));
  }

  /** The rebuild in flight, and whether another was asked for while it ran. */
  private rebuilding?: Promise<void>;
  private rebuildAgain = false;
  /** Files changed (or gone) while a rebuild was reading the vault: newer than what it read, so they win. */
  private touchedDuringBuild?: Map<string, string | undefined>;

  /**
   * Read the whole vault again. Calls that overlap share one pass — plus one more after it when asked
   * during it, so a settings change is never answered with a scan that started before it. Updates that
   * arrive while it reads are kept: they are newer than what it read.
   */
  rebuild(): Promise<void> {
    if (this.rebuilding) { this.rebuildAgain = true; return this.rebuilding; }
    const run = async (): Promise<void> => {
      try {
        do { this.rebuildAgain = false; await this.rebuildOnce(); } while (this.rebuildAgain);
      } finally { this.rebuilding = undefined; }
    };
    this.rebuilding = run();
    return this.rebuilding;
  }

  private async rebuildOnce(): Promise<void> {
    this.building = true;
    this.touchedDuringBuild = new Map();
    try {
      const all = await this.vault.list();
      // Titles resolve links; an archived or trashed note must never win a title from a live one.
      this.allNoteTitles = new Map();
      for (const p of all) if (p.endsWith('.md') && !isDrawingPath(p) && !this.excluded(p)) this.allNoteTitles.set(noteTitle(p).toLowerCase(), p);
      const paths = [...all, ...(this.vault.listOther ? await this.vault.listOther() : [])].filter((p) => this.inScope(p));
      const next = new Map<string, FileEntry>();
      const contents = await Promise.all(paths.map(async (p) => [p, p.endsWith('.md') ? await this.vault.read(p).catch(() => undefined) : ''] as const));
      for (const [p, c] of contents) if (c !== undefined) next.set(p, this.parseFile(p, c));
      const touched = this.touchedDuringBuild;
      this.touchedDuringBuild = undefined;
      this.files = next;
      for (const [p, c] of touched) this.applyOne(p, c);
      this.link();
    } finally {
      this.touchedDuringBuild = undefined;
      this.building = false;
      this.ready = true;
    }
    this.emit();
  }

  /** Re-parse one file (or drop it when content is undefined). Returns false when nothing changed. */
  update(path: string, content?: string): boolean {
    if (!this.applyOne(path, content)) return false;
    this.link();
    this.emit();
    return true;
  }

  /**
   * Forget every file under a folder (or the one file) at once — a project archived or trashed takes its
   * notes, drawings and tasks with it in one re-link and one change event, not one per file.
   */
  forgetUnder(target: string): number {
    const t = target.replace(/\/+$/, '');
    const gone = [...this.files.keys()].filter((p) => p === t || p.startsWith(`${t}/`));
    for (const p of gone) this.noteGone(p);
    return this.updateMany(gone.map((path) => ({ path })));
  }

  /** Re-parse many files with a single re-link and a single change event. Returns how many changed. */
  updateMany(entries: { path: string; content?: string }[]): number {
    let changed = 0;
    for (const e of entries) if (this.applyOne(e.path, e.content)) changed++;
    if (changed > 0) { this.link(); this.emit(); }
    return changed;
  }

  /** Every markdown note in the vault by lower-cased basename (for resolving wikilinks), refreshed on rebuild and on file events. */
  private allNoteTitles = new Map<string, string>();

  /**
   * Remember (or forget) a markdown file's title, whatever else Helm does with it. Every note in the
   * vault can be linked to a task, so this must not depend on the file being in Helm's scanned scope.
   */
  noteSeen(path: string): void {
    if (!path.endsWith('.md') || isDrawingPath(path) || this.excluded(path)) return;
    this.allNoteTitles.set(noteTitle(path).toLowerCase(), path);
  }

  /** Under the archive, the trash, or any excluded folder: kept out of link resolution. */
  private excluded(path: string): boolean {
    if (path.startsWith('.trash/')) return true;
    const a = this.settings.archiveFolder.trim();
    if (a && isUnder(path, a)) return true;
    return this.settings.excludePaths.some((x) => x.trim() !== '' && isUnder(path, x.trim()));
  }

  noteGone(path: string): void {
    if (!path.endsWith('.md') || isDrawingPath(path)) return;
    const key = noteTitle(path).toLowerCase();
    if (this.allNoteTitles.get(key) === path) this.allNoteTitles.delete(key);
  }

  private applyOne(path: string, content: string | undefined): boolean {
    this.touchedDuringBuild?.set(path, content);
    const known = this.files.get(path);
    if (content === undefined) this.noteGone(path); else this.noteSeen(path);
    if (!this.inScope(path, content) || content === undefined) {
      if (!known) return false;
      this.files.delete(path);
      return true;
    }
    const h = hash(content);
    if (known && known.hash === h) return false;
    this.files.set(path, this.parseFile(path, content));
    return true;
  }

  private parseFile(path: string, content: string): FileEntry {
    const s = this.settings;
    const entry: FileEntry = { path, kind: 'note', hash: hash(content), tasks: [], hasRegion: false, completions: [], itemCompletions: [], diagnostics: [] };
    const mtime = this.vault.mtime(path);
    if (isDrawingPath(path)) { entry.kind = 'drawing'; entry.drawing = parseDrawing(path, content, mtime); return entry; }
    if (path.endsWith('.md')) entry.preview = notePreview(content);
    // Parsed once: the frontmatter answers the attachment and song questions, the body everything below.
    const doc = parseDocument(content);
    const fm = doc.frontmatter.values as Record<string, unknown>;
    if (contentHasHelmKeys(content)) entry.noteRef = parseNoteRef(path, fm, mtime);
    // A song says so in its frontmatter; a `type: song` line in the body is just text.
    if (isSongFm(fm)) entry.song = parseSongNote(path, fm);
    const date = this.dateOfPath(path);
    const dl = [...content.matchAll(/!?\[\[([^\]|#]+?)(?:\.md)?(?:[|#][^\]]*)?\]\]/g)].map((m) => m[1]!.trim()).filter((t) => /\.(excalidraw|canvas)$/i.test(t)).map((t) => t.slice(t.lastIndexOf('/') + 1).replace(/\.(excalidraw|canvas)$/i, ''));
    if (dl.length > 0) entry.drawingLinks = [...new Set(dl)];
    const nlEarly = notesSectionLinks(content);
    if (nlEarly.length > 0) entry.noteLinks = nlEarly;

    if (isUnder(path, s.habitsFolder)) {
      const h = parseHabit(path, content);
      if (h) { entry.kind = 'habit'; entry.habit = h; return entry; }
    }
    const seen = new Map<string, number>();
    const derived = (text: string): string => { const n = seen.get(text.trim()) ?? 0; seen.set(text.trim(), n + 1); return derivedKey(path, n, text); };

    const period = this.periodOfPath(path);
    if (period !== undefined && !isProjectNote(doc)) {
      entry.kind = 'periodic';
      entry.period = period;
      const want = s.goalsHeading.replace(/^#+\s*/, '').trim().toLowerCase();
      const heading = doc.headings.find((h) => h.text.trim().toLowerCase() === want) ?? doc.headings.find((h) => /^(goals?|objectives?|okrs?)$/i.test(h.text.trim()));
      if (heading) {
        const { start, end } = sectionRange(doc, heading);
        const lists = period.kind === 'year' ? doc.headings.filter((h) => h.line > heading.line && h.line < end) : [];
        const above = new Map<number, Task>();
        for (const dt of doc.tasks) {
          if (dt.line < start || dt.line >= end) continue;
          const parent = dt.parentLine !== undefined ? above.get(dt.parentLine) : undefined;
          if (dt.depth > 0 && !parent) continue;
          const key = dt.task.id ?? derived(dt.task.text);
          const list = parent ? undefined : lists.filter((h) => h.line < dt.line).pop();
          const t: Task = { ...dt.task, key, path, line: dt.line, depth: dt.depth, childKeys: [], origin: 'goal', periodKey: dt.task.forPeriod ?? parent?.periodKey ?? period.key, ...(parent ? { parentKey: parent.key } : {}), ...(list ? { goalHeading: list.text.trim() } : {}) };
          above.set(dt.line, t);
          entry.tasks.push(t);
        }
      }
      return entry;
    }

    if (isProjectNote(doc)) {
      const parsed = parseProject(path, content, { ...(mtime !== undefined ? { mtime } : {}) });
      entry.kind = 'project';
      entry.project = parsed.project;
      entry.diagnostics.push(...parsed.diagnostics);
      const keyOfLine = new Map<number, string>();
      parsed.doc.tasks.forEach((dt, i) => {
        const key = dt.task.id ?? derived(dt.task.text);
        keyOfLine.set(dt.line, key);
        const phaseId = parsed.phaseOfTask.get(i);
        const phase = phaseId ? parsed.project.phases.find((p) => p.id === phaseId) : undefined;
        const task: Task = {
          ...dt.task, key, path, line: dt.line, depth: dt.depth, childKeys: [], origin: 'project',
          projectId: parsed.project.id, projectTitle: parsed.project.title,
        };
        if (phase) { task.phaseId = phase.id; task.phaseTitle = phase.title; phase.taskKeys.push(key); }
        else parsed.project.looseTaskKeys.push(key);
        if (dt.parentLine !== undefined) task.parentKey = keyOfLine.get(dt.parentLine);
        entry.tasks.push(task);
      });
      return entry;
    }

    const origin: TaskOrigin = date !== undefined ? 'daily' : path === s.inboxNote ? 'inbox' : 'note';
    entry.kind = date !== undefined ? 'daily' : origin === 'inbox' ? 'inbox' : 'note';
    if (date !== undefined) entry.date = date;
    const scan = date !== undefined ? findRegion(doc.lines, s) : { broken: false };
    if (scan.broken) entry.diagnostics.push({ severity: 'error', code: 'HELM-D01', message: 'Helm region has a start marker without an end marker; the note is read-only until fixed.', path });
    entry.hasRegion = scan.region !== undefined;
    if (date !== undefined) { const db = parseDaybook(doc, s.daybookHeading); entry.daybook = db.entries; if (db.heading !== -1) entry.daybookHeading = db.heading; entry.pictures = parseDayPictures(content); }
    const sectionOfLine = new Map<number, Section>();
    if (scan.region) for (const sec of ['habits', 'morning', 'afternoon', 'evening', 'anytime'] as Section[]) for (const l of scan.region.sections[sec].taskLines) sectionOfLine.set(l, sec);

    const keyOfLine = new Map<number, string>();
    const habitLines = new Map<number, HabitCompletion>();
    for (const dt of doc.tasks) {
      const sec = sectionOfLine.get(dt.line);
      // Sub-habit lines: indented straight under a habit's line (the song practised inside Guitar).
      const parentHabit = dt.parentLine !== undefined ? habitLines.get(dt.parentLine) : undefined;
      if (date !== undefined && parentHabit) {
        const { text, count } = splitItemCount(dt.task.text);
        if (text === '' && !dt.task.id) continue;
        entry.itemCompletions.push({ habitId: parentHabit.habitId, ...(dt.task.id?.startsWith('hsi-') ? { itemId: dt.task.id } : {}), text, count, date, path, line: dt.line, parentLine: parentHabit.line, state: dt.task.status === 'done' ? 'done' : dt.task.status === 'cancelled' ? 'skipped' : 'missed', ...(parentHabit.part ? { part: parentHabit.part } : {}) });
        continue;
      }
      // Habit lines: the Habits section, or a `hab-…` line inside a part of the day (one occurrence per part).
      if (date !== undefined && dt.task.id && (sec === 'habits' || (dt.task.id.startsWith('hab-') && (sec === 'morning' || sec === 'afternoon' || sec === 'evening')))) {
        const c: HabitCompletion = { habitId: dt.task.id, date, path, line: dt.line, state: dt.task.status === 'done' ? 'done' : dt.task.status === 'cancelled' ? 'skipped' : 'missed', ...(dt.task.text.trim() ? { text: dt.task.text.trim() } : {}), ...(sec !== 'habits' ? { part: sec } : {}) };
        entry.completions.push(c);
        if (dt.task.id.startsWith('hab-')) habitLines.set(dt.line, c);
        continue;
      }
      if (dt.task.text.trim() === '' && dt.task.unknown.length === 0) continue; // empty planner slot
      const isMirror = date !== undefined && dt.task.mirrorLink !== undefined;
      let key = dt.task.id ?? derived(dt.task.text);
      if (isMirror) key = `${key}@${date}`;
      keyOfLine.set(dt.line, key);
      const task: Task = { ...dt.task, key, path, line: dt.line, depth: dt.depth, childKeys: [], origin: isMirror ? 'daily-mirror' : origin };
      if (date !== undefined) { task.noteDate = date; task.section = sec ?? 'outside'; task.part = partOfLine(sec, dt.task.time, s); }
      if (isMirror && dt.task.id) task.mirrorOf = dt.task.id;
      if (dt.parentLine !== undefined) task.parentKey = keyOfLine.get(dt.parentLine);
      entry.tasks.push(task);
    }
    return entry;
  }

  /** Cross-file relations: children, parents, mirrors, project tree. */
  private link(): void {
    const tasks = new Map<string, Task>();
    const projects = new Map<string, Project>();
    const habits = new Map<string, Habit>();
    const goals = new Map<string, Goal>();
    let completions: HabitCompletion[] = [];
    const itemCompletions: HabitItemCompletion[] = [];
    const dailyNotes = new Map<IsoDate, DailyNoteInfo>();
    const diagnostics: Diagnostic[] = [];
    const tasksByPath = new Map<string, string[]>();

    const files = [...this.files.values()].sort((a, b) => a.path.localeCompare(b.path));
    for (const f of files) {
      diagnostics.push(...f.diagnostics);
      completions.push(...f.completions);
      itemCompletions.push(...f.itemCompletions);
      const keys: string[] = [];
      // A task whose id is already taken gets a key of its own. Its subtasks were keyed to the id back
      // when the file was parsed, so they have to be re-pointed at it — otherwise they hang themselves
      // on the first task carrying that id, in whatever other note it happens to live.
      const renamed = new Map<string, string>();
      for (const t of f.tasks) {
        const copy: Task = { ...t, childKeys: [] };
        if (tasks.has(copy.key)) {
          diagnostics.push({ severity: 'warning', code: 'HELM-T01', message: `Duplicate task id ${copy.key} (also in ${tasks.get(copy.key)!.path})`, path: f.path, line: t.line });
          // The suffix counts within this file, so another file may hold it already: take the next free one.
          let n = keys.length;
          while (tasks.has(`${copy.key}~${n}`)) n++;
          const next = `${copy.key}~${n}`;
          renamed.set(copy.key, next);
          copy.key = next;
        }
        tasks.set(copy.key, copy);
        keys.push(copy.key);
      }
      if (renamed.size > 0) for (const k of keys) { const t = tasks.get(k); if (t?.parentKey && renamed.has(t.parentKey)) t.parentKey = renamed.get(t.parentKey)!; }
      tasksByPath.set(f.path, keys);
      if (f.kind === 'project' && f.project) {
        const p = f.project;
        const fresh: Project = { ...p, childIds: [], phases: p.phases.map((ph) => ({ ...ph, taskKeys: [...ph.taskKeys] })), looseTaskKeys: [...p.looseTaskKeys] };
        delete fresh.parentId;
        if (projects.has(fresh.id)) diagnostics.push({ severity: 'warning', code: 'HELM-P04', message: `Duplicate project id ${fresh.id} (also ${projects.get(fresh.id)!.path})`, path: f.path });
        projects.set(fresh.id, fresh);
      } else if (f.kind === 'habit' && f.habit) {
        habits.set(f.habit.id, f.habit);
      } else if (f.kind === 'daily' && f.date) {
        dailyNotes.set(f.date, { path: f.path, date: f.date, hasRegion: f.hasRegion, regionBroken: f.diagnostics.some((d) => d.code === 'HELM-D01') });
      }
    }

    for (const t of tasks.values()) {
      if (t.origin === 'goal' && t.periodKey) goals.set(t.key, goalOf(t, t.periodKey));
    }
    for (const t of tasks.values()) {
      if (t.parentKey) tasks.get(t.parentKey)?.childKeys.push(t.key);
      if (t.origin === 'daily-mirror' && t.mirrorOf && !tasks.has(t.mirrorOf)) {
        diagnostics.push({ severity: 'warning', code: 'HELM-M01', message: `Mirror line points at unknown task ${t.mirrorOf}`, path: t.path, line: t.line });
      }
    }

    // Project tree.
    const byTitle = new Map<string, Project[]>();
    for (const p of projects.values()) {
      const k = p.title.toLowerCase();
      byTitle.set(k, [...(byTitle.get(k) ?? []), p]);
    }
    const byPath = new Map([...projects.values()].map((p) => [p.path, p]));
    // Only a folder note (`<Folder>/<Folder>.md`) can be an umbrella; a loose note in the projects folder cannot.
    const sortedByFolderDepth = [...projects.values()].filter((p) => p.folderNote).sort((a, b) => b.folder.length - a.folder.length);
    // Goals ↔ projects.
    const goalByText = new Map<string, Goal>();
    for (const g of goals.values()) { const k = g.text.trim().toLowerCase(); if (!g.nested || !goalByText.has(k)) goalByText.set(k, g); }
    const goalById = new Map<string, Goal>();
    for (const g of goals.values()) goalById.set(g.id, g);
    // A goal is part of the one it is nested under, else of the one its own `[goal:: …]` names.
    for (const g of goals.values()) {
      const t = tasks.get(g.key)!;
      const over = t.parentKey ? goals.get(t.parentKey) : t.goalId ? goalById.get(t.goalId) : undefined;
      if (!over || over === g) continue;
      let up: Goal | undefined = over;
      while (up && up !== g) up = up.parentId ? goalById.get(up.parentId) : undefined;
      if (up === g) continue;                                  // two goals naming each other
      g.parentId = over.id;
      if (t.parentKey) { g.nested = true; if (g.periodKey === over.periodKey) g.inside = true; }
    }
    for (const p of projects.values()) {
      if (!p.goalRef) continue;
      const g = goalById.get(p.goalRef) ?? goalByText.get(p.goalRef.trim().toLowerCase());
      if (g) { p.goalId = g.key; g.projectIds.push(p.id); }
      else diagnostics.push({ severity: 'info', code: 'HELM-G01', message: `goal "${p.goalRef}" not found in any yearly/quarterly/monthly note`, path: p.path });
    }
    for (const p of projects.values()) {
      let parent: Project | undefined;
      if (p.parentRef) {
        const ref = p.parentRef.replace(/\.md$/, '');
        const cands = byTitle.get(ref.toLowerCase()) ?? byTitle.get(baseName(ref).toLowerCase()) ?? [];
        if (cands.length === 1) parent = cands[0];
        else if (cands.length > 1) diagnostics.push({ severity: 'warning', code: 'HELM-P05', message: `parent "${p.parentRef}" matches ${cands.length} projects`, path: p.path });
        else parent = byPath.get(ref) ?? byPath.get(`${ref}.md`);
        if (!parent) diagnostics.push({ severity: 'info', code: 'HELM-P06', message: `parent "${p.parentRef}" not found`, path: p.path });
      }
      if (!parent && p.folder !== '') {
        for (const q of sortedByFolderDepth) {
          if (q.id !== p.id && q.folder !== '' && p.folder !== q.folder && isUnder(p.folder, q.folder)) { parent = q; break; }
        }
      }
      if (parent && parent.id !== p.id) {
        let cur: Project | undefined = parent;
        let cyc = false;
        const seen = new Set<string>([p.id]);
        while (cur) { if (seen.has(cur.id)) { cyc = true; break; } seen.add(cur.id); cur = cur.parentId ? projects.get(cur.parentId) : undefined; }
        if (!cyc) { p.parentId = parent.id; parent.childIds.push(p.id); }
      }
    }
    for (const p of projects.values()) p.childIds.sort((a, b) => projects.get(a)!.title.localeCompare(projects.get(b)!.title));

    const drawings = new Map<string, Drawing>();
    const notes = new Map<string, NoteRef>();
    for (const e of this.files.values()) { if (e.drawing) drawings.set(e.path, e.drawing); if (e.noteRef) notes.set(e.path, e.noteRef); }
    completions = withItemRule(completions, itemCompletions, habits);
    this.snapshot = { builtAt: Date.now(), tasks, projects, habits, goals, completions, itemCompletions, dailyNotes, diagnostics, tasksByPath, drawings, notes };
    // Every task's wikilinks, parsed once: both attachment passes look targets up here instead of
    // re-parsing 8,000 task lines for each of 400 drawings.
    this.tasksByLink = new Map();
    for (const t of this.snapshot.tasks.values()) {
      if (t.origin === 'daily-mirror') continue;
      for (const l of wikilinksIn(t.text)) {
        const k = l.toLowerCase();
        const arr = this.tasksByLink.get(k);
        if (arr) arr.push(t.key); else this.tasksByLink.set(k, [t.key]);
      }
    }
    this.phaseIds = new Set([...this.snapshot.projects.values()].flatMap((p) => p.phases.map((ph) => ph.id)));
    this.attachDrawings();
    this.attachNotes();
  }

  /** Lower-cased wikilink target → keys of the tasks whose text links it, in snapshot order. Rebuilt by link(). */
  private tasksByLink = new Map<string, string[]>();
  /** Every phase id in the snapshot. Rebuilt by link(). */
  private phaseIds = new Set<string>();

  /* ── Drawings ↔ tasks / projects / days / periods ───────────────────── */

  private attachments = new Map<string, { taskKeys: Set<string>; projectIds: Set<string>; dates: Set<IsoDate>; periodKeys: Set<string>; habitIds: Set<string>; phaseIds: Set<string> }>();

  private attachDrawings(): void {
    const snap = this.snapshot;
    this.attachments = new Map();
    if (snap.drawings.size === 0) return;
    const byTitle = new Map<string, Drawing[]>();
    for (const d of snap.drawings.values()) byTitle.set(d.title.toLowerCase(), [...(byTitle.get(d.title.toLowerCase()) ?? []), d]);
    const att = (d: Drawing) => { let a = this.attachments.get(d.path); if (!a) { a = { taskKeys: new Set(), projectIds: new Set(), dates: new Set(), periodKeys: new Set(), habitIds: new Set(), phaseIds: new Set() }; this.attachments.set(d.path, a); } return a; };
    const projectsByTitle = new Map<string, Project>();
    for (const p of snap.projects.values()) { projectsByTitle.set(p.title.toLowerCase(), p); projectsByTitle.set(baseName(p.path).toLowerCase(), p); }
    const projectsByFolder = [...snap.projects.values()].filter((p) => p.folder !== '').sort((a, b) => b.folder.length - a.folder.length);
    const dailyTitleFormat = this.dailyFormat().slice(this.dailyFormat().lastIndexOf('/') + 1);
    const dateByTitle = new Map<string, IsoDate>();
    for (const d of snap.dailyNotes.keys()) dateByTitle.set(formatDate(d, dailyTitleFormat).toLowerCase(), d);
    const taskById = new Map<string, string>();
    for (const t of snap.tasks.values()) if (t.id && t.origin !== 'daily-mirror') taskById.set(t.id, t.key);
    const periodOfText = (s: string): string | undefined => { const m = /^(\d{4}(?:-Q[1-4]|-\d{2}|-W\d{2})?)(?![\w-])/i.exec(s.trim()); return m ? m[1]!.toUpperCase() : undefined; };
    const dateOfTitlePrefix = (title: string): IsoDate | undefined => {
      const t = title.toLowerCase();
      for (const [dt, date] of dateByTitle) if (t === dt || t.startsWith(dt + ' ') || t.startsWith(dt + ' —') || t.startsWith(dt + ' -') || t.startsWith(dt + '_')) return date;
      const direct = parseDateFromPath(title, dailyTitleFormat);
      return direct;
    };
    for (const d of snap.drawings.values()) {
      const a = att(d);
      for (const id of [...d.taskIds, ...d.mentionedTaskIds]) { const k = taskById.get(id); if (k) a.taskKeys.add(k); }
      for (const ref of d.projectRefs) { const p = snap.projects.get(ref) ?? projectsByTitle.get(ref.toLowerCase()); if (p) a.projectIds.add(p.id); }
      for (const date of d.dates) a.dates.add(date);
      for (const k of d.periodKeys) { const pk = periodOfText(k); if (pk) a.periodKeys.add(pk); }
      for (const hid of d.habitIds) if (snap.habits.has(hid)) a.habitIds.add(hid);
      for (const pid of d.phaseIds) if (this.phaseIds.has(pid)) a.phaseIds.add(pid);
      // Where it lives.
      const owner = projectsByFolder.find((p) => isUnder(d.path, p.folder));
      if (owner) a.projectIds.add(owner.id);
      // What it is called.
      const byDate = dateOfTitlePrefix(d.title);
      if (byDate) a.dates.add(byDate);
      const byPeriod = periodOfText(d.title);
      if (byPeriod && !byDate) a.periodKeys.add(byPeriod);
      // Tasks whose text links the drawing, by its title or its title with the .excalidraw suffix.
      const title = d.title.toLowerCase();
      for (const k of this.tasksByLink.get(title) ?? []) a.taskKeys.add(k);
      for (const k of this.tasksByLink.get(`${title}.excalidraw`) ?? []) a.taskKeys.add(k);
      // What it says.
      for (const l of d.links) {
        const p = projectsByTitle.get(l.toLowerCase()); if (p) a.projectIds.add(p.id);
        const dt = dateByTitle.get(l.toLowerCase()); if (dt) a.dates.add(dt);
        const pk = periodOfText(l); if (pk && pk.length === l.trim().length) a.periodKeys.add(pk);
      }
    }
    // Who embeds it.
    for (const e of this.files.values()) {
      if (!e.drawingLinks) continue;
      for (const t of e.drawingLinks) for (const d of byTitle.get(t.toLowerCase()) ?? []) {
        const a = att(d);
        if (e.kind === 'daily' && e.date) a.dates.add(e.date);
        else if (e.kind === 'periodic' && e.period) a.periodKeys.add(e.period.key);
        else if (e.kind === 'project' && e.project) a.projectIds.add(e.project.id);
        else if (e.kind === 'habit' && e.habit) a.habitIds.add(e.habit.id);
      }
    }
  }

  /** Paths of notes that embed or link a drawing by title. */
  filesEmbedding(title: string): string[] {
    const t = title.toLowerCase();
    return [...this.files.values()].filter((e) => e.drawingLinks?.some((x) => x.toLowerCase() === t)).map((e) => e.path);
  }

  private noteAttachments = new Map<string, { taskKeys: Set<string>; projectIds: Set<string>; dates: Set<IsoDate>; periodKeys: Set<string>; habitIds: Set<string>; phaseIds: Set<string> }>();

  /** Notes ↔ targets: frontmatter keys, task-text links, and links under a Notes heading of the target's note. */
  private attachNotes(): void {
    const snap = this.snapshot;
    this.noteAttachments = new Map();
    const att = (path: string) => { let a = this.noteAttachments.get(path); if (!a) { a = { taskKeys: new Set(), projectIds: new Set(), dates: new Set(), periodKeys: new Set(), habitIds: new Set(), phaseIds: new Set() }; this.noteAttachments.set(path, a); } return a; };
    const projectsByTitle = new Map<string, Project>();
    for (const p of snap.projects.values()) { projectsByTitle.set(p.title.toLowerCase(), p); projectsByTitle.set(baseName(p.path).toLowerCase(), p); }
    const taskById = new Map<string, string>();
    for (const t of snap.tasks.values()) if (t.id && t.origin !== 'daily-mirror') taskById.set(t.id, t.key);
    const isOwnNote = (path: string): boolean => { const e = this.files.get(path); return !!e && (e.kind === 'project' || e.kind === 'daily' || e.kind === 'periodic' || e.kind === 'habit' || e.kind === 'inbox'); };
    for (const n of snap.notes.values()) {
      const a = att(n.path);
      for (const id of n.taskIds) { const k = taskById.get(id); if (k) a.taskKeys.add(k); }
      for (const ref of n.projectRefs) { const p = snap.projects.get(ref) ?? projectsByTitle.get(ref.toLowerCase()); if (p) a.projectIds.add(p.id); }
      for (const d of n.dates) a.dates.add(d);
      for (const k of n.periodKeys) a.periodKeys.add(k.toUpperCase());
      for (const hid of n.habitIds) if (snap.habits.has(hid)) a.habitIds.add(hid);
      for (const pid of n.phaseIds) if (this.phaseIds.has(pid)) a.phaseIds.add(pid);
    }
    // Where it lives: a plain note inside a project's own folder belongs to that project — the deepest
    // one, so a note in a sub-project's folder is the sub-project's, not the umbrella's. Only folder
    // projects (`Band Practice/Band Practice.md`) count: a loose project note sitting in the projects
    // folder would otherwise claim every stray note next to it.
    const ownFolders = [...snap.projects.values()].filter((p) => p.folderNote && p.folder !== '').sort((a, b) => b.folder.length - a.folder.length);
    for (const e of this.files.values()) {
      if (e.kind !== 'note' || !e.path.endsWith('.md') || isDrawingPath(e.path) || this.excluded(e.path)) continue;
      const owner = ownFolders.find((p) => isUnder(e.path, p.folder));
      if (owner) att(e.path).projectIds.add(owner.id);
    }
    // Task text links a note (the same parse pass as the drawings use).
    for (const [l, keys] of this.tasksByLink) {
      if (/\.(excalidraw|canvas)$/i.test(l)) continue;
      const path = this.allNoteTitles.get(l);
      if (path && !isOwnNote(path)) for (const k of keys) att(path).taskKeys.add(k);
    }
    // Links under a Notes heading of a project / daily / periodic note.
    for (const e of this.files.values()) {
      if (!e.noteLinks) continue;
      for (const l of e.noteLinks) {
        const path = this.allNoteTitles.get(l.toLowerCase());
        if (!path || isOwnNote(path)) continue;
        const a = att(path);
        if (e.kind === 'daily' && e.date) a.dates.add(e.date);
        else if (e.kind === 'periodic' && e.period) a.periodKeys.add(e.period.key.toUpperCase());
        else if (e.kind === 'project' && e.project) a.projectIds.add(e.project.id);
        else if (e.kind === 'habit' && e.habit) a.habitIds.add(e.habit.id);
      }
    }
  }

  /** Notes attached to a target, newest first. Unindexed notes reached by links come back with just path and title. */
  notesFor(target: DrawingTarget): NoteRef[] {
    const out: NoteRef[] = [];
    for (const [path, a] of this.noteAttachments) {
      const hit = target.kind === 'task' ? a.taskKeys.has(target.key) || (target.id !== undefined && [...a.taskKeys].some((k) => this.snapshot.tasks.get(k)?.id === target.id))
        : target.kind === 'project' ? a.projectIds.has(target.id)
        : target.kind === 'date' ? a.dates.has(target.date)
        : target.kind === 'habit' ? a.habitIds.has(target.id)
        : target.kind === 'phase' ? a.phaseIds.has(target.id)
        : a.periodKeys.has(target.key.toUpperCase());
      if (!hit) continue;
      out.push(this.snapshot.notes.get(path) ?? { path, title: noteTitle(path), taskIds: [], projectRefs: [], dates: [], periodKeys: [], habitIds: [], phaseIds: [], ...(this.vault.mtime(path) !== undefined ? { mtime: this.vault.mtime(path) } : {}) });
    }
    return out.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
  }

  /** What a note holds, when Helm has read it (notes outside its folders, reached by a link, have none). */
  notePreview(path: string): NotePreview | undefined { return this.files.get(path)?.preview; }

  /**
   * The folder that holds an item's own notes and drawings: a project's (or a phase's project's) folder,
   * when the project has one of its own. What lives there is attached by where it sits.
   */
  attachmentHome(target: DrawingTarget): { folder: string; title: string } | undefined {
    const project = target.kind === 'project' ? this.project(target.id) : target.kind === 'phase' ? this.project(target.projectId) : undefined;
    return project?.folderNote ? { folder: this.projectFolderOf(project), title: project.title } : undefined;
  }

  /** Whether a note is a song (Maestro's `type: song`). */
  isSongNote(path: string): boolean { return this.files.get(path)?.song !== undefined; }

  /** Titles of every markdown note in the vault (for `[[` completion), drawings included by their bare title. */
  noteTitles(): string[] {
    const out = new Set<string>();
    for (const p of this.allNoteTitles.values()) out.add(noteTitle(p));
    for (const d of this.snapshot.drawings.values()) out.add(d.kind === 'canvas' ? `${d.title}.canvas` : `${d.title}.excalidraw`);
    return [...out].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Every markdown note that can be attached to something: anything in the vault except drawings and
   * daily notes (a day is attached to as a day). Project, periodic and habit notes count — plenty of
   * people keep real content in them — and carry their kind so a picker can say what they are.
   */
  linkableNotes(): { path: string; title: string; kind?: FileKind }[] {
    const out: { path: string; title: string; kind?: FileKind }[] = [];
    for (const p of this.allNoteTitles.values()) {
      if (isDrawingPath(p)) continue;
      const kind = this.files.get(p)?.kind;
      if (kind === 'daily' || kind === 'drawing' || this.dateOfPath(p) !== undefined) continue; // a day is attached to as a day, parsed or not
      out.push({ path: p, title: noteTitle(p), ...(kind && kind !== 'note' ? { kind } : {}) });
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  /** The vault path a `[[link]]` target points at (`Ode to Joy`, `Songs/Ode to Joy`), if the note exists. */
  notePathOfLink(link: string, from = ''): string | undefined {
    const l = link.split('#')[0]!.trim();
    if (!l) return undefined;
    const viaVault = this.vault.resolveLink?.(l, from);
    if (viaVault) return viaVault;
    const asPath = l.endsWith('.md') ? l : `${l}.md`;
    if (this.files.has(asPath)) return asPath;
    return this.allNoteTitles.get(noteTitle(asPath).toLowerCase());
  }

  /** The `[[links]]` under a note's own Notes heading (a project's song, say), whether or not they resolve yet. */
  noteLinksOf(path: string): string[] {
    return this.files.get(path)?.noteLinks ?? [];
  }

  /** Paths of notes whose Notes heading links a note by title. */
  filesLinkingNote(title: string): string[] {
    const t = title.toLowerCase();
    return [...this.files.values()].filter((e) => e.noteLinks?.some((x) => x.toLowerCase() === t)).map((e) => e.path);
  }

  allDrawings(): Drawing[] { return [...this.snapshot.drawings.values()].sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)); }

  /** Whether a drawing is attached to anything at all (by frontmatter, folder, name or link). */
  isAttachedDrawing(path: string): boolean {
    const a = this.attachments.get(path);
    return a !== undefined && (a.taskKeys.size + a.projectIds.size + a.dates.size + a.periodKeys.size + a.habitIds.size + a.phaseIds.size) > 0;
  }

  /** Drawings attached to a task (by key), project (by id), day or period. Newest first. */
  drawingsFor(target: DrawingTarget): Drawing[] {
    const out: Drawing[] = [];
    for (const d of this.snapshot.drawings.values()) {
      const a = this.attachments.get(d.path);
      if (!a) continue;
      const hit = target.kind === 'task' ? a.taskKeys.has(target.key) || (target.id !== undefined && [...a.taskKeys].some((k) => this.snapshot.tasks.get(k)?.id === target.id))
        : target.kind === 'project' ? a.projectIds.has(target.id)
        : target.kind === 'date' ? a.dates.has(target.date)
        : target.kind === 'habit' ? a.habitIds.has(target.id)
        : target.kind === 'phase' ? a.phaseIds.has(target.id)
        : a.periodKeys.has(target.key.toUpperCase());
      if (hit) out.push(d);
    }
    return out.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
  }

  /* ── Queries ─────────────────────────────────────────────────────────── */

  task(key: string): Task | undefined { return this.snapshot.tasks.get(key); }
  /** The task carrying this 🆔, ignoring the copy mirrored onto a day. */
  /**
   * The task carrying this id. Two notes can end up holding the same id — a day that was moved on
   * leaves a “forwarded” record behind — so a live line always wins over a closed record, and the
   * record is only returned when there is nothing else.
   */
  /** The diary of a day. Empty when the day has no note, or no daybook heading in it. */
  /** The day's pictures whose files are really there; an embed of a missing file is not a picture yet. */
  dayPictures(date: IsoDate): { kind: DayPictureKind; path: string }[] {
    const from = this.dailyPath(date);
    if (!from) return [];
    return (this.files.get(from)?.pictures ?? []).flatMap(({ kind, link }) => { const path = this.vault.resolveLink?.(link, from); return path ? [{ kind, path }] : []; });
  }

  /** Every day that has this picture, oldest first: what flipping from one comic to the next walks through. */
  pictureDays(kind: DayPictureKind): { date: IsoDate; path: string }[] {
    const days: { date: IsoDate; path: string }[] = [];
    for (const e of this.files.values()) {
      if (e.kind !== 'daily' || !e.date || !e.pictures?.some((p) => p.kind === kind)) continue;
      const path = this.dayPictures(e.date).find((p) => p.kind === kind)?.path;
      if (path) days.push({ date: e.date, path });
    }
    return days.sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Whether a daily note shows this file as one of its pictures. */
  isDayPicture(path: string): boolean {
    for (const e of this.files.values()) {
      if (e.kind === 'daily' && e.date && e.pictures?.length && this.dayPictures(e.date).some((p) => p.path === path)) return true;
    }
    return false;
  }

  daybook(date: IsoDate): DaybookEntry[] {
    const path = this.dailyPath(date);
    return (path ? this.files.get(path)?.daybook : undefined) ?? [];
  }

  /** The line of the day's diary heading, or undefined when the note has none (or does not exist). */
  daybookHeadingLine(date: IsoDate): number | undefined {
    return this.files.get(this.dailyPath(date))?.daybookHeading;
  }

  taskById(id: string): Task | undefined {
    let record: Task | undefined;
    for (const t of this.snapshot.tasks.values()) {
      if (t.id !== id || t.origin === 'daily-mirror') continue;
      if (t.status !== 'forwarded' && t.status !== 'cancelled') return t;
      record ??= t;
    }
    return record;
  }
  project(id: string): Project | undefined { return this.snapshot.projects.get(id); }
  projectByTitle(title: string): Project | undefined {
    const t = title.trim().toLowerCase().replace(/^\[\[|\]\]$/g, '').split('|')[0]!;
    for (const p of this.snapshot.projects.values()) if (p.title.toLowerCase() === t || baseName(p.path).toLowerCase() === t || p.path.toLowerCase() === t || p.path.toLowerCase() === `${t}.md`) return p;
    return undefined;
  }
  allTasks(): Task[] { return [...this.snapshot.tasks.values()]; }
  allProjects(): Project[] { return [...this.snapshot.projects.values()]; }
  allHabits(): Habit[] { return [...this.snapshot.habits.values()]; }
  /** Every goal that stands on its own. The parts inside a goal are found through it (`stepsOf`) or by key. */
  allGoals(): Goal[] { return [...this.snapshot.goals.values()].filter((g) => !g.inside); }
  goal(key: string): Goal | undefined { return this.snapshot.goals.get(key); }
  tasksInFile(path: string): Task[] { return (this.snapshot.tasksByPath.get(path) ?? []).map((k) => this.snapshot.tasks.get(k)!).filter(Boolean); }
  mirrorsOf(sourceKey: string): Task[] { return this.allTasks().filter((t) => t.origin === 'daily-mirror' && t.mirrorOf === sourceKey); }
  fileKind(path: string): FileKind | undefined { return this.files.get(path)?.kind; }

  /** Every song note in the vault, by title. */
  songs(): SongNote[] {
    const out: SongNote[] = [];
    for (const f of this.files.values()) if (f.song) out.push(f.song);
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  /** The song a link points at, when it points at one. */
  song(titleOrPath: string): SongNote | undefined {
    const want = titleOrPath.replace(/\.md$/, '').trim().toLowerCase();
    for (const f of this.files.values()) {
      if (!f.song) continue;
      const base = f.path.slice(f.path.lastIndexOf('/') + 1).replace(/\.md$/, '').toLowerCase();
      if (base === want || f.song.title.toLowerCase() === want || f.path.toLowerCase().replace(/\.md$/, '') === want) return f.song;
    }
    return undefined;
  }
  projectFolderOf(p: Project): string { return p.folder || folderOf(p.path); }
  hasFile(path: string): boolean { return this.files.has(path); }
}

export /** A goal line read as a goal. */
function goalOf(t: Task, periodKey: string): Goal {
  const group = groupName(t.goalHeading);
  return {
    id: t.id ?? t.key, key: t.key, text: t.text, periodKey, status: t.status, path: t.path, line: t.line, projectIds: [],
    cadence: parsePeriod(periodKey)?.kind === 'year' ? cadenceOf(t.goalHeading) : 'once', target: goalTarget(t.text), ...(group ? { group } : {}), ...(t.habitId ? { habitId: t.habitId } : {}),
    ...(t.start ? { start: t.start } : {}), ...(t.due ? { due: t.due } : {}), ...(t.done ? { done: t.done } : {}),
    ...(t.scheduled ? { scheduled: t.scheduled } : {}),
  };
}

function emptySnapshot(): Snapshot {
  return { builtAt: 0, tasks: new Map(), projects: new Map(), habits: new Map(), goals: new Map(), completions: [], itemCompletions: [], dailyNotes: new Map(), diagnostics: [], tasksByPath: new Map(), drawings: new Map(), notes: new Map() };
}

/** Is this frontmatter a song's? Maestro writes `type: song`, sometimes as a list. */
function isSongFm(fm: Record<string, unknown> | undefined): boolean {
  if (!fm) return false;
  const t = fm['type'];
  const v = Array.isArray(t) ? t[0] : t;
  return typeof v === 'string' && v.trim().toLowerCase() === 'song';
}

/** Read what a song note says about itself. Anything missing is simply not shown. */
function parseSongNote(path: string, fm: Record<string, unknown>): SongNote {
  const one = (k: string): string | undefined => {
    const v = fm[k];
    const raw = Array.isArray(v) ? v[0] : v;
    const s = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
    return s === '' ? undefined : s;
  };
  const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
  const tempo = Number(one('tempo'));
  return {
    path,
    title: one('title') ?? base,
    ...(one('artist') ?? one('composer') ? { artist: (one('artist') ?? one('composer'))! } : {}),
    ...(one('key') ? { key: one('key')! } : {}),
    ...(Number.isFinite(tempo) && tempo > 0 ? { tempo } : {}),
    ...(one('time') ? { time: one('time')! } : {}),
    ...(one('status') ? { status: one('status')! } : {}),
  };
}

/**
 * A habit line counts as done once enough of its sub-habits are ticked under it, even when the parent
 * box itself was left open — ticking the songs in the note by hand is doing Guitar.
 */
export function withItemRule(completions: HabitCompletion[], items: HabitItemCompletion[], habits: Map<string, Habit>): HabitCompletion[] {
  if (items.length === 0) return completions;
  const doneUnder = new Map<string, Set<string>>();
  for (const it of items) {
    if (it.state !== 'done') continue;
    const k = `${it.path}|${it.parentLine}`;
    (doneUnder.get(k) ?? doneUnder.set(k, new Set()).get(k)!).add(it.itemId ?? `t:${it.text.toLowerCase()}`);
  }
  return completions.map((c) => {
    if (c.state === 'done') return c;
    const h = habits.get(c.habitId);
    const n = doneUnder.get(`${c.path}|${c.line}`)?.size ?? 0;
    if (!h || n === 0) return c;
    return n >= itemsNeeded(h) ? { ...c, state: 'done' } : c;
  });
}
