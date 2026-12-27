import { describe, expect, it } from 'vitest';
import { computeProductReport, type ReportEvent } from './productReport';

const DAY = 86_400_000;
// Noon IST on a fixed day, so +/- whole days never cross a boundary oddly.
const base = new Date('2026-12-01T06:30:00Z').getTime();
const at = (day: number) => new Date(base + day * DAY);
const ev = (
  userId: string,
  day: number,
  type = 'session_start',
  flags: string[] = [],
): ReportEvent => ({
  userId,
  type,
  at: at(day),
  flags,
});

describe('computeProductReport', () => {
  it('computes D1 and D7 return only for cohorts whose window has passed', () => {
    const events = [
      ev('a', 0),
      ev('a', 1), // returns next day
      ev('b', 0),
      ev('b', 5), // returns within 7 days, not next day
      ev('c', 0), // never returns
      ev('d', 9), // first seen yesterday: its D1 day is today, not over yet
    ];
    const r = computeProductReport(events, [], at(10));
    expect(r.users).toBe(4);
    expect(r.retention.d1).toEqual({ cohort: 3, returned: 1, rate: 0.333 });
    expect(r.retention.d7).toEqual({ cohort: 3, returned: 2, rate: 0.667 });
  });

  it('splits retention by the flags on at each user’s first session', () => {
    const events = [
      ev('a', 0, 'session_start', ['memory']),
      ev('a', 1),
      ev('b', 0, 'session_start', ['memory']),
      ev('c', 0),
      ev('c', 1),
      ev('d', 0),
      ev('d', 1),
    ];
    const r = computeProductReport(events, ['memory'], at(10));
    expect(r.byFlag.memory.on.d1).toEqual({ cohort: 2, returned: 1, rate: 0.5 });
    expect(r.byFlag.memory.off.d1).toEqual({ cohort: 2, returned: 2, rate: 1 });
  });

  it('reports call durations and feature rates without any content', () => {
    const events: ReportEvent[] = [
      { ...ev('a', 0, 'call_end'), props: { durationMs: 60_000 } },
      { ...ev('a', 0, 'call_end'), props: { durationMs: 180_000 } },
      ev('a', 0, 'recap_opened'),
      ev('a', 0, 'checkin_shown'),
      ev('a', 0, 'checkin_shown'),
      ev('a', 0, 'checkin_replied'),
    ];
    const r = computeProductReport(events, [], at(1));
    expect(r.calls).toEqual({ count: 2, durationP50Ms: 60_000, durationP90Ms: 180_000 });
    expect(r.rates).toEqual({ checkinReplyRate: 0.5, recapOpenRate: 0.5 });
  });
});
