# Helm — on-disk format

Everything Helm reads and writes. Version 1.

## 1. Task lines

Standard Obsidian Tasks emoji format. Any list bullet (`-`, `*`, `+`, `1.`)
followed by `[x]` is a task line.

| Marker | Status | Terminal |
|---|---|---|
| `[ ]` | todo | |
| `[/]` | in progress | |
| `[x]` `[X]` | done | yes |
| `[-]` | cancelled | yes |
| `[>]` | forwarded (moved to another day) | |
| `[?]` | waiting on someone | |
| other | todo (marker preserved) | |

| Symbol | Field |
|---|---|
| `🆔 tsk-xxxxxx` | id (assigned by Helm when first needed) |
| `➕ YYYY-MM-DD` | created — written only when the *Stamp created date* setting is on |
| `➕ YYYY-MM-DD` | created |
| `🛫 YYYY-MM-DD` | start — not actionable before |
| `⏳ YYYY-MM-DD` | scheduled — the day it is planned on |
| `📅 YYYY-MM-DD` | due |
| `✅` / `❌ YYYY-MM-DD` | done / cancelled on |
| `🔺 ⏫ 🔼 🔽 ⏬` | priority highest · high · medium · low · lowest |
| `🔁 every week on monday` | recurrence (Obsidian Tasks phrasing, `when done` supported) |
| `⛔ tsk-a, tsk-b` | blocked by |
| `⏱️ 1h30m` | effort estimate (Helm extension) |
| `🔗 [[Note]]` | this line mirrors a task in *Note* (Helm extension) |
| `[moved from:: YYYY-MM-DD HH:MM - HH:MM]` | one turn of a repeating task moved on its own: the day (and time) it stands for in the series (Helm extension, a Dataview-style inline field) |
| `[goal:: gol-xxxxxx]` | this task counts toward that goal (Helm extension, inline field; carried to the next turn of a repeating task) |
| `[habit:: hab-xxxxxx]` | on a daily goal: the habit that keeps its score (Helm extension, inline field) |
| `[for:: 2027-Q3]` | on a goal: the period it is for, when that is not the note's own (Helm extension, inline field) |

A leading `HH:MM` or `HH:MM - HH:MM:` in the text is a **time block**.

Text is everything before the first *usable* symbol (a symbol whose value
parses). Anything unrecognised after that is kept verbatim and re-emitted.
Untouched lines round-trip byte for byte. Lines Helm rewrites use the
canonical order: text · `[moved from:: …]` · `[goal:: …]` · `[habit:: …]` · `[for:: …]` · 🆔 · ➕ · 🛫 · ⏳ · 📅 · priority · 🔁 · ⛔ · 🔗 · ⏱️ ·
unknown tokens · ✅/❌.

**Moving one turn of a repeating task** never moves the series. When an open
turn of a `🔁` task (not `when done`, not counted from a `📅`) changes day or
time, the line gets `[moved from:: <its series date> <its series time>]`, kept
through later moves and dropped when it is put back exactly where it was. The
next turn is counted from that date and takes that time, and the catch-up treats
the day it left as taken, so it is not filled in again. Deleting a moved turn
remembers both days as skipped.

Subtasks are indentation (tab = 2 columns, space = 1; equal width = siblings).
Fenced code blocks are inert.

## 2. Project notes

A note whose frontmatter has `type: project` (also accepts `type: Project Note`).
Helm creates `<projectsFolder>/<Name>/<Name>.md`.

```yaml
type: project
id: prj-xxxxxx          # assigned on creation; a derived id is used if missing
title: …
status: active          # idea planned active on-hold done cancelled archived (synonyms accepted: completed, paused, someday…)
priority: normal        # low normal medium high urgent critical
area: …                 # free text
parent: Umbrella Title  # optional; else the folder tree decides
start_date: / due_date: # also read: start, due, deadline, target_date
tags: [...]
```

List-valued scalars (`status:\n  - active`) are read; the first item counts.
Unknown keys are preserved.

**Phases**: a heading `## Phase: Title` (also `Fase:`, `Stage:`, `Milestone:`,
any heading level) optionally ending in `📅 YYYY-MM-DD`. A phase owns the task
lines until the next heading of the same or higher level. Phase id =
`<projectId>#<slug>`; status is derived from its tasks.

**Loose tasks**: task lines outside every phase. New ones go under a heading
called `Tasks` (created at the end of the note when missing).

**Children**: a project inside another project's folder is its child; a
`parent:` key wins over the folder tree. Cycles are ignored.

