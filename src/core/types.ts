/**
 * Helm domain model. Pure types — nothing here imports Obsidian.
 *
 * Markdown is the source of truth. Everything in this file is a *reading* of
 * markdown lines; nothing is stored anywhere else.
 */
import type { CalendarColors } from './eventColor';

export type IsoDate = string; // YYYY-MM-DD

export type TaskStatus = 'todo' | 'doing' | 'done' | 'cancelled' | 'forwarded' | 'waiting';

export type Priority = 'highest' | 'high' | 'medium' | 'normal' | 'low' | 'lowest';

export type ProjectStatus = 'idea' | 'planned' | 'not-started' | 'active' | 'on-hold' | 'done' | 'cancelled' | 'archived';
export type ProjectPriority = 'low' | 'normal' | 'medium' | 'high' | 'urgent' | 'critical';

export interface Recurrence {
  raw: string;
  parsed: boolean;
  frequency?: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval?: number;
  weekdays?: number[]; // ISO 1..7
  monthDays?: number[];
  whenDone?: boolean;
}

export interface TimeBlock {
  start: string; // HH:MM
  end?: string;
}

export interface UnknownToken {
  raw: string;
  offset: number;
}

/** One parsed `- [ ]` line. */
export interface TaskLine {
  marker: string;
  status: TaskStatus;
  text: string; // human text incl. inline #tags, without metadata
  tags: string[];
  id?: string;
  priority: Priority;
  created?: IsoDate;
  start?: IsoDate;
  scheduled?: IsoDate;
  due?: IsoDate;
  done?: IsoDate;
  cancelled?: IsoDate;
  recurrence?: Recurrence;
  blockedBy: string[];
  effortMinutes?: number;
  effortRaw?: string;
  /** `📈 40%` — how far along a task is, 0–100. Only meaningful while it is open. */
  progress?: number;
  /** `🔗 [[Project]]` — this line mirrors a project task. */
  mirrorLink?: string;
  time?: TimeBlock;
  /**
   * `[moved from:: 2026-09-01 10:00 - 11:00]` — one turn of a repeating task, moved on its own. The date
   * (and time) it stands for in the series, so the next turn is counted from there, the day it left is
   * not filled in again, and the move never drags the rest of the series along.
   */
  movedFrom?: { date: IsoDate; time?: TimeBlock };
  /** `[goal:: gol-…]` — the goal this task counts towards. */
  goalId?: string;
  /** `[habit:: hab-…]` — on a daily goal: the habit that keeps its score. */
  habitId?: string;
  /** `[for:: 2027-Q3]` — on a goal: the period it is planned for, when that is not the note it is written in. */
  forPeriod?: string;
  unknown: UnknownToken[];
  raw: { indent: string; bullet: string; eol: string; line: string };
}

export type TaskOrigin = 'project' | 'daily' | 'daily-mirror' | 'inbox' | 'note' | 'goal';

export interface Task extends TaskLine {
  /** Stable key: the `🆔` when present, else derived from path+line+text. */
  key: string;
  /** Not a task at all: an event from a calendar feed, drawn on the grid read-only. Never in the index. */
  external?: { feedId: string; feed: string; color?: string; location?: string };
  path: string;
  line: number; // 0-based
  depth: number;
  parentKey?: string;
  childKeys: string[];
  origin: TaskOrigin;
  projectId?: string;
  projectTitle?: string;
  phaseId?: string;
  phaseTitle?: string;
  /** For daily-note lines: the note's date. */
  noteDate?: IsoDate;
  /** For daily-note lines: which Helm section the line sits in. */
  section?: 'habits' | 'morning' | 'afternoon' | 'evening' | 'anytime' | 'outside';
  /** For lines on a day: the part of the day (by section, else by time block). */
  part?: 'morning' | 'afternoon' | 'evening' | 'anytime';
  /** For a mirror line: the key of the source task if resolved. */
  mirrorOf?: string;
  /** For a goal line: the period it is for (`[for:: …]`, else the periodic note it lives in). */
  periodKey?: string;
  /** For a goal line in a yearly note: the sub-heading it sits under, as written. */
  goalHeading?: string;
}

/** How often a goal counts: every day (through a habit), a number of times every week to half year, or once. */
export type GoalCadence = 'day' | 'week' | 'month' | 'quarter' | 'half' | 'once';

