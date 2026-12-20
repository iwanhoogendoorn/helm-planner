/**
 * The pieces around the calendar grid, after Full Calendar: a backlog of unplanned work to drag onto
 * the grid (and to drop a block back onto, which takes it off the calendar), and a filter — only these
 * projects and #tags — that can be saved as a named view.
 */
import { Menu } from 'obsidian';
import type { Task } from '../core/types';
import { inboxItems } from '../data/planner';
import { plainLabel } from '../core/label';
import { normaliseTag, tagsOf } from '../core/eventColor';
import { chip, h, icon } from './dom';
import type { UiContext } from './context';
import { dragKeys, selection, setDragKeys } from './selection';
import { openTaskEditor } from './modals/taskEditor';
import { taskMenu, pickProject } from './menus';
import { askText } from './fields';
import { paintEvent } from './eventColors';
import { hoverPreview } from './calendarGrid';

export interface CalendarFilter { name?: string; projects: string[]; tags: string[] }

export function filterActive(f: CalendarFilter | undefined): f is CalendarFilter {
  return !!f && (f.projects.length > 0 || f.tags.length > 0);
}

/** Does a task pass the filter: in one of its projects, or carrying one of its tags. */
export function passes(f: CalendarFilter | undefined, t: Task): boolean {
  if (!filterActive(f)) return true;
  if (t.projectId && f.projects.includes(t.projectId)) return true;
  const tags = tagsOf(t.text);
  return f.tags.some((x) => tags.includes(x));
}

export function filterLabel(ctx: UiContext, f: CalendarFilter): string {
  if (f.name) return f.name;
  const parts = [...f.projects.map((id) => ctx.index.snapshot.projects.get(id)?.title ?? id), ...f.tags.map((t) => `#${t}`)];
  return parts.join(', ');
}

/** The Filter button: everything, a saved view, or build one from projects and tags. */
export function filterButton(ctx: UiContext, current: CalendarFilter | undefined, set: (f: CalendarFilter | undefined) => void): HTMLElement {
  const active = filterActive(current);
  const btn = h('button', { cls: ['helm-btn', 'helm-cal-filter', active && 'is-active'], title: 'Show only some projects or tags' }, icon('filter'), h('span', { text: active ? filterLabel(ctx, current) : 'Everything' }));
  btn.addEventListener('click', (ev) => {
    const menu = new Menu();
    const views = ctx.settings().calendarViews;
    menu.addItem((i) => i.setTitle('Everything').setIcon('layers').setChecked?.(!active).onClick(() => set(undefined)));
    for (const v of views) menu.addItem((i) => i.setTitle(v.name).setIcon('bookmark').setChecked?.(current?.name === v.name).onClick(() => set({ ...v })));
    menu.addSeparator();
    const base: CalendarFilter = active ? { projects: [...current.projects], tags: [...current.tags] } : { projects: [], tags: [] };
    menu.addItem((i) => i.setTitle('Add a project…').setIcon('folder').onClick(() => pickProject(ctx, (p) => set({ ...base, projects: [...new Set([...base.projects, p.id])] }))));
    menu.addItem((i) => i.setTitle('Add a #tag…').setIcon('hash').onClick(() => askText(ctx, { title: 'Show a tag', label: 'Tag', placeholder: '#meeting', cta: 'Show', onDone: (v) => { const tag = v ? normaliseTag(v) : ''; if (tag) set({ ...base, tags: [...new Set([...base.tags, tag])] }); } })));
    if (active) {
      for (const id of current.projects) menu.addItem((i) => i.setTitle(`Remove ${ctx.index.snapshot.projects.get(id)?.title ?? id}`).setIcon('x').onClick(() => set({ ...base, projects: base.projects.filter((x) => x !== id) })));
      for (const tag of current.tags) menu.addItem((i) => i.setTitle(`Remove #${tag}`).setIcon('x').onClick(() => set({ ...base, tags: base.tags.filter((x) => x !== tag) })));
      menu.addSeparator();
      menu.addItem((i) => i.setTitle(current.name ? `Update the view “${current.name}”` : 'Save as a view…').setIcon('bookmark-plus').onClick(() => {
        const save = (name: string): void => {
          const next = [...ctx.settings().calendarViews.filter((v) => v.name !== name), { name, projects: base.projects, tags: base.tags }].sort((a, b) => a.name.localeCompare(b.name));
          void ctx.saveSettings({ calendarViews: next }).then(() => set({ ...base, name }));
        };
        if (current.name) save(current.name);
        else askText(ctx, { title: 'Save this filter as a view', label: 'Name', placeholder: 'Work', cta: 'Save', onDone: (v) => { if (v?.trim()) save(v.trim()); } });
      }));
      if (current.name) menu.addItem((i) => i.setTitle(`Delete the view “${current.name}”`).setIcon('trash').onClick(() => void ctx.saveSettings({ calendarViews: ctx.settings().calendarViews.filter((v) => v.name !== current.name) }).then(() => set(undefined))));
    }
    menu.showAtMouseEvent(ev);
  });
  return btn;
}

