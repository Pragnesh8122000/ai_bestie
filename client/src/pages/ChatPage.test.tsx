// @vitest-environment jsdom
import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

vi.mock('../utils/speech', () => ({
  speakChunk: vi.fn(),
  beginSpeech: vi.fn(),
  stopSpeaking: vi.fn(),
  setTtsStateListener: vi.fn(),
  setTtsLevelListener: vi.fn(),
  listenOnce: vi.fn(),
  isSTTSupported: () => false,
}));

vi.mock('../utils/voiceCapture', () => ({
  startVoiceTurn: vi.fn(() => ({
    promise: new Promise(() => {}),
    stop: vi.fn(),
  })),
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
    streamGreeting: vi.fn(),
  },
}));

vi.mock('../api/persona', () => ({
  personaApi: { getArchetypes: vi.fn() },
}));

import ChatPage from './ChatPage';
import { useChatStore } from '../stores/chatStore';
import { useAuthStore } from '../stores/authStore';
import { usePersonaStore } from '../stores/personaStore';
import { conversationApi } from '../api/conversation';
import { personaApi } from '../api/persona';
import { startVoiceTurn } from '../utils/voiceCapture';
import { speakChunk, stopSpeaking } from '../utils/speech';

const api = conversationApi as unknown as Record<string, ReturnType<typeof vi.fn>>;
const personaApiMock = personaApi as unknown as Record<string, ReturnType<typeof vi.fn>>;

// jsdom implements neither of these; ChatWindow autoscrolls on mount.
Element.prototype.scrollIntoView = vi.fn();

// jsdom has no matchMedia — provide one whose listeners we can fire by hand.
const mediaListeners = new Set<(e: MediaQueryListEvent) => void>();
beforeEach(() => {
  mediaListeners.clear();
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => mediaListeners.add(cb),
    removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) =>
      mediaListeners.delete(cb),
  })) as any;

  vi.clearAllMocks();
  const conversation = {
    id: 'a',
    title: 'Lisbon trip',
    personaId: 'p1',
    avatarId: 'a',
    lastMessageAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    messages: [],
  };
  useChatStore.setState({
    conversations: [conversation as any],
    activeConversation: conversation as any,
    activeConversationId: 'a',
    error: null,
    isSidebarOpen: false,
    isLoadingList: false,
    isLoadingConversation: false,
    isStreaming: false,
  });
  useAuthStore.setState({ user: { id: 'u1', email: 'a@b.c', name: 'Tester' } as any });
  usePersonaStore.setState({
    personas: [{ id: 'p1', name: 'Sam', archetype: 'friend', avatarId: 'a' } as any],
    activePersonaId: 'p1',
    archetypes: [],
  });
  api.list.mockResolvedValue({ data: { data: { conversations: [conversation], hasMore: false } } });
  api.streamGreeting.mockResolvedValue({ ok: false, status: 409, json: async () => ({}) });
  personaApiMock.getArchetypes.mockResolvedValue({
    data: {
      data: {
        archetypes: [
          {
            type: 'friend',
            displayName: 'The Friend',
            corePurpose: '',
            defaultTraits: {},
            traitRanges: {},
          },
        ],
      },
    },
  });
  document.body.style.overflow = '';
});

afterEach(cleanup);

