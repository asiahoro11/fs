/** Cooperative pause switch for one upload. */
export class PauseControl {
  paused = false;
  private waiters: Array<() => void> = [];
  private hooks = new Set<() => void>();

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.hooks.forEach((h) => h());
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.waiters.splice(0).forEach((w) => w());
  }

  /** Run `fn` when pause() is called (e.g. to abort the in-flight request). Returns an unsubscribe. */
  onPause(fn: () => void): () => void {
    this.hooks.add(fn);
    return () => this.hooks.delete(fn);
  }

  /** Resolves once resumed (immediately if not paused); rejects with `onAbort()` if `signal` aborts first. */
  wait(signal: AbortSignal | undefined, onAbort: () => Error): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(onAbort());
      if (!this.paused) return resolve();
      const done = () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        this.waiters = this.waiters.filter((w) => w !== done);
        reject(onAbort());
      };
      this.waiters.push(done);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
}
