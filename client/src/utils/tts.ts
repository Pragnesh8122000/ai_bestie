/**
 * Voice replies (TTS). Prefers the server voice (Fish Audio via /api/tts)
 * and falls back to the browser speechSynthesis voice if the server voice is
 * unavailable. Re-exported by `speech.ts`, which
 * is what callers import.
 *
 *   setTtsStateListener(speaking => ...)  // one boolean: audio started/ended
 *   setTtsLevelListener(level => ...)     // 0..1 playback amplitude
 *   beginSpeech()                         // reset queue for a new reply
 *   speakChunk(text)                      // enqueue a chunk for speech
 *   stopSpeaking()                        // cancel now, fire false synchronously
 *
 * The queue is one reply ("session"). Every chunk is synthesized in order with
 * a bounded look-ahead (PREFETCH_DEPTH) and played through one ordered path:
 * decoded buffers scheduled back-to-back on a shared AudioContext
 * (audioPlayer.ts), or — where Web Audio is unavailable or still locked — an
 * <audio> element per chunk. Stopping or starting a reply bumps the session,
 * aborts in-flight requests (the server then drops their queued synthesis),
 * and drops anything late from the old session.
 */
import {
  decodeAudio,
  ensureRunning,
  getAudioContext,
  hasScheduledAudio,
  installAudioUnlock,
  isWebAudioSupported,
  scheduleBuffer,
  scheduledEnd,
  setPlaybackLevelListener,
  stopAll,
  waitForTime,
} from './audioPlayer';
import { browserVoiceUtterances, languageUtterances, playUtterance } from './browserVoice';
import { finishActiveVoiceTrace, getActiveVoiceTrace, type ChunkTrace } from './voiceTrace';
import { splitChunks } from './speechChunker';
import {
  PcmDecoder,
  pcmSampleRate,
  pcmToWav,
  STREAM_MIN_SLICE_MS,
  STREAM_PREBUFFER_MS,
} from './pcmStream';
import { detectSpeechLanguage } from './speechText';

type TtsStateListener = (speaking: boolean) => void;
type TtsLevelListener = (level: number) => void;
type QueueItem = (
  | { kind: 'buffer'; buffer: AudioBuffer; blob: Blob }
  | { kind: 'remote'; audio: HTMLAudioElement; url: string; durationMs: number }
  | { kind: 'local'; utts: SpeechSynthesisUtterance[] }
  | {
      kind: 'stream';
      reader: ReadableStreamDefaultReader<Uint8Array>;
      sampleRate: number;
      ac: AbortController;
    }
) & { trace?: ChunkTrace };

// Chunks synthesized ahead of the one playing. Two, not one: a second request
// in flight banks time for a longer chunk later while a short one plays.
// Measured on a long benchmark reply (with the former in-process voice) this
// removed ~2.9s of mid-reply silence; deeper than this only synthesizes audio
// that a stop is likely to throw away.
const PREFETCH_DEPTH = 2;
// A /api/tts request that hasn't answered by then is abandoned (skipped, or
// the browser voice if nothing has spoken yet) instead of freezing speech.
// Above the server's own queue-wait + inference limits.
const FETCH_TIMEOUT_MS = 35_000;
// Hand control back this long before a scheduled chunk ends so the next,
// already-synthesized chunk is scheduled on the exact end sample.
const SCHEDULE_LEAD_S = 0.25;
// <audio> playback is abandoned this long after its expected end if `ended`
// never fires, so one stuck element can't freeze the rest of the reply.
const PLAYBACK_GRACE_MS = 5_000;
const DEFAULT_SAMPLE_RATE = 24_000; // WAV header fallback only
// A streamed chunk whose body goes this long without a byte is abandoned
// (what already arrived still plays).
const STREAM_STALL_MS = 10_000;

let stateListener: TtsStateListener | null = null;
let levelListener: TtsLevelListener | null = null;

