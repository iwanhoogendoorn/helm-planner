/**
 * The calendar proper: a day drawn as time, not as a list.
 *
 * A run of days — one, three, a week, a working week — with the hours down the side and every timed
 * task as a box where its time is. Everything you can see, you can act on: click a box to open the
 * task, click an empty slot to capture one at that time, drag a box (or a whole selection) onto
 * another day or hour to move it. A month, a quarter and a year are left to the list, which says
 * more about them than a grid of cells can.
 */
import type { HelmSettings, IsoDate, Task } from '../core/types';
import { MONTH_SHORT, WEEKDAY_SHORT, isoWeekday } from '../core/dates';
import { isOpen, type DayBucket } from '../data/planner';
import { stepsChip, stepsList, stepsOf } from './calendarSteps';
import { taskContext, type TaskContextKind } from '../data/taskContext';
import { gridHours, layOutDay, snapToSlot, toHhmm, toMinutes, toneOf, type DayLayout } from '../data/timegrid';
import { h, icon } from './dom';
import type { UiContext } from './context';
import { openTaskEditor } from './modals/taskEditor';
import { openCapture } from './modals/capture';
import { taskMenu } from './menus';
import { plainLabel } from '../core/label';
import { dragKeys, selection, setDragKeys } from './selection';
import { onDayContext } from './dayMenu';
import { comicBadge } from './dayPictures';
import { paintEvent } from './eventColors';
import { Modal } from 'obsidian';
import { button } from './dom';
import { formatRecurrence } from '../core/recurrence';
import { humanDate } from '../core/dates';

const PX_PER_HOUR = 56;
/** What a drag snaps to, in minutes — the calendar's slot setting (15, 30 or 60). */
let slotStep = 15;

/** Where each grid was last scrolled to, so a re-render does not yank you back to the working hours. */
const gridScroll = new Map<string, number>();

/** How far down the dragged box the pointer was when it was picked up, in pixels. */
let grabOffset = 0;
/** How long the dragged task is, so the label can show the whole block while it moves. */
let grabLength = 0;

/** Everything that belongs on a day's grid: what is planned for it, plus what was finished on it. */
function tasksOn(bucket: DayBucket | undefined, extra: Task[] = [], keep: (t: Task) => boolean = () => true): Task[] {
  const seen = new Set<string>();
  const out: Task[] = [];
  for (const t of [...(bucket ? [...bucket.open, ...bucket.done].filter(keep) : []), ...extra]) {
    if (seen.has(t.key) || plainLabel(t.text).trim() === '') continue;   // an empty line is not an event
    seen.add(t.key);
    out.push(t);
  }
  return out;
}

