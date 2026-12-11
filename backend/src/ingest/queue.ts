// In-process FIFO, one job at a time. A restart loses queued jobs; startup recovery marks their rows 'error'.

export interface IngestJob {
  documentId: string;
  userId: string;
}

/** What the upload route needs: schedule a job, never wait for it. */
export interface IngestionScheduler {
  enqueue(job: IngestJob): void;
}

export class IngestionQueue implements IngestionScheduler {
  private readonly jobs: IngestJob[] = [];
  private running = false;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly run: (job: IngestJob) => Promise<void>) {}

  enqueue(job: IngestJob): void {
    this.jobs.push(job);
    void this.pump();
  }

  /** Resolves once the queue is empty and no job is running (tests, graceful shutdown). */
  whenIdle(): Promise<void> {
    if (!this.running && this.jobs.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let job = this.jobs.shift(); job; job = this.jobs.shift()) {
        try {
          await this.run(job);
        } catch (err) {
          // The runner handles its own failures; this is a last resort so one bad job never stops the queue.
          console.error(`[ingest] ${job.documentId} job crashed: ${err instanceof Error ? err.name : "unknown"}`);
        }
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}