describe('ChatPage drawer', () => {
  it('shows the active conversation title in the header', async () => {
    render(<ChatPage />, { wrapper: MemoryRouter });
    expect(await screen.findByRole('heading', { name: 'Lisbon trip' })).toBeInTheDocument();
  });

  it('enters orb-first voice mode and returns to the exact active text chat', async () => {
    const user = userEvent.setup();
    const active = useChatStore.getState().activeConversation!;
    useChatStore.setState({
      ttsEnabled: false,
      activeConversation: {
        ...active,
        messages: [
          {
            _id: 'kept-message',
            role: 'assistant',
            content: 'This must remain.',
            timestamp: '2026-09-17T17:00:00.000Z',
          },
        ],
      },
    });
    render(<ChatPage />, { wrapper: MemoryRouter });

    expect(screen.getAllByRole('button', { name: 'Start voice chat' })).toHaveLength(2);
    expect(screen.getByText('This must remain.')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);

    expect(await screen.findByRole('region', { name: 'Voice chat with Sam' })).toBeInTheDocument();
    expect(screen.queryByText('This must remain.')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Voice chat transcript' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mute microphone' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'End voice chat' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back to text chat' }));

    expect(await screen.findByText('This must remain.')).toBeInTheDocument();
    expect(useChatStore.getState().activeConversationId).toBe('a');
    expect(useChatStore.getState().activeConversation?.messages[0]._id).toBe('kept-message');
  });

  it('pauses for an explicit retry after a microphone failure', async () => {
    vi.useFakeTimers();
    try {
      let rejectCapture: (error: Error) => void = () => {};
      vi.mocked(startVoiceTurn).mockReturnValueOnce({
        promise: new Promise((_, reject) => {
          rejectCapture = reject;
        }),
        stop: vi.fn(),
      });
      render(<ChatPage />, { wrapper: MemoryRouter });

      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        rejectCapture(new Error('Mic access is blocked. Allow it and try again.'));
        await Promise.resolve();
      });

      expect(screen.getByRole('status')).toHaveTextContent('Mic access is blocked');
      expect(screen.getByRole('button', { name: 'Unmute microphone' })).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(startVoiceTurn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps one barge-in probe alive across mid-reply store updates', async () => {
    const probeStop = vi.fn();
    vi.mocked(startVoiceTurn).mockImplementation(() => ({
      promise: new Promise(() => {}),
      stop: probeStop,
    }));
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    act(() => {
      useChatStore.setState({ avatarState: 'speaking', isStreaming: true });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));

    // The stream's `done` event swaps in the saved conversation and ends
    // streaming while the persona's audio is still playing.
    act(() => {
      const active = useChatStore.getState().activeConversation!;
      useChatStore.setState({ isStreaming: false, activeConversation: { ...active } });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(probeStop).not.toHaveBeenCalled();
    expect(startVoiceTurn).toHaveBeenCalledTimes(1);
  });

  it('adopts a barge-in probe that already heard the user when the persona finishes', async () => {
    let capturedOnInterim: ((text: string) => void) | undefined;
    const probeStop = vi.fn();
    vi.mocked(startVoiceTurn).mockImplementation((_onLevel, _maxMs, onInterim) => {
      capturedOnInterim = onInterim;
      return { promise: new Promise(() => {}), stop: probeStop };
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    act(() => {
      useChatStore.setState({
        avatarState: 'speaking',
        isStreaming: false,
        streamingContent: 'Anything else today?',
      });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));

    // The user's first word lands just before the last chunk finishes.
    act(() => capturedOnInterim?.('yes'));
    act(() => {
      useChatStore.setState({ avatarState: 'idle', streamingContent: '' });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });

    expect(probeStop).not.toHaveBeenCalled();
    expect(startVoiceTurn).toHaveBeenCalledTimes(1);
    expect(stopSpeaking).not.toHaveBeenCalled();
    expect(screen.getByText(/is listening/i)).toBeInTheDocument();
  });

  it("does not send the persona's own reply-ending word heard by the probe as a user turn", async () => {
    let capturedOnInterim: ((text: string) => void) | undefined;
    let resolveProbe: (value: {
      transcript: string;
    }) => void = () => {};
    vi.mocked(startVoiceTurn)
      .mockImplementationOnce((_onLevel, _maxMs, onInterim) => {
        capturedOnInterim = onInterim;
        return {
          promise: new Promise((resolve) => {
            resolveProbe = resolve;
          }),
          stop: vi.fn(),
        };
      })
      .mockImplementation(() => ({ promise: new Promise(() => {}), stop: vi.fn() }));
    const active = useChatStore.getState().activeConversation!;
    useChatStore.setState({
      activeConversation: {
        ...active,
        messages: [
          {
            _id: 'r1',
            role: 'assistant',
            content: 'That sounds fun. How about you?',
            timestamp: '2026-09-28T10:00:00.000Z',
          },
        ],
      },
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    act(() => {
      useChatStore.setState({ avatarState: 'speaking', isStreaming: false });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));

    act(() => capturedOnInterim?.('you'));
    act(() => {
      useChatStore.setState({ avatarState: 'idle' });
    });
    await act(async () => {
      resolveProbe({ transcript: 'you' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(api.streamMessage).not.toHaveBeenCalled();
  });

  it('still echo-filters the final transcript of a probe kept listening at the end of speech', async () => {
    let capturedOnInterim: ((text: string) => void) | undefined;
    let resolveProbe: (value: {
      transcript: string;
    }) => void = () => {};
    vi.mocked(startVoiceTurn)
      .mockImplementationOnce((_onLevel, _maxMs, onInterim) => {
        capturedOnInterim = onInterim;
        return {
          promise: new Promise((resolve) => {
            resolveProbe = resolve;
          }),
          stop: vi.fn(),
        };
      })
      .mockImplementation(() => ({ promise: new Promise(() => {}), stop: vi.fn() }));
    const active = useChatStore.getState().activeConversation!;
    useChatStore.setState({
      activeConversation: {
        ...active,
        messages: [
          {
            _id: 'r1',
            role: 'assistant',
            content: 'We could visit the old market together.',
            timestamp: '2026-09-28T10:00:00.000Z',
          },
        ],
      },
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    act(() => {
      useChatStore.setState({ avatarState: 'speaking', isStreaming: false });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));

    act(() => capturedOnInterim?.('yes'));
    act(() => {
      useChatStore.setState({ avatarState: 'idle' });
    });
    expect(screen.getByText(/is listening/i)).toBeInTheDocument();

    await act(async () => {
      resolveProbe({ transcript: 'the old market together' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(api.streamMessage).not.toHaveBeenCalled();
  });

  it('interrupts and sends a final-only barge-in that resolves while the persona is still streaming', async () => {
    let resolveProbe: (value: {
      transcript: string;
    }) => void = () => {};
    vi.mocked(startVoiceTurn)
      .mockImplementationOnce(() => ({
        promise: new Promise((resolve) => {
          resolveProbe = resolve;
        }),
        stop: vi.fn(),
      }))
      .mockImplementation(() => ({ promise: new Promise(() => {}), stop: vi.fn() }));
    api.streamMessage.mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ type: 'done', messageId: 'm2' })}\n\n`,
            ),
          );
          controller.close();
        },
      }),
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    act(() => {
      useChatStore.setState({
        avatarState: 'speaking',
        isStreaming: true,
        streamingContent: 'Here is a long plan for the whole weekend',
      });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveProbe({ transcript: 'stop' });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(stopSpeaking).toHaveBeenCalled();
    await waitFor(() =>
      expect(api.streamMessage).toHaveBeenCalledWith(
        'a',
        'stop',
        expect.anything(),
        true,
        undefined,
      ),
    );
  });

  it('stops a probe whose recognizer is not running when the persona finishes, then listens normally', async () => {
    const probeStop = vi.fn();
    vi.mocked(startVoiceTurn)
      .mockReturnValueOnce({ promise: new Promise(() => {}), stop: probeStop })
      .mockReturnValue({ promise: new Promise(() => {}), stop: vi.fn() });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    act(() => {
      useChatStore.setState({ avatarState: 'speaking', isStreaming: false });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));

    act(() => {
      useChatStore.setState({ avatarState: 'idle' });
    });
    expect(probeStop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(startVoiceTurn).mock.calls[1][3]).toBe(false);
  });

  /** Voice mode with a live probe listening over the reply, which then ends. */
  async function endReplyOverLiveProbe(reply: string, heardDuringReply?: string) {
    const probe = {
      stop: vi.fn(),
      hear: (_text: string) => {},
      resolve: (_result: { transcript: string }) => {},
    };
    vi.mocked(startVoiceTurn)
      .mockImplementationOnce((_onLevel, _maxMs, onInterim) => {
        probe.hear = (text) => onInterim?.(text);
        return {
          promise: new Promise((resolve) => {
            probe.resolve = resolve;
          }),
          stop: probe.stop,
          isListening: () => true,
        };
      })
      .mockImplementation(() => ({ promise: new Promise(() => {}), stop: vi.fn() }));
    api.streamMessage.mockResolvedValue({ ok: true, body: new ReadableStream() });
    const active = useChatStore.getState().activeConversation!;
    useChatStore.setState({
      activeConversation: {
        ...active,
        messages: [
          { _id: 'r1', role: 'assistant', content: reply, timestamp: '2026-09-28T10:00:00.000Z' },
        ],
      },
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });
    act(() => {
      useChatStore.setState({ avatarState: 'speaking', isStreaming: false });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));
    if (heardDuringReply) act(() => probe.hear(heardDuringReply));
    act(() => {
      useChatStore.setState({ avatarState: 'idle' });
    });
    return probe;
  }

  const settle = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });

  it('keeps a live, silent probe listening when the persona finishes, so quick answers are heard', async () => {
    const probe = await endReplyOverLiveProbe('Do you want to talk about it?');
    expect(screen.getByText(/is listening/i)).toBeInTheDocument();
    await settle(600);
    expect(probe.stop).not.toHaveBeenCalled();
    expect(startVoiceTurn).toHaveBeenCalledTimes(1);

    await act(async () => {
      probe.hear('yes please');
      probe.resolve({ transcript: 'yes please' });
    });
    await waitFor(() =>
      expect(api.streamMessage).toHaveBeenCalledWith(
        'a',
        'yes please',
        expect.anything(),
        true,
        undefined,
      ),
    );
  });

  it('sends an answer that repeats a word of the reply once its echo has died away', async () => {
    const probe = await endReplyOverLiveProbe('Do you want pizza or pasta?');
    await settle(850);
    await act(async () => {
      probe.hear('pasta');
      probe.resolve({ transcript: 'pasta' });
    });
    await waitFor(() => expect(api.streamMessage).toHaveBeenCalledTimes(1));
    expect(api.streamMessage.mock.calls[0][1]).toBe('pasta');
  });

  it("does not send the tail of the persona's own voice heard right after it finishes", async () => {
    const probe = await endReplyOverLiveProbe('Do you want pizza or pasta?');
    await act(async () => {
      probe.hear('or pasta');
      probe.resolve({ transcript: 'or pasta' });
    });
    await settle(20);
    expect(api.streamMessage).not.toHaveBeenCalled();
  });

  it("does not keep a probe that heard the persona's own voice during the reply", async () => {
    const probe = await endReplyOverLiveProbe('Do you want pizza or pasta?', 'do you want pizza');
    expect(probe.stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(2));
    expect(vi.mocked(startVoiceTurn).mock.calls[1][3]).toBe(false);
  });

  it("does not keep a silent probe when an earlier one heard the persona's own voice", async () => {
    let resolveFirst: (result: { transcript: string }) => void = () => {};
    let hearFirst: (text: string) => void = () => {};
    const secondStop = vi.fn();
    vi.mocked(startVoiceTurn)
      .mockImplementationOnce((_onLevel, _maxMs, onInterim) => {
        hearFirst = (text) => onInterim?.(text);
        return {
          promise: new Promise((resolve) => {
            resolveFirst = resolve;
          }),
          stop: vi.fn(),
          isListening: () => true,
        };
      })
      .mockImplementationOnce(() => ({
        promise: new Promise(() => {}),
        stop: secondStop,
        isListening: () => true,
      }))
      .mockImplementation(() => ({ promise: new Promise(() => {}), stop: vi.fn() }));
    const active = useChatStore.getState().activeConversation!;
    useChatStore.setState({
      activeConversation: {
        ...active,
        messages: [
          {
            _id: 'r1',
            role: 'assistant',
            content: 'Do you want pizza or pasta?',
            timestamp: '2026-09-28T10:00:00.000Z',
          },
        ],
      },
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });
    act(() => {
      useChatStore.setState({ avatarState: 'speaking', isStreaming: false });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(1));
    await act(async () => {
      hearFirst('do you want pizza');
      resolveFirst({ transcript: 'do you want pizza' });
    });
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalledTimes(2));
    act(() => {
      useChatStore.setState({ avatarState: 'idle' });
    });

    expect(secondStop).toHaveBeenCalledTimes(1);
  });

  it('lets the user barge in: speech heard while the persona is talking stops it instead of waiting', async () => {
    let capturedOnInterim: ((text: string) => void) | undefined;
    vi.mocked(startVoiceTurn).mockImplementation((_onLevel, _maxMs, onInterim) => {
      capturedOnInterim = onInterim;
      return { promise: new Promise(() => {}), stop: vi.fn() };
    });
    render(<ChatPage />, { wrapper: MemoryRouter });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
    });

    // The persona is still mid-reply, audio actively playing.
    act(() => {
      useChatStore.setState({
        avatarState: 'speaking',
        isStreaming: true,
        streamingContent: 'I can help you plan that trip today.',
      });
    });

    // A barge-in probe starts immediately (no idle debounce) while it's
    // speaking, and stays silent — the orb still shows "speaking" — until
    // real speech is detected.
    await waitFor(() => expect(startVoiceTurn).toHaveBeenCalled());
    expect(capturedOnInterim).toBeTypeOf('function');
    expect(screen.getByText(/is speaking/i)).toBeInTheDocument();

    act(() => capturedOnInterim?.('I can help'));
    expect(stopSpeaking).not.toHaveBeenCalled();
    act(() => capturedOnInterim?.('wait'));
    expect(stopSpeaking).not.toHaveBeenCalled();
    act(() => capturedOnInterim?.('wait, actually'));

    expect(stopSpeaking).toHaveBeenCalled();
    expect(useChatStore.getState().avatarState).toBe('idle');
    expect(useChatStore.getState().isStreaming).toBe(false);
    expect(await screen.findByText(/is listening/i)).toBeInTheDocument();
  });

  it('sends the barged-in/normal voice transcript with voiceMode so replies stay short', async () => {
    vi.mocked(startVoiceTurn).mockReturnValueOnce({
      promise: Promise.resolve({ transcript: 'how do I fix this' }),
      stop: vi.fn(),
    });
    api.streamMessage.mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ type: 'done', messageId: 'm1' })}\n\n`,
            ),
          );
          controller.close();
        },
      }),
    });
    render(<ChatPage />, { wrapper: MemoryRouter });

    fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);

    await waitFor(() =>
      expect(api.streamMessage).toHaveBeenCalledWith(
        'a',
        'how do I fix this',
        expect.anything(),
        true,
        undefined,
      ),
    );
  });

  it('shows the persona archetype on saved and streaming assistant message rows', async () => {
    const activeConversation = useChatStore.getState().activeConversation!;
    useChatStore.setState({
      activeConversation: {
        ...activeConversation,
        messages: [
          {
            _id: 'm1',
            role: 'assistant',
            content: 'I am here.',
            timestamp: '2026-09-17T17:00:00.000Z',
          },
        ],
      },
      isStreaming: true,
      streamingContent: 'Still listening.',
    });

    render(<ChatPage />, { wrapper: MemoryRouter });

    expect(await screen.findAllByText('sam · the friend')).toHaveLength(2);
  });

  it('hydrates a saved conversation persona after a cold load', async () => {
    const user = userEvent.setup();
    const current = useChatStore.getState().activeConversation!;
    const saved = {
      ...current,
      id: 'b',
      title: 'Mentor check-in',
      personaId: 'p2',
      messages: [],
    };
    usePersonaStore.setState({ personas: [], activePersonaId: null });
    useChatStore.setState({ conversations: [current, saved] });
    api.list.mockResolvedValue({
      data: { data: { conversations: [current, saved], hasMore: false } },
    });
    api.get.mockResolvedValue({
      data: {
        data: {
          conversation: saved,
          persona: {
            id: 'p2',
            name: 'Riley',
            archetype: 'mentor',
            avatarId: 'mentor-female-01',
            traits: {},
          },
        },
      },
    });

    render(<ChatPage />, { wrapper: MemoryRouter });
    await user.click(await screen.findByTitle('Mentor check-in'));

    expect(await screen.findByText('Riley')).toBeInTheDocument();
    expect(screen.getByText('The Mentor')).toBeInTheDocument();
  });

  it('does not bootstrap the default while a saved conversation is loading', async () => {
    const user = userEvent.setup();
    let resolveSaved: (value: unknown) => void = () => {};
    const current = useChatStore.getState().activeConversation!;
    const saved = {
      ...current,
      id: 'b',
      title: 'Mentor check-in',
      personaId: 'p2',
      messages: [],
    };
    useChatStore.setState({ conversations: [current, saved] });
    api.list.mockResolvedValue({
      data: { data: { conversations: [current, saved], hasMore: false } },
    });
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSaved = resolve;
        }),
    );
    api.getDefault.mockResolvedValue({
      data: {
        data: {
          conversation: { ...current, id: 'default', messages: [] },
          persona: {
            id: 'p1',
            name: 'Sam',
            archetype: 'friend',
            avatarId: 'friend-male-01',
            traits: {},
          },
        },
      },
    });

    render(<ChatPage />, { wrapper: MemoryRouter });
    await user.click(await screen.findByTitle('Mentor check-in'));

    expect(api.getDefault).not.toHaveBeenCalled();

    act(() => {
      resolveSaved({
        data: {
          data: {
            conversation: saved,
            persona: {
              id: 'p2',
              name: 'Riley',
              archetype: 'mentor',
              avatarId: 'mentor-female-01',
              traits: {},
            },
          },
        },
      });
    });

    expect(await screen.findByText('Riley')).toBeInTheDocument();
    expect(useChatStore.getState().activeConversationId).toBe('b');
  });

  it('attempts default bootstrap once when the request fails', async () => {
    useChatStore.setState({
      activeConversation: null,
      activeConversationId: null,
      isLoadingConversation: false,
    });
    api.getDefault.mockRejectedValue({ response: { data: { message: 'offline' } } });

    render(<ChatPage />, { wrapper: MemoryRouter });

    expect(await screen.findByText('offline')).toBeInTheDocument();
    await waitFor(() => expect(api.getDefault).toHaveBeenCalledTimes(1));
  });

  it('keeps the persona type visible when archetype metadata fails', async () => {
    const activeConversation = useChatStore.getState().activeConversation!;
    usePersonaStore.setState({
      personas: [{ id: 'p1', name: 'Morgan', archetype: 'mentor', avatarId: 'a' } as any],
      archetypes: [],
    });
    useChatStore.setState({
      activeConversation: {
        ...activeConversation,
        messages: [
          {
            _id: 'm1',
            role: 'assistant',
            content: 'Take your time.',
            timestamp: '2026-09-17T17:00:00.000Z',
          },
        ],
      },
    });
    personaApiMock.getArchetypes.mockRejectedValue(new Error('offline'));

    render(<ChatPage />, { wrapper: MemoryRouter });

    expect(await screen.findByText('The Mentor')).toBeInTheDocument();
    expect(screen.getByText('morgan · the mentor')).toBeInTheDocument();
  });

  it('opens the drawer and locks body scroll, restoring it on close', async () => {
    const user = userEvent.setup();
    render(<ChatPage />, { wrapper: MemoryRouter });

    await user.click(screen.getByRole('button', { name: /open conversations/i }));

    expect(await screen.findByRole('dialog', { name: /conversations/i })).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    await user.click(screen.getByRole('button', { name: /close conversations/i }));

    await waitFor(() => expect(document.body.style.overflow).toBe(''));
  });

  it('closes the drawer on Escape', async () => {
    const user = userEvent.setup();
    render(<ChatPage />, { wrapper: MemoryRouter });

    await user.click(screen.getByRole('button', { name: /open conversations/i }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    await user.keyboard('{Escape}');

    await waitFor(() => expect(useChatStore.getState().isSidebarOpen).toBe(false));
    await waitFor(() => expect(document.body.style.overflow).toBe(''));
  });

  it('releases the scroll lock when the viewport grows to desktop', async () => {
    const user = userEvent.setup();
    render(<ChatPage />, { wrapper: MemoryRouter });

    await user.click(screen.getByRole('button', { name: /open conversations/i }));
    expect(document.body.style.overflow).toBe('hidden');

    // Simulate crossing the sm breakpoint while the drawer is open.
    act(() => {
      mediaListeners.forEach((cb) => cb({ matches: true } as MediaQueryListEvent));
    });

    await waitFor(() => expect(useChatStore.getState().isSidebarOpen).toBe(false));
    await waitFor(() => expect(document.body.style.overflow).toBe(''));
  });
});

describe('ChatPage error toast', () => {
  it('renders a store error and dismisses it on click', async () => {
    const user = userEvent.setup();
    render(<ChatPage />, { wrapper: MemoryRouter });

    act(() => {
      useChatStore.setState({ error: 'Failed to rename conversation' });
    });

    const toast = await screen.findByText(/Failed to rename conversation/);
    await user.click(toast);

    await waitFor(() => expect(useChatStore.getState().error).toBeNull());
  });

  it('auto-dismisses the error after 5 seconds', async () => {
    vi.useFakeTimers();
    try {
      render(<ChatPage />, { wrapper: MemoryRouter });
      act(() => {
        useChatStore.setState({ error: 'Connection stalled. Please try again.' });
      });
      expect(screen.getByText(/Connection stalled/)).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(5000);
      });

      expect(useChatStore.getState().error).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ChatPage persona speaks first', () => {
  function openConversation(id: string, messages: unknown[]) {
    const conversation = {
      ...useChatStore.getState().activeConversation!,
      id,
      messages,
    };
    useChatStore.setState({
      conversations: [conversation as any],
      activeConversation: conversation as any,
      activeConversationId: id,
    });
  }

  it('opens a new text chat with a greeting instead of waiting for the user', async () => {
    openConversation('fresh-text', []);
    render(<ChatPage />, { wrapper: MemoryRouter });

    await waitFor(() =>
      expect(api.streamGreeting).toHaveBeenCalledWith(
        'fresh-text',
        expect.any(AbortSignal),
        undefined,
      ),
    );
  });

  it('does not greet a chat the user has already spoken in', async () => {
    openConversation('old-chat', [
      { _id: 'u', role: 'user', content: 'hi', timestamp: '2026-10-02T10:00:00.000Z' },
    ]);
    render(<ChatPage />, { wrapper: MemoryRouter });
    await screen.findByRole('heading', { name: 'Lisbon trip' });
    expect(api.streamGreeting).not.toHaveBeenCalled();
  });

  it('says the greeting aloud in voice mode before it starts listening', async () => {
    vi.useFakeTimers();
    try {
      openConversation('greeted-voice', [
        {
          _id: 'g',
          role: 'assistant',
          content: 'Hey you! How are you doing today?',
          timestamp: '2026-10-02T10:00:00.000Z',
        },
      ]);
      // StrictMode, as in main.tsx: its dev remount stops speech once.
      render(
        <StrictMode>
          <ChatPage />
        </StrictMode>,
        { wrapper: MemoryRouter },
      );

      fireEvent.click(screen.getAllByRole('button', { name: 'Start voice chat' })[1]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });

      // The greeting is queued again after the last stop, so it is heard.
      const lastStop = Math.max(0, ...vi.mocked(stopSpeaking).mock.invocationCallOrder);
      const speakOrder = vi.mocked(speakChunk).mock.invocationCallOrder;
      const spokenAfterStop = vi
        .mocked(speakChunk)
        .mock.calls.filter((_, i) => speakOrder[i] > lastStop)
        .map(([text]) => text)
        .join(' ');
      expect(spokenAfterStop).toContain('How are you doing today?');
      // Its own voice must not be captured as the user's first turn.
      expect(startVoiceTurn).not.toHaveBeenCalled();

      // If the audio never starts, turn-taking still resumes.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(startVoiceTurn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