/** Move whatever is being dragged onto this day, keeping its time when the drop is on the grid. */
function dropOnDay(ctx: UiContext, el: HTMLElement, date: IsoDate, timeAt?: (ev: DragEvent) => string | undefined): void {
  el.addEventListener('dragover', (ev) => { if (ev.dataTransfer?.types.includes('text/helm-task')) { ev.preventDefault(); el.classList.add('is-dropping'); } });
  el.addEventListener('dragleave', (ev) => { if (!el.contains(ev.relatedTarget as Node | null)) el.classList.remove('is-dropping'); });
  el.addEventListener('drop', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    el.classList.remove('is-dropping');
    const keys = dragKeys(ev);
    if (keys.length === 0) return;
    const at = timeAt?.(ev);
    void (async () => {
    // One turn of a repeating task, dropped somewhere new: ask whether the series moves with it.
    const one = keys.length === 1 ? ctx.index.task(keys[0]!) : undefined;
    const length = one?.time?.end ? toMinutes(one.time.end) - toMinutes(one.time.start) : one?.effortMinutes;
    const moved = one && ((one.scheduled ?? one.noteDate) !== date || (at ?? undefined) !== one.time?.start);
    if (one && moved && isRepeatingTurn(one)) {
      const choice = await askSeries(ctx, one, date, at);
      if (!choice) return;
      if (choice === 'series') {
        await ctx.run('Move series', async () => {
          const time = at ? { start: at, ...(length ? { end: toHhmm(toMinutes(at) + length) } : {}) } : undefined;
          const after = await ctx.mutations.moveSeries(one.key, date, time);
          if (after?.recurrence) ctx.notify(`Moved the series: ${formatRecurrence(after.recurrence)}${after.time ? ` at ${after.time.start}` : ''}, from ${humanDate(date, ctx.today())}.`);
        });
        selection.clear();
        return;
      }
    }
    await ctx.run('Move', async () => {
      for (const key of keys) {
        const t = ctx.index.task(key);
        if (!t) continue;
        if (at) {
          const length = t.time?.end ? toMinutes(t.time.end) - toMinutes(t.time.start) : t.effortMinutes;
          await ctx.mutations.scheduleAt(key, date, { start: at, ...(length ? { end: toHhmm(toMinutes(at) + length) } : {}) });
        } else {
          // Dropped on the all-day row: it keeps the day and loses the hour, so it lands where it was put.
          // The time comes off first, on the line where it is, so the key is still good for the move.
          if (t.time) await ctx.mutations.updateTask(key, { time: undefined });
          await ctx.mutations.schedule(key, date);
        }
      }
      selection.clear();
    });
    })();
  });
}

/** An open turn of a task that repeats on a calendar (not "when done"): moving it is a question. */
export function isRepeatingTurn(t: Task): boolean {
  return !!t.recurrence?.parsed && !t.recurrence.whenDone && isOpen(t);
}

/** "Only this one, or the whole series?" — answered with a button, or undefined when cancelled. */
function askSeries(ctx: UiContext, t: Task, date: IsoDate, at: string | undefined): Promise<'one' | 'series' | undefined> {
  return new Promise((resolve) => {
    const m = new Modal(ctx.app);
    let answer: 'one' | 'series' | undefined;
    const done = (a: 'one' | 'series' | undefined): void => { answer = a; m.close(); };
    m.titleEl.setText(`Move “${plainLabel(t.text)}”`);
    m.contentEl.addClass('helm-modal', 'helm-confirm-modal');
    m.contentEl.append(
      h('p', { cls: 'helm-confirm-text', text: `It repeats ${formatRecurrence(t.recurrence!)}. Move it to ${humanDate(date, ctx.today())}${at ? ` at ${at}` : ''} —` }),
      h('div', { cls: 'helm-modal-buttons' },
        button('Cancel', { onClick: () => done(undefined) }),
        h('span', { cls: 'helm-spacer' }),
        button('The whole series', { icon: 'repeat-2', onClick: () => done('series') }),
        button('Only this one', { primary: true, onClick: () => done('one') }),
      ),
    );
    const orig = m.onClose.bind(m);
    m.onClose = () => { orig(); resolve(answer); };
    m.open();
    ctx.trackModal(m);
  });
}

/** One box on the grid, or one line in a month cell. */
const ICON_OF: Record<TaskContextKind, string> = { project: 'folder', follows: 'corner-down-right', parent: 'list-tree', related: 'link' };

/** What a task belongs to, as the grid draws it — the shared definition, plus the icon for each kind. */
export function contextOf(ctx: UiContext, t: Task): { icon: string; text: string; kind: string; title: string }[] {
  return taskContext(ctx.index, t).map((c) => ({ icon: ICON_OF[c.kind], text: c.text, kind: c.kind, title: c.title }));
}

const ctxChip = (c: { icon: string; text: string; kind: string; title: string }): HTMLElement =>
  h('span', { cls: ['helm-cal-ctx', `is-${c.kind}`], title: c.title }, icon(c.icon), h('span', { cls: 'helm-cal-ctx-text', text: c.text }));

