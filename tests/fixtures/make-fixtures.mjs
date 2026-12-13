#!/usr/bin/env node
// Regenerates the tiny audio fixtures used by the load-test mocks/harness.
// Generated locally (no provider): silent audio, a few KB each.
//   node tests/fixtures/make-fixtures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// tts.mp3: 8 silent MPEG-1 Layer III frames (128 kbps, 44.1 kHz) ≈ 0.2 s, 3.3 KB.
// Header FF FB 90 00; frame length 144*128000/44100 = 417 bytes; zeroed side
// info and main data decode as silence.
const frame = Buffer.alloc(417);
frame.set([0xff, 0xfb, 0x90, 0x00]);
fs.writeFileSync(path.join(here, 'tts.mp3'), Buffer.concat(Array(8).fill(frame)));

// speech.wav: 1.5 s of 16 kHz mono 16-bit silence (the STT mock does not decode audio).
const rate = 16_000;
const samples = Math.round(rate * 1.5);
const wav = Buffer.alloc(44 + samples * 2);
wav.write('RIFF', 0);
wav.writeUInt32LE(36 + samples * 2, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24);
wav.writeUInt32LE(rate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(samples * 2, 40);
fs.writeFileSync(path.join(here, 'speech.wav'), wav);

console.log('wrote tts.mp3 and speech.wav');
