import { describe, expect, it } from 'vitest';
import { PauseControl } from './pause';

describe('PauseControl', () => {
  it('wait() resolves immediately when not paused', async () => {
    await new PauseControl().wait(undefined, () => new Error('x'));
  });

  it('blocks while paused, releases on resume, and fires onPause hooks once', async () => {
    const p = new PauseControl();
    let hooks = 0;
    const off = p.onPause(() => hooks++);
    p.pause();
    p.pause();
    expect(hooks).toBe(1);
    let released = false;
    const w = p.wait(undefined, () => new Error('x')).then(() => (released = true));
    await Promise.resolve();
    expect(released).toBe(false);
    p.resume();
    await w;
    expect(released).toBe(true);
    off();
    p.pause();
    expect(hooks).toBe(1);
  });

  it('a cancel while paused rejects the wait', async () => {
    const p = new PauseControl();
    p.pause();
    const ac = new AbortController();
    const w = p.wait(ac.signal, () => new Error('cancelled'));
    ac.abort();
    await expect(w).rejects.toThrow('cancelled');
    p.resume(); // must not blow up with the stale waiter removed
  });
});
