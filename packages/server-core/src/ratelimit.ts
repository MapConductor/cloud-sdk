export interface RateLimiter {
  /** True if the request may proceed. */
  take(key: string): Promise<boolean>;
}

/**
 * A fixed one-minute window kept in this instance's memory. With several
 * instances the effective limit is `perMinute × instances`; a shared store
 * can be plugged in through the RateLimiter interface.
 */
export function memoryRateLimiter(perMinute: number, now: () => number = Date.now): RateLimiter {
  let window = -1;
  let counts = new Map<string, number>();
  return {
    async take(key) {
      const current = Math.floor(now() / 60_000);
      if (current !== window) {
        window = current;
        counts = new Map();
      }
      const used = counts.get(key) ?? 0;
      if (used >= perMinute) return false;
      counts.set(key, used + 1);
      return true;
    },
  };
}