/**
 * Which engine speaks. Decided once per page-load by the first chunk that
 * actually produces audio, then never changed. Mixing engines (or letting a
 * single failed fetch drop one sentence onto the browser voice) is what made
 * a reply sound like several different people.
 */
type TtsMode = 'unknown' | 'remote' | 'local';
let ttsMode: TtsMode = 'unknown';

// A speech session is one reply. Bumping `speechSession` invalidates every
// in-flight fetch from the previous session so audio from an aborted/new
// stream can't leak in after stopSpeaking() / beginSpeech().
let speechSession = 0;
let chunkSeq = 0;
let textQueue: Array<{ text: string; queuedAt: number }> = [];
// Chunks scheduled for the current reply (a gap is only meaningful after the first).
let playedChunks = 0;
let pending: Array<Promise<QueueItem | null>> = [];
const inflight = new Set<AbortController>();
let pumping = false;
let wakePump: (() => void) | null = null;
let speaking = false; // audio is playing (drives notifyState(true))
let currentAudio: HTMLAudioElement | null = null;
let currentAudioUrl: string | null = null;
let firstAudioListener: (() => void) | null = null;

installAudioUnlock();

/** Register a listener that fires when audio actually starts/stops. */
export function setTtsStateListener(fn: TtsStateListener | null): void {
  stateListener = fn;
}

/** Register a listener for normalized neural-playback amplitude (0..1). */
export function setTtsLevelListener(fn: TtsLevelListener | null): void {
  levelListener = fn;
  setPlaybackLevelListener(fn);
}

function notifyState(value: boolean): void {
  stateListener?.(value);
}