/** A goal is a checkbox line under the Goals heading of a periodic note; one nested under another is its sub-goal. */
export interface Goal {
  id: string; // 🆔 gol-… or the task's derived key
  key: string; // task key in the snapshot
  text: string;
  /** The period it is for. */
  periodKey: string;
  status: TaskStatus;
  path: string;
  line: number;
  projectIds: string[];
  cadence: GoalCadence;
  /** The list it is on in a yearly note (`Every month`, `Travel`); undefined for the period's own list. */
  group?: string;
  /** The goal this is a part of: the line it is nested under, or the one its `[goal:: …]` names. */
  parentId?: string;
  /** Nested under its parent in the note. */
  nested?: boolean;
  /** Nested and for the same period as its parent: it is shown there, and never as a goal of its own. */
  inside?: boolean;
  /** A sub-goal's day (`⏳`). */
  scheduled?: IsoDate;
  /** How many times it asks for: per week, month… for one that repeats, in total for the others. */
  target: number;
  habitId?: string;
  /** Not before / by. */
  start?: IsoDate;
  due?: IsoDate;
  done?: IsoDate;
}

export interface Phase {
  id: string; // `${projectId}#${slug}`
  projectId: string;
  title: string;
  slug: string;
  order: number;
  due?: IsoDate;
  headingLine: number;
  startLine: number; // first body line
  endLine: number; // exclusive
  taskKeys: string[];
  /** Web links written under the phase heading. */
  links: { url: string; label: string }[];
}

export interface Project {
  id: string;
  title: string;
  path: string;
  folder: string;
  status: ProjectStatus;
  priority: ProjectPriority;
  area?: string;
  start?: IsoDate;
  due?: IsoDate;
  parentRef?: string;
  parentId?: string;
  childIds: string[];
  /** Horizon this project is bound to: 2026 · 2026-Q3 · 2026-08. */
  period?: string;
  /** Goal this project serves: a goal id, or its text / [[link]] as written. */
  goalRef?: string;
  goalId?: string;
  /** True when the note is `<Folder>/<Folder>.md` — only those can be umbrellas. */
  folderNote: boolean;
  tags: string[];
  /** Addresses listed under `## Links` in the project note. */
  links: { url: string; label: string }[];
  /** Ids of tasks listed under `## Related tasks`: referenced, not owned — they do not count as the project's work. */
  relatedTaskIds: string[];
  /** Kept at the top of the list. */
  pinned?: boolean;
  /** Where you dragged it: lower comes first. Projects without one keep the usual order, after those with one. */
  order?: number;
  /** The kind of work this is: `music`, `writing`, `exam`, `client` — anything but a plain project. */
  profile?: string;
  /** Who and how, when this project's profile is not enough on its own. */
  profilePeople?: string[];
  profileModes?: string[];
  phases: Phase[];
  looseTaskKeys: string[];
  /** Line index of the `## Tasks` heading if present. */
  tasksHeadingLine?: number;
  frontmatterEndLine: number; // exclusive; 0 when absent
  mtime?: number;
}

export interface Habit {
  id: string;
  title: string;
  path: string;
  schedule: Recurrence;
  active: boolean;
  targetPerWeek?: number;
  graceDays: number;
  /** Emoji shown before the habit name. */
  icon?: string;
  /** Vault path of an image icon (e.g. a 256×256 PNG). */
  iconImage?: string;
  /** Parts of the day the habit is done in; empty = once a day, tracked in the Habits section. */
  parts?: HabitPart[];
  /** Accent colour (one of HABIT_COLORS); unset → picked from the habit id. */
  color?: HabitColor;
  /** The day the habit started; earlier days are not counted as missed. */
  created?: IsoDate;
  /** Earlier definitions, oldest first: the schedule (and parts) in force up to and including `until`. */
  history?: { until: IsoDate; schedule: Recurrence; parts?: HabitPart[] }[];
  /** Spans the habit was paused; an open span (no `to`) is the current pause. Days inside are not due. */
  pauses?: { from: IsoDate; to?: IsoDate }[];
  /** No habit note any more — reconstructed from the ticks left in daily notes. */
  removed?: boolean;
  /** Sub-habits (the songs under Guitar): active ones in note order, then retired ones. */
  items?: HabitItem[];
  /** Distinct sub-habits that make an occurrence count as done; 0 = every active one. Default 1. */
  itemsPerDay?: number;
  /** The groups sub-habits are sorted into (a key, a scale, a part of the day), in the order shown. */
  itemGroups?: string[];
  /** What you mean to practise on one day: sub-habit ids, kept apart from what was logged. */
  itemPlan?: { date: IsoDate; items: string[] };
}

