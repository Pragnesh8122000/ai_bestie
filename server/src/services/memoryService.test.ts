import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  conversation: null as any,
  memories: [] as Array<{ _id: string; fact: string; userId: string }>,
  inserted: [] as any[],
  deletedIds: [] as string[],
  convUpdates: [] as any[],
}));

vi.mock('../models/Conversation', () => ({
  Conversation: {
    findById: vi.fn(() => ({ select: () => ({ lean: async () => store.conversation }) })),
    updateOne: vi.fn(async (filter: any, update: any) => {
      store.convUpdates.push({ filter, update });
      return {};
    }),
  },
}));

vi.mock('../models/Memory', () => ({
  MEMORY_FACT_MAX: 200,
  MEMORIES_PER_USER_MAX: 60,
  Memory: {
    find: vi.fn(() => {
      const q: any = {
        sort: () => q,
        limit: () => q,
        skip: () => ({ select: () => ({ lean: async () => [] }) }),
        select: () => q,
        lean: async () => store.memories,
      };
      return q;
    }),
    deleteMany: vi.fn(async (filter: any) => {
      const ids = (filter._id?.$in ?? []).map(String);
      store.deletedIds.push(...ids);
      return { deletedCount: ids.length };
    }),
    insertMany: vi.fn(async (docs: any[]) => {
      store.inserted.push(...docs);
      return docs;
    }),
  },
}));

vi.mock('./llmService', () => ({ streamChat: vi.fn() }));

import { streamChat } from './llmService';
import { setMetricSink } from '../utils/metricsLog';
import {
  clearExtractionTimers,
  extractMemories,
  memoryPromptBlock,
  pendingExtractions,
  runExtraction,
  sanitizePlan,
  scheduleExtraction,
} from './memoryService';

const USER = '64b7f0c2a1b2c3d4e5f60718';
const CONV = '64b7f0c2a1b2c3d4e5f60799';
const lines: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  store.conversation = null;
  store.memories = [];
  store.inserted = [];
  store.deletedIds = [];
  store.convUpdates = [];
  lines.length = 0;
  setMetricSink((l) => lines.push(l));
  process.env.FEATURES = 'memory';
});

afterEach(() => {
  setMetricSink(null);
  delete process.env.FEATURES;
  clearExtractionTimers();
  vi.useRealTimers();
});

describe('sanitizePlan', () => {
  it('keeps bounded, de-duplicated strings and valid obsolete indices only', () => {
    const plan = sanitizePlan(
      {
        add: ['has a cat named Biscuit', 'Has a cat named Biscuit!', 42, '   ', 'x'.repeat(500)],
        obsolete: [0, 0, 3, -1, 1.5, 'x', 9],
      },
      4,
    );
    expect(plan.add).toEqual(['has a cat named Biscuit', 'x'.repeat(200)]);
    expect(plan.obsolete).toEqual([0, 3]);
  });

  it('survives garbage', () => {
    expect(sanitizePlan(null, 2)).toEqual({ add: [], obsolete: [] });
  });
});

describe('extractMemories', () => {
  it('sends today and the transcript, and returns the facts to add', async () => {
    vi.mocked(streamChat).mockResolvedValue(
      '```json\n{"add":["likes green tea"],"obsolete":[]}\n```',
    );
    const out = await extractMemories(
      [{ role: 'user', content: 'green tea is my thing' }],
      new Date('2026-12-14T10:00:00+05:30'),
    );
    expect(out).toEqual([{ fact: 'likes green tea' }]);
    const material = vi.mocked(streamChat).mock.calls[0][0].messages[0].content;
    expect(material).toContain('Monday, 14 Dec 2026');
    expect(material).toContain('USER: green tea is my thing');
  });

  it('retries once on unparseable output, then throws', async () => {
    vi.mocked(streamChat).mockResolvedValue('sure! here you go');
    await expect(extractMemories([{ role: 'user', content: 'hi' }], new Date())).rejects.toThrow();
    expect(streamChat).toHaveBeenCalledTimes(2);
  });
});

