/**
 * Colours on the calendar, as you see and set them: a block painted in its tag's or project's colour,
 * and a small picker reached from a block's menu (or the settings) to choose one.
 */
import { Modal, type Menu } from 'obsidian';
import type { Task } from '../core/types';
import { CALENDAR_SWATCHES, eventColor, isHex, normaliseTag, tagsOf, textOn, type CalendarColors } from '../core/eventColor';
import { button, h } from './dom';
import type { UiContext } from './context';

/** Paint a block (a time-grid box, an all-day line, a month cell line) in the colour its task has, if any. */
export function paintEvent(ctx: UiContext, el: HTMLElement, t: Task): void {
  const colors = ctx.settings().calendarColors;
  const c = eventColor(t, colors, ctx.index.snapshot.habits);
  if (!c) return;
  el.classList.add('has-color');
  el.style.setProperty('--ev-color', c.color);
  if (colors?.style === 'solid') {
    el.classList.add('is-solid');
    el.style.setProperty('--ev-text', textOn(c.color));
  }
  el.dataset.colorFrom = c.name;
}

type Target = { kind: 'tag'; tag: string } | { kind: 'project'; id: string; title: string };

const labelOf = (t: Target): string => (t.kind === 'tag' ? `#${t.tag}` : t.title);

function current(colors: CalendarColors, t: Target): string | undefined {
  return t.kind === 'tag' ? colors.tags[t.tag] : colors.projects[t.id];
}

export async function setColor(ctx: UiContext, target: Target, color: string | undefined): Promise<void> {
  const cc = ctx.settings().calendarColors;
  const tags = { ...cc.tags };
  const projects = { ...cc.projects };
  if (target.kind === 'tag') { if (color) tags[target.tag] = color; else delete tags[target.tag]; }
  else { if (color) projects[target.id] = color; else delete projects[target.id]; }
  await ctx.saveSettings({ calendarColors: { ...cc, tags, projects } });
  ctx.refresh();
}

/** A swatch grid, a free colour and "No colour", for one tag or one project. */
export function openColorPicker(ctx: UiContext, target: Target): void {
  const m = new Modal(ctx.app);
  m.titleEl.setText(`Colour for ${labelOf(target)}`);
  m.contentEl.addClass('helm-modal', 'helm-color-modal');
  const now = current(ctx.settings().calendarColors, target);
  const pick = (c: string | undefined): void => { m.close(); void ctx.run('Colour', () => setColor(ctx, target, c)); };
  const custom = h('input', { cls: 'helm-color-custom', attr: { type: 'color', value: isHex(now) ? now : CALENDAR_SWATCHES[5]!, title: 'Any colour' } }) as HTMLInputElement;
  custom.addEventListener('change', () => pick(custom.value));
  m.contentEl.append(
    h('p', { cls: 'helm-hint', text: target.kind === 'tag' ? 'Every task with this tag is drawn in it on the calendar. A tag colour wins over a project colour.' : 'Every task in this project is drawn in it on the calendar, unless a tag on the task has a colour of its own.' }),
    h('div', { cls: 'helm-swatches' },
      ...CALENDAR_SWATCHES.map((c) => h('button', { cls: ['helm-swatch', now?.toLowerCase() === c && 'is-active'], style: { background: c }, attr: { 'aria-label': c, title: c }, onClick: () => pick(c) })),
      h('label', { cls: 'helm-swatch helm-swatch-custom', title: 'Any colour' }, custom),
    ),
    h('div', { cls: 'helm-modal-buttons' }, now ? button('No colour', { onClick: () => pick(undefined) }) : null, h('span', { cls: 'helm-spacer' }), button('Close', { onClick: () => m.close() })),
  );
  m.open();
  ctx.trackModal?.(m);
}

/** "Colour" in a task's menu: one line per tag on the task and one for its project. */
export function addColorItems(menu: Menu, ctx: UiContext, t: Task): void {
  const targets: Target[] = [
    ...tagsOf(t.text).map((tag): Target => ({ kind: 'tag', tag: normaliseTag(tag) })),
    ...(t.projectId ? [{ kind: 'project', id: t.projectId, title: t.projectTitle ?? t.projectId } as Target] : []),
  ];
  menu.addItem((i) => {
    i.setTitle('Colour on the calendar').setIcon('palette');
    if (targets.length === 0) { i.setTitle('Colour — give it a #tag or a project first').setDisabled(true); return; }
    const sub = (i as unknown as { setSubmenu: () => Menu }).setSubmenu();
    const cc = ctx.settings().calendarColors;
    for (const target of targets) {
      const has = current(cc, target);
      sub.addItem((j) => j.setTitle(`${target.kind === 'tag' ? 'Tag' : 'Project'} ${labelOf(target)}${has ? ' ●' : ''}…`).setIcon(target.kind === 'tag' ? 'hash' : 'folder').onClick(() => openColorPicker(ctx, target)));
    }
  });
}
