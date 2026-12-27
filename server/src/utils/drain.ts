/**
 * Graceful drain for deploys and restarts (audit F-013).
 *
 * Long-lived chat streams register here. On SIGTERM the server stops taking
 * new work, gives running replies up to a grace period to finish, then tells
 * any stragglers "restarting, try again" instead of cutting the socket.
 */
type Interrupt = () => void;

const active = new Set<Interrupt>();
let draining = false;
const idleWaiters: Array<() => void> = [];

export const isDraining = (): boolean => draining;

export const activeStreams = (): number => active.size;

/** Register a running stream. Call the returned function when it ends. */
export function trackStream(interrupt: Interrupt): () => void {
  active.add(interrupt);
  return () => {
    active.delete(interrupt);
    if (active.size === 0) idleWaiters.splice(0).forEach((resolve) => resolve());
  };
}

/**
 * Stop accepting new streams, wait up to `graceMs` for running ones, then
 * interrupt whatever is left. Resolves with how many were interrupted.
 */
export async function drain(graceMs: number): Promise<number> {
  draining = true;
  if (active.size > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, graceMs);
      timer.unref?.();
      idleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  const left = [...active];
  left.forEach((interrupt) => {
    try {
      interrupt();
    } catch {
      // A stream that is already gone has nothing to interrupt.
    }
  });
  return left.length;
}

/** Test-only reset. */
export function resetDrainForTests(): void {
  draining = false;
  active.clear();
  idleWaiters.splice(0);
}
