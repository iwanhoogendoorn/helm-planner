/**
 * Add subtasks under a task: lines indented beneath it, in the same note. The window stays open — Enter
 * adds one and clears the field for the next, a pasted list adds one per line, and Enter on an empty
 * field (or Done) closes it. What is already under the task, and what was just added, is listed below.
 */
import { Modal } from 'obsidian';
import type { Task } from '../../core/types';
import { shortLabel } from '../../core/label';
import { effortField, wikilinkSuggest } from '../fields';
import { button, h } from '../dom';
import type { UiContext } from '../context';

/** One subtask per non-empty line; list markers, checkboxes and numbering a pasted list carries are dropped. */
export function subtaskLines(raw: string): string[] {
  return raw.split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*+]\s+)?(?:\[[ xX/-]\]\s+)?(?:\d+[.)]\s+)?/, '').trim())
    .filter((l) => l !== '');
}

export function openSubtask(ctx: UiContext, parent: Task): void {
  const m = new Modal(ctx.app);
  m.titleEl.setText('Add subtasks');
  const root = m.contentEl;
  root.addClass('helm-modal', 'helm-subtask-modal');
  const text = h('textarea', { cls: 'helm-input-wide helm-subtask-input', attr: { rows: '1', placeholder: 'What is the next small piece? Enter adds it, and you can type the next.' } });
  wikilinkSuggest(ctx, text as unknown as HTMLInputElement);
  const effort = effortField();
  const list = h('ul', { cls: 'helm-subtask-list' });
  const counter = h('span', { cls: 'helm-subtask-count' });
  let added = 0;
  for (const k of parent.childKeys) {
    const c = ctx.index.task(k);
    if (c) list.append(h('li', { cls: 'is-existing', text: shortLabel(c.text, 90) }));
  }

  // Writes go one after another. The first gives the task an id, so every later one finds it again
  // even though writing a child can change the line's derived key.
  let parentId: string | undefined;
  let queue: Promise<void> = Promise.resolve();
  const write = (line: string, li: HTMLElement, e: number | undefined): void => {
    queue = queue.then(() => ctx.run('Add subtask', async () => {
      try {
        parentId ??= await ctx.mutations.ensureId(parent.key);
        const live = ctx.index.taskById(parentId) ?? ctx.index.task(parent.key);
        if (!live) throw new Error('The task went missing while its subtasks were written');
        await ctx.mutations.addTask({ text: line, parentKey: live.key, ...(e ? { fields: { effortMinutes: e, effortRaw: `${e}m` } } : {}) });
        li.removeClass('is-pending'); li.addClass('is-added');
      } catch (err) {
        li.removeClass('is-pending'); li.addClass('is-failed');
        throw err;
      }
    }));
  };

  const add = (): boolean => {
    const lines = subtaskLines(text.value);
    if (lines.length === 0) return false;
    const e = effort.get();
    for (const line of lines) {
      const li = h('li', { cls: 'is-pending', text: shortLabel(line, 90) });
      list.append(li);
      write(line, li, e);
    }
    added += lines.length;
    counter.setText(`${added} added`);
    text.value = '';
    text.style.height = '';
    text.focus();
    list.scrollTop = list.scrollHeight;
    return true;
  };
  const done = (): void => { add(); m.close(); };

  text.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.isComposing) return;
    if (ev.shiftKey) return;                       // Shift+Enter: a line break, for pasting by hand
    ev.preventDefault();
    if (!add()) m.close();                         // Enter on an empty field: finished
  });
  // A pasted list stays in the field as lines, so it can be checked before Enter adds them all.
  text.addEventListener('input', () => { text.style.height = ''; text.style.height = `${Math.min(text.scrollHeight, 160)}px`; });

  root.append(
    h('div', { cls: 'helm-hint' }, h('span', { text: 'Under: ' }), h('strong', { text: shortLabel(parent.text, 70) })),
    h('div', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Subtask' }), text),
    h('div', { cls: 'helm-field' }, h('span', { cls: 'helm-field-label', text: 'Effort' }), effort.el),
    h('div', { cls: 'helm-hint', text: 'Enter adds it and keeps the window open · paste a list for one subtask per line · Enter on an empty line or Done closes' }),
    list,
    h('div', { cls: 'helm-modal-buttons' }, counter, h('span', { cls: 'helm-spacer' }), button('Add', { icon: 'plus', onClick: () => { if (!add()) { ctx.notify('Give the subtask a title.'); text.focus(); } } }), button('Done', { primary: true, onClick: done })),
  );
  m.open();
  ctx.trackModal(m);
  setTimeout(() => text.focus(), 0);
}
