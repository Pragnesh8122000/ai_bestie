/**
 * Product metrics for the phase-2 keep/kill rules (audit/PHASE2.md):
 * D1/D7 return, call length, feature rates, each split by flag cohort.
 *
 *   npm run product-report -w server            # human summary
 *   npm run product-report -w server -- --json  # full JSON
 *
 * Reads MONGODB_URI like the server. Output is counts and rates only.
 */
import mongoose from 'mongoose';
import { config } from '../config/index.js';
import { ProductEvent } from '../models/ProductEvent.js';
import { FEATURE_FLAGS } from '../features/flags.js';
import { computeProductReport } from '../utils/productReport.js';

await mongoose.connect(config.mongodb.uri);
try {
  const rows = await ProductEvent.find(
    {},
    { userId: 1, type: 1, at: 1, flags: 1, props: 1 },
  ).lean();
  const report = computeProductReport(
    rows.map((r) => ({
      userId: String(r.userId),
      type: r.type,
      at: r.at,
      flags: r.flags ?? [],
      props: r.props ? Object.fromEntries(Object.entries(r.props)) : undefined,
    })),
    FEATURE_FLAGS,
  );
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const r = (x: { rate: number | null; returned: number; cohort: number }) =>
      `${x.rate === null ? '-' : `${Math.round(x.rate * 100)}%`} (${x.returned}/${x.cohort})`;
    console.log(`users ${report.users}, active last 7 days ${report.activeLast7Days}`);
    console.log(`D1 return ${r(report.retention.d1)}   D7 return ${r(report.retention.d7)}`);
    console.log(
      `calls ${report.calls.count}, duration p50 ${report.calls.durationP50Ms ?? '-'} ms, p90 ${report.calls.durationP90Ms ?? '-'} ms`,
    );
    console.log(
      `check-in reply rate ${report.rates.checkinReplyRate ?? '-'}, recap open rate ${report.rates.recapOpenRate ?? '-'}`,
    );
    for (const [flag, s] of Object.entries(report.byFlag)) {
      if (!s.on.users) continue;
      console.log(`  ${flag}: on D7 ${r(s.on.d7)} vs off D7 ${r(s.off.d7)}`);
    }
  }
} finally {
  await mongoose.disconnect();
}
