/**
 * How a reader says it has written passages, so the embeddings worker (embeddings.service.ts) starts on them at once rather than at its next sweep. A plain hook rather than an injected service, so the PDF reader and the recording worker do not depend on the AI module; with no worker (no provider set, a test, a script) it does nothing.
 */
let wake: (() => void) | null = null;

/** Installed by the worker when it starts, cleared when it stops. */
export function onPassagesWritten(listener: (() => void) | null): void {
  wake = listener;
}

/** Called by a reader after its passages are stored. Never throws and never waits. */
export function passagesWritten(): void {
  try {
    wake?.();
  } catch {
    // The worker's sweep finds the passages anyway.
  }
}
