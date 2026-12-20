import { RateLimitError } from './errors.ts';

export interface QueuedAiTask<T> {
  senderKey: string;
  onQueued?: (position: number) => Promise<void> | void;
  run: () => Promise<T>;
}

interface InternalQueueEntry {
  senderKey: string;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export interface AiQueueStats {
  busy: boolean;
  waiting: number;
}

export class QueueCancelledError extends Error {
  constructor(message = 'Queued AI request cancelled') {
    super(message);
    this.name = 'QueueCancelledError';
  }
}

/**
 * Global single-worker FIFO queue shared across ALL groups and private chats.
 * Prevents CPU/RAM thrashing on low-resource devices (Redmi 9T, older laptops)
 * by strictly processing one AI inference at a time in exact arrival order.
 */
export class AiRequestQueue {
  private readonly maxQueueSize: number;
  private readonly maxPerSender: number;
  private active = false;
  private readonly queue: InternalQueueEntry[] = [];

  constructor(options?: { maxQueueSize?: number; maxPerSender?: number }) {
    this.maxQueueSize = options?.maxQueueSize ?? 15;
    this.maxPerSender = options?.maxPerSender ?? 2;
  }

  getStats(): AiQueueStats {
    return {
      busy: this.active,
      waiting: this.queue.length,
    };
  }

  async enqueue<T>(task: QueuedAiTask<T>): Promise<T> {
    const senderPending = this.queue.filter((item) => item.senderKey === task.senderKey).length;
    if (senderPending >= this.maxPerSender) {
      throw new RateLimitError(
        5,
        '⏳ Ya tienes mensajes esperando en la fila. Espera a que termine los anteriores antes de mandar más ✨',
      );
    }

    if (this.queue.length >= this.maxQueueSize) {
      throw new RateLimitError(
        10,
        '⏳ La fila de Mei está llena ahora mismo. Intenta de nuevo en unos segundos ✨',
      );
    }

    // If a task is currently running (or already queued), notify caller of their exact FIFO position (1-based)
    const willWait = this.active || this.queue.length > 0;
    const position = this.queue.length + 1;

    const promise = new Promise<T>((resolve, reject) => {
      this.queue.push({
        senderKey: task.senderKey,
        run: task.run,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
    });

    if (willWait && task.onQueued) {
      try {
        await task.onQueued(position);
      } catch {
        // Notification errors should not abort the queued task
      }
    }

    this.pump();
    return promise;
  }

  clearPending(): number {
    const count = this.queue.length;
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!;
      entry.reject(new QueueCancelledError('AI paused by administrator'));
    }
    return count;
  }

  private pump(): void {
    if (this.active) {
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      return;
    }

    this.active = true;
    void (async () => {
      try {
        const result = await next.run();
        next.resolve(result);
      } catch (err) {
        next.reject(err);
      } finally {
        this.active = false;
        this.pump();
      }
    })();
  }
}