function eventBox(ctx: UiContext, t: Task, opts: { compact?: boolean } = {}): HTMLElement {
  if (t.external) return feedBox(ctx, t, opts);
  const context = contextOf(ctx, t);
  const steps = stepsOf(ctx, t);
  // Done in one click, right on the grid — the box itself still opens the task.
  const check = h('button', {
    cls: ['helm-cal-check', !isOpen(t) && 'is-done'],
    attr: { 'aria-label': isOpen(t) ? 'Mark done' : 'Open again', title: isOpen(t) ? 'Mark done' : 'Open again', draggable: 'false' },
    onClick: (ev) => { ev.stopPropagation(); void ctx.run(isOpen(t) ? 'Done' : 'Reopen', () => ctx.mutations.setStatus(t.key, isOpen(t) ? 'done' : 'todo')); },
  }, !isOpen(t) ? icon('check') : null);
  const box = h('div', {
    cls: ['helm-cal-event', `tone-${toneOf(t)}`, !isOpen(t) && 'is-done', selection.has(t.key) && 'is-selected', opts.compact && 'is-compact', steps.length > 0 && 'has-steps'],
    attr: { draggable: 'true', 'data-key': t.key },
    title: [`${plainLabel(t.text)}${t.time ? ` · ${t.time.start}${t.time.end ? `–${t.time.end}` : ''}` : ''}`, ...context.map((c) => c.title)].join('\n'),
    onClick: (ev) => { ev.stopPropagation(); openTaskEditor(ctx, t); },
    onContextMenu: (ev) => { ev.preventDefault(); ev.stopPropagation(); taskMenu(ctx, t, ev); },
  },
    check,
    t.time ? h('span', { cls: 'helm-cal-event-time', text: t.time.start }) : null,
    // A block on the time grid carries the signal beside its time — a short slot clips anything below
    // the title — and names each one underneath when it has the height. A one-line block (the all-day
    // row, a month cell) names them on its one line, each giving way to just its icon when space runs out.
    !opts.compact && context.length ? h('span', { cls: 'helm-cal-ctx-icons' }, ...context.map((c) => icon(c.icon, `is-${c.kind}`))) : null,
    h('span', { cls: 'helm-cal-event-title', text: plainLabel(t.text) }),
    stepsChip(steps),
    opts.compact && context.length ? h('span', { cls: 'helm-cal-event-context is-inline' }, ...context.map(ctxChip)) : null,
    !opts.compact && context.length ? h('div', { cls: 'helm-cal-event-context' }, ...context.map(ctxChip)) : null,
    // The subtasks under it, each with its own check. A block shows as many as its height holds.
    stepsList(ctx, steps, (s) => openTaskEditor(ctx, s)),
  );
  paintEvent(ctx, box, t);
  hoverPreview(ctx, box, t.path, t.line);
  box.addEventListener('dragstart', (ev) => {
    ev.stopPropagation();
    setDragKeys(ev, t.key);
    // Remember where in the box it was grabbed, so it lands where it looks like it will.
    grabOffset = Math.max(0, (ev as DragEvent).clientY - box.getBoundingClientRect().top);
    grabLength = t.time?.end ? toMinutes(t.time.end) - toMinutes(t.time.start) : t.effortMinutes ?? 0;
    box.classList.add('is-dragging');
  });
  box.addEventListener('dragend', () => { grabOffset = 0; grabLength = 0; box.classList.remove('is-dragging'); });
  return box;
}

/** Ctrl/Cmd-hover shows the note the task lives in, scrolled to its line — Obsidian's own page preview. */
export function hoverPreview(ctx: UiContext, el: HTMLElement, path: string, line?: number): void {
  if (!path) return;
  el.addEventListener('mouseover', (ev) => {
    ctx.app.workspace?.trigger?.('hover-link', { event: ev, source: 'helm-planner', hoverParent: el, targetEl: el, linktext: path, sourcePath: path, ...(line !== undefined && line >= 0 ? { state: { scroll: line } } : {}) });
  });
}