/** One sub-habit of a habit: what is practised inside it on a day. */
export interface HabitItem {
  id: string;
  title: string;
  /** Learned or shelved: no longer offered, its history kept. */
  retired?: boolean;
  /** The group it sits in (one of the habit's `itemGroups`); undefined = no group. */
  group?: string;
  /** What it is about, in order: notes and drawings in the vault (`[[Ode to Joy]]`), web addresses (`https://…`). Undefined = none. */
  links?: string[];
}

/** A sub-habit line under a habit's line in a daily note. */
export interface HabitItemCompletion {
  habitId: string;
  /** The sub-habit's id; undefined for a hand-typed line without one (matched to an item by title). */
  itemId?: string;
  /** The line's text without the `×N` count. */
  text: string;
  /** Repetitions that day (`×N`), 1 when unmarked. */
  count: number;
  date: IsoDate;
  path: string;
  line: number;
  /** The parent habit line's line number. */
  parentLine: number;
  state: 'done' | 'skipped' | 'missed';
  /** The occurrence it sits under (undefined = the day-level line). */
  part?: HabitPart;
}

export type HabitColor = 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'pink';
export const HABIT_COLORS: HabitColor[] = ['green', 'blue', 'purple', 'orange', 'cyan', 'pink', 'yellow', 'red'];
/** Obsidian's default accent values, for themes that do not define --color-*. */
export const HABIT_COLOR_HEX: Record<HabitColor, string> = { green: '#08b94e', blue: '#086ddd', purple: '#7852ee', orange: '#ec7500', cyan: '#00bfbc', pink: '#d53984', yellow: '#e0ac00', red: '#e93147' };

export type HabitPart = 'morning' | 'afternoon' | 'evening';
export const HABIT_PARTS: HabitPart[] = ['morning', 'afternoon', 'evening'];

export interface HabitCompletion {
  habitId: string;
  date: IsoDate;
  path: string;
  line: number;
  state: 'done' | 'skipped' | 'missed';
  /** Which occurrence of the day this line is; undefined = the day-level line in the Habits section. */
  part?: HabitPart;
  /** The line's text (icon and title as written that day) — the only trace of a habit whose note is gone. */
  text?: string;
}

export interface Diagnostic {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  path: string;
  line?: number;
}

export interface DailyNoteInfo {
  path: string;
  date: IsoDate;
  hasRegion: boolean;
  regionBroken: boolean;
}

/** The whole parsed vault, rebuilt from markdown at any time. */
/** What a drawing can be attached to. */
export type DrawingTarget =
  | { kind: 'task'; key: string; id?: string; title: string }
  | { kind: 'project'; id: string; title: string }
  | { kind: 'date'; date: IsoDate; title: string }
  | { kind: 'period'; key: string; title: string }
  | { kind: 'habit'; id: string; title: string }
  | { kind: 'phase'; id: string; projectId: string; title: string };

export interface Snapshot {
  builtAt: number;
  tasks: Map<string, Task>;
  projects: Map<string, Project>;
  habits: Map<string, Habit>;
  goals: Map<string, Goal>;
  completions: HabitCompletion[];
  /** Sub-habit lines (indented under a habit's line). */
  itemCompletions: HabitItemCompletion[];
  dailyNotes: Map<IsoDate, DailyNoteInfo>;
  diagnostics: Diagnostic[];
  /** path -> keys of tasks in that file, in line order. */
  tasksByPath: Map<string, string[]>;
  /** Excalidraw / canvas drawings by path. */
  drawings: Map<string, import('./drawing').Drawing>;
  /** Notes attached to tasks / projects / days / periods, by path. */
  notes: Map<string, import('./noteRef').NoteRef>;
}

