/**
 * Content-free product events (server: models/ProductEvent.ts): which kind of
 * thing happened, plus bounded numbers. Never text. Feed the keep/kill rules
 * in audit/PHASE2.md. Best-effort: a failed report is dropped silently.
 */
export type ClientProductEvent = 'session_start' | 'call_start' | 'call_end' | 'recap_opened';

export function trackEvent(type: ClientProductEvent, props?: Record<string, number>): void {
  if (typeof fetch === 'undefined') return;
  try {
    void fetch('/api/metrics/events', {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(props ? { type, props } : { type }),
    }).catch(() => {});
  } catch {
    // Analytics must never affect the app.
  }
}

/** Calls shorter than this are mounts/unmounts (StrictMode, misclicks), not calls. */
export const MIN_CALL_MS = 2000;
