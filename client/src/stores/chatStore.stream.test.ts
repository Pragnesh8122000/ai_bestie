import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../utils/speech', () => ({
  speakChunk: vi.fn(),
  beginSpeech: vi.fn(),
  stopSpeaking: vi.fn(),
  setTtsStateListener: vi.fn(),
}));

vi.mock('../api/conversation', () => ({
  conversationApi: {
    list: vi.fn(),
    get: vi.fn(),
    getDefault: vi.fn(),
    openPersona: vi.fn(),
    create: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    streamMessage: vi.fn(),
  },
}));

import { useChatStore } from './chatStore';
import { conversationApi } from '../api/conversation';

const api = conversationApi as unknown as Record<string, ReturnType<typeof vi.fn>>;

/** Build a fetch-like Response whose body streams the given SSE events. */
function sseResponse(events: unknown[]) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
  return { ok: true, body: stream };
}

function conversation(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: 'New Conversation',
    personaId: 'p1',
    avatarId: 'a',
    lastMessageAt: '2026-08-18T10:00:00.000Z',
    createdAt: '2026-08-18T09:00:00.000Z',
    titleIsCustom: false,
    messageCount: 0,
    lastMessagePreview: '',
    ...overrides,
  };
}

const initialState = useChatStore.getState();

beforeEach(() => {
  useChatStore.getState().abortStream();
  vi.clearAllMocks();
  useChatStore.setState({
    ...initialState,
    conversations: [],
    activeConversation: null,
    activeConversationId: null,
    error: null,
  });
});

