import { describe, expect, it } from 'vitest';
import { cleanProps } from './productEvents';

describe('cleanProps', () => {
  it('keeps only short identifier keys with finite numbers, clamped, at most 8', () => {
    const props = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(cleanProps(props))).toHaveLength(8);
    expect(
      cleanProps({ ok: 1, huge: 1e15, nan: NaN, 'has space': 2, text: 'x' as unknown as number }),
    ).toEqual({ ok: 1, huge: 1e9 });
  });
});
