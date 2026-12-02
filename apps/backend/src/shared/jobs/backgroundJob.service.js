import prisma from '../../lib/prisma.js';
import { AppError } from '../errors/AppError.js';
import { logger } from '../services/logger.js';
import { hasJobHandler } from './jobRegistry.js';

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_BASE_BACKOFF_MS = 5000; // 5 seconds
const DEFAULT_MAX_BACKOFF_MS = 30 * 60 * 1000; // 30 minutes
const MAX_ERROR_LENGTH = 2000;

function sanitizeError(error) {
  const raw = error?.stack || error?.message || String(error || 'Unknown error');
  return raw.slice(0, MAX_ERROR_LENGTH);
}

export const backgroundJobService = {
  /**
   * Enqueues a durable background job in PostgreSQL.
   * Rejects unregistered job types and non-object payloads.
   *
   * @param {string} type - Registered job type
   * @param {object} [payload={}] - JSON-serializable payload
   * @param {object} [options={}]
   * @param {Date} [options.runAt] - Earliest execution time
   * @param {number} [options.delayMs] - Delay in ms from now (ignored if runAt is provided)
   * @param {number} [options.maxAttempts=3] - Maximum total attempts
   */
  async enqueue(type, payload = {}, options = {}) {
    if (typeof type !== 'string' || !hasJobHandler(type)) {
      throw new AppError(`Unregistered background job type: ${String(type)}`, 400, 'UNREGISTERED_JOB_TYPE');
    }

    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new AppError('Background job payload must be a plain object.', 400, 'INVALID_JOB_PAYLOAD');
    }

    const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0
      ? options.maxAttempts
      : DEFAULT_MAX_ATTEMPTS;

    let runAt = new Date();
    if (options.runAt !== undefined) {
      if (!(options.runAt instanceof Date) || Number.isNaN(options.runAt.getTime())) {
        throw new AppError('Invalid runAt date for background job.', 400, 'INVALID_JOB_RUN_AT');
      }
      runAt = options.runAt;
    } else if (options.delayMs !== undefined) {
      if (typeof options.delayMs !== 'number' || !Number.isFinite(options.delayMs) || options.delayMs < 0) {
        throw new AppError('Invalid delayMs for background job; must be a finite non-negative number.', 400, 'INVALID_JOB_DELAY');
      }
      runAt = new Date(Date.now() + options.delayMs);
    }

    return prisma.backgroundJob.create({
      data: {
        type,
        payload,
        status: 'PENDING',
        attempts: 0,
        maxAttempts,
        runAt,
      },
    });
  },

  /**
   * Recovers expired processing locks and atomically claims the next due PENDING job
   * using PostgreSQL `SELECT ... FOR UPDATE SKIP LOCKED` inside a short transaction.
   *
   * @param {string} workerId - Unique worker instance identifier
   * @param {object} [options={}]
   * @param {number} [options.lockTimeoutMs=300000] - Lock expiry threshold in ms
   * @returns {Promise<object|null>} Claimed job record or null if none due
   */
  async claimNextJob(workerId, { lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
    const staleBefore = new Date(Date.now() - lockTimeoutMs);

    return prisma.$transaction(async (tx) => {
      // 1. Recover jobs whose worker crashed / lock expired
      const staleJobs = await tx.backgroundJob.findMany({
        where: {
          status: 'PROCESSING',
          lockedAt: { lt: staleBefore },
        },
        select: { id: true, attempts: true, maxAttempts: true },
        take: 25,
      });

      for (const stale of staleJobs) {
        if (stale.attempts >= stale.maxAttempts) {
          await tx.backgroundJob.updateMany({
            where: { id: stale.id, status: 'PROCESSING', lockedAt: { lt: staleBefore } },
            data: {
              status: 'FAILED',
              lockedAt: null,
              lockedBy: null,
              lastError: 'Processing lock expired after reaching max attempts',
            },
          });
        } else {
          await tx.backgroundJob.updateMany({
            where: { id: stale.id, status: 'PROCESSING', lockedAt: { lt: staleBefore } },
            data: {
              status: 'PENDING',
              lockedAt: null,
              lockedBy: null,
              lastError: 'Processing lock expired; requeued for retry',
            },
          });
        }
      }

      // 2. Claim next due PENDING job without blocking concurrent workers
      const rows = await tx.$queryRaw`
        SELECT "id"
        FROM "BackgroundJob"
        WHERE "status" = 'PENDING'::"BackgroundJobStatus"
          AND "runAt" <= NOW()
        ORDER BY "runAt" ASC, "createdAt" ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;

      if (!rows || rows.length === 0) {
        return null;
      }

      return tx.backgroundJob.update({
        where: { id: rows[0].id },
        data: {
          status: 'PROCESSING',
          attempts: { increment: 1 },
          lockedAt: new Date(),
          lockedBy: workerId,
        },
      });
    });
  },

  /**
   * Releases a claimed job back to PENDING without consuming an attempt (e.g., on worker shutdown).
   */
  async releaseClaimedJob(jobId, workerId) {
    await prisma.backgroundJob.updateMany({
      where: {
        id: jobId,
        status: 'PROCESSING',
        lockedBy: workerId,
      },
      data: {
        status: 'PENDING',
        attempts: { decrement: 1 },
        lockedAt: null,
        lockedBy: null,
      },
    });
  },

  /**
   * Marks a claimed job as COMPLETED.
   */
  async completeJob(jobId, workerId) {
    const result = await prisma.backgroundJob.updateMany({
      where: {
        id: jobId,
        status: 'PROCESSING',
        lockedBy: workerId,
      },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
      },
    });

    if (result.count === 0) {
      logger.warn({ jobId, workerId }, '[BackgroundJob] Could not mark job COMPLETED (lock lost or status changed)');
    }
  },

  /**
   * Handles a failed job execution: schedules exponential backoff retry if attempts remain,
   * otherwise marks the job permanently FAILED.
   */
  async failJob(
    job,
    workerId,
    error,
    { baseBackoffMs = DEFAULT_BASE_BACKOFF_MS, maxBackoffMs = DEFAULT_MAX_BACKOFF_MS } = {}
  ) {
    const lastError = sanitizeError(error);
    const hasRetriesLeft = job.attempts < job.maxAttempts;

    if (hasRetriesLeft) {
      const delayMs = Math.min(
        maxBackoffMs,
        baseBackoffMs * Math.pow(2, Math.max(0, job.attempts - 1))
      );
      const nextRunAt = new Date(Date.now() + delayMs);

      await prisma.backgroundJob.updateMany({
        where: {
          id: job.id,
          status: 'PROCESSING',
          lockedBy: workerId,
        },
        data: {
          status: 'PENDING',
          runAt: nextRunAt,
          lockedAt: null,
          lockedBy: null,
          lastError,
        },
      });

      logger.warn(
        { jobId: job.id, type: job.type, attempt: job.attempts, maxAttempts: job.maxAttempts, nextRunAt },
        '[BackgroundJob] Job failed; scheduled retry with backoff'
      );
    } else {
      await prisma.backgroundJob.updateMany({
        where: {
          id: job.id,
          status: 'PROCESSING',
          lockedBy: workerId,
        },
        data: {
          status: 'FAILED',
          lockedAt: null,
          lockedBy: null,
          lastError,
        },
      });

      logger.error(
        { jobId: job.id, type: job.type, attempt: job.attempts, err: error?.message },
        '[BackgroundJob] Job permanently FAILED after exhausting retries'
      );
    }
  },
};
