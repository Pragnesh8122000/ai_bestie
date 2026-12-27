/**
 * Bounded FIFO for TTS requests.
 *
 * The previous promise-chain mutex serialized synthesis but had no limit: every
 * request queued forever, including ones whose client had already hung up (the
 * abort was only checked before joining the chain and after inference). With a
 * few concurrent users that meant unbounded waiting sockets and CPU spent on
 * audio nobody would hear. This queue:
 *
 *  - runs at most `concurrency` jobs at once;
 *  - rejects immediately with `TtsBusyError` once `maxQueue` jobs are waiting
 *    (backpressure — the client retries once, then skips the chunk);
 *  - drops a waiting job the moment its AbortSignal fires (client
 *    disconnected / reply superseded), so it is never sent upstream;
 *  - gives up on a job that has waited longer than `queueTimeoutMs`;
 *  - is fair across users (audit F-001): a job carrying a `key` (the user id)
 *    runs at most `perKeyActive` at once and has at most `perKeyQueue`
 *    waiting, and a free slot goes to the waiting user with the fewest jobs
 *    running (oldest first on ties), so one long reply cannot starve others.
 *
 * A job that has started holds its slot until the underlying promise settles,
 * even if the caller stopped waiting, so the concurrency bound is always
 * honest.
 */

export class TtsBusyError extends Error {
  constructor() {
    super('TTS queue full');
    this.name = 'TtsBusyError';
  }
}

export class TtsQueueTimeoutError extends Error {
  constructor() {
    super('TTS queue wait timed out');
    this.name = 'TtsQueueTimeoutError';
  }
}

export class TtsCancelledError extends Error {
  constructor() {
    super('TTS cancelled');
    this.name = 'TtsCancelledError';
  }
}

export interface TtsQueueStats {
  active: number;
  queued: number;
  concurrency: number;
  maxQueue: number;
}

interface Waiter {
  key?: string;
  start: () => void;
  fail: (error: Error) => void;
}

export class TtsQueue {
  private active = 0;
  private readonly waiting: Waiter[] = [];
  private readonly activeByKey = new Map<string, number>();

  constructor(
    private readonly concurrency: number,
    private readonly maxQueue: number,
    private readonly queueTimeoutMs: number,
    private readonly perKeyActive = Infinity,
    private readonly perKeyQueue = Infinity,
  ) {}

  private keyActive(key?: string): number {
    return key === undefined ? 0 : (this.activeByKey.get(key) ?? 0);
  }

  private canStart(key?: string): boolean {
    return this.active < this.concurrency && this.keyActive(key) < this.perKeyActive;
  }

  stats(): TtsQueueStats {
    return {
      active: this.active,
      queued: this.waiting.length,
      concurrency: this.concurrency,
      maxQueue: this.maxQueue,
    };
  }

  /**
   * Run `task` when a slot is free. `onStart` fires when it leaves the queue
   * (use it to start an inference timer); the result carries how long the job
   * waited.
   */
  run<T>(
    task: () => Promise<T>,
    opts: { signal?: AbortSignal; onStart?: (waitMs: number) => void; key?: string } = {},
  ): Promise<{ value: T; waitMs: number }> {
    const { signal, onStart, key } = opts;
    if (signal?.aborted) return Promise.reject(new TtsCancelledError());
    const enqueuedAt = Date.now();

    return new Promise((resolve, reject) => {
      // Holder rather than `let`: the timer is only armed once the job queues.
      const wait: { timer?: ReturnType<typeof setTimeout> } = {};
      const cleanup = () => {
        if (wait.timer) clearTimeout(wait.timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const execute = () => {
        cleanup();
        this.active++;
        if (key !== undefined) this.activeByKey.set(key, this.keyActive(key) + 1);
        const waitMs = Date.now() - enqueuedAt;
        onStart?.(waitMs);
        let result: Promise<T>;
        try {
          result = task();
        } catch (error) {
          result = Promise.reject(error);
        }
        result
          .then((value) => resolve({ value, waitMs }), reject)
          .finally(() => {
            this.active--;
            if (key !== undefined) {
              const left = this.keyActive(key) - 1;
              if (left > 0) this.activeByKey.set(key, left);
              else this.activeByKey.delete(key);
            }
            this.next();
          });
      };
      const waiter: Waiter = {
        key,
        start: execute,
        fail: (error) => {
          cleanup();
          reject(error);
        },
      };
      const remove = (error: Error) => {
        const i = this.waiting.indexOf(waiter);
        if (i !== -1) this.waiting.splice(i, 1);
        waiter.fail(error);
      };
      const onAbort = () => remove(new TtsCancelledError());

      // Start now if a slot is free and no eligible job is waiting ahead.
      if (this.canStart(key) && !this.waiting.some((w) => this.canStart(w.key))) {
        execute();
        return;
      }
      const keyWaiting = key === undefined ? 0 : this.waiting.filter((w) => w.key === key).length;
      if (this.waiting.length >= this.maxQueue || keyWaiting >= this.perKeyQueue) {
        reject(new TtsBusyError());
        return;
      }
      this.waiting.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      wait.timer = setTimeout(() => remove(new TtsQueueTimeoutError()), this.queueTimeoutMs);
    });
  }

  private next(): void {
    while (this.active < this.concurrency) {
      // The eligible waiter whose user has the fewest jobs running; the
      // queue is in arrival order, so ties go to the oldest.
      let pick = -1;
      for (let i = 0; i < this.waiting.length; i++) {
        const w = this.waiting[i];
        if (!this.canStart(w.key)) continue;
        if (pick === -1 || this.keyActive(w.key) < this.keyActive(this.waiting[pick].key)) {
          pick = i;
        }
      }
      if (pick === -1) return;
      this.waiting.splice(pick, 1)[0].start();
    }
  }
}