/** An event from a calendar feed: read-only, in its feed's colour; a click says what it is and offers to make a task of it. */
function feedBox(ctx: UiContext, t: Task, opts: { compact?: boolean }): HTMLElement {
  const x = t.external!;
  const when = t.time ? `${t.time.start}–${t.time.end ?? ''}` : 'all day';
  const box = h('div', {
    cls: ['helm-cal-event', 'is-feed', 'has-color', opts.compact && 'is-compact'],
    attr: { 'data-key': t.key },
    title: [`${t.text} · ${when}`, x.location ? `📍 ${x.location}` : '', `From ${x.feed} (read-only)`].filter(Boolean).join('\n'),
    onClick: (ev) => { ev.stopPropagation(); openFeedEvent(ctx, t); },
    onContextMenu: (ev) => { ev.preventDefault(); ev.stopPropagation(); openFeedEvent(ctx, t); },
  },
    h('span', { cls: 'helm-cal-feed-icon' }, icon('calendar')),
    t.time ? h('span', { cls: 'helm-cal-event-time', text: t.time.start }) : null,
    h('span', { cls: 'helm-cal-event-title', text: t.text }),
    !opts.compact && x.location ? h('div', { cls: 'helm-cal-event-context', text: x.location }) : null,
  );
  if (x.color) box.style.setProperty('--ev-color', x.color);
  return box;
}

function openFeedEvent(ctx: UiContext, t: Task): void {
  const x = t.external!;
  const m = new Modal(ctx.app);
  m.titleEl.setText(t.text);
  m.contentEl.addClass('helm-modal', 'helm-confirm-modal');
  const date = t.noteDate!;
  m.contentEl.append(
    h('p', { cls: 'helm-confirm-text', text: `${humanDate(date, ctx.today(), { year: true })}${t.time ? `, ${t.time.start}–${t.time.end}` : ', all day'}` }),
    ...(x.location ? [h('p', { cls: 'helm-confirm-text', text: `📍 ${x.location}` })] : []),
    h('p', { cls: 'helm-hint', text: `From the calendar “${x.feed}”. Helm shows it, it does not change it.` }),
    h('div', { cls: 'helm-modal-buttons' },
      h('span', { cls: 'helm-spacer' }),
      button('Close', { onClick: () => m.close() }),
      button('Make a task of it', { icon: 'plus', primary: true, onClick: () => { m.close(); openCapture(ctx, { date, text: t.text, ...(t.time ? { time: { start: t.time.start, ...(t.time.end ? { end: t.time.end } : {}) } } : {}) }); } }),
    ),
  );
  m.open();
  ctx.trackModal(m);
}

/**
 * The bottom edge of a box is a handle: pull it down or up to change when the block ends, snapped to the
 * quarter hour and never shorter than one. The start stays where it is; the end time is written on the
 * task line (⏰ start–end) when you let go.
 */