export interface HelmSettings {
  projectsFolder: string;
  habitsFolder: string;
  inboxNote: string;
  /** The heading a day's diary lives under. */
  daybookHeading: string;
  /** The command that runs Claude for the “Plan with AI” button; empty turns it off. */
  claudeCommand: string;
  /** The longest single stretch of work, and the rests around it. */
  focusMaxMinutes: number;
  focusMinMinutes: number;
  breakMinutes: number;
  longBreakMinutes: number;
  blocksBeforeLongBreak: number;
  dailyNoteFolder: string; // empty → read Obsidian's daily-notes config
  dailyNoteFormat: string; // empty → read Obsidian's daily-notes config
  dailyNoteTemplate: string;
  regionPlacement: 'before-first-heading' | 'after-anchor' | 'end';
  regionAnchor: string;
  /** The heading whose section holds the day plan. */
  planHeading: string;
  /** Parts of the day: HH:MM boundaries. */
  /** The day's working window, used for part start times and free-slot suggestions. */
  dayStarts: string;
  dayEnds: string;
  morningEnds: string;
  afternoonEnds: string;
  /** Stamp ➕ created on tasks Helm creates. */
  writeCreatedDate: boolean;
  /** Capture for today starts at the current hour by default. */
  defaultCaptureTime: boolean;
  /** Move a daily task dated later than its note (a spawned recurrence) into that day's note automatically. */
  autoMoveRecurring: boolean;
  /**
   * Turns of a repeating task you deleted on purpose, so the catch-up leaves them alone. Kept by the
   * line's text and the day it would have fallen on; entries in the past are dropped as they age out.
   */
  skippedOccurrences: { text: string; date: IsoDate }[];
  /** Weekly notes (Periodic Notes overrides). */
  weeklyFolder: string;
  weeklyFormat: string;
  /** Template notes for periodic notes; empty → Periodic Notes' template, else Helm's built-in one. */
  yearlyTemplate: string;
  quarterlyTemplate: string;
  monthlyTemplate: string;
  weeklyTemplate: string;
  /** Create this week's / month's / quarter's / year's notes when Helm starts. */
  autoCreatePeriodicNotes: boolean;
  /** Drawings: where new ones go (empty → the Excalidraw plugin's folder), template, linking, AI. */
  drawingsFolder: string;
  drawingTemplate: string;
  projectDrawingsInProjectFolder: boolean;
  embedDrawings: boolean;
  /** Tag put on follow-up tasks (without #). */
  /** Local HTTP API for other tools on this machine. Off unless you switch it on. */
  apiEnabled: boolean;
  apiPort: number;
  apiToken: string;
  /** Where it listens: this machine only, your Tailscale address (for the phone), or every interface. */
  apiBind: 'loopback' | 'tailscale' | 'all';
  followupTag: string;
  /** Tags offered as one-click toggles in Capture, comma separated, without the #. */
  captureTags: string;
  /** Notes: where new ones go, and whether links are written into the target's note. */
  notesFolder: string;
  projectNotesInProjectFolder: boolean;
  linkNotes: boolean;
  extraFolders: string[];
  /** Path prefixes never indexed (archives). */
  excludePaths: string[];
  /** Where "Archive project" moves a project folder. */
  archiveFolder: string;
  /** Periodic-note overrides; empty → follow the Periodic Notes plugin. */
  yearlyFolder: string;
  yearlyFormat: string;
  quarterlyFolder: string;
  quarterlyFormat: string;
  monthlyFolder: string;
  monthlyFormat: string;
  /** Heading under which goals live in a periodic note. */
  goalsHeading: string;
  dailyCapacityMinutes: number;
  defaultEffortMinutes: number;
  rolloverTarget: 'tomorrow' | 'unschedule';
  staleProjectDays: number;
  weekStartsOn: 1 | 7;
  defaultTab: 'today' | 'week' | 'projects' | 'habits' | 'inbox' | 'review' | 'goals' | 'horizons' | 'dashboard';
  openOnStartup: boolean;
  showTimeBlocks: boolean;
  /** Whether a task's steps start folded away. Tasks you have folded or unfolded by hand ignore it. */
  foldStepsByDefault: boolean;
  /** The period an export starts on, and which parts of a report you last asked for. */
  reportScope: 'day' | 'week' | 'month' | 'quarter' | 'year';
  reportSections: string[];
  /** The folds you have made by hand, kept so they survive a reload. Not shown in the settings. */
  foldedTasks: string[];
  unfoldedTasks: string[];
  indentUnit: string;
  developerActions: boolean;
  /** Colours on the calendar: per #tag and per project, tinted or solid. */
  calendarColors: CalendarColors;
  /** The grid's snap and slot length, in minutes: 15, 30 or 60. */
  calendarSlotMinutes: 15 | 30 | 60;
  /** Shade the hours outside dayStarts–dayEnds on the time grid. */
  calendarShadeOffHours: boolean;
  /** Calendar feeds (.ics) shown read-only on the grid. */
  calendarFeeds: CalendarFeed[];
  /** Named filters for the calendar: only these projects and tags. */
  calendarViews: CalendarSavedView[];
  /** Show what is on now (or next) in Obsidian's status bar. */
  statusBarNow: boolean;
  /** Minutes before a timed task starts to remind you; 0 is off. */
  reminderMinutes: number;
}

