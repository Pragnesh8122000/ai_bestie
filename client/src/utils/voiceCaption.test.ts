import { describe, expect, it } from 'vitest';
import { voiceCaption } from './voiceCaption';

describe('voiceCaption', () => {
  it('names each orb state', () => {
    expect(voiceCaption('listening', false)).toBe('Listening');
    expect(voiceCaption('thinking', false)).toBe('Thinking');
    expect(voiceCaption('speaking', false)).toBe('Speaking');
    expect(voiceCaption('idle', false)).toBe('Ready');
  });

  it('says Muted while the mic is off, unless the persona is mid-reply', () => {
    expect(voiceCaption('idle', true)).toBe('Muted');
    expect(voiceCaption('speaking', true)).toBe('Speaking');
    expect(voiceCaption('thinking', true)).toBe('Thinking');
  });
});
