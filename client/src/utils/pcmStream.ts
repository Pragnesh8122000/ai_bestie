/**
 * Streamed voice replies: the server forwards Fish Audio's raw PCM (16-bit
 * little-endian mono, `Content-Type: audio/pcm;rate=24000`) as it is
 * generated, so playback can start on the first bytes instead of after the
 * whole chunk is synthesized and decoded. PCM needs no decoder, so any byte
 * boundary is playable (mp3 would need whole files for decodeAudioData).
 */

/**
 * Audio collected before a streamed chunk starts playing. Fish Audio produces
 * speech ~1.5-2x faster than real time but bursty, so a little lead hides its
 * pauses. Chosen from `npm run voice-bench` (underrun simulation per prebuffer
 * value on real responses); retune from that, not by ear.
 */
export const STREAM_PREBUFFER_MS = 250;

/** Later pieces are scheduled once at least this much audio has arrived. */
export const STREAM_MIN_SLICE_MS = 100;

/** Sample rate from `audio/pcm;rate=24000`, or null if the type isn't streamed PCM. */
export function pcmSampleRate(contentType: string | null | undefined): number | null {
  if (!contentType) return null;
  const [type, ...params] = contentType.split(';').map((p) => p.trim().toLowerCase());
  if (type !== 'audio/pcm') return null;
  for (const param of params) {
    const [key, value] = param.split('=');
    if (key === 'rate') {
      const rate = Number(value);
      return Number.isFinite(rate) && rate >= 8000 && rate <= 96000 ? rate : null;
    }
  }
  return 24_000;
}

/**
 * Turns arbitrary byte slices of 16-bit LE PCM into float samples, carrying
 * an odd trailing byte over to the next slice.
 */
export class PcmDecoder {
  private carry: number | null = null;

  push(bytes: Uint8Array): Float32Array {
    let offset = 0;
    const total = bytes.length + (this.carry === null ? 0 : 1);
    const out = new Float32Array(Math.floor(total / 2));
    let i = 0;
    if (this.carry !== null && bytes.length > 0) {
      out[i++] = toFloat(this.carry | (bytes[0] << 8));
      offset = 1;
      this.carry = null;
    }
    for (; offset + 1 < bytes.length; offset += 2) {
      out[i++] = toFloat(bytes[offset] | (bytes[offset + 1] << 8));
    }
    if (offset < bytes.length) this.carry = bytes[offset];
    return i === out.length ? out : out.subarray(0, i);
  }
}

function toFloat(u16: number): number {
  const s = u16 >= 0x8000 ? u16 - 0x10000 : u16;
  return s / 0x8000;
}

/** A 16-bit mono WAV file around raw PCM, for the <audio>-element fallback. */
export function pcmToWav(pcm: Uint8Array, sampleRate: number): Blob {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const ascii = (at: number, s: string) => {
    for (let k = 0; k < s.length; k++) v.setUint8(at + k, s.charCodeAt(k));
  };
  const size = pcm.length - (pcm.length % 2);
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + size, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, size, true);
  return new Blob([header, pcm.slice(0, size)], { type: 'audio/wav' });
}