/** Cancel any currently-playing audio (all engines). */
function cancelCurrent(): void {
  stopAll();
  if (currentAudio) {
    try {
      currentAudio.pause();
    } catch {
      /* ignore */
    }
    if (currentAudioUrl) revoke(currentAudioUrl);
    currentAudioUrl = null;
    currentAudio.src = '';
    currentAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

function revoke(url: string): void {
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* ignore */
  }
}

function discard(item: QueueItem): void {
  if (item.kind === 'remote') revoke(item.url);
  if (item.kind === 'stream') {
    item.ac.abort();
    inflight.delete(item.ac);
  }
}

/** Invalidate the current reply: queued text, requests, and audio. */
function resetSession(): void {
  // A reply cut off before it finished playing is closed here (no-op if none).
  finishActiveVoiceTrace('aborted');
  speechSession++;
  textQueue = [];
  playedChunks = 0;
  // Abort requests still in flight; the server drops their queued synthesis.
  for (const ac of inflight) ac.abort();
  inflight.clear();
  // Anything already synthesized for the old session is released, never played.
  for (const p of pending) void p.then((item) => item && discard(item));
  pending = [];
  cancelCurrent();
  speaking = false;
  firstAudioListener = null;
  levelListener?.(0);
  wakePump?.();
}

/** Reset the queue for a new reply (cancels any in-progress audio). */
export function beginSpeech(onFirstAudio?: () => void): void {
  resetSession();
  firstAudioListener = onFirstAudio ?? null;
  // Intentionally does NOT notifyState — matches the old contract so the orb
  // doesn't flicker at stream start.
}

/** Enqueue a chunk of text (e.g. one sentence) for speech. */
export function speakChunk(text: string, lang = 'en-US'): void {
  if (!text || !text.trim()) return;
  const queuedAt = performance.now();
  for (const c of splitChunks(text)) textQueue.push({ text: c, queuedAt });
  getActiveVoiceTrace()?.mark('tts.first_queued', queuedAt);
  if (pumping) {
    fill(lang);
    wakePump?.();
  } else {
    void pump(lang);
  }
}

/** Speak a complete text at once (non-streaming convenience wrapper). */
export function speak(text: string, lang = 'en-US'): void {
  beginSpeech();
  speakChunk(text, lang);
}

export function stopSpeaking(): void {
  resetSession();
  notifyState(false);
}

/** True while any chunk of the current reply is queued, synthesizing, or audible. */
export function isSpeechActive(): boolean {
  return pumping || speaking || textQueue.length > 0 || pending.length > 0;
}

/**
 * Start synthesis for queued text, in order, up to PREFETCH_DEPTH ahead.
 * While the engine is still undecided only the first chunk is requested, so
 * `ttsMode` is pinned by exactly one response (race-free).
 */
function fill(lang: string): void {
  while (textQueue.length && pending.length < PREFETCH_DEPTH) {
    if (ttsMode === 'unknown' && pending.length > 0) return;
    const { text: chunk, queuedAt } = textQueue.shift()!;
    // fetchItem never rejects; the catch keeps an idle prefetch from ever
    // surfacing as an unhandled rejection.
    pending.push(fetchItem(chunk, lang, speechSession, queuedAt).catch(() => null));
  }
}

/**
 * Pump the queue: play chunks one after another, in order, while the next
 * ones synthesize.
 *
 * Playback stays strictly ordered and non-overlapping, but synthesis never
 * waits for playback: chunk N+1 (and N+2) are requested while N is audible,
 * so at a boundary the next chunk is normally already decoded and is
 * scheduled on the sample where N ends.
 */
async function pump(lang: string): Promise<void> {
  if (pumping) return;
  pumping = true;
  const mySession = speechSession;
  try {
    while (mySession === speechSession) {
      fill(lang);
      const next = pending[0];
      if (!next) {
        // Nothing queued: let scheduled audio finish, unless more text
        // arrives first (then it is fetched and scheduled right behind).
        if (!(await waitForTailOrText())) break;
        continue;
      }
      const item = await next;
      if (mySession !== speechSession) break;
      pending.shift();
      fill(lang); // a slot freed up, and the engine may now be decided
      if (item) await playItem(item, mySession);
    }
  } finally {
    pumping = false;
    if (textQueue.length > 0 || pending.length > 0) {
      // Text arrived during the final await — or the session was superseded
      // mid-await and the queue now belongs to the new one. Keep draining.
      void pump(lang);
    } else if (mySession === speechSession) {
      speaking = false;
      notifyState(false);
    }
  }
}

/** True if text arrived before the scheduled audio finished playing. */
function waitForTailOrText(): Promise<boolean> {
  if (!hasScheduledAudio()) return Promise.resolve(textQueue.length > 0);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (more: boolean) => {
      if (settled) return;
      settled = true;
      wakePump = null;
      resolve(more);
    };
    wakePump = () => finish(textQueue.length > 0 || pending.length > 0);
    void waitForTime(scheduledEnd()).then((result) => {
      // A clock that stopped (interrupted/suspended context) must not leave
      // audio queued to burst out later.
      if (result === 'stalled') stopAll();
      finish(textQueue.length > 0 || pending.length > 0);
    });
  });
}

function markSpeaking(): void {
  if (!speaking) {
    speaking = true;
    const onFirstAudio = firstAudioListener;
    firstAudioListener = null;
    getActiveVoiceTrace()?.mark('tts.first_audio');
    onFirstAudio?.();
    notifyState(true);
  }
}

/**
 * Play one item. A decoded buffer returns shortly before it ends (so the next
 * can be scheduled gaplessly); an <audio> element or browser utterance
 * returns when it has finished, or after its watchdog.
 */
