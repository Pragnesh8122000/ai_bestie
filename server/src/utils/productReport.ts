/**
 * Pure product-metrics report over ProductEvent rows (see
 * scripts/product-report.mts). Days are IST calendar days, the team's.
 * Everything here is counts and rates: no content exists in the input.
 */
export interface ReportEvent {
  userId: string;
  type: string;
  at: Date;
  flags: string[];
  props?: Record<string, number>;
}

export interface Retention {
  cohort: number;
  returned: number;
  rate: number | null;
}

export interface CohortStats {
  users: number;
  d1: Retention;
  d7: Retention;
}

export interface ProductReport {
  generatedAt: string;
  users: number;
  activeLast7Days: number;
  eventCounts: Record<string, number>;
  calls: { count: number; durationP50Ms: number | null; durationP90Ms: number | null };
  retention: { d1: Retention; d7: Retention };
  /** Per flag: users whose first session had it on vs. off. */
  byFlag: Record<string, { on: CohortStats; off: CohortStats }>;
  rates: { checkinReplyRate: number | null; recapOpenRate: number | null };
}

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const dayOf = (d: Date) => Math.floor((d.getTime() + IST_OFFSET_MS) / DAY_MS);

const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);

function pct(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

interface UserDays {
  first: number;
  days: Set<number>;
  firstFlags: string[];
}

function retention(users: UserDays[], today: number, window: 1 | 7): Retention {
  // Only users whose whole window (through day first+window) has already
  // ended count, so recent sign-ups can't drag the rate down.
  const cohort = users.filter((u) => u.first + window < today);
  const returned = cohort.filter((u) => {
    for (let d = u.first + 1; d <= u.first + window; d++) if (u.days.has(d)) return true;
    return false;
  }).length;
  return { cohort: cohort.length, returned, rate: ratio(returned, cohort.length) };
}

function cohortStats(users: UserDays[], today: number): CohortStats {
  return { users: users.length, d1: retention(users, today, 1), d7: retention(users, today, 7) };
}

export function computeProductReport(
  events: ReportEvent[],
  flags: readonly string[],
  now = new Date(),
): ProductReport {
  const today = dayOf(now);
  const byUser = new Map<string, UserDays>();
  const counts: Record<string, number> = {};
  const durations: number[] = [];

  const sorted = [...events].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const e of sorted) {
    counts[e.type] = (counts[e.type] ?? 0) + 1;
    const day = dayOf(e.at);
    let u = byUser.get(e.userId);
    if (!u) {
      u = { first: day, days: new Set(), firstFlags: e.flags };
      byUser.set(e.userId, u);
    }
    u.days.add(day);
    if (e.type === 'call_end' && typeof e.props?.durationMs === 'number') {
      durations.push(e.props.durationMs);
    }
  }

  const users = [...byUser.values()];
  const byFlag: ProductReport['byFlag'] = {};
  for (const flag of flags) {
    byFlag[flag] = {
      on: cohortStats(
        users.filter((u) => u.firstFlags.includes(flag)),
        today,
      ),
      off: cohortStats(
        users.filter((u) => !u.firstFlags.includes(flag)),
        today,
      ),
    };
  }

  return {
    generatedAt: now.toISOString(),
    users: users.length,
    activeLast7Days: users.filter((u) => [...u.days].some((d) => d > today - 7)).length,
    eventCounts: counts,
    calls: {
      count: counts.call_end ?? 0,
      durationP50Ms: pct(durations, 50),
      durationP90Ms: pct(durations, 90),
    },
    retention: { d1: retention(users, today, 1), d7: retention(users, today, 7) },
    byFlag,
    rates: {
      checkinReplyRate: ratio(counts.checkin_replied ?? 0, counts.checkin_shown ?? 0),
      recapOpenRate: ratio(counts.recap_opened ?? 0, counts.call_end ?? 0),
    },
  };
}
