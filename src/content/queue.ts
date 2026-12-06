import { errResult, type Result } from '../shared/errors.ts';

export interface EnqueueOptions {
  shouldRun?: () => boolean;
  onCancel?: () => void;
}

interface QueueItem<T> {
  generation: number;
  task: (signal: AbortSignal) => Promise<Result<T>>;
  resolve: (value: Result<T>) => void;
  shouldRun?: () => boolean;
  onCancel?: () => void;
}

export class SerialTranslationQueue {
  private readonly concurrency: number;
  private maxPending: number;
  private generation = 0;
  private activeCount = 0;
  private readonly activeControllers = new Set<AbortController>();
  private readonly pending: Array<QueueItem<unknown>> = [];

  constructor(concurrency = 1, maxPending = 50) {
    this.concurrency = Math.max(1, concurrency);
    this.maxPending = Math.max(1, maxPending);
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get currentMaxPending(): number {
    return this.maxPending;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  setMaxPending(nextMaxPending: number): void {
    if (Number.isFinite(nextMaxPending)) {
      this.maxPending = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(nextMaxPending)));
    }
  }

  enqueue<T>(
    task: (signal: AbortSignal) => Promise<Result<T>>,
    options?: EnqueueOptions,
  ): Promise<Result<T>> {
    const itemGeneration = this.generation;
    return new Promise<Result<T>>((resolve) => {
      if (this.pending.length >= this.maxPending) {
        this.pruneStalePending();
      }
      while (this.pending.length >= this.maxPending) {
        const dropped = this.pending.shift();
        if (dropped) {
          this.cancelPendingItem(dropped, 'Translation queue capacity exceeded');
        }
      }

      this.pending.push({
        generation: itemGeneration,
        task: task as (signal: AbortSignal) => Promise<Result<unknown>>,
        resolve: resolve as (value: Result<unknown>) => void,
        shouldRun: options?.shouldRun,
        onCancel: options?.onCancel,
      });
      this.pump();
    });
  }

  private cancelPendingItem(item: QueueItem<unknown>, message: string): void {
    item.onCancel?.();
    item.resolve(errResult('CANCELLED', message));
  }

  private pruneStalePending(): void {
    let writeIdx = 0;
    for (let i = 0; i < this.pending.length; i += 1) {
      const item = this.pending[i];
      if (item.generation !== this.generation || (item.shouldRun && !item.shouldRun())) {
        this.cancelPendingItem(item, 'Detached before execution');
      } else {
        this.pending[writeIdx] = item;
        writeIdx += 1;
      }
    }
    this.pending.length = writeIdx;
  }

  cancelAll(): void {
    this.generation += 1;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();

    while (this.pending.length > 0) {
      const item = this.pending.shift();
      if (item) {
        this.cancelPendingItem(item, 'Translation queue cancelled');
      }
    }
  }

  private pump(): void {
    while (this.activeCount < this.concurrency && this.pending.length > 0) {
      const item = this.pending.shift();
      if (!item) {
        return;
      }
      if (item.generation !== this.generation) {
        this.cancelPendingItem(item, 'Stale queued task dropped');
        continue;
      }
      if (item.shouldRun && !item.shouldRun()) {
        this.cancelPendingItem(item, 'Skipped before execution');
        continue;
      }

      this.activeCount += 1;
      const controller = new AbortController();
      this.activeControllers.add(controller);

      void this.runItem(item, controller);
    }
  }

  private async runItem(item: QueueItem<unknown>, controller: AbortController): Promise<void> {
    try {
      const result = await item.task(controller.signal);
      if (item.generation !== this.generation || controller.signal.aborted) {
        item.resolve(errResult('CANCELLED', 'Stale in-flight result dropped'));
      } else {
        item.resolve(result);
      }
    } catch (err) {
      if (item.generation !== this.generation || controller.signal.aborted) {
        item.resolve(errResult('CANCELLED', 'Task aborted'));
      } else {
        const message = err instanceof Error ? err.message : String(err);
        item.resolve(errResult('NETWORK_ERROR', message));
      }
    } finally {
      this.activeControllers.delete(controller);
      this.activeCount -= 1;
      this.pump();
    }
  }
}
