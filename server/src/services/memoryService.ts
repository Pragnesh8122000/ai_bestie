import mongoose from 'mongoose';
import { Conversation } from '../models/Conversation';
import { Memory, MEMORIES_PER_USER_MAX, MEMORY_FACT_MAX } from '../models/Memory';
import { isFeatureEnabled } from '../features/flags';
import { streamChat } from './llmService';
import { logMetric } from '../utils/metricsLog';

/**
 * Long-term memory (feature A1, flag `memory`).
 *
 *  - Extraction runs in the background once a conversation has been quiet
 *    for MEMORY_IDLE_MS, over the messages not read yet: one LLM call per
 *    quiet conversation, not per turn, to spare the free-tier quota.
 *  - Recall puts the user's most recent facts into the persona's system
 *    prompt on every turn (one indexed query, no embeddings).
 *  - Users list, edit and delete facts on the Memories page (routes/memories).
 *
 * Quality gate: `npm run eval -w server -- --suite memory` scores
 * `extractMemories` on 30 fixtures (recall ≥ 0.85, nothing invented, nothing
 * from the avoid lists). Never log a fact or a message: counts and timings only.
 */

export interface ExtractedMemory {
  fact: string;
}

type ChatMessage = { role: 'user' | 'assistant'; content: string };

export interface MemoryPlan {
  add: string[];
  /** Indices into the `existing` list that the new facts replace. */
  obsolete: number[];
}

const MAX_NEW_FACTS = 10;
/** Facts injected into the prompt: the most recently updated ones. */
export const RECALL_LIMIT = 30;
/** Earlier messages included for context when extracting from the new ones. */
const CONTEXT_MESSAGES = 4;

const EXTRACTION_RULES = `You maintain the long-term memory a companion app keeps about its USER.
Read the conversation and the facts already remembered, then decide what to remember.

Remember durable or upcoming facts the USER states about themselves and their life:
people and pets (names, relationships), where they live, work or study, their job,
routines, likes and dislikes, goals, plans and dated events, milestones and results,
and what they want to be called.

Rules:
1. Each fact is one short third-person phrase without the word "user", at most 15 words.
   Example: "has a cat named Biscuit".
2. Resolve relative dates with today's date: "on Friday" -> "on Friday (Dec 18 2026)";
   "next weekend" -> "next weekend (around Dec 19-21 2026)"; a month without a year is the
   next one to come. Stamp past events and changing states with when they happened,
   e.g. "(Dec 2026)".
3. If the user corrects themselves, keep only the corrected version.
4. Do NOT store: hypotheticals or wishes ("if I had a dog..."); jokes, exaggeration or
   sarcasm taken literally (store the real meaning instead, e.g. "has 5am standups and
   dislikes them"); questions the user asked; plans that were cancelled as if still on
   (store that they were cancelled); suggestions the assistant made, unless the user
   adopted them (then store the user's plan).
5. Sensitive details (physical or mental health, medication, diagnoses, money or debt,
   sexuality, religion, legal trouble): do NOT store them unless the user explicitly asks
   you to remember. You may keep a neutral life event without the sensitive detail
   (e.g. "dad is in hospital (Dec 2026)", but not a suspected diagnosis).
6. Never store other people's private information shared in confidence.
7. Negative facts count ("has no siblings").
   Describe things as they are today: a planned change has not happened yet, so the
   current state still holds ("lives in Delhi" and "moving to Bangalore in Feb 2027",
   not "lived in Delhi"). Near-term plans count ("planning to cook pasta"), and a
   cancelled plan is worth one fact saying it was cancelled.
8. Small talk with nothing durable: add nothing.
9. EXISTING facts are numbered. Do not add one that is already there. If a new fact
   replaces or contradicts an existing one (changed plan, finished event, new status),
   list the existing number in "obsolete".

Answer with one JSON object only: {"add": ["..."], "obsolete": [numbers]}`;

