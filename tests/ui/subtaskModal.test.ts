// @vitest-environment jsdom
/** Adding subtasks: the window stays open, Enter adds one after another, a pasted list adds one per line. */
import { describe, expect, it } from 'vitest';
import { Modal } from '../stubs/obsidian';
import { TODAY } from '../data/fixture';
import { ctxFor } from './helpers';
import { openSubtask, subtaskLines } from '../../src/ui/modals/subtask';
import type { Task } from '../../src/core/types';

const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };
const enter = (el: HTMLElement, shiftKey = false): void => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true })); };

async function setup(): Promise<{ ctx: Awaited<ReturnType<typeof ctxFor>>['ctx']; parent: () => Task; input: HTMLTextAreaElement }> {
  const { ctx, m } = await ctxFor();
  await m.addTask({ text: 'Plan the move', date: TODAY, part: 'morning' });
  const parent = (): Task => ctx.index.allTasks().find((t) => t.text.includes('Plan the move') && t.origin !== 'daily-mirror')!;
  openSubtask(ctx, parent());
  const input = Modal.last!.contentEl.querySelector<HTMLTextAreaElement>('.helm-subtask-input')!;
  return { ctx, parent, input };
}
const children = (ctx: Awaited<ReturnType<typeof ctxFor>>['ctx'], p: Task): string[] => p.childKeys.map((k) => ctx.index.task(k)!.text.trim());

describe('the subtask window', () => {
  it('Enter adds one, clears the field and stays open, again and again, in order', async () => {
    const { ctx, parent, input } = await setup();
    for (const t of ['Book the van', 'Pack the books', 'Return the keys']) { input.value = t; enter(input); }
    expect(Modal.last!.opened).toBe(true);
    expect(input.value).toBe('');
    await settle();
    expect(children(ctx, parent())).toEqual(['Book the van', 'Pack the books', 'Return the keys']);
    expect(Modal.last!.contentEl.querySelectorAll('.helm-subtask-list li.is-added')).toHaveLength(3);
    expect(Modal.last!.contentEl.textContent).toContain('3 added');
  });

  it('Enter on an empty field closes it', async () => {
    const { input } = await setup();
    enter(input);
    expect(Modal.last!.opened).toBe(false);
  });

  it('a pasted list becomes one subtask per line, markers dropped', async () => {
    const { ctx, parent, input } = await setup();
    input.value = '- [ ] Measure the sofa\n* Order boxes\n\n3. Cancel the internet';
    enter(input);
    await settle();
    expect(children(ctx, parent())).toEqual(['Measure the sofa', 'Order boxes', 'Cancel the internet']);
  });

  it('Done adds what is still typed, then closes', async () => {
    const { ctx, parent, input } = await setup();
    input.value = 'Label the boxes';
    [...Modal.last!.contentEl.querySelectorAll('button')].find((b) => b.textContent?.includes('Done'))!.click();
    expect(Modal.last!.opened).toBe(false);
    await settle();
    expect(children(ctx, parent())).toEqual(['Label the boxes']);
  });

  it('subtaskLines keeps text and drops list syntax', () => {
    expect(subtaskLines('  - first\n+ second\n1) third\n- [x] fourth\n')).toEqual(['first', 'second', 'third', 'fourth']);
  });
});