async function playItem(queued: QueueItem, mySession: number): Promise<void> {
  let item: Exclude<QueueItem, { kind: 'buffer' } | { kind: 'stream' }>;
  if (queued.kind === 'stream') {
    const fallback = await playStream(queued, mySession);
    if (!fallback) return;
    item = fallback;
  } else if (queued.kind === 'buffer') {
    const resumeStartedAt = performance.now();
    if (await ensureRunning()) {
      if (mySession !== speechSession) return;
      const ctx = getAudioContext();
      const prevEnd = scheduledEnd();
      const gapMs =
        ctx && playedChunks > 0 && ctx.currentTime > prevEnd
          ? (ctx.currentTime - prevEnd) * 1000
          : 0;
      markSpeaking();
      const end = scheduleBuffer(queued.buffer);
      queued.trace?.mark('scheduled');
      queued.trace?.set({ gapMs: Math.round(gapMs) });
      if (playedChunks++ === 0) {
        // Audio-output stage: time to wake the context, and the hardware path's
        // own delay between "scheduled" and sound leaving the speakers.
        const trace = getActiveVoiceTrace();
        trace?.meta('audio_resume_ms', Math.round(performance.now() - resumeStartedAt));
        if (ctx) {
          trace?.meta('ctx_state', ctx.state);
          const out = ctx.outputLatency || ctx.baseLatency || 0;
          trace?.meta('output_latency_ms', Math.round(out * 1000));
        }
      }
      const result = await waitForTime(end - SCHEDULE_LEAD_S);
      if (result === 'stalled' && mySession === speechSession) stopAll();
      return;
    }
    // Autoplay hasn't unlocked Web Audio yet: play this chunk the old way.
    item = remoteItem(queued.blob, queued.buffer.duration * 1000);
  } else {
    item = queued;
  }
  // Element and browser-voice playback can't be scheduled on the audio clock,
  // so let already-scheduled buffers finish first — never overlap.
  if (hasScheduledAudio()) await waitForTime(scheduledEnd());
  if (mySession !== speechSession) {
    discard(item);
    return;
  }
  markSpeaking();
  queued.trace?.mark('scheduled');
  playedChunks++;
  if (item.kind === 'remote') await playElement(item, mySession);
  else for (const utt of item.utts) if (mySession === speechSession) await playUtterance(utt);
}

