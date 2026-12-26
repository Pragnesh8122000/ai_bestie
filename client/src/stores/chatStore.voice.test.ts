import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const tts = vi.hoisted(() => ({ active: false, listener: (_speaking: boolean) => {} }));

vi.mock('../utils/speech', () => ({
  speakChunk: vi.fn(() => {
    tts.active = true;
  }),
  beginSpeech: vi.fn(),
  stopSpeaking: vi.fn(() => {
    tts.active = false;
  }),
  setTtsStateListener: vi.fn((fn: (speaking: boolean) => void) => {
    tts.listener = fn;
  }),
}));
vi.mock('../utils/tts', () => ({ isSpeechActive: () => tts.active }));
vi.mock('../api/conversation', () => ({ conversationApi: { streamMessage: vi.fn() } }));

import { useChatStore } from './chatStore';
import { conversationApi } from '../api/conversation';
import { stopSpeaking } from '../utils/speech';

const streamMessage = conversationApi.streamMessage as unknown as ReturnType<typeof vi.fn>;
const avatarState = () => useChatStore.getState().avatarState;

/** An SSE reply the test feeds one event at a time. */
function openReply() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  streamMessage.mockResolvedValue({ ok: true, body });
  return {
    async send(...events: unknown[]) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      await vi.advanceTimersByTimeAsync(0);
    },
    close: () => controller.close(),
  };
}

/** What the server sends when the text is complete, whatever the audio is doing. */
const END = [
  { type: 'state', state: 'idle' },
  { type: 'done', messageId: 'm1' },
];

const initialState = useChatStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.getState().abortStream();
  const conversation = {
    id: 'a',
    title: 'Chat',
    personaId: 'p1',
    avatarId: 'a',
    lastMessageAt: '2026-10-02T10:00:00.000Z',
    createdAt: '2026-10-02T10:00:00.000Z',
  };
  useChatStore.setState({
    ...initialState,
    ttsEnabled: true,
    activeConversation: { ...conversation, messages: [] },
    activeConversationId: 'a',
  });
});

afterEach(() => vi.useRealTimers());

describe('the persona keeps the floor until its audio is over', () => {
  it('stays "thinking" when the text ends before the first sound, so the mic does not open early', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    // One sentence with nothing after it: it is only queued for speech at the end.
    await reply.send({ type: 'token', content: 'That sounds rough.' }, ...END);
    reply.close();
    await sent;

    expect(useChatStore.getState().isStreaming).toBe(false);
    expect(avatarState()).toBe('thinking');

    tts.listener(true);
    expect(avatarState()).toBe('speaking');
    tts.active = false;
    tts.listener(false);
    expect(avatarState()).toBe('idle');
  });

  it('stays "speaking" when the text ends while audio is playing, so talking over it still interrupts', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    await reply.send({ type: 'token', content: 'That sounds rough. Want to ' });
    tts.listener(true);
    await reply.send({ type: 'token', content: 'talk?' }, ...END);
    reply.close();
    await sent;

    expect(avatarState()).toBe('speaking');
  });

  it('goes idle at the end of the text when the audio already finished', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    await reply.send({ type: 'token', content: 'That sounds rough. ' });
    tts.listener(true);
    tts.active = false;
    tts.listener(false);
    await reply.send(...END);
    reply.close();
    await sent;

    expect(avatarState()).toBe('idle');
  });

  it('goes idle when no audio could be made', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    await reply.send({ type: 'token', content: 'That sounds rough.' }, ...END);
    reply.close();
    await sent;
    tts.active = false;
    tts.listener(false);

    expect(avatarState()).toBe('idle');
  });

  it('gives the floor back after 8s when the voice service never answers', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    await reply.send({ type: 'token', content: 'That sounds rough.' }, ...END);
    reply.close();
    await sent;

    await vi.advanceTimersByTimeAsync(7_900);
    expect(avatarState()).toBe('thinking');
    await vi.advanceTimersByTimeAsync(200);
    expect(avatarState()).toBe('idle');
    // Audio that comes later must not play into the microphone.
    expect(tts.active).toBe(false);
  });

  it('stops queued audio when the reply fails, before the microphone opens', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    await reply.send({ type: 'token', content: 'That sounds rough. Want to ' });
    tts.listener(true);
    vi.mocked(stopSpeaking).mockClear();
    await reply.send({ type: 'error', message: 'Model timed out' });
    reply.close();
    await sent;

    expect(stopSpeaking).toHaveBeenCalled();
    expect(avatarState()).toBe('idle');
  });

  it('the 8s limit never cuts into audio that did start', async () => {
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi', { voiceMode: true });
    await reply.send({ type: 'token', content: 'That sounds rough.' }, ...END);
    reply.close();
    await sent;
    tts.listener(true);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(avatarState()).toBe('speaking');
  });

  it('goes idle at the end of the text when replies are not spoken', async () => {
    useChatStore.setState({ ttsEnabled: false });
    const reply = openReply();
    const sent = useChatStore.getState().sendMessage('hi');
    await reply.send({ type: 'token', content: 'That sounds rough.' }, ...END);
    reply.close();
    await sent;

    expect(avatarState()).toBe('idle');
  });
});
