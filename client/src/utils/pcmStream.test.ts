import { describe, expect, it } from 'vitest';
import { PcmDecoder, pcmSampleRate, pcmToWav } from './pcmStream';

describe('pcmSampleRate', () => {
  it('reads the rate of streamed PCM and ignores other audio types', () => {
    expect(pcmSampleRate('audio/pcm;rate=24000')).toBe(24000);
    expect(pcmSampleRate('audio/pcm; rate=16000')).toBe(16000);
    expect(pcmSampleRate('audio/pcm')).toBe(24000);
    expect(pcmSampleRate('audio/mpeg')).toBeNull();
    expect(pcmSampleRate(null)).toBeNull();
    expect(pcmSampleRate('audio/pcm;rate=5')).toBeNull();
  });
});

describe('PcmDecoder', () => {
  it('decodes 16-bit little-endian samples to [-1, 1)', () => {
    const out = new PcmDecoder().push(new Uint8Array([0x00, 0x40, 0x00, 0x80, 0xff, 0x7f]));
    expect(Array.from(out)).toEqual([0.5, -1, 32767 / 32768]);
  });

  it('carries a sample split across network chunks', () => {
    const d = new PcmDecoder();
    const a = d.push(new Uint8Array([0x00, 0x40, 0x00]));
    const b = d.push(new Uint8Array([0xc0, 0x00, 0x20]));
    expect(Array.from(a)).toEqual([0.5]);
    expect(Array.from(b)).toEqual([-0.5, 0.25]);
  });
});

describe('pcmToWav', () => {
  it('wraps PCM in a playable mono 16-bit WAV header', async () => {
    const blob = pcmToWav(new Uint8Array([1, 2, 3, 4, 5]), 24000);
    const view = new DataView(await blob.arrayBuffer());
    expect(blob.type).toBe('audio/wav');
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint32(40, true)).toBe(4); // odd trailing byte dropped
    expect(blob.size).toBe(48);
  });
});