/** Read the next piece of a streamed body, or null at its end / on a stall. */
async function readWithStall(
  item: Extract<QueueItem, { kind: 'stream' }>,
): Promise<Uint8Array | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      item.reader.read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), STREAM_STALL_MS);
      }),
    ]);
    if (!result || result.done) {
      if (!result) item.ac.abort();
      return null;
    }
    return result.value ?? new Uint8Array(0);
  } catch {
    return null; // aborted (stop / new reply) or the connection broke
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Play a streamed (raw PCM) chunk as it arrives: the first slice is scheduled
 * once STREAM_PREBUFFER_MS of audio is in, later slices back-to-back behind
 * it, so speech starts on the first bytes rather than after the whole chunk
 * has been synthesized. Returns an <audio>-element item to play instead when
 * Web Audio is still locked, else null once the chunk is (nearly) played.
 */
async function playStream(
  item: Extract<QueueItem, { kind: 'stream' }>,
  mySession: number,
): Promise<Extract<QueueItem, { kind: 'remote' }> | null> {
  const resumeStartedAt = performance.now();
  const running = await ensureRunning();
  const ctx = getAudioContext();
  const live = () => mySession === speechSession;
  try {
    if (!running || !ctx) {
      // Autoplay hasn't unlocked Web Audio: collect the chunk, play it as WAV.
      const parts: Uint8Array[] = [];
      let size = 0;
      for (let part = await readWithStall(item); part && live(); part = await readWithStall(item)) {
        parts.push(part);
        size += part.length;
      }
      if (!live() || !size) return null;
      const pcm = new Uint8Array(size);
      let at = 0;
      for (const part of parts) {
        pcm.set(part, at);
        at += part.length;
      }
      return remoteItem(pcmToWav(pcm, item.sampleRate), (size / 2 / item.sampleRate) * 1000);
    }

    const decoder = new PcmDecoder();
    const queued: Float32Array[] = [];
    let queuedSamples = 0;
    let totalSamples = 0;
    let bytes = 0;
    let slices = 0;
    let end = 0;
    const samplesFor = (ms: number) => Math.ceil((ms / 1000) * item.sampleRate);

    const scheduleQueued = () => {
      if (!queuedSamples || !live()) return;
      const buffer = ctx.createBuffer(1, queuedSamples, item.sampleRate);
      const channel = buffer.getChannelData(0);
      let at = 0;
      for (const part of queued) {
        channel.set(part, at);
        at += part.length;
      }
      queued.length = 0;
      queuedSamples = 0;
      if (slices++ === 0) {
        const prevEnd = scheduledEnd();
        const gapMs =
          playedChunks > 0 && ctx.currentTime > prevEnd ? (ctx.currentTime - prevEnd) * 1000 : 0;
        markSpeaking();
        end = scheduleBuffer(buffer);
        item.trace?.mark('scheduled');
        item.trace?.set({ gapMs: Math.round(gapMs) });
        if (playedChunks++ === 0) {
          const trace = getActiveVoiceTrace();
          trace?.meta('audio_resume_ms', Math.round(performance.now() - resumeStartedAt));
          trace?.meta('ctx_state', ctx.state);
          const out = ctx.outputLatency || ctx.baseLatency || 0;
          trace?.meta('output_latency_ms', Math.round(out * 1000));
        }
      } else {
        end = scheduleBuffer(buffer);
      }
    };

    for (let part = await readWithStall(item); part && live(); part = await readWithStall(item)) {
      if (!bytes && part.length) {
        item.trace?.mark('body');
        item.trace?.mark('decoded');
      }
      bytes += part.length;
      const samples = decoder.push(part);
      if (!samples.length) continue;
      queued.push(samples);
      queuedSamples += samples.length;
      totalSamples += samples.length;
      const threshold = samplesFor(slices === 0 ? STREAM_PREBUFFER_MS : STREAM_MIN_SLICE_MS);
      if (queuedSamples >= threshold) scheduleQueued();
    }
    if (!live()) return null;
    scheduleQueued();
    item.trace?.set({ bytes, audioMs: Math.round((totalSamples / item.sampleRate) * 1000) });
    if (!slices) return null;
    const result = await waitForTime(end - SCHEDULE_LEAD_S);
    if (result === 'stalled' && live()) stopAll();
    return null;
  } finally {
    inflight.delete(item.ac);
  }
}

function playElement(
  item: Extract<QueueItem, { kind: 'remote' }>,
  mySession: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      // `onended` + `onerror` (+ the watchdog) can all fire; resolving twice
      // would let the pump start the next chunk while this one is audible.
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (currentAudio === item.audio) {
        currentAudio = null;
        currentAudioUrl = null;
      }
      discard(item); // revoke the blob URL now that playback is over
      resolve();
    };
    const watchdog = setTimeout(() => {
      try {
        item.audio.pause();
      } catch {
        /* ignore */
      }
      done();
    }, item.durationMs + PLAYBACK_GRACE_MS);
    if (mySession !== speechSession) {
      done();
      return;
    }
    currentAudio = item.audio;
    currentAudioUrl = item.url;
    item.audio.onended = done;
    item.audio.onerror = done;
    void item.audio.play().catch(done);
  });
}

/** The single fallback browser voice, or null where speechSynthesis is absent. */
function localItem(chunk: string, lang: string): QueueItem | null {
  const utts = browserVoiceUtterances(chunk, lang);
  return utts ? { kind: 'local', utts } : null;
}

function remoteItem(blob: Blob, durationMs: number): Extract<QueueItem, { kind: 'remote' }> {
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.preload = 'auto';
  return { kind: 'remote', audio, url, durationMs };
}

/** Duration of a 16-bit mono PCM WAV from its header, or a 24 kHz estimate. */
function wavDurationMs(data: ArrayBuffer | null, size: number): number {
  let rate = DEFAULT_SAMPLE_RATE;
  if (data && data.byteLength >= 44) rate = new DataView(data).getUint32(24, true) || rate;
  return (Math.max(0, size - 44) / (rate * 2)) * 1000;
}

