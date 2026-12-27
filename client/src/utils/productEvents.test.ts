import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackEvent } from './productEvents';

afterEach(() => vi.unstubAllGlobals());

describe('trackEvent', () => {
  it('posts only the event type and numbers, surviving page unload', () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    trackEvent('call_end', { durationMs: 5000 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/metrics/events');
    expect(init.keepalive).toBe(true);
    expect(JSON.parse(init.body as string)).toEqual({
      type: 'call_end',
      props: { durationMs: 5000 },
    });
  });

  it('never throws when reporting fails', () => {
    vi.stubGlobal('fetch', () => {
      throw new TypeError('offline');
    });
    expect(() => trackEvent('session_start')).not.toThrow();
  });
});
