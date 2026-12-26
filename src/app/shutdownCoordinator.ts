export interface BeforeQuitEvent {
  preventDefault(): void;
}

interface ShutdownCoordinatorOptions {
  prepareToQuit(): void;
  shutdown(): Promise<void>;
  quit(): void;
  reportFailure(error: unknown): void;
  timeoutMs: number;
}

type ShutdownState = 'idle' | 'running' | 'complete';

/**
 * Creates an Electron before-quit handler that waits for asynchronous cleanup
 * exactly once, then allows the follow-up quit event to proceed.
 */
export function createBeforeQuitHandler({
  prepareToQuit,
  shutdown,
  quit,
  reportFailure,
  timeoutMs,
}: ShutdownCoordinatorOptions): (event: BeforeQuitEvent) => void {
  let state: ShutdownState = 'idle';

  return (event) => {
    prepareToQuit();
    if (state === 'complete') return;

    event.preventDefault();
    if (state === 'running') return;
    state = 'running';

    let timeout: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Shutdown timed out')),
        timeoutMs
      );
    });

    void Promise.race([shutdown(), deadline])
      .catch(reportFailure)
      .finally(() => {
        clearTimeout(timeout);
        state = 'complete';
        quit();
      });
  };
}

// Start existing saves immediately so a stalled rebuild cannot consume the
// quit deadline. A merge may queue more saves, so drain again once it settles.
// Explicit flushes use createDebouncedWrite.write, which skips paused writers
// and clears dirty before starting I/O. A save scheduled
// during that write stays dirty for the next flush, even after it succeeds.
export async function flushReplayArchives(
  rebuild: Promise<void> | undefined,
  drains: (() => Promise<void>)[],
  flushIncidents: () => Promise<void>
): Promise<void> {
  // Each writer waits only for its own first pass and the rebuild. Slow
  // incident I/O must not delay a pending lap or pit save past the deadline.
  const results = await Promise.allSettled([
    Promise.resolve(rebuild).finally(flushIncidents),
    ...drains.map(async (drain) => {
      const [initial] = await Promise.allSettled([drain(), rebuild]);
      if (rebuild) await drain();
      if (initial.status === 'rejected') throw initial.reason;
    }),
  ]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}