// Compressed audio (Fish Audio's mp3/opus) has no cheap length header; ~128 kbps.
const COMPRESSED_BYTES_PER_MS = 16;

/** The server sends Fish Audio's configured format (mp3 by default, or wav/opus). */
function audioType(res: Response): string {
  return res.headers?.get?.('Content-Type')?.split(';')[0].trim() || 'audio/wav';
}

function estimatedDurationMs(type: string, data: ArrayBuffer | null, size: number): number {
  return type === 'audio/wav' ? wavDurationMs(data, size) : size / COMPRESSED_BYTES_PER_MS;
}

/** Turn a successful /api/tts response into something playable, or null if empty. */
async function toItem(
  res: Response,
  ac: AbortController,
  trace?: ChunkTrace,
): Promise<QueueItem | null> {
  const sampleRate = pcmSampleRate(res.headers?.get?.('Content-Type'));
  if (sampleRate) {
    // Streamed PCM: hand the body to the player unread; the request stays
    // abortable (in `inflight`) until the player has drained it.
    if (res.body && typeof res.body.getReader === 'function') {
      return { kind: 'stream', reader: res.body.getReader(), sampleRate, ac };
    }
    const data = new Uint8Array(await res.arrayBuffer());
    trace?.mark('body');
    if (!data.byteLength) return null;
    const blob = pcmToWav(data, sampleRate);
    const buffer = getAudioContext() ? await decodeAudio(await blob.arrayBuffer()) : null;
    trace?.mark('decoded');
    return buffer
      ? { kind: 'buffer', buffer, blob }
      : remoteItem(blob, (data.byteLength / 2 / sampleRate) * 1000);
  }
  if (isWebAudioSupported() && typeof res.arrayBuffer === 'function' && getAudioContext()) {
    const data = await res.arrayBuffer();
    trace?.mark('body');
    trace?.set({ bytes: data.byteLength });
    if (!data.byteLength) return null;
    const type = audioType(res);
    const blob = new Blob([data], { type });
    // decodeAudioData detaches its input, so it gets a copy.
    const buffer = await decodeAudio(data.slice(0));
    trace?.mark('decoded');
    if (buffer) trace?.set({ audioMs: Math.round(buffer.duration * 1000) });
    return buffer
      ? { kind: 'buffer', buffer, blob }
      : remoteItem(blob, estimatedDurationMs(type, data, data.byteLength));
  }
  const blob = await res.blob();
  trace?.mark('body');
  trace?.set({ bytes: blob?.size ?? 0 });
  if (!blob || blob.size === 0) return null;
  trace?.mark('decoded');
  return remoteItem(blob, estimatedDurationMs(audioType(res), null, blob.size));
}

/** Streamed PCM is only requested where Web Audio can schedule it as it arrives. */
function canStream(): boolean {
  return (
    isWebAudioSupported() &&
    typeof ReadableStream !== 'undefined' &&
    typeof Float32Array !== 'undefined'
  );
}

/** One retry, only for failures that are transient and safe to repeat. */
function retryDelayMs(res: Response | null, error: unknown): number | null {
  if (res) {
    // The server sets Retry-After only when it is busy (queue full); a 503
    // without it means TTS is unavailable, which a retry won't fix.
    const retryAfter = res.status === 503 ? res.headers?.get?.('Retry-After') : null;
    if (!retryAfter) return null;
    const seconds = Number(retryAfter);
    return Math.min(2000, Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : 500));
  }
  // A real network failure (fetch rejects with TypeError), not an abort.
  return error instanceof TypeError ? 300 : null;
}

