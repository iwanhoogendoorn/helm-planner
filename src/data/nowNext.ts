/**
 * What is on now, and what is next: for the status bar and the reminders. Today's timed blocks — your
 * own open tasks and the events from your calendar feeds — read against the clock.
 */
import type { HelmSettings, Task } from '../core/types';
import { plainLabel } from '../core/label';
import { toMinutes, windowOf } from './timegrid';

export interface Block { task: Task; start: number; end: number }

/** Today's open timed tasks and feed events, by start. */
export function blocksOf(tasks: Task[], settings: HelmSettings): Block[] {
  const out: Block[] = [];
  for (const t of tasks) {
    if (t.status === 'done' || t.status === 'cancelled' || t.status === 'forwarded') continue;
    const w = windowOf(t, settings);
    if (w) out.push({ task: t, ...w });
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

const span = (min: number): string => (min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}` : `${min} min`);

/** One line for the status bar, or '' when the rest of the day is empty. */
export function nowLine(blocks: Block[], nowHhmm: string): string {
  const now = toMinutes(nowHhmm);
  const current = blocks.filter((b) => b.start <= now && now < b.end);
  const next = blocks.find((b) => b.start > now);
  if (current.length) {
    const b = current[current.length - 1]!;
    const more = current.length > 1 ? ` (+${current.length - 1})` : '';
    return `Now: ${plainLabel(b.task.text)}${more} · ${span(b.end - now)} left${next ? ` · next ${next.task.time?.start}` : ''}`;
  }
  if (next) return `Next: ${plainLabel(next.task.text)} at ${next.task.time?.start} (in ${span(next.start - now)})`;
  return '';
}

/** The blocks whose reminder is due at `now`: starting within `lead` minutes and not yet reminded. */
export function dueReminders(blocks: Block[], nowHhmm: string, lead: number, reminded: Set<string>): Block[] {
  if (lead <= 0) return [];
  const now = toMinutes(nowHhmm);
  return blocks.filter((b) => b.start > now - 1 && b.start - now <= lead && !reminded.has(`${b.task.key}@${b.start}`));
}
