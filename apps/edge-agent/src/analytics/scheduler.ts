import type { Detection, Detector, Frame } from './types.js';

export interface InferenceJob {
  frame: Frame;
  onResult(detections: Detection[], inferenceMs: number): void;
  onError(err: Error): void;
}

/**
 * One inference at a time per process. Each camera has a single pending slot: a newer frame replaces an older one
 * that has not started yet (stale frames are dropped, never queued), and cameras take turns.
 */
export class InferenceScheduler {
  private readonly pending = new Map<string, InferenceJob>();
  private running = false;
  private closed = false;
  dropped = 0;
  get queueDepth(): number { return this.pending.size; }

  constructor(private readonly getDetector: () => Promise<Detector>) {}

  submit(cameraId: string, job: InferenceJob): void {
    if (this.closed) return;
    if (this.pending.delete(cameraId)) this.dropped++;
    this.pending.set(cameraId, job); // re-inserted last: round robin
    void this.pump();
  }

  cancel(cameraId: string): void {
    this.pending.delete(cameraId);
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.closed) {
        const next = this.pending.entries().next();
        if (next.done) break;
        const [id, job] = next.value;
        this.pending.delete(id);
        const t0 = performance.now();
        let dets: Detection[];
        try {
          const detector = await this.getDetector();
          dets = await detector.detect(job.frame);
        } catch (err) {
          try {
            job.onError(err as Error);
          } catch {
            /* a handler must not stop the loop */
          }
          continue;
        }
        try {
          job.onResult(dets, performance.now() - t0);
        } catch {
          /* a handler must not stop the loop */
        }
      }
    } finally {
      this.running = false;
    }
  }

  close(): void {
    this.closed = true;
    this.pending.clear();
  }
}