describe('memoryPromptBlock', () => {
  it('is empty with no facts and lists facts otherwise', () => {
    expect(memoryPromptBlock([])).toBe('');
    const block = memoryPromptBlock(['has a cat named Biscuit']);
    expect(block).toContain('- has a cat named Biscuit');
    expect(block).toMatch(/never list them/);
  });
});

describe('runExtraction', () => {
  const convo = (messages: Array<[string, string]>, read = 0) => ({
    _id: CONV,
    userId: USER,
    memoryExtractedCount: read,
    messages: messages.map(([role, content]) => ({ role, content })),
  });

  it('reads only unread messages, applies the plan, and logs counts but no text', async () => {
    store.conversation = convo(
      [
        ['user', 'old message'],
        ['assistant', 'old reply'],
        ['user', 'my exam moved to Wednesday'],
        ['assistant', 'good luck!'],
      ],
      2,
    );
    store.memories = [
      { _id: 'm0', fact: 'exam on Monday (Dec 14 2026)', userId: USER },
      { _id: 'm1', fact: 'likes green tea', userId: USER },
    ];
    vi.mocked(streamChat).mockResolvedValue(
      '{"add":["exam on Wednesday (Dec 16 2026)","likes green tea"],"obsolete":[0]}',
    );

    await runExtraction(CONV, new Date('2026-12-14T10:00:00+05:30'));

    const material = vi.mocked(streamChat).mock.calls[0][0].messages[0].content;
    expect(material).toContain('0. exam on Monday');
    expect(material).toContain('USER: my exam moved to Wednesday');
    expect(store.deletedIds).toEqual(['m0']);
    // The duplicate of a kept fact is not inserted again.
    expect(store.inserted.map((d) => d.fact)).toEqual(['exam on Wednesday (Dec 16 2026)']);
    expect(store.convUpdates.at(-1)).toMatchObject({
      filter: { memoryExtractedCount: 2 },
      update: { $set: { memoryExtractedCount: 4 } },
    });
    const metric = JSON.parse(lines[0]);
    expect(metric).toMatchObject({ outcome: 'ok', added: 1, removed: 1 });
    expect(lines[0]).not.toMatch(/exam|tea|Wednesday/i);
  });

  it('skips the model when the flag is off, but marks the messages read', async () => {
    delete process.env.FEATURES;
    store.conversation = convo([['user', 'I have a cat']]);
    await runExtraction(CONV);
    expect(streamChat).not.toHaveBeenCalled();
    expect(store.convUpdates).toHaveLength(1);
    expect(JSON.parse(lines[0]).outcome).toBe('skipped');
  });

  it('skips when nothing new came from the user', async () => {
    store.conversation = convo([['assistant', 'Hey! How are you?']]);
    await runExtraction(CONV);
    expect(streamChat).not.toHaveBeenCalled();
  });

  it('never throws: a failed model call is logged and the messages stay unread', async () => {
    store.conversation = convo([['user', 'I have a cat']]);
    vi.mocked(streamChat).mockRejectedValue(new Error('all providers busy'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runExtraction(CONV)).resolves.toBeUndefined();
    expect(store.convUpdates).toHaveLength(0);
    expect(JSON.parse(lines[0]).outcome).toBe('error');
    err.mockRestore();
  });
});

describe('scheduleExtraction', () => {
  it('runs once per quiet period: each new turn pushes the timer back', async () => {
    vi.useFakeTimers();
    store.conversation = null; // runExtraction returns early; we only count calls
    const { Conversation } = await import('../models/Conversation');
    scheduleExtraction(CONV);
    vi.advanceTimersByTime(100_000);
    scheduleExtraction(CONV);
    expect(pendingExtractions()).toBe(1);
    vi.advanceTimersByTime(100_000);
    expect(Conversation.findById).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_001);
    expect(Conversation.findById).toHaveBeenCalledTimes(1);
    expect(pendingExtractions()).toBe(0);
  });
});
