/**
 * Calendar feeds: the .ics addresses you add in the settings, fetched now and then and kept in memory,
 * and turned into read-only "tasks" the time grid can lay out beside your own. Nothing here writes to
 * the vault; an event from a feed is never in the index.
 */
import type { CalendarFeed, IsoDate, Task } from '../core/types';
import { occurrences, parseIcs, type IcsEvent } from '../core/ics';
import { toHhmm } from './timegrid';

export type Fetcher = (url: string) => Promise<string>;

interface Cached { events: IcsEvent[]; fetchedAt: number; error?: string }

/** How old a feed may get before it is fetched again. */
const STALE_MS = 15 * 60 * 1000;

export class ExternalCalendars {
  private cache = new Map<string, Cached>();
  private inflight = new Map<string, Promise<void>>();

  constructor(private feeds: () => CalendarFeed[], private fetcher: Fetcher, private onChange: () => void, private now: () => number = Date.now) {}

  /** Fetch every enabled feed that is missing or stale (or all of them, with `force`). */
  async refresh(force = false): Promise<void> {
    const due = this.feeds().filter((f) => f.enabled && f.url.trim() && (force || !this.cache.has(f.id) || this.now() - this.cache.get(f.id)!.fetchedAt > STALE_MS));
    await Promise.all(due.map((f) => this.fetchOne(f)));
  }

  private fetchOne(f: CalendarFeed): Promise<void> {
    const running = this.inflight.get(f.id);
    if (running) return running;
    const p = (async () => {
      try {
        const url = f.url.trim().replace(/^webcal:\/\//i, 'https://');
        const text = await this.fetcher(url);
        if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('not a calendar (.ics) file');
        this.cache.set(f.id, { events: parseIcs(text), fetchedAt: this.now() });
      } catch (err) {
        const prev = this.cache.get(f.id);
        this.cache.set(f.id, { events: prev?.events ?? [], fetchedAt: this.now(), error: (err as Error).message || String(err) });
      } finally {
        this.inflight.delete(f.id);
        this.onChange();
      }
    })();
    this.inflight.set(f.id, p);
    return p;
  }

  status(id: string): { events: number; fetchedAt?: number; error?: string } {
    const c = this.cache.get(id);
    return c ? { events: c.events.length, fetchedAt: c.fetchedAt, ...(c.error ? { error: c.error } : {}) } : { events: 0 };
  }

  /** The feeds' events between two days, as tasks the grid can draw. Kicks off a refresh when stale. */
  tasksBetween(from: IsoDate, to: IsoDate): Task[] {
    void this.refresh();
    const out: Task[] = [];
    for (const f of this.feeds()) {
      if (!f.enabled) continue;
      const c = this.cache.get(f.id);
      if (!c) continue;
      for (const o of occurrences(c.events, from, to)) out.push(externalTask(f, o));
    }
    return out;
  }
}

/** One event as a Task-shaped value: enough for the grid, marked `external` so nothing tries to edit it. */
export function externalTask(f: Pick<CalendarFeed, 'id' | 'name' | 'color'>, o: ReturnType<typeof occurrences>[number]): Task {
  return {
    key: `ext:${f.id}:${o.uid}:${o.date}:${o.start ?? 'day'}`,
    text: o.title,
    status: 'todo',
    path: '',
    line: -1,
    depth: 0,
    childKeys: [],
    origin: 'note',
    noteDate: o.date,
    ...(o.allDay || o.start === undefined ? {} : { time: { start: toHhmm(o.start), end: toHhmm(Math.min(o.end ?? o.start + 30, 24 * 60 - 1)) } }),
    external: { feedId: f.id, feed: f.name, color: f.color, ...(o.location ? { location: o.location } : {}) },
  } as unknown as Task;
}
