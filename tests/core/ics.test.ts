import { describe, expect, it } from 'vitest';
import { occurrences, parseIcs } from '../../src/core/ics';

const cal = (...events: string[]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n');
const ev = (...lines: string[]): string => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const localMinutes = (utc: number): number => { const d = new Date(utc); return d.getHours() * 60 + d.getMinutes(); };

describe('ics', () => {
  it('reads a floating timed event, an all-day one and folded lines', () => {
    const events = parseIcs(cal(
      ev('UID:a', 'SUMMARY:Dentist', 'DTSTART:20261221T140000', 'DTEND:20261221T150000', 'LOCATION:Main St\\, 4'),
      ev('UID:b', 'SUMMARY:Holiday in', '  Rome', 'DTSTART;VALUE=DATE:20261222', 'DTEND;VALUE=DATE:20261224'),
    ));
    const occ = occurrences(events, '2026-12-21', '2026-12-27');
    expect(occ).toEqual([
      { uid: 'a', title: 'Dentist', location: 'Main St, 4', date: '2026-12-21', allDay: false, start: 840, end: 900 },
      { uid: 'b', title: 'Holiday in Rome', date: '2026-12-22', allDay: true },
      { uid: 'b', title: 'Holiday in Rome', date: '2026-12-23', allDay: true },
    ]);
  });

  it('converts UTC and zoned times to this machine’s clock', () => {
    const events = parseIcs(cal(
      ev('UID:z', 'SUMMARY:Call', 'DTSTART:20261221T130000Z', 'DURATION:PT45M'),
      ev('UID:t', 'SUMMARY:NY sync', 'DTSTART;TZID=America/New_York:20261221T090000', 'DTEND;TZID=America/New_York:20261221T093000'),
    ));
    const occ = occurrences(events, '2026-12-21', '2026-12-21');
    const call = occ.find((o) => o.uid === 'z')!;
    expect(call.start).toBe(localMinutes(Date.UTC(2026, 11, 21, 13, 0)));
    expect(call.end! - call.start!).toBe(45);
    const ny = occ.find((o) => o.uid === 't')!;
    expect(ny.start).toBe(localMinutes(Date.UTC(2026, 11, 21, 14, 0)));   // 09:00 EST is 14:00 UTC
  });

  it('expands a weekly rule with BYDAY, skipping an EXDATE and a moved turn', () => {
    const events = parseIcs(cal(
      ev('UID:w', 'SUMMARY:Standup', 'DTSTART:20261201T090000', 'DTEND:20261201T091500', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR', 'EXDATE:20261223T090000'),
      ev('UID:w', 'SUMMARY:Standup (late)', 'RECURRENCE-ID:20261225T090000', 'DTSTART:20261225T110000', 'DTEND:20261225T111500'),
    ));
    const occ = occurrences(events, '2026-12-21', '2026-12-27');
    expect(occ.map((o) => `${o.date} ${o.start} ${o.title}`)).toEqual([
      '2026-12-21 540 Standup',
      '2026-12-25 660 Standup (late)',
    ]);
  });

  it('a daily rule from years ago still reaches today; COUNT and UNTIL stop it', () => {
    const events = parseIcs(cal(
      ev('UID:d', 'SUMMARY:Walk', 'DTSTART:20150101T070000', 'DTEND:20150101T073000', 'RRULE:FREQ=DAILY'),
      ev('UID:c', 'SUMMARY:Course', 'DTSTART:20261218T190000', 'DTEND:20261218T200000', 'RRULE:FREQ=DAILY;COUNT=4'),
      ev('UID:u', 'SUMMARY:Sprint', 'DTSTART;VALUE=DATE:20261214', 'RRULE:FREQ=WEEKLY;UNTIL=20261221'),
    ));
    const occ = occurrences(events, '2026-12-21', '2026-12-28');
    expect(occ.filter((o) => o.uid === 'd')).toHaveLength(8);
    expect(occ.filter((o) => o.uid === 'c').map((o) => o.date)).toEqual(['2026-12-21']);   // 18, 19, 20, 21
    expect(occ.filter((o) => o.uid === 'u').map((o) => o.date)).toEqual(['2026-12-21']);
  });

  it('monthly by nth weekday and by month day, and cancelled events', () => {
    const events = parseIcs(cal(
      ev('UID:m', 'SUMMARY:Board', 'DTSTART:20260105T100000', 'DTEND:20260105T110000', 'RRULE:FREQ=MONTHLY;BYDAY=1MO'),
      ev('UID:r', 'SUMMARY:Rent', 'DTSTART;VALUE=DATE:20260131', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'),
      ev('UID:x', 'SUMMARY:Off', 'STATUS:CANCELLED', 'DTSTART:20261221T100000'),
      ev('UID:al', 'SUMMARY:With alarm', 'DTSTART:20261222T100000', 'BEGIN:VALARM', 'TRIGGER:-PT15M', 'SUMMARY:alarm text', 'END:VALARM'),
    ));
    expect(occurrences(events, '2026-12-01', '2026-12-31').map((o) => `${o.uid} ${o.date}`)).toEqual(['m 2026-12-07', 'al 2026-12-22', 'r 2026-12-31']);
    expect(occurrences(events, '2026-12-22', '2026-12-22')[0]!.title).toBe('With alarm');
  });
});