describe('sendMessage', () => {
  it('streams a reply and updates both the transcript and the list row', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'state', state: 'thinking' },
        { type: 'token', content: 'Hey' },
        { type: 'token', content: ' there.' },
        { type: 'done', messageId: 'm1' },
      ]),
    );

    await useChatStore.getState().sendMessage('Hello Sam');

    const state = useChatStore.getState();
    expect(state.activeConversation?.messages.map((m) => m.content)).toEqual([
      'Hello Sam',
      'Hey there.',
    ]);
    expect(state.isStreaming).toBe(false);
    expect(state.avatarState).toBe('idle');
    expect(state.conversations[0].lastMessagePreview).toBe('Hey there.');
    expect(state.conversations[0].messageCount).toBe(2);
  });

  it('fails visibly when the stream ends without a terminal event', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(sseResponse([{ type: 'token', content: 'Half a' }]));

    await useChatStore.getState().sendMessage('Hello Sam');

    const state = useChatStore.getState();
    expect(state.error).toBe('Reply interrupted. Please try again.');
    expect(state.isStreaming).toBe(false);
    expect(state.streamingContent).toBe('');
    expect(state.activeConversation?.messages.map((m) => m.content)).toEqual(['Hello Sam']);
  });

  it('appends the reply once when `done` is repeated', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'token', content: 'Hi.' },
        { type: 'done', messageId: 'm1' },
        { type: 'done', messageId: 'm1' },
      ]),
    );

    await useChatStore.getState().sendMessage('Hello Sam');

    expect(useChatStore.getState().activeConversation?.messages).toHaveLength(2);
  });

  it('forwards voiceMode to the stream request so the server can shorten voice replies', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(sseResponse([{ type: 'done', messageId: 'm1' }]));

    await useChatStore.getState().sendMessage('Hello Sam', { voiceMode: true });

    expect(api.streamMessage).toHaveBeenCalledWith(
      'a',
      'Hello Sam',
      expect.anything(),
      true,
      undefined,
    );
  });

  it('omits voiceMode for a normal text-chat send', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(sseResponse([{ type: 'done', messageId: 'm1' }]));

    await useChatStore.getState().sendMessage('Hello Sam');

    expect(api.streamMessage).toHaveBeenCalledWith(
      'a',
      'Hello Sam',
      expect.anything(),
      undefined,
      undefined,
    );
  });

  it('auto-titles the conversation from the first user message', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(sseResponse([{ type: 'done', messageId: 'm1' }]));

    await useChatStore
      .getState()
      .sendMessage('I need help planning a trip to Lisbon next month with family');

    expect(useChatStore.getState().conversations[0].title).toBe(
      'I need help planning a trip to Lisbon next month…',
    );
  });

  it('does not retitle a conversation that already has messages', async () => {
    const existing = {
      role: 'user' as const,
      content: 'earlier',
      timestamp: '2026-08-18T09:00:00.000Z',
    };
    useChatStore.setState({
      conversations: [conversation('a', { title: 'Existing title', messageCount: 2 })],
      activeConversation: {
        ...conversation('a', { title: 'Existing title' }),
        messages: [existing],
      },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(sseResponse([{ type: 'done', messageId: 'm2' }]));

    await useChatStore.getState().sendMessage('second message');

    expect(useChatStore.getState().conversations[0].title).toBe('Existing title');
  });

  it('does not overwrite a manually renamed title', async () => {
    useChatStore.setState({
      conversations: [conversation('a', { title: 'Lisbon', titleIsCustom: true })],
      activeConversation: {
        ...conversation('a', { title: 'Lisbon', titleIsCustom: true }),
        messages: [],
      },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(sseResponse([{ type: 'done', messageId: 'm1' }]));

    await useChatStore.getState().sendMessage('anything at all here');

    expect(useChatStore.getState().conversations[0].title).toBe('Lisbon');
  });

  it('does not append the reply to a conversation the user switched away from', async () => {
    useChatStore.setState({
      conversations: [conversation('a'), conversation('b')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'token', content: 'hi' },
        { type: 'done', messageId: 'm1' },
      ]),
    );

    const pending = useChatStore.getState().sendMessage('question');
    // Simulate the user landing on B before the stream finishes.
    useChatStore.setState({
      activeConversationId: 'b',
      activeConversation: { ...conversation('b'), messages: [] },
    });
    await pending;

    const state = useChatStore.getState();
    expect(state.activeConversation?.id).toBe('b');
    expect(state.activeConversation?.messages).toHaveLength(0);
    // The list still records that A received a reply.
    expect(state.conversations.find((c) => c.id === 'a')?.messageCount).toBe(2);
  });

  it('surfaces a server error frame', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([{ type: 'error', message: 'Reply timed out. Please try again.' }]),
    );

    await useChatStore.getState().sendMessage('hello');

    expect(useChatStore.getState().error).toBe('Reply timed out. Please try again.');
    expect(useChatStore.getState().isStreaming).toBe(false);
  });

  it('emits only one request for two same-tick sends', async () => {
    let resolveRequest: (value: ReturnType<typeof sseResponse>) => void = () => {};
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
    );

    const first = useChatStore.getState().sendMessage('only once');
    const duplicate = useChatStore.getState().sendMessage('only once');

    expect(api.streamMessage).toHaveBeenCalledTimes(1);
    resolveRequest(sseResponse([{ type: 'done', messageId: 'm1' }]));
    await Promise.all([first, duplicate]);
  });

  it('ignores late stream frames after switching conversations even when abort is ignored', async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const delayedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    useChatStore.setState({
      conversations: [conversation('a'), conversation('b')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValue({ ok: true, body: delayedStream });
    api.get.mockResolvedValue({
      data: {
        data: {
          conversation: { ...conversation('b'), messages: [] },
          persona: { id: 'p2', name: 'Riley', archetype: 'mentor', avatarId: 'a', traits: {} },
        },
      },
    });

    const pending = useChatStore.getState().sendMessage('question for A');
    await vi.waitFor(() => expect(api.streamMessage).toHaveBeenCalledTimes(1));
    await useChatStore.getState().switchConversation('b');

    streamController?.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({ type: 'error', message: 'stale stream error' })}\n\n`,
      ),
    );
    streamController?.close();
    await pending;

    const state = useChatStore.getState();
    expect(state.activeConversationId).toBe('b');
    expect(state.activeConversation?.messages).toEqual([]);
    expect(state.error).toBeNull();
    expect(state.isStreaming).toBe(false);
  });

  it('surfaces an exact 429, rolls back the rejected turn, and remains sendable', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
    });
    api.streamMessage.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: async () => ({ message: 'Too many messages. Please slow down.' }),
    });

    await useChatStore.getState().sendMessage('rejected turn');

    let state = useChatStore.getState();
    expect(state.error).toBe('Too many messages. Please slow down.');
    expect(state.activeConversation?.messages).toEqual([]);
    expect(state.activeConversation?.title).toBe('New Conversation');
    expect(state.conversations[0].title).toBe('New Conversation');
    expect(state.isStreaming).toBe(false);

    api.streamMessage.mockResolvedValueOnce(sseResponse([{ type: 'done', messageId: 'm2' }]));
    await useChatStore.getState().sendMessage('allowed later');

    state = useChatStore.getState();
    expect(api.streamMessage).toHaveBeenCalledTimes(2);
    expect(state.activeConversation?.messages[0].content).toBe('allowed later');
  });

  it('ignores an empty message and one with no active conversation', async () => {
    await useChatStore.getState().sendMessage('   ');
    expect(api.streamMessage).not.toHaveBeenCalled();

    useChatStore.setState({ activeConversation: { ...conversation('a'), messages: [] } });
    await useChatStore.getState().sendMessage('');
    expect(api.streamMessage).not.toHaveBeenCalled();
  });
});

async function expectFirstChunk(tokens: string[], first: string) {
  useChatStore.setState({
    conversations: [conversation('a')],
    activeConversation: { ...conversation('a'), messages: [] },
    activeConversationId: 'a',
    ttsEnabled: true,
  });
  api.streamMessage.mockResolvedValue(
    sseResponse([
      ...tokens.map((content) => ({ type: 'token', content })),
      { type: 'done', messageId: 'm1' },
    ]),
  );
  const { speakChunk } = await import('../utils/speech');
  await useChatStore.getState().sendMessage('Hello Sam');
  const calls = (speakChunk as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
  expect(calls[0]).toBe(first);
  expect(calls.join(' ')).toBe(tokens.join('').trim());
}

describe('sendMessage voice replies', () => {
  it('measures transcript, first-token, and actual first-audio timing on the voice path', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
      ttsEnabled: true,
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'token', content: 'I am here.' },
        { type: 'done', messageId: 'm1' },
      ]),
    );
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const now = performance.now();

    await useChatStore.getState().sendMessage('Hello Sam', {
      voiceMode: true,
      voiceTiming: {
        captureStartedAt: now - 800,
        speechEndedAt: now - 600,
        transcriptReadyAt: now - 200,
      },
    });

    const { beginSpeech } = await import('../utils/speech');
    const onFirstAudio = (beginSpeech as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0];
    expect(onFirstAudio).toBeTypeOf('function');
    onFirstAudio();
    const metric = info.mock.calls
      .flat()
      .map(String)
      .find((line) => line.includes('voice.turn.latency'));
    expect(metric).toContain('speechToTranscriptMs');
    expect(metric).toContain('firstTokenToFirstAudioMs');
    info.mockRestore();
  });

  it('speaks after the first sentence instead of waiting for the reply to finish, when voice replies are on', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
      ttsEnabled: true,
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'token', content: 'I am so glad you told me. ' },
        // Only one sentence has landed so far — the reply is still streaming.
        { type: 'token', content: 'Two more words' },
        { type: 'done', messageId: 'm1' },
      ]),
    );

    const { speakChunk } = await import('../utils/speech');
    await useChatStore.getState().sendMessage('Hello Sam');

    // The first sentence must have gone out on its own call, before the
    // reply finished streaming — not batched with the rest at the end.
    const calls = (speakChunk as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
    expect(calls[0]).toBe('I am so glad you told me.');
    expect(calls).toContain('Two more words');
  });

  it('merges a one-word opener with the next sentence so the voice does not stall after it', () =>
    expectFirstChunk(
      ['Yes! ', 'That sounds really good to me. ', 'Want to talk?'],
      'Yes! That sounds really good to me.',
    ));

  it('reliably speaks a short, single-sentence reply once it completes', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
      ttsEnabled: true,
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'token', content: 'Hey there!' },
        { type: 'done', messageId: 'm1' },
      ]),
    );

    const { speakChunk } = await import('../utils/speech');
    await useChatStore.getState().sendMessage('Hi');

    expect(speakChunk).toHaveBeenCalledWith('Hey there!');
  });

  it('never calls speakChunk when voice replies are off', async () => {
    useChatStore.setState({
      conversations: [conversation('a')],
      activeConversation: { ...conversation('a'), messages: [] },
      activeConversationId: 'a',
      ttsEnabled: false,
    });
    api.streamMessage.mockResolvedValue(
      sseResponse([
        { type: 'token', content: 'One thing. Two things.' },
        { type: 'done', messageId: 'm1' },
      ]),
    );

    const { speakChunk } = await import('../utils/speech');
    await useChatStore.getState().sendMessage('Hello Sam');

    expect(speakChunk).not.toHaveBeenCalled();
  });
});
