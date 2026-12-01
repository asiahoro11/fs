import { AppError } from './errors';

export interface Limit {
  /** Max events per window. 0 disables the limit. */
  max: number;
  windowMs: number;
}

/**
 * Fixed-window counter keyed by an arbitrary string (IP, token…). In memory, per process:
 * enough to blunt brute force and floods on a single node; a multi-node deployment needs a shared
 * store (swap this out via a plugin).
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = Date.now();
  private static readonly MAX_KEYS = 100_000; // bound memory under a spoofed-key flood

  constructor(private readonly limit: Limit) {}

  private live(key: string, now: number) {
    if (now - this.lastSweep > this.limit.windowMs) {
      this.lastSweep = now;
      for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
    }
    const e = this.hits.get(key);
    return e && e.resetAt > now ? e : undefined;
  }

  /** Throw 429 if `key` already used up its budget (does not count). */
  assert(key: string, now = Date.now()): void {
    if (this.limit.max <= 0) return;
    const e = this.live(key, now);
    if (e && e.count >= this.limit.max) throw tooMany(Math.ceil((e.resetAt - now) / 1000));
  }

  /** Count one event for `key`. */
  record(key: string, now = Date.now()): void {
    if (this.limit.max <= 0) return;
    const e = this.live(key, now);
    if (e) e.count++;
    else if (this.hits.size < RateLimiter.MAX_KEYS) this.hits.set(key, { count: 1, resetAt: now + this.limit.windowMs });
  }

  /** assert + record, for limits on every attempt (e.g. registration). */
  consume(key: string, now = Date.now()): void {
    this.assert(key, now);
    this.record(key, now);
  }
}

export const tooMany = (retryAfterSec: number) =>
  new AppError(429, 'too_many_attempts', 'Too many attempts, try again later', retryAfterSec);

export interface RateLimits {
  /** Failed logins per client IP (the per-email limit in auth.ts still applies). */
  loginFailIp: Limit;
  /** Account creations per client IP. */
  registerIp: Limit;
  /** Wrong share-link passwords, per client IP and per link. */
  shareFailIp: Limit;
  shareFailLink: Limit;
  /** Requests with an invalid/missing bearer token per client IP. */
  authFailIp: Limit;
  /** Password-reset emails requested, per client IP and per address (so nobody can flood a mailbox). */
  resetIp: Limit;
  resetEmail: Limit;
}

const MIN = 60_000;
export const defaultRateLimits = (): RateLimits => ({
  loginFailIp: { max: 30, windowMs: 15 * MIN },
  registerIp: { max: 20, windowMs: 60 * MIN },
  shareFailIp: { max: 20, windowMs: 15 * MIN },
  shareFailLink: { max: 100, windowMs: 15 * MIN },
  authFailIp: { max: 100, windowMs: 15 * MIN },
  resetIp: { max: 10, windowMs: 60 * MIN },
  resetEmail: { max: 3, windowMs: 60 * MIN },
});

export const disabledRateLimits = (): RateLimits => {
  const off = { max: 0, windowMs: MIN };
  return { loginFailIp: off, registerIp: off, shareFailIp: off, shareFailLink: off, authFailIp: off, resetIp: off, resetEmail: off };
};

export function createLimiters(l: RateLimits) {
  return {
    loginFailIp: new RateLimiter(l.loginFailIp),
    registerIp: new RateLimiter(l.registerIp),
    shareFailIp: new RateLimiter(l.shareFailIp),
    shareFailLink: new RateLimiter(l.shareFailLink),
    authFailIp: new RateLimiter(l.authFailIp),
    resetIp: new RateLimiter(l.resetIp),
    resetEmail: new RateLimiter(l.resetEmail),
  };
}