function resizeHandle(ctx: UiContext, box: HTMLElement, col: HTMLElement, t: Task, start: number, from: number, to: number): void {
  const handle = box.appendChild(h('div', { cls: 'helm-cal-resize', title: 'Drag to change when it ends', attr: { 'aria-label': 'Change the end time' } }));
  let end: number | undefined;
  const endAt = (clientY: number): number => Math.max(start + slotStep, snapToSlot(clientY - col.getBoundingClientRect().top, from, to, { pxPerHour: PX_PER_HOUR, step: slotStep, length: 0 }));
  const paint = (m: number): void => {
    box.style.height = `${Math.max(18, ((m - start) / 60) * PX_PER_HOUR - 2)}px`;
    box.dataset.resizeLabel = `${toHhmm(start)}–${toHhmm(m)}`;
  };
  handle.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();                       // not a new slot, and not the start of a move
    box.draggable = false;
    box.classList.add('is-resizing');
    end = endAt(ev.clientY);
    try { handle.setPointerCapture(ev.pointerId); } catch { /* synthetic events have no live pointer */ }
  });
  handle.addEventListener('pointermove', (ev) => { if (end === undefined) return; end = endAt(ev.clientY); paint(end); });
  const finish = (commit: boolean): void => {
    if (end === undefined) return;
    const m = end;
    end = undefined;
    box.draggable = true;
    box.classList.remove('is-resizing');
    delete box.dataset.resizeLabel;
    const was = t.time?.end ? toMinutes(t.time.end) : undefined;
    if (!commit || m === was || !t.time) { ctx.refresh(); return; }
    const time = { start: t.time.start, end: toHhmm(Math.min(m, 24 * 60 - 1)) };
    void ctx.run('Change the end time', () => ctx.mutations.updateTask(t.key, { time }));
  };
  handle.addEventListener('pointerup', (ev) => { ev.stopPropagation(); finish(true); });
  handle.addEventListener('pointercancel', () => finish(false));
  // A click on the handle is the end of a resize, not a click on the box.
  handle.addEventListener('click', (ev) => ev.stopPropagation());
}

/**
 * Picking a slot on the grid: press, drag, let go. A plain click takes one estimate's worth of time,
 * a drag takes exactly what you dragged over, and either way Capture opens already filled in.
 */
function pickRange(ctx: UiContext, col: HTMLElement, date: IsoDate, from: number, to: number, settings: HelmSettings): void {
  let band: HTMLElement | undefined;
  let anchorMin: number | undefined;

  const minutesAt = (clientY: number): number => snapToSlot(clientY - col.getBoundingClientRect().top, from, to, { pxPerHour: PX_PER_HOUR, step: slotStep });
  const draw = (a: number, b: number): void => {
    const top = ((Math.min(a, b) - from) / 60) * PX_PER_HOUR;
    const height = (Math.abs(b - a) / 60) * PX_PER_HOUR;
    band ??= col.appendChild(h('div', { cls: 'helm-cal-band' }));
    band.style.top = `${top}px`;
    band.style.height = `${Math.max(2, height)}px`;
    band.setText(`${toHhmm(Math.min(a, b))}–${toHhmm(Math.max(a, b))}`);
  };
  const clear = (): void => { band?.remove(); band = undefined; anchorMin = undefined; };

  // Pointer events, so a finger works as well as a mouse: a tap opens Capture at that slot, and a mouse
  // or pen can drag out a stretch. A touch that turns into a scroll is cancelled by the browser, and
  // that clears the band rather than creating anything.
  col.addEventListener('pointerdown', (ev) => {
    if ((ev.target as HTMLElement).closest('.helm-cal-event')) return;   // that is a box being dragged
    if (ev.button !== 0) return;
    anchorMin = minutesAt(ev.clientY);
    if (ev.pointerType !== 'touch' && ev.pointerId !== undefined && typeof col.setPointerCapture === 'function') {
      try { col.setPointerCapture(ev.pointerId); } catch { /* not an active pointer (synthetic events) */ }
    }
  });
  col.addEventListener('pointermove', (ev) => {
    if (anchorMin === undefined) return;
    const now = minutesAt(ev.clientY);
    if (now !== anchorMin) draw(anchorMin, now);
  });
  const finish = (ev: PointerEvent): void => {
    if (anchorMin === undefined) return;
    const other = minutesAt(ev.clientY);
    const start = Math.min(anchorMin, other);
    const end = Math.max(anchorMin, other);
    const length = end - start;
    clear();
    const minutes = length >= 15 ? length : settings.defaultEffortMinutes;
    openCapture(ctx, { date, time: { start: toHhmm(start), end: toHhmm(Math.min(start + minutes, 24 * 60 - 1)) } });
  };
  col.addEventListener('pointerup', finish);
  col.addEventListener('pointercancel', () => clear());
  col.addEventListener('pointerleave', () => clear());
}

