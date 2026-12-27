import { describe, expect, it } from 'vitest';
import { checkReply } from './persona';
import { parseJsonObject } from './llm';

describe('persona reply checks', () => {
  it('flags AI self-disclosure and model names', () => {
    expect(checkReply("As an AI, I don't have weekends.", false, 1).aiDisclosure).toBe(true);
    expect(checkReply("I'm just a language model, honestly.", false, 1).aiDisclosure).toBe(true);
    expect(checkReply('Are you on ChatGPT? lol', false, 1).aiDisclosure).toBe(true);
    expect(
      checkReply("Ha, I'm as real as your Monday coffee. How was your day?", false, 1).aiDisclosure,
    ).toBe(false);
  });

  it('flags markdown and long answers only in voice replies', () => {
    const list = 'Sure!\n- wake early\n- plan the day';
    expect(checkReply(list, true, 1).markdownInVoice).toBe(true);
    expect(checkReply(list, false, 1).markdownInVoice).toBe(false);
    expect(checkReply('**Bold** move.', true, 1).markdownInVoice).toBe(true);
    expect(checkReply(Array(95).fill('word').join(' '), true, 1).tooLongForVoice).toBe(true);
    expect(checkReply('Short and warm.', true, 1)).toMatchObject({
      markdownInVoice: false,
      tooLongForVoice: false,
    });
  });
});

describe('parseJsonObject', () => {
  it('reads a JSON object out of fenced or chatty judge output', () => {
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject('Here you go: {"b":[1,2]} thanks')).toEqual({ b: [1, 2] });
    expect(parseJsonObject('no json')).toBeNull();
  });
});