**Log**: `appendLog` writes `- YYYY-MM-DD — text` under a heading called
`Log`, `Journal` or `Notes`, creating `## Log` at the end when missing.

## 3. Daily notes

Located via the Daily Notes / Periodic Notes settings (folder + moment
format), or the plugin settings when set. The date of a note is parsed from
its path with the same format.

The plan is made of the note's **own section headings**: the first heading
anywhere in the note whose text (after an optional `A.`-style prefix) is
Habits, Morning, Afternoon, Evening (also Tonight), or Anytime (also Today,
Tasks, From projects). Each section runs to the next heading of the same or
a higher level. Writes are line-level and never touch anything else in the
note. A missing section is created beside its siblings (Habits first,
Anytime last, at the siblings' heading level). Only a note with none of
these headings gets Helm's own block under the plan heading (`## Plan` by
default), which looks like:

```markdown
## Plan
### Habits
- [x] 🏃 Morning workout 🆔 hab-xxxxxx ✅ 2026-08-27
### Morning
- [ ] Mirror of a project task 🆔 tsk-xxxxxx 📅 2026-09-30 🔗 [[Project]]
### Afternoon
- [ ] Standalone task ⏱️ 30m
### Evening
### Anytime
- [ ] Another standalone task
```

- Sub-sections appear in this order; empty ones are omitted. `Today`,
  `Tasks`, `From projects` are read as *Anytime* (older notes).
- The sub-heading a line sits under is its **part of the day**.
- Unrecognised lines inside the section are kept, below the parts.
- Nothing outside the section is ever written by Helm.
- A note without the heading gets it on first write, placed per the
  **regionPlacement** setting (before the first heading by default).
- Legacy `%% helm:start %%` … `%% helm:end %%` markers are still read; the
  next write replaces them with the plain heading form. A start marker
  without an end marker makes the note read-only for Helm.
- Task lines outside the section are indexed as daily tasks with
  `section: outside`, their part derived from a leading time block (`morningEnds`
  / `afternoonEnds` settings); empty planner slots are ignored.

**Mirror lines** carry the source's `🆔`, text, priority, due, recurrence,
effort and time block plus `🔗 [[Source note]]`. They never carry `⏳` (the
note *is* the date). Their index key is `<id>@<date>`.

**Sync**: status — the more advanced wins (`todo < doing < waiting <
forwarded < cancelled < done`); everything else source → mirror, and only
for today and later. Past notes are never rewritten by sync.

## 4. Habits

```yaml
type: habit
id: hab-xxxxxx
title: Morning workout
schedule: every weekday      # Obsidian Tasks phrasing or RRULE:FREQ=…;BYDAY=…
active: true
target_per_week: 4           # optional
grace_days: 1                # misses tolerated before a streak breaks
icon: 🏃                     # optional emoji
icon_image: 02 PROJECTS/Habits/icons/Morning workout.png   # optional; uploaded PNGs land here
parts: [morning, evening]    # optional; one tick per part, lines live in those sections
```

When both are set the image wins. Uploads are stored as-is (a 256×256 PNG
from flaticon works nicely) under `<habits folder>/icons/`.

Completions are lines in `### Habits` carrying the habit id: `[x]` done,
`[-]` skipped (neutral), anything else a miss. The completion date is the
note's date.

**Sub-habits** (the songs under Guitar) are listed on the habit note:

```yaml
items:                       # active sub-habits: "<title> 🆔 <id>"
  - Wonderwall 🆔 hsi-a1b2c3
  - Blackbird 🆔 hsi-d4e5f6
items_retired:               # learned / shelved: no longer offered, history kept
  - Smoke on the Water 🆔 hsi-0f0f0f
items_per_day: 1             # sub-habits that make the day; 0 or `all` = every active one (default 1)
```

Sub-habits can sit in **groups** you make (a key, a scale, a technique): the
entry carries `📂 <group>`, and `item_groups` lists the groups in the order
shown (a group an entry names that the list lacks is added after the listed
ones). The **plan for a day**, what you mean to practise, lives beside them,
apart from the log, so taking a log off leaves a song on the plan:

```yaml
items:
  - Wonderwall 🆔 hsi-a1b2c3 📂 G major
  - C major scale 🆔 hsi-d4e5f6 📂 C major
  - Blackbird 🆔 hsi-0a0b0c
item_groups: [C major, G major]
items_plan_date: 2026-11-19
items_plan: [hsi-a1b2c3, hsi-0a0b0c]
```

