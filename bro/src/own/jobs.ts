import { randomBytes } from 'crypto';
import { errorMessage, OwnError } from './errors';

export type JobKind = 'backup' | 'restore';
export type JobState = 'queued' | 'running' | 'done' | 'failed';

export type OwnJob = {
  jobId: string;
  kind: JobKind;
  state: JobState;
  folderId: string | null;
  versionId: string | null;
  phase: string;
  bytesDone: number;
  bytesTotal: number;
  error: string | null;
  code: string | null;
  /** Non-fatal notes for the job log: skipped files, cleanup that failed. Capped. */
  warnings: string[];
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type JobContext = {
  job: Readonly<OwnJob>;
  progress(update: { phase?: string; bytesDone?: number; bytesTotal?: number }): void;
  setVersion(versionId: string): void;
  warn(message: string): void;
};

export type JobRun = (ctx: JobContext) => Promise<void>;

const MAX_WARNINGS = 50;

/**
 * One job at a time, in arrival order, across backups and restores. A single
 * worker keeps two transfers from fighting over the same host quota and disk.
 * Finished jobs stay visible for a while so the UI can show what happened.
 */
export class JobQueue {
  private readonly jobs = new Map<string, OwnJob>();
  private readonly runs = new Map<string, JobRun>();
  private readonly pending: string[] = [];
  private worker: Promise<void> | null = null;

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly keepFinished = 20
  ) {}

  enqueue(input: { kind: JobKind; folderId: string | null; versionId?: string | null; run: JobRun }): OwnJob {
    const job: OwnJob = {
      jobId: randomBytes(12).toString('base64url'),
      kind: input.kind,
      state: 'queued',
      folderId: input.folderId,
      versionId: input.versionId ?? null,
      phase: 'Queued',
      bytesDone: 0,
      bytesTotal: 0,
      error: null,
      code: null,
      warnings: [],
      queuedAt: this.now().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(job.jobId, job);
    this.runs.set(job.jobId, input.run);
    this.pending.push(job.jobId);
    this.kick();
    return { ...job, warnings: [...job.warnings] };
  }

  get(jobId: string): OwnJob | null {
    const job = this.jobs.get(jobId);
    return job ? { ...job, warnings: [...job.warnings] } : null;
  }

  /** Newest first. */
  list(): OwnJob[] {
    return [...this.jobs.values()]
      .reverse()
      .map((job) => ({ ...job, warnings: [...job.warnings] }));
  }

  running(): OwnJob | null {
    const job = [...this.jobs.values()].find((row) => row.state === 'running');
    return job ? { ...job, warnings: [...job.warnings] } : null;
  }

  /** A queued or running job of this kind for the folder, if any. */
  active(kind: JobKind, folderId: string): OwnJob | null {
    const job = [...this.jobs.values()].find(
      (row) => row.kind === kind && row.folderId === folderId && (row.state === 'queued' || row.state === 'running')
    );
    return job ? { ...job, warnings: [...job.warnings] } : null;
  }

  /** Any queued or running job that touches this folder or version. */
  busyWith(folderId: string | null, versionId: string | null): boolean {
    return [...this.jobs.values()].some(
      (row) =>
        (row.state === 'queued' || row.state === 'running') &&
        ((folderId !== null && row.folderId === folderId) || (versionId !== null && row.versionId === versionId))
    );
  }

  /** Resolves once the queue is empty. Used by tests and shutdown. */
  async drain(): Promise<void> {
    while (this.worker) await this.worker;
  }

  private kick(): void {
    if (this.worker) return;
    this.worker = this.work().finally(() => {
      this.worker = null;
    });
  }

  private async work(): Promise<void> {
    while (this.pending.length > 0) {
      const jobId = this.pending.shift()!;
      const job = this.jobs.get(jobId);
      const run = this.runs.get(jobId);
      if (!job || !run) continue;
      this.runs.delete(jobId);
      job.state = 'running';
      job.phase = 'Starting';
      job.startedAt = this.now().toISOString();
      const ctx: JobContext = {
        get job() {
          return job as Readonly<OwnJob>;
        },
        progress: (update) => {
          if (update.phase !== undefined) job.phase = update.phase;
          if (update.bytesDone !== undefined) job.bytesDone = update.bytesDone;
          if (update.bytesTotal !== undefined) job.bytesTotal = update.bytesTotal;
        },
        setVersion: (versionId) => {
          job.versionId = versionId;
        },
        warn: (message) => {
          if (job.warnings.length < MAX_WARNINGS) job.warnings.push(message.slice(0, 300));
        },
      };
      try {
        await run(ctx);
        job.state = 'done';
        job.phase = 'Done';
        job.error = null;
        job.code = null;
      } catch (error) {
        job.state = 'failed';
        job.phase = 'Failed';
        job.error = errorMessage(error, 'The job failed');
        job.code = error instanceof OwnError ? error.code : 'failed';
      } finally {
        job.finishedAt = this.now().toISOString();
        this.trim();
      }
    }
  }

  private trim(): void {
    const finished = [...this.jobs.values()].filter((row) => row.state === 'done' || row.state === 'failed');
    const excess = finished.length - this.keepFinished;
    for (let i = 0; i < excess; i += 1) this.jobs.delete(finished[i]!.jobId);
  }
}