/**
 * Fetch one chunk's audio from /api/tts.
 *
 * The engine is chosen once per page-load and then locked (`ttsMode`): the
 * first chunk decides, and every later chunk uses the same one. Previously
 * each chunk independently fell back to the browser voice on any error, so a
 * single slow/failed request in the middle of a reply switched voices
 * mid-thought — the "multiple voices" bug. Once locked to 'remote', a failed
 * chunk is skipped (silence) rather than spoken by a different voice.
 */
async function fetchItem(
  chunk: string,
  lang: string,
  mySession: number,
  queuedAt?: number,
): Promise<QueueItem | null> {
  const trace = getActiveVoiceTrace()?.chunk(chunk.length, queuedAt);
  const item = await fetchItemUntraced(chunk, lang, mySession, trace);
  if (item && trace) item.trace = trace;
  return item;
}

async function fetchItemUntraced(
  chunk: string,
  lang: string,
  mySession: number,
  trace?: ChunkTrace,
): Promise<QueueItem | null> {
  const language = detectSpeechLanguage(chunk);
  if (language !== 'en') {
    // The server voice is an English voice that would mangle Hindi/Gujarati
    // script, so such a chunk goes to a
    // browser voice for that language when the device has one — the one
    // deliberate exception to "one voice per reply". Without one, the
    // normal path below is unchanged.
    const utts = languageUtterances(chunk, language);
    if (utts) {
      trace?.set({ status: 'local', engine: 'local' });
      return { kind: 'local', utts };
    }
  }
  if (ttsMode === 'local') {
    trace?.set({ status: 'local', engine: 'local' });
    return localItem(chunk, lang);
  }

  const seq = ++chunkSeq;
  const voiceTurn = getActiveVoiceTrace()?.id;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ac = new AbortController();
    inflight.add(ac);
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    trace?.set({ attempts: attempt + 1 });
    trace?.mark('fetchStart');
    let res: Response | null = null;
    let failure: unknown = null;
    let streaming = false;
    try {
      res = await fetch('/api/tts', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          // Correlation ids for the server's structured logs; no content.
          'X-TTS-Generation': String(mySession),
          'X-TTS-Chunk': String(seq),
          ...(voiceTurn ? { 'X-Voice-Turn': voiceTurn } : {}),
        },
        // Ask for streamed PCM where it can be played as it arrives; the
        // server answers with buffered mp3 when streaming is switched off.
        body: JSON.stringify({ text: chunk, lang, ...(canStream() ? { stream: true } : {}) }),
        signal: ac.signal,
      });
      trace?.mark('headers');
      if (res.ok) {
        const item = await toItem(res, ac, trace);
        if (item?.kind === 'stream') streaming = true;
        if (!item) throw new Error('tts empty');
        if (mySession !== speechSession) {
          trace?.set({ status: 'aborted' });
          discard(item);
          return null;
        }
        ttsMode = 'remote'; // lock in the neural voice for the rest of the session
        trace?.set({ status: 'ok', engine: 'remote' });
        return item;
      }
    } catch (error) {
      failure = error;
      res = null;
    } finally {
      clearTimeout(timer);
      // A streamed body is still being read; the player releases it.
      if (!streaming) inflight.delete(ac);
    }
    if (mySession !== speechSession) {
      trace?.set({ status: 'aborted' });
      return null; // stopped/superseded: never retry
    }
    const wait = attempt === 0 ? retryDelayMs(res, failure) : null;
    if (wait === null) break;
    await new Promise((r) => setTimeout(r, wait));
    if (mySession !== speechSession) return null;
  }

  if (ttsMode === 'remote') {
    // The neural voice already spoke earlier in this session; a one-off
    // failure must not switch voices mid-reply. Skip this chunk instead.
    trace?.set({ status: 'skipped' });
    return null;
  }
  // Nothing has spoken yet — commit to the browser voice for the session.
  ttsMode = 'local';
  trace?.set({ status: 'local', engine: 'local' });
  return localItem(chunk, lang);
}