export interface CalendarFeed { id: string; name: string; url: string; color: string; enabled: boolean }
export interface CalendarSavedView { name: string; projects: string[]; tags: string[] }

export const DEFAULT_SETTINGS: HelmSettings = {
  calendarColors: { tags: {}, projects: {}, style: 'tinted' },
  calendarSlotMinutes: 15,
  calendarShadeOffHours: true,
  calendarFeeds: [],
  calendarViews: [],
  statusBarNow: true,
  reminderMinutes: 0,
  daybookHeading: 'Daybook',
  claudeCommand: 'claude',
  focusMaxMinutes: 50,
  focusMinMinutes: 15,
  breakMinutes: 5,
  longBreakMinutes: 20,
  blocksBeforeLongBreak: 3,
  projectsFolder: '02 PROJECTS',
  habitsFolder: '02 PROJECTS/Habits',
  inboxNote: '01 INBOX/Inbox.md',
  dailyNoteFolder: '',
  dailyNoteFormat: '',
  dailyNoteTemplate: '',
  regionPlacement: 'before-first-heading',
  regionAnchor: '## Helm',
  planHeading: '## Plan',
  dayStarts: '08:00',
  dayEnds: '22:00',
  morningEnds: '12:00',
  afternoonEnds: '18:00',
  writeCreatedDate: false,
  defaultCaptureTime: true,
  autoMoveRecurring: true,
  skippedOccurrences: [],
  weeklyFolder: '',
  weeklyFormat: '',
  yearlyTemplate: '',
  quarterlyTemplate: '',
  monthlyTemplate: '',
  weeklyTemplate: '',
  autoCreatePeriodicNotes: true,
  drawingsFolder: '',
  drawingTemplate: '',
  projectDrawingsInProjectFolder: true,
  embedDrawings: true,
  apiEnabled: false,
  apiPort: 27125,
  apiToken: '',
  apiBind: 'loopback',
  followupTag: 'followup',
  captureTags: 'meeting, followup, task',
  notesFolder: 'Notes',
  projectNotesInProjectFolder: true,
  linkNotes: true,
  extraFolders: [],
  excludePaths: ['02 PROJECTS/ZZZ. Project Archive', '02 PROJECTS/999. ARCHIVED TASKS.md', '90 ARCHIVE'],
  archiveFolder: '02 PROJECTS/ZZZ. Project Archive',
  yearlyFolder: '',
  yearlyFormat: '',
  quarterlyFolder: '',
  quarterlyFormat: '',
  monthlyFolder: '',
  monthlyFormat: '',
  goalsHeading: '## Goals',
  dailyCapacityMinutes: 360,
  defaultEffortMinutes: 30,
  rolloverTarget: 'tomorrow',
  staleProjectDays: 14,
  weekStartsOn: 1,
  defaultTab: 'today',
  openOnStartup: false,
  showTimeBlocks: true,
  foldStepsByDefault: false,
  reportScope: 'week',
  reportSections: ['history', 'plan', 'ahead', 'projects', 'goals', 'habits', 'daybook'],
  foldedTasks: [],
  unfoldedTasks: [],
  indentUnit: '\t',
  developerActions: false,
};