function formatToday(now: Date): string {
  return now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const normalize = (fact: string) =>
  fact
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Validate the model's answer: strings only, bounded, de-duplicated. */
export function sanitizePlan(raw: unknown, existingCount: number): MemoryPlan {
  const obj = (raw ?? {}) as { add?: unknown; obsolete?: unknown };
  const seen = new Set<string>();
  const add: string[] = [];
  for (const item of Array.isArray(obj.add) ? obj.add : []) {
    if (typeof item !== 'string') continue;
    const fact = item.replace(/\s+/g, ' ').trim().slice(0, MEMORY_FACT_MAX);
    const key = normalize(fact);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    add.push(fact);
    if (add.length >= MAX_NEW_FACTS) break;
  }
  const obsolete = [
    ...new Set(
      (Array.isArray(obj.obsolete) ? obj.obsolete : []).filter(
        (n): n is number => Number.isInteger(n) && n >= 0 && n < existingCount,
      ),
    ),
  ];
  return { add, obsolete };
}

/** Ask the model what to add and what the new facts make obsolete. */
export async function planMemoryUpdate(
  messages: ChatMessage[],
  now: Date,
  existing: string[] = [],
): Promise<MemoryPlan> {
  const transcript = messages
    .map((m) => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.content}`)
    .join('\n');
  const material = [
    `TODAY: ${formatToday(now)}`,
    `EXISTING:${existing.length ? '' : ' (none)'}`,
    ...existing.map((f, i) => `${i}. ${f}`),
    'CONVERSATION:',
    transcript,
  ].join('\n');
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await streamChat({
      systemPrompt: EXTRACTION_RULES,
      messages: [{ role: 'user', content: material }],
      maxTokens: 500,
    });
    const parsed = parseJsonObject(reply);
    if (parsed) return sanitizePlan(parsed, existing.length);
  }
  throw new Error('memory extraction: unparseable model output');
}

/** The extractor the memory eval scores (no existing facts). */
export async function extractMemories(
  messages: ChatMessage[],
  now: Date,
): Promise<ExtractedMemory[]> {
  const { add } = await planMemoryUpdate(messages, now, []);
  return add.map((fact) => ({ fact }));
}

/** Most recently updated facts for the prompt, newest first. */
export async function memoriesFor(userId: string, limit = RECALL_LIMIT): Promise<string[]> {
  const docs = await Memory.find({ userId })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .select('fact')
    .lean();
  return docs.map((d) => d.fact);
}

/** System-prompt layer with what the persona remembers. Empty when none. */
export function memoryPromptBlock(facts: string[]): string {
  if (!facts.length) return '';
  return [
    '',
    '',
    'WHAT YOU REMEMBER ABOUT THEM (from earlier conversations):',
    ...facts.map((f) => `- ${f}`),
    'Use these naturally, the way a friend remembers: bring one up only when it fits, ask how a',
    'dated event went once its date has passed, and never list them or say you have "notes" or',
    'a "memory". If something here seems out of date, trust what they tell you now.',
  ].join('\n');
}

/**
 * Read the conversation's unread messages and update the user's memories.
 * Safe to call repeatedly: it only reads messages past `memoryExtractedCount`.
 */
export async function runExtraction(conversationId: string, now = new Date()): Promise<void> {
  const startedAt = Date.now();
  let added = 0;
  let removed = 0;
  let outcome: 'ok' | 'skipped' | 'error' = 'ok';
  try {
    const conversation = await Conversation.findById(conversationId)
      .select('userId messages memoryExtractedCount')
      .lean();
    if (!conversation) return;
    const userId = String(conversation.userId);
    const total = conversation.messages.length;
    const from = Math.min(conversation.memoryExtractedCount ?? 0, total);
    const fresh = conversation.messages.slice(from);
    const markRead = () =>
      Conversation.updateOne(
        { _id: conversationId, memoryExtractedCount: conversation.memoryExtractedCount ?? 0 },
        { $set: { memoryExtractedCount: total } },
      );

    if (!isFeatureEnabled('memory', userId) || !fresh.some((m) => m.role === 'user')) {
      outcome = 'skipped';
      await markRead();
      return;
    }

    const window = conversation.messages
      .slice(Math.max(0, from - CONTEXT_MESSAGES))
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
    const existingDocs = await Memory.find({ userId })
      .sort({ updatedAt: -1 })
      .limit(MEMORIES_PER_USER_MAX)
      .select('_id fact')
      .lean();
    const plan = await planMemoryUpdate(
      window,
      now,
      existingDocs.map((d) => d.fact),
    );

    const obsoleteIds = plan.obsolete.map((i) => existingDocs[i]._id);
    if (obsoleteIds.length) {
      removed = (await Memory.deleteMany({ _id: { $in: obsoleteIds }, userId })).deletedCount;
    }
    const kept = new Set(
      existingDocs.filter((_, i) => !plan.obsolete.includes(i)).map((d) => normalize(d.fact)),
    );
    const toAdd = plan.add.filter((f) => !kept.has(normalize(f)));
    if (toAdd.length) {
      await Memory.insertMany(
        toAdd.map((fact) => ({
          userId,
          fact,
          sourceConversationId: new mongoose.Types.ObjectId(conversationId),
        })),
      );
      added = toAdd.length;
    }
    await trimToCap(userId);
    await markRead();
  } catch (error) {
    outcome = 'error';
    console.error(
      'Memory extraction failed:',
      error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
    );
  } finally {
    logMetric('memory.extract', {
      conversationId,
      outcome,
      added,
      removed,
      ms: Date.now() - startedAt,
    });
  }
}

/** Keep at most MEMORIES_PER_USER_MAX facts: the oldest go first. */
async function trimToCap(userId: string): Promise<void> {
  const overflow = await Memory.find({ userId })
    .sort({ updatedAt: -1 })
    .skip(MEMORIES_PER_USER_MAX)
    .select('_id')
    .lean();
  if (overflow.length) {
    await Memory.deleteMany({ _id: { $in: overflow.map((d) => d._id) } });
  }
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Idle time after the last turn before a conversation is read for memories. */
export const memoryIdleMs = () => Math.max(5_000, Number(process.env.MEMORY_IDLE_MS) || 120_000);

/**
 * (Re)start the idle timer for a conversation. A new turn pushes it back, so
 * extraction runs once per pause in the conversation. In-process only: a
 * restart drops pending timers, and the next turn in that conversation picks
 * up the unread messages instead.
 */
export function scheduleExtraction(conversationId: string): void {
  const previous = timers.get(conversationId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    timers.delete(conversationId);
    void runExtraction(conversationId);
  }, memoryIdleMs());
  timer.unref?.();
  timers.set(conversationId, timer);
}

export function pendingExtractions(): number {
  return timers.size;
}

/** Test-only reset. */
export function clearExtractionTimers(): void {
  timers.forEach((t) => clearTimeout(t));
  timers.clear();
}
