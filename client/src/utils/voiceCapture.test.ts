// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listenOnce = vi.fn();
const isSTTSupported = vi.fn();

vi.mock('./speech', () => ({
  listenOnce: (...args: unknown[]) => listenOnce(...args),
  isSTTSupported: () => isSTTSupported(),
}));

import { UNSUPPORTED_VOICE_MESSAGE, startVoiceTurn } from './voiceCapture';

describe('voice turn capture', () => {
  const stopTrack = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (navigator as Navigator & { brave?: unknown }).brave;
  });

  it('transcribes with browser recognition and releases the microphone', async () => {
    isSTTSupported.mockReturnValue(true);
    listenOnce.mockReturnValue({ promise: Promise.resolve('browser transcript'), stop: vi.fn() });

    await expect(startVoiceTurn().promise).resolves.toEqual({ transcript: 'browser transcript' });
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('defaults the turn cap to 30s so a long sentence is not clipped', async () => {
    isSTTSupported.mockReturnValue(true);
    listenOnce.mockReturnValue({ promise: Promise.resolve('hi'), stop: vi.fn() });

    await startVoiceTurn().promise;

    expect(listenOnce).toHaveBeenCalledWith(
      'en-US',
      undefined,
      30_000,
      expect.any(Function),
      expect.anything(),
    );
  });

  it('rejects Brave immediately instead of waiting for its doomed recognition probe', async () => {
    isSTTSupported.mockReturnValue(true);
    Object.defineProperty(navigator, 'brave', {
      configurable: true,
      value: { isBrave: vi.fn().mockResolvedValue(true) },
    });

    await expect(startVoiceTurn().promise).rejects.toThrow(UNSUPPORTED_VOICE_MESSAGE);
    expect(listenOnce).not.toHaveBeenCalled();
  });

  it('rejects a browser without speech recognition', async () => {
    isSTTSupported.mockReturnValue(false);

    await expect(startVoiceTurn().promise).rejects.toThrow(UNSUPPORTED_VOICE_MESSAGE);
    expect(listenOnce).not.toHaveBeenCalled();
  });

  it('reports a runtime network failure as an unsupported browser and frees the mic', async () => {
    isSTTSupported.mockReturnValue(true);
    listenOnce.mockReturnValue({ promise: Promise.reject(new Error('network')), stop: vi.fn() });

    await expect(startVoiceTurn().promise).rejects.toThrow(UNSUPPORTED_VOICE_MESSAGE);
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('forwards an onInterim callback so a barge-in probe can detect speech while TTS plays', async () => {
    isSTTSupported.mockReturnValue(true);
    listenOnce.mockReturnValue({ promise: Promise.resolve('hi'), stop: vi.fn() });
    const onInterim = vi.fn();

    await startVoiceTurn(undefined, 1_000, onInterim).promise;

    expect(listenOnce).toHaveBeenCalledWith(
      'en-US',
      onInterim,
      1_000,
      expect.any(Function),
      expect.anything(),
    );
  });

  it('reports speech-end and transcript-ready as separate latency stages', async () => {
    isSTTSupported.mockReturnValue(true);
    let reportSpeechEnd: ((at: number) => void) | undefined;
    let finishRecognition: ((text: string) => void) | undefined;
    listenOnce.mockImplementation(
      (_lang: string, _interim: unknown, _maxMs: number, onSpeechEnd: (at: number) => void) => {
        reportSpeechEnd = onSpeechEnd;
        return {
          promise: new Promise<string>((resolve) => {
            finishRecognition = resolve;
          }),
          stop: vi.fn(),
        };
      },
    );
    const onTiming = vi.fn();

    const result = startVoiceTurn(undefined, 1_000, undefined, false, onTiming).promise;
    await vi.waitFor(() => expect(reportSpeechEnd).toBeTypeOf('function'));
    reportSpeechEnd?.(123);
    finishRecognition?.('complete sentence');
    await result;

    expect(onTiming).toHaveBeenCalledWith(
      expect.objectContaining({ speechEndedAt: 123, transcriptReadyAt: expect.any(Number) }),
    );
  });

  it('keeps a silent barge-in probe quiet on a runtime network failure', async () => {
    isSTTSupported.mockReturnValue(true);
    listenOnce.mockReturnValue({ promise: Promise.reject(new Error('network')), stop: vi.fn() });

    await expect(startVoiceTurn(undefined, 1_000, undefined, true).promise).resolves.toEqual({
      transcript: '',
    });
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('keeps a silent barge-in probe quiet when STT is unsupported', async () => {
    vi.useFakeTimers();
    isSTTSupported.mockReturnValue(false);

    const result = startVoiceTurn(undefined, 1_000, undefined, true).promise;
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual({ transcript: '' });
    expect(listenOnce).not.toHaveBeenCalled();
  });

  it('stops microphone resources when voice mode exits', async () => {
    let finishRecognition: (value: string) => void = () => {};
    isSTTSupported.mockReturnValue(true);
    const recognitionStop = vi.fn(() => finishRecognition(''));
    listenOnce.mockReturnValue({
      promise: new Promise<string>((resolve) => {
        finishRecognition = resolve;
      }),
      stop: recognitionStop,
    });

    const session = startVoiceTurn();
    await vi.waitFor(() => expect(listenOnce).toHaveBeenCalledTimes(1));
    session.stop();

    await expect(session.promise).resolves.toEqual({ transcript: '' });
    expect(recognitionStop).toHaveBeenCalledTimes(1);
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });
});