/** Everything open with no day yet: the inbox, project tasks without a date, loose tasks in notes. */
export function backlogTasks(ctx: UiContext): Task[] {
  const b = inboxItems(ctx.index.snapshot);
  return [...b.inbox, ...b.unscheduledProject, ...[...b.loose.values()].flat()].filter((t) => plainLabel(t.text).trim() !== '');   // an empty line is nothing to plan
}

/**
 * The backlog beside the grid. Drag a row onto a day or an hour to plan it; drag a block from the grid
 * back here to take it off the calendar.
 */
export function backlogPanel(ctx: UiContext, state: { backlogQuery?: string }, keep: (t: Task) => boolean): HTMLElement {
  const all = backlogTasks(ctx).filter(keep);
  const list = h('div', { cls: 'helm-backlog-list' });
  const draw = (): void => {
    list.replaceChildren();
    const q = (state.backlogQuery ?? '').trim().toLowerCase();
    const shown = q ? all.filter((t) => t.text.toLowerCase().includes(q) || (t.projectTitle ?? '').toLowerCase().includes(q)) : all;
    for (const t of shown.slice(0, 200)) {
      const row = h('div', { cls: 'helm-backlog-row', attr: { draggable: 'true', 'data-key': t.key }, title: `${plainLabel(t.text)}${t.projectTitle ? ` · ${t.projectTitle}` : ''}\nDrag onto the calendar to plan it`, onClick: () => openTaskEditor(ctx, t), onContextMenu: (ev: MouseEvent) => { ev.preventDefault(); taskMenu(ctx, t, ev); } },
        h('span', { cls: 'helm-backlog-grip' }, icon('grip-vertical')),
        h('span', { cls: 'helm-backlog-text', text: plainLabel(t.text) }),
        t.projectTitle ? chip(t.projectTitle, 'project') : t.origin === 'inbox' ? chip('inbox', 'area') : null,
      );
      paintEvent(ctx, row, t);
      hoverPreview(ctx, row, t.path, t.line);
      row.addEventListener('dragstart', (ev) => { setDragKeys(ev, t.key); row.classList.add('is-dragging'); });
      row.addEventListener('dragend', () => row.classList.remove('is-dragging'));
      list.appendChild(row);
    }
    if (shown.length === 0) list.appendChild(h('div', { cls: 'helm-hint', text: q ? 'Nothing matches.' : 'Nothing unplanned — everything has a day.' }));
    if (shown.length > 200) list.appendChild(h('div', { cls: 'helm-hint', text: `+${shown.length - 200} more — search to narrow it down` }));
  };
  const search = h('input', { cls: 'helm-backlog-search', attr: { type: 'search', placeholder: `Search ${all.length} unplanned…`, value: state.backlogQuery ?? '' } }) as HTMLInputElement;
  search.addEventListener('input', () => { state.backlogQuery = search.value; draw(); });
  const panel = h('div', { cls: 'helm-backlog' },
    h('div', { cls: 'helm-backlog-head' }, icon('inbox'), h('span', { cls: 'helm-backlog-title', text: 'Unplanned' }), h('span', { cls: 'helm-hint', text: String(all.length) })),
    search,
    list,
    h('div', { cls: 'helm-backlog-foot helm-hint', text: 'Drop a block here to take it off the calendar.' }),
  );
  draw();
  // A block dropped back here loses its day (and its hour).
  panel.addEventListener('dragover', (ev) => { if (ev.dataTransfer?.types.includes('text/helm-task')) { ev.preventDefault(); panel.classList.add('is-dropping'); } });
  panel.addEventListener('dragleave', (ev) => { if (!panel.contains(ev.relatedTarget as Node | null)) panel.classList.remove('is-dropping'); });
  panel.addEventListener('drop', (ev) => {
    ev.preventDefault();
    panel.classList.remove('is-dropping');
    const keys = dragKeys(ev).filter((k) => { const t = ctx.index.task(k); return t && (t.scheduled ?? t.noteDate) !== undefined; });
    if (keys.length === 0) return;
    void ctx.run('Unschedule', async () => {
      for (const key of keys) {
        const t = ctx.index.task(key);
        if (t?.time) await ctx.mutations.updateTask(key, { time: undefined });
        await ctx.mutations.schedule(key, undefined);
      }
      selection.clear();
    });
  });
  return panel;
}

