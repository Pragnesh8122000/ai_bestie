import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeStreams, drain, isDraining, resetDrainForTests, trackStream } from './drain';

afterEach(() => resetDrainForTests());

describe('drain', () => {
  it('resolves at once with nothing running', async () => {
    expect(await drain(10_000)).toBe(0);
    expect(isDraining()).toBe(true);
  });

  it('waits for streams that finish within the grace period and interrupts none', async () => {
    const interrupt = vi.fn();
    const done = trackStream(interrupt);
    const result = drain(10_000);
    setTimeout(done, 5);
    expect(await result).toBe(0);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('interrupts streams still running when the grace period ends', async () => {
    const slow = vi.fn();
    const fast = vi.fn();
    trackStream(slow);
    const fastDone = trackStream(fast);
    fastDone();
    expect(await drain(10)).toBe(1);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(fast).not.toHaveBeenCalled();
    expect(activeStreams()).toBe(1); // the stream itself untracks when it ends
  });
});
