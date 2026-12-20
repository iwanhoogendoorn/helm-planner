/**
 * The colour of a block on the calendar.
 *
 * Borrowed from Full Calendar's idea of a colour per calendar and per category, translated into what
 * Helm has: a colour you give a #tag wins, then one you give a project, then a habit's own colour, and
 * otherwise the block keeps its tone (task, meeting, project, habit). A solid block gets black or white
 * text, whichever reads better on it.
 */
import type { Habit, Task } from './types';

export interface CalendarColors {
  /** `#tag` (lower case, without the #) → `#rrggbb`. */
  tags: Record<string, string>;
  /** Project id → `#rrggbb`. */
  projects: Record<string, string>;
  /** Tinted is the soft fill Helm has always drawn; solid is a full colour block, like Full Calendar. */
  style: 'tinted' | 'solid';
}

export const DEFAULT_CALENDAR_COLORS: CalendarColors = { tags: {}, projects: {}, style: 'tinted' };

/** A swatch to start from: eight colours that hold up in light and dark themes. */
export const CALENDAR_SWATCHES = ['#e5484d', '#f76b15', '#ffc53d', '#30a46c', '#12a594', '#0090ff', '#8e4ec6', '#d6409f'];

const TAG = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;

/** The tags written in a task's text, lower case and without the #. */
export function tagsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TAG)) out.push(m[1]!.toLowerCase());
  return out;
}

export function normaliseTag(tag: string): string { return tag.trim().replace(/^#/, '').toLowerCase(); }

export function isHex(c: string | undefined): c is string { return !!c && /^#[0-9a-f]{6}$/i.test(c); }

export interface EventColor { color: string; source: 'tag' | 'project' | 'habit'; name: string }

/** The colour this task is drawn in, and what gave it, or undefined to keep its tone. */
export function eventColor(t: Task, colors: CalendarColors | undefined, habits?: Map<string, Habit>): EventColor | undefined {
  if (colors) {
    for (const tag of tagsOf(t.text)) {
      const c = colors.tags[tag];
      if (isHex(c)) return { color: c, source: 'tag', name: `#${tag}` };
    }
    const c = t.projectId ? colors.projects[t.projectId] : undefined;
    if (isHex(c)) return { color: c, source: 'project', name: t.projectTitle ?? t.projectId! };
  }
  if (t.id?.startsWith('hab-')) {
    const h = habits?.get(t.id);
    if (h?.color) return { color: `var(--color-${h.color})`, source: 'habit', name: h.title };
  }
  return undefined;
}

/** Black or white, whichever has more contrast on `hex` (WCAG relative luminance). A CSS variable gets white. */
export function textOn(hex: string): '#000000' | '#ffffff' {
  if (!isHex(hex)) return '#ffffff';
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
  // Contrast with black is (L + 0.05) / 0.05, with white 1.05 / (L + 0.05); they are equal at L ≈ 0.179.
  return lum > 0.179 ? '#000000' : '#ffffff';
}