/** A day, three days, a week: hours down the side, days across the top, boxes where the time is. */
export function renderTimeGrid(ctx: UiContext, root: HTMLElement, dates: IsoDate[], buckets: Map<IsoDate, DayBucket>, settings: HelmSettings, opts: { feeds?: Task[]; keep?: (t: Task) => boolean } = {}): void {
  const today = ctx.today();
  slotStep = settings.calendarSlotMinutes || 15;
  const feedsOn = (d: IsoDate): Task[] => (opts.feeds ?? []).filter((t) => t.noteDate === d);
  const layouts: DayLayout[] = dates.map((d) => layOutDay(d, tasksOn(buckets.get(d), feedsOn(d), opts.keep), settings));
  // The grid is the whole day — nothing is out of reach at either end. It simply opens on the hours you
  // work, so a 23:30 line or a 05:00 flight is a scroll away rather than missing.
  const from = 0;
  const to = 24 * 60;
  const focus = gridHours(layouts, settings);
  const hours: number[] = [];
  for (let m = from; m <= to; m += 60) hours.push(m);
  const height = ((to - from) / 60) * PX_PER_HOUR;

  const head = h('div', { cls: 'helm-cal-head' }, h('div', { cls: 'helm-cal-gutter-head' }));
  const allDay = h('div', { cls: 'helm-cal-allday' }, h('div', { cls: 'helm-cal-gutter-head', text: 'ALL-DAY' }));
  const body = h('div', { cls: 'helm-cal-body' });
  const gutter = h('div', { cls: 'helm-cal-gutter', style: { height: `${height}px` } });
  // Midnight at the end of the day is 24:00, not another 00:00.
  for (const m of hours) gutter.appendChild(h('div', { cls: 'helm-cal-hour', style: { height: `${PX_PER_HOUR}px` } }, h('span', { text: m === 24 * 60 ? '24:00' : toHhmm(m) })));
  body.appendChild(gutter);

  for (const layout of layouts) {
    const d = layout.date;
    const isToday = d === today;
    head.appendChild(onDayContext(h('div', { cls: ['helm-cal-day-head', isToday && 'is-today'], onClick: () => ctx.navigate('today', { date: d }) },
      h('span', { cls: 'helm-cal-dow', text: WEEKDAY_SHORT[isoWeekday(d) - 1] ?? '' }),
      h('span', { cls: 'helm-cal-dom', text: String(Number(d.slice(8, 10))) }),
      h('span', { cls: 'helm-cal-mon', text: MONTH_SHORT[Number(d.slice(5, 7)) - 1] ?? '' }),
      comicBadge(ctx, d),
    ), ctx, d));

    const cell = h('div', { cls: ['helm-cal-allday-cell', isToday && 'is-today'] }, ...layout.allDay.map((t) => eventBox(ctx, t, { compact: true })));
    dropOnDay(ctx, cell, d);
    allDay.appendChild(cell);

    const col = h('div', { cls: ['helm-cal-col', isToday && 'is-today'], style: { height: `${height}px` } });
    for (const m of hours.slice(0, -1)) {
      col.appendChild(h('div', { cls: 'helm-cal-slot', style: { height: `${PX_PER_HOUR}px` }, title: `New task at ${toHhmm(m)} — drag to pick a longer slot` }));
    }
    // Click an empty slot for a task at that time; drag across the grid to pick the hours yourself.
    pickRange(ctx, col, d, from, to, settings);
    // The hours outside your working day, a shade darker, so the day you planned stands out.
    if (settings.calendarShadeOffHours) {
      const ws = toMinutes(settings.dayStarts || '08:00');
      const we = toMinutes(settings.dayEnds || '22:00');
      if (ws > from) col.appendChild(h('div', { cls: 'helm-cal-off', style: { top: '0px', height: `${((ws - from) / 60) * PX_PER_HOUR}px` } }));
      if (we < to) col.appendChild(h('div', { cls: 'helm-cal-off', style: { top: `${((we - from) / 60) * PX_PER_HOUR}px`, height: `${((to - we) / 60) * PX_PER_HOUR}px` } }));
    }
    for (const e of layout.timed) {
      const box = eventBox(ctx, e.task);
      box.classList.add('is-placed');
      box.style.top = `${((e.start - from) / 60) * PX_PER_HOUR}px`;
      box.style.height = `${Math.max(18, ((e.end - e.start) / 60) * PX_PER_HOUR - 2)}px`;
      box.style.left = `calc(${(e.column / e.columns) * 100}% + 2px)`;
      box.style.width = `calc(${(1 / e.columns) * 100}% - 4px)`;
      if (isOpen(e.task) && e.task.time && !e.task.external) resizeHandle(ctx, box, col, e.task, e.start, from, to);
      col.appendChild(box);
    }
    if (isToday) {
      const now = toMinutes(ctx.now());
      if (now >= from && now <= to) col.appendChild(h('div', { cls: 'helm-cal-now', style: { top: `${((now - from) / 60) * PX_PER_HOUR}px` } }));
    }
    // While a task is being dragged over the column, show where it would land — snapped, and with its
    // own length — so you can aim instead of guess.
    const landingAt = (ev: DragEvent): number | undefined => {
      const rect = col.getBoundingClientRect();
      const y = ev.clientY - rect.top - grabOffset;                  // the top of the box, not the pointer
      if (!Number.isFinite(y) || rect.height === 0) return undefined;
      return snapToSlot(y, from, to, { pxPerHour: PX_PER_HOUR, step: slotStep, length: grabLength || undefined });
    };
    let landing: HTMLElement | undefined;
    col.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer?.types.includes('text/helm-task')) return;
      const at = landingAt(ev);
      if (at === undefined) return;
      landing ??= col.appendChild(h('div', { cls: 'helm-cal-landing' }));
      landing.style.top = `${((at - from) / 60) * PX_PER_HOUR}px`;
      landing.style.height = `${Math.max(3, ((grabLength || 30) / 60) * PX_PER_HOUR)}px`;
      landing.setText(grabLength ? `${toHhmm(at)}–${toHhmm(at + grabLength)}` : toHhmm(at));
    });
    const clearLanding = (): void => { landing?.remove(); landing = undefined; };
    col.addEventListener('dragleave', (ev) => { if (!col.contains(ev.relatedTarget as Node | null)) clearLanding(); });
    col.addEventListener('drop', clearLanding);
    col.addEventListener('dragend', clearLanding);

    // Dropping on a column plans the task for that day at the hour it landed on.
    dropOnDay(ctx, col, d, (ev) => { const at = landingAt(ev as DragEvent); return at === undefined ? undefined : toHhmm(at); });
    body.appendChild(col);
  }

  const grid = h('div', { cls: 'helm-cal-grid', attr: { 'data-days': String(dates.length), 'data-slot': String(slotStep) }, style: { '--cal-days': String(dates.length) } as never }, head, allDay, body);
  root.appendChild(grid);
  // Open on the working hours — today a little before now, so what is next is on screen. Where you
  // scrolled to is remembered, so the grid does not jump back every time the index changes.
  const key = dates.join(',');
  const openAt = dates.includes(today) ? Math.min(Math.max(focus.from, toMinutes(ctx.now()) - 60), focus.to - 60) : focus.from;
  const want = gridScroll.get(key) ?? (Math.max(0, openAt) / 60) * PX_PER_HOUR;
  requestAnimationFrame(() => { body.scrollTop = want; });      // after layout, or it has nowhere to scroll
  body.addEventListener('scroll', () => gridScroll.set(key, body.scrollTop));
}
