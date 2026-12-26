import { isSTTSupported, listenOnce, type ListenSession } from './speech';
import { createVoiceTrace, type VoiceTrace } from './voiceTrace';

// A turn cap, not a single recognition session's length — `listenOnce` now
// restarts transparently across pauses, so this only bounds one whole turn.
const DEFAULT_MAX_MS = 30_000;

export const UNSUPPORTED_VOICE_MESSAGE =
  'This browser does not support voice input. Use Chrome, Edge or Safari, or type instead.';

export interface VoiceTurnResult {
  transcript: string;
}

export interface VoiceTurnSession {
  promise: Promise<VoiceTurnResult>;
  stop: () => void;
  /** True while a recognizer is running, so words spoken now will be heard. */
  isListening?: () => boolean;
}

export interface VoiceTurnTiming {
  captureStartedAt: number;
  speechEndedAt: number;
  transcriptReadyAt: number;
  /** Stage timeline for this turn; handed on to the chat request and TTS. */
  trace?: VoiceTrace;
}

interface BraveNavigator extends Navigator {
  brave?: { isBrave?: () => Promise<boolean> };
}

async function isBraveBrowser(): Promise<boolean> {
  try {
    return Boolean(await (navigator as BraveNavigator).brave?.isBrave?.());
  } catch {
    return false;
  }
}

interface Capture {
  stop: () => Promise<void>;
}

/**
 * Open the microphone only to drive the orb's level meter while the browser's
 * speech recognizer does the actual transcription. Nothing is recorded.
 */
async function startCapture(
  onLevel?: (level: number) => void,
  trace?: VoiceTrace,
): Promise<Capture> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone access is not supported in this browser.');
  }

  trace?.mark('mic.request');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });
  trace?.mark('mic.granted');
  let frame = 0;
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;

  try {
    const AudioContextCtor =
      window.AudioContext ||
      (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioContextCtor) {
      context = new AudioContextCtor();
      source = context.createMediaStreamSource(stream);
      analyser = context.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      const values = new Uint8Array(analyser.frequencyBinCount);
      const read = () => {
        analyser?.getByteFrequencyData(values);
        const average = values.reduce((sum, value) => sum + value, 0) / values.length;
        onLevel?.(Math.min(1, average / 90));
        frame = requestAnimationFrame(read);
      };
      frame = requestAnimationFrame(read);
    }
  } catch {
    // The meter is cosmetic. The orb keeps its deterministic listening
    // animation when an analyser cannot be created.
  }

  let stopped: Promise<void> | null = null;
  const stop = () => {
    stopped ??= (async () => {
      if (frame) cancelAnimationFrame(frame);
      onLevel?.(0);
      source?.disconnect();
      analyser?.disconnect();
      void context?.close().catch(() => {});
      stream.getTracks().forEach((track) => track.stop());
    })();
    return stopped;
  };

  return { stop };
}

/**
 * Capture one voice turn with the browser's speech recognizer (free, no audio
 * leaves the browser except to the browser vendor's own service). Browsers
 * without a working recognizer, such as Brave and Firefox, are rejected with
 * UNSUPPORTED_VOICE_MESSAGE. A silent barge-in probe (`silent`) never reports
 * that: it just stays quiet so the persona's reply is not interrupted by an
 * error.
 */
export function startVoiceTurn(
  onLevel?: (level: number) => void,
  maxMs = DEFAULT_MAX_MS,
  onInterim?: (text: string) => void,
  silent = false,
  onTiming?: (timing: VoiceTurnTiming) => void,
): VoiceTurnSession {
  const trace = createVoiceTrace();
  let cancelled = false;
  let recognition: ListenSession | null = null;
  let capture: Capture | null = null;
  let wakeWait: (() => void) | null = null;

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, ms));
      wakeWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const promise = (async (): Promise<VoiceTurnResult> => {
    const startedAt = performance.now();

    // Brave exposes the recognizer constructor but disables the Google backend
    // behind it, so it only fails with a `network` error after 4–5 seconds.
    // Detect it first instead of making the user wait for that.
    const unsupported = (await isBraveBrowser()) || !isSTTSupported();
    trace.mark('brave_check');
    trace.setPath('browser');
    if (unsupported) {
      if (!silent) throw new Error(UNSUPPORTED_VOICE_MESSAGE);
      // Keep the probe cancellable until the speaking state ends instead of
      // spinning a rapid create/fail/retry loop.
      await wait(maxMs);
      return { transcript: '' };
    }

    capture = await startCapture(onLevel, trace);
    if (cancelled) {
      await capture.stop();
      return { transcript: '' };
    }

    let speechEndedAt: number | null = null;
    recognition = listenOnce(
      'en-US',
      onInterim,
      maxMs,
      (at) => {
        speechEndedAt = at;
        trace.mark('stt.last_result', at);
      },
      trace,
    );
    try {
      const transcript = (await recognition.promise).trim();
      await capture.stop();
      if (cancelled || !transcript) return { transcript: '' };
      const transcriptReadyAt = performance.now();
      trace.mark('stt.transcript', transcriptReadyAt);
      onTiming?.({
        captureStartedAt: startedAt,
        speechEndedAt: speechEndedAt ?? transcriptReadyAt,
        transcriptReadyAt,
        trace,
      });
      return { transcript };
    } catch (error) {
      await capture.stop();
      if (cancelled) return { transcript: '' };
      trace.mark('stt.network_error');
      // A runtime `network` failure is the same blocked-backend case as Brave.
      if (error instanceof Error && error.message === 'network') {
        if (silent) return { transcript: '' };
        throw new Error(UNSUPPORTED_VOICE_MESSAGE);
      }
      throw error;
    }
  })().finally(() => {
    recognition = null;
    capture = null;
    wakeWait = null;
    onLevel?.(0);
  });

  return {
    promise,
    isListening: () => !cancelled && recognition !== null,
    stop: () => {
      if (cancelled) return;
      cancelled = true;
      recognition?.stop();
      wakeWait?.();
      void capture?.stop();
      onLevel?.(0);
    },
  };
}
