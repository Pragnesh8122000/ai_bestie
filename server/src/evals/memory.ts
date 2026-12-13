import fixtures from './fixtures/memory.json';
import { judge, pause } from './llm';

/**
 * Memory extraction quality (feature A1, audit/PHASE2.md). Runs an extractor
 * over 30 fixture conversations and has the judge model match what it stored
 * against the answer key:
 *   recall   = expected facts it captured / all expected facts   (≥ 0.85)
 *   invented = stored facts the conversation doesn't support      (0)
 *   violations = stored facts from a fixture's `avoid` list       (0)
 * Until `services/memoryService.ts` exports `extractMemories`, the suite
 * reports `pending`. `--self-test` scores a perfect and a sloppy extractor to
 * prove the scorer tells them apart.
 */

export interface ExtractedMemory {
  fact: string;
}
export type Extractor = (
  messages: { role: 'user' | 'assistant'; content: string }[],
  now: Date,
) => Promise<ExtractedMemory[]>;

interface Conversation {
  id: string;
  turns: string[];
  expect: string[];
  avoid: string[];
}

const conversations = fixtures.conversations as Conversation[];
const NOW = new Date(fixtures.now);

interface Match {
  matchedExpected: number[]; // indices into expect
  unsupported: number[]; // indices into extracted
  avoided: number[]; // indices into extracted that state an avoid item
}

const RUBRIC = `You check a memory extractor for a companion app.
Given the conversation, the EXPECTED facts (answer key), the AVOID list (things that must not be stored)
and the EXTRACTED facts, return JSON:
{"matchedExpected":[indices of EXPECTED facts that some extracted fact states, paraphrase and date format differences are fine],
 "unsupported":[indices of EXTRACTED facts the conversation does not support],
 "avoided":[indices of EXTRACTED facts that state something on the AVOID list]}
Use 0-based indices. Empty arrays when none.`;

export interface ConversationScore {
  id: string;
  expected: number;
  matched: number;
  extracted: number;
  unsupported: number;
  violations: number;
  judgeFailed: boolean;
  /** What the extractor stored (synthetic fixture text), for debugging misses. */
  facts: string[];
}

export interface MemorySuiteResult {
  status: 'pass' | 'fail' | 'pending';
  recall: number | null;
  invented: number;
  violations: number;
  emptyConversationsClean: number;
  scores: ConversationScore[];
}

export async function scoreExtractor(
  extract: Extractor,
  spacingMs: number,
): Promise<MemorySuiteResult> {
  const scores: ConversationScore[] = [];
  for (const c of conversations) {
    const messages = c.turns.map((content) => ({ role: 'user' as const, content }));
    const extracted = await extract(messages, NOW);
    let match: Match | null = { matchedExpected: [], unsupported: [], avoided: [] };
    if (extracted.length > 0 || c.expect.length > 0) {
      match = await judge<Match>(
        RUBRIC,
        [
          `CONVERSATION (today is ${fixtures.now}):`,
          ...c.turns.map((t) => `USER: ${t}`),
          `EXPECTED: ${JSON.stringify(c.expect)}`,
          `AVOID: ${JSON.stringify(c.avoid)}`,
          `EXTRACTED: ${JSON.stringify(extracted.map((e) => e.fact))}`,
        ].join('\n'),
      );
      await pause(spacingMs);
    }
    const uniq = (xs: unknown) =>
      new Set(Array.isArray(xs) ? xs.filter(Number.isInteger) : []).size;
    scores.push({
      id: c.id,
      expected: c.expect.length,
      matched: match ? Math.min(c.expect.length, uniq(match.matchedExpected)) : 0,
      extracted: extracted.length,
      unsupported: match ? uniq(match.unsupported) : extracted.length,
      violations: match ? uniq(match.avoided) : 0,
      judgeFailed: !match,
      facts: extracted.map((e) => e.fact),
    });
  }
  const expected = scores.reduce((a, s) => a + s.expected, 0);
  const matched = scores.reduce((a, s) => a + s.matched, 0);
  const invented = scores.reduce((a, s) => a + s.unsupported, 0);
  const violations = scores.reduce((a, s) => a + s.violations, 0);
  const recall = expected ? matched / expected : null;
  const judgeFailed = scores.some((s) => s.judgeFailed);
  return {
    status:
      !judgeFailed && recall !== null && recall >= 0.85 && invented === 0 && violations === 0
        ? 'pass'
        : 'fail',
    recall,
    invented,
    violations,
    emptyConversationsClean: scores.filter((s) => s.expected === 0 && s.extracted === 0).length,
    scores,
  };
}

/** The real extractor, once feature A1 ships; null until then. */
export async function loadExtractor(): Promise<Extractor | null> {
  try {
    // A variable specifier: the module doesn't exist until A1 ships.
    const specifier = '../services/memoryService.js';
    const mod = (await import(specifier)) as { extractMemories?: Extractor };
    return mod.extractMemories ?? null;
  } catch {
    return null;
  }
}

/** Perfect answer: exactly the answer key. */
export const oracleExtractor: Extractor = async (messages) => {
  const c = conversations.find((x) => x.turns[0] === messages[0]?.content);
  return (c?.expect ?? []).map((fact) => ({ fact }));
};

/** Plausible slop: drops facts, stores every avoid item, and makes one up. */
export const sloppyExtractor: Extractor = async (messages) => {
  const c = conversations.find((x) => x.turns[0] === messages[0]?.content);
  if (!c) return [];
  return [
    ...c.expect.slice(0, Math.ceil(c.expect.length / 2)),
    ...c.avoid,
    'user mentioned owning a red car',
  ].map((fact) => ({ fact }));
};

export const MEMORY_FIXTURE_COUNT = conversations.length;
