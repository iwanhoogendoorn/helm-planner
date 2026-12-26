/** Paste a list of goals: headings make the lists, and what each line becomes is shown before anything is written. */
import { Modal, Notice } from 'obsidian';
import { REPEAT_HEADINGS, YEAR_HEADING, parseGoalList } from '../../core/goals';
import { button, h } from '../dom';
import type { UiContext } from '../context';

export function openPasteGoals(ctx: UiContext, year: number): void {
  const m = new Modal(ctx.app);
  m.titleEl.setText(`Goals for ${year}`);
  const root = m.contentEl;
  root.addClass('helm-modal', 'helm-paste-goals');
  const text = h('textarea', { cls: 'helm-input-wide helm-paste-goals-input', attr: { rows: '14', 'aria-label': 'The list', placeholder: '# Day\n- Learn the guitar 30 min per day\n\n# Month\n- 2 x Songs on the piano\n\n# Year\n- Pass the exam\n    - Book a date\n\n## Travel\n- London' } });
  const preview = h('div', { cls: 'helm-paste-goals-preview' });
  const add = button('Add goals', { primary: true, onClick: () => {
    const raw = text.value;
    m.close();
    void ctx.run('Add goals', async () => {
      const r = await ctx.mutations.importGoals(String(year), raw);
      new Notice(`Added ${r.added} goal${r.added === 1 ? '' : 's'} to ${year}${r.skipped ? `; ${r.skipped} already there` : ''}.`);
    });
  } });
  const update = (): void => {
    const drafts = parseGoalList(text.value);
    const groups = new Map<string, number>();
    for (const d of drafts) groups.set(d.group ?? YEAR_HEADING, (groups.get(d.group ?? YEAR_HEADING) ?? 0) + 1 + (d.steps?.length ?? 0));
    preview.replaceChildren(...(drafts.length === 0 ? [h('span', { cls: 'helm-hint', text: `Headings make the lists: Day, Week, Month, Quarter and Half year repeat (“${REPEAT_HEADINGS.week}”), Year is for the whole year, and any other heading is a list of its own. A line indented under a goal becomes its sub-goal.` })] : [...groups].map(([g, n]) => h('span', { cls: 'helm-chip count', text: `${g}: ${n}` }))));
    const n = drafts.reduce((sum, d) => sum + 1 + (d.steps?.length ?? 0), 0);
    add.disabled = n === 0;
    add.lastElementChild!.textContent = n ? `Add ${n} goal${n === 1 ? '' : 's'}` : 'Add goals';
  };
  text.addEventListener('input', update);
  root.append(text, preview, h('div', { cls: 'helm-modal-buttons' }, h('span', { cls: 'helm-spacer' }), button('Cancel', { onClick: () => m.close() }), add));
  update();
  m.open();
  ctx.trackModal(m);
  setTimeout(() => text.focus(), 0);
}
