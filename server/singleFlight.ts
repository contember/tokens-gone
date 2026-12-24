/**
 * Wraps `run` so calls made while one is in progress share it. A settled run,
 * failed or not, is never reused: the next call starts a new one.
 */
export function singleFlight(run: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  return () => {
    inFlight ??= run().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}
