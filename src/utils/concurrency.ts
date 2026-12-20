import { RateLimitError } from './errors.ts';

export class Semaphore {
  private active = 0;
  private readonly max: number;
  private readonly queue: Array<() => void> = [];

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError('Semaphore max must be a positive integer');
    }
    this.max = max;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) {
      next();
    }
  }
}

interface Bucket {
  timestamps: number[];
}

export class SlidingWindowLimiter {
  private readonly maxHits: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(maxHits: number, windowMs: number) {
    this.maxHits = maxHits;
    this.windowMs = windowMs;
  }

  consume(key: string, now = Date.now()): void {
    const cutoff = now - this.windowMs;
    const bucket = this.buckets.get(key) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);

    if (bucket.timestamps.length >= this.maxHits) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryMs = Math.max(1000, oldest + this.windowMs - now);
      this.buckets.set(key, bucket);
      throw new RateLimitError(retryMs / 1000);
    }

    bucket.timestamps.push(now);
    this.buckets.set(key, bucket);

    if (this.buckets.size > 5000) {
      this.prune(now);
    }
  }

  prune(now = Date.now()): void {
    const cutoff = now - this.windowMs;
    for (const [key, bucket] of this.buckets) {
      const active = bucket.timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        bucket.timestamps = active;
      }
    }
  }
}