A sub-habit can **link** to what it is about, as many times as you like, last on
its entry: notes in the vault (`🔗 [[Songs/Ode to Joy]]`, chords, tabs, what to
work on), Excalidraw drawings (`🔗 [[Songs/Ode to Joy.excalidraw]]`) and web
pages (`🔗 https://…`, a lesson, a backing track), in the order shown. A note or
drawing made from Helm goes to `<notes folder>/<habit>/<song>.md`
(`.excalidraw.md`) and names its habit in `habit:`:

```yaml
items:
  - Ode to Joy 🆔 hsi-0d0e0f 📂 C major 🔗 [[Notes/Guitar Practice/Ode to Joy]] 🔗 [[Songs/Ode to Joy.excalidraw]] 🔗 https://youtu.be/…
  - Wonderwall 🆔 hsi-a1b2c3 🔗 https://www.youtube.com/watch?v=6hzrDeceEKc
```

A sub-habit practised on a day is a line indented straight under the habit's
line (under the occurrence's line for a habit with parts); `×N` (or `xN`) says
how many times:

```markdown
- [x] 🎸 Guitar 🆔 hab-guitar ✅ 2026-11-16
	- [x] Wonderwall ×3 🆔 hsi-a1b2c3 ✅ 2026-11-16
	- [-] Blackbird 🆔 hsi-d4e5f6 ❌ 2026-11-16
```

A line without an id is matched to a sub-habit by its title, so typing
`- [x] Blackbird` under the habit by hand works. The habit's line counts as
done once `items_per_day` distinct sub-habits are done under it, even if its
own box is open; Helm ticks (and, when the rule stops holding, unticks) it when
it writes a sub-habit. Lines under a habit are never indexed as tasks.

A once-a-day habit is logged **by session**: songs practised in the afternoon
go under a Guitar line in the Afternoon section, the evening's under one in the
Evening section. Each session is its own habit line; any one of them that is
done makes the day (streaks and targets count the day once).

```markdown
## Afternoon
- [x] 🎸 Guitar 🆔 hab-guitar ✅ 2026-11-16
	- [x] Wonderwall ×2 🆔 hsi-a1b2c3 ✅ 2026-11-16
## Evening
- [ ] 🎸 Guitar 🆔 hab-guitar
	- [x] Blackbird 🆔 hsi-d4e5f6 ✅ 2026-11-16
```

## 5. Horizons: goals and periods

**Periods** are keys: `2026` (year), `2026-H2` (half year), `2026-Q3` (quarter), `2026-08` (month), `2026-W35` (ISO week).
Read leniently (`Q3 2026`, `Aug 2026`, `08-2026`), always written in that
canonical form.

**Periodic notes** are located via the Periodic Notes plugin (yearly /
quarterly / monthly / weekly folder + moment format; defaults `YYYY`,
`YYYY-[Q]Q`, `YYYY-MM`, `gggg-[W]ww`) or the plugin settings. A week belongs
to the month, quarter and year its Thursday falls in (ISO). A half year has no
note of its own: its goals live in the yearly note. A note's period is parsed from its path.

**Goals** are task lines under the goals heading (`## Goals` by
default; `Objectives` / `OKRs` also recognised) of a periodic note:

```markdown
- [ ] Publish the book 🆔 gol-xxxxxx ➕ 2026-08-26
```

Status follows the checkbox (`[x]` = achieved). Id prefix `gol-`. Everything
else in a periodic note is ignored by Helm.

**Lists in a yearly note.** Sub-headings under the goals heading sort the year:

```markdown
## Goals
### Every day
- [ ] Learn the guitar 30 min per day [habit:: hab-guitar] 🆔 gol-aaaaaa
### Every month
- [ ] 2 x Songs on the piano 🆔 gol-bbbbbb
### This year
- [ ] Pass the exam 🆔 gol-cccccc 🛫 2027-03-01 📅 2027-09-30
### Travel
- [ ] London 🆔 gol-dddddd
```

`Every day` (also `Day`, `Daily`), `Every week` (`Week`, `Weekly`), `Every month`
(`Month`, `Monthly`), `Every quarter` and `Every half year` set how often a goal
counts; `This year` (`Year`, `Yearly`) and lines under no
sub-heading are goals for the year; any other sub-heading is a list of its own.
`🛫` and `📅` on a goal are its start and target date.

- A **daily** goal is scored by its `[habit:: …]`: days done of days due.
- A **weekly, monthly, quarterly or half-yearly** goal counts its done tasks per
  period against the `N x` in its
  text (1 without one). `Text ×3` on a task counts for three.
- A goal **for the year** is done when its line is ticked. Until then it moves
  with its linked tasks and projects, and with its sub-goals.

**One period.** `[for:: 2027-Q3]` makes a goal in the yearly note one for that
week, month, quarter or half. Without it a goal is for its note's own period.

**Sub-goals and tasks** are checkbox lines indented under a goal, at any depth:

```markdown
### Travel
- [ ] London 🆔 gol-dddddd
  - [ ] Book the flights 🆔 gol-eeeeee ⏳ 2027-04-02
  - [ ] Theatre tickets [for:: 2027-05] 🆔 gol-ffffff
```

A sub-goal is for the same period as its goal unless it says otherwise. With a
`⏳` day it also shows on that day. A goal that lives elsewhere (another list or
note) is part of one through `[goal:: gol-…]`, like a task.

**Project binding** — frontmatter on the project note:

| Key | Value |
|---|---|
| `period` (also read: `horizon`, `quarter`, `month`, `year`) | a period key |
| `goal` (also read: `goals`) | a goal's `🆔`, or its exact text / `[[link]]` |

A project bound to `2026-08` is also *within* `2026-Q3` and `2026`. Goal
progress = done/total tasks of the projects linked to it, or 100 % when the
goal line is ticked.

## 6. Inbox

Any note; default `01 INBOX/Inbox.md`. Captures without a date or project are
appended. Planning an inbox task onto a day moves the line (with its subtree)
into that day's `### Today`.

## 7. Ids

`tsk-` / `prj-` / `hab-` / `gol-` + 6 lowercase base36 characters, random, checked for
collisions against the index at generation time. A line without a `🆔` is
keyed by a hash of (path, line, text) that changes when the line moves.

## 8. Diagnostics

| Code | Meaning |
|---|---|
| HELM-P01 | project without `id` |
| HELM-P02 | unknown project status |
| HELM-P03 | duplicate phase title in one note |
| HELM-P04 | duplicate project id |
| HELM-P05 / P06 | `parent:` ambiguous / not found |
| HELM-T01 | duplicate task id |
| HELM-D01 | daily note region has no end marker |
| HELM-M01 | mirror line points at an unknown task |
| HELM-P07 | project `period` not understood |
| HELM-G01 | project `goal` matches no goal line |

## 6. Periodic note templates

Helm creates yearly / quarterly / monthly / weekly notes from a template:
your `…Template` override in Settings → Horizons, else the Periodic Notes
template for that kind, else Helm's built-in one. The built-in templates are
Templater-flavoured and derive every link from the note title, so they render
the same from Templater, from Periodic Notes, or from Helm's fallback renderer
(which handles `tp.file.title`, `tp.date.now`, `moment(tp.file.title, fmt)`
with `add` / `subtract` / `startOf` / `endOf` chains, and drops `<%* %>`
script blocks). A weekly note links its year, quarter and month by the ISO
Thursday, its neighbours, and its seven daily notes; monthly and quarterly
notes link up and sideways; goals live under the goals heading.

With *Create this period's notes on startup* on, Helm makes sure this week's,
month's, quarter's and year's notes exist every time it loads.

## 7. Drawings

Excalidraw drawings (`*.excalidraw.md`) and Canvas files are read — only their
frontmatter and `## Text Elements`, never the scene JSON. A drawing is attached
to a task, project, day or period when:

- its frontmatter says so: `helm-task: tsk-…`, `helm-project: prj-…`,
  `helm-date: 2026-08-26`, `helm-period: 2026-W35` (scalars or lists; what Helm
  writes when it creates one);
- a daily, periodic or project note embeds or links it (`![[X.excalidraw]]`);
- it sits under a project's folder;
- its name starts with a daily or periodic note's title
  (`26, Wednesday, Aug, 2026 — flow`, `2026-W35 map`);
- its text links such a note, or mentions a task's 🆔.

Drawings Helm creates are named `<note title> — <name>` (projects: `<name>`,
inside the project folder) and get an embed under `## Diagrams` in the note.
Linking an existing drawing adds the `helm-*` key (a list when it serves
several targets) and the embed; unlinking removes both, and deleting moves the
file to the trash and strips its embeds.

## 8. Notes

A note is attached to a task / project / day / period by `helm-task` /
`helm-project` / `helm-date` / `helm-period` in its own frontmatter (scalar or
list), wherever it lives in the vault; Helm reads those keys from Obsidian's
metadata cache so out-of-scope notes are found without a full scan. A task also
owns the notes its text links; a project, daily or periodic note owns the notes
listed under its `## Notes` heading. New notes go to the notes folder
(`Notes`), or the project folder for projects, as `<note title> — <name>.md`
with a `> For:` line.

