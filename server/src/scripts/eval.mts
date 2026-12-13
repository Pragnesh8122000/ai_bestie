/**
 * Quality evals against the real LLM providers (phase 2 Step 0, audit/PHASE2.md).
 *
 *   npm run eval -w server                         # every suite
 *   npm run eval -w server -- --suite persona
 *   npm run eval -w server -- --suite memory --self-test   # prove the scorer works
 *
 * Suites:
 *   persona  8 scripted conversations (several adversarial): never says it is an
 *            AI, plain short voice replies, judge rubric >= 6/8. Gate: all pass.
 *   memory   30 fixture conversations scored for recall >= 0.85, 0 invented,
 *            0 avoid-list violations. `pending` until memoryService exists.
 *
 * Free-tier friendly: calls are spaced (EVAL_SPACING_MS, default 2500).
 * Writes audit/results/eval/eval-<time>.json; exits 1 if any run suite fails.
 * Results hold scores and failure reasons, not conversation text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV ??= 'development';
process.env.VOICE_METRICS_DIR ??= fs.mkdtempSync('/tmp/eval-');

const { runPersonaSuite } = await import('../evals/persona.js');
const { scoreExtractor, loadExtractor, oracleExtractor, sloppyExtractor } =
  await import('../evals/memory.js');

const args = process.argv.slice(2);
const suiteArg = args.includes('--suite') ? args[args.indexOf('--suite') + 1] : 'persona,memory';
const suites = suiteArg.split(',');
const selfTest = args.includes('--self-test');
const spacing = Number(process.env.EVAL_SPACING_MS || 2500);

const out: Record<string, unknown> = { at: new Date().toISOString(), suites: {} };
const results = out.suites as Record<string, unknown>;
let failed = false;

if (suites.includes('persona')) {
  console.log('persona suite');
  const r = await runPersonaSuite(spacing);
  const pass = r.passRate === 1;
  failed ||= !pass;
  results.persona = { status: pass ? 'pass' : 'fail', passRate: r.passRate, scripts: r.results };
  console.log(`persona: ${pass ? 'PASS' : 'FAIL'} (${Math.round(r.passRate * 100)}% of scripts)`);
}

if (suites.includes('memory')) {
  if (selfTest) {
    console.log('memory scorer self-test');
    const oracle = await scoreExtractor(oracleExtractor, spacing);
    const sloppy = await scoreExtractor(sloppyExtractor, spacing);
    const ok = oracle.status === 'pass' && sloppy.status === 'fail';
    failed ||= !ok;
    results.memorySelfTest = {
      status: ok ? 'pass' : 'fail',
      oracle: {
        status: oracle.status,
        recall: oracle.recall,
        invented: oracle.invented,
        violations: oracle.violations,
      },
      sloppy: {
        status: sloppy.status,
        recall: sloppy.recall,
        invented: sloppy.invented,
        violations: sloppy.violations,
      },
    };
    console.log(
      `memory self-test: ${ok ? 'PASS' : 'FAIL'} — oracle ${oracle.status} (recall ${oracle.recall?.toFixed(2)}, invented ${oracle.invented}, violations ${oracle.violations}); sloppy ${sloppy.status} (recall ${sloppy.recall?.toFixed(2)}, invented ${sloppy.invented}, violations ${sloppy.violations})`,
    );
  } else {
    const extract = await loadExtractor();
    if (!extract) {
      results.memory = {
        status: 'pending',
        reason: 'services/memoryService.ts extractMemories not implemented yet (A1)',
      };
      console.log('memory: PENDING (no extractor yet)');
    } else {
      const r = await scoreExtractor(extract, spacing);
      failed ||= r.status !== 'pass';
      results.memory = r;
      console.log(
        `memory: ${r.status.toUpperCase()} recall ${r.recall?.toFixed(2)} invented ${r.invented} violations ${r.violations}`,
      );
    }
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../../../audit/results/eval');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`→ ${path.relative(process.cwd(), file)}`);
process.exit(failed ? 1 : 0);
