import crypto from 'crypto';
import os from 'os';
import { logger } from '../services/logger.js';
import { backgroundJobService } from './backgroundJob.service.js';
import { getJobHandler } from './jobRegistry.js';

/**
 * Creates a PostgreSQL-backed durable background job worker.
 * Uses short transactions for claiming/updating and runs handlers outside transactions.
 */
export function createBackgroundWorker({
  workerId = `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
  pollIntervalMs = 2000,
  concurrency = 1,
  lockTimeoutMs = 5 * 60 * 1000,
} = {}) {
  let timer = null;
  let running = false;
  let stopping = false;
  let activePollPromise = null;
  let stopPromise = null;
  const activeTasks = new Set();

  async function runSingleJob(job) {
    const handler = getJobHandler(job.type);
    if (!handler) {
      try {
        await backgroundJobService.failJob(
          job,
          workerId,
          new Error(`No handler registered for job type "${job.type}"`)
        );
      } catch (failErr) {
        logger.error({ jobId: job.id, type: job.type, err: failErr?.message }, '[BackgroundWorker] Failed to persist missing-handler failure');
      }
      return;
    }

    try {
      await handler(job.payload, job);
      await backgroundJobService.completeJob(job.id, workerId);
    } catch (error) {
      try {
        await backgroundJobService.failJob(job, workerId, error);
      } catch (failErr) {
        logger.error({ jobId: job.id, type: job.type, err: failErr?.message }, '[BackgroundWorker] Failed to persist job failure');
      }
    }
  }

  async function executePoll() {
    if (stopping) return;

    try {
      while (!stopping && activeTasks.size < concurrency) {
        const job = await backgroundJobService.claimNextJob(workerId, { lockTimeoutMs });
        if (!job) break;

        if (stopping) {
          // Shutdown began while claimNextJob() was in flight; release ownership or finish safely
          try {
            await backgroundJobService.releaseClaimedJob(job.id, workerId);
            logger.info({ jobId: job.id, type: job.type, workerId }, '[BackgroundWorker] Released claimed job back to PENDING on shutdown');
          } catch (releaseErr) {
            logger.warn({ jobId: job.id, type: job.type, err: releaseErr?.message }, '[BackgroundWorker] Failed to release job on shutdown; running to completion');
            const task = runSingleJob(job).finally(() => {
              activeTasks.delete(task);
            });
            activeTasks.add(task);
          }
          break;
        }

        const task = runSingleJob(job).finally(() => {
          activeTasks.delete(task);
        });
        activeTasks.add(task);
      }
    } catch (error) {
      logger.error({ err: error?.message, workerId }, '[BackgroundWorker] Error during poll cycle');
    }
  }

  function pollOnce() {
    if (activePollPromise) return activePollPromise;
    activePollPromise = executePoll().finally(() => {
      activePollPromise = null;
    });
    return activePollPromise;
  }

  function scheduleNextPoll() {
    if (!running || stopping) return;
    timer = setTimeout(async () => {
      await pollOnce();
      scheduleNextPoll();
    }, pollIntervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  return {
    workerId,
    start() {
      if (running || stopping || process.env.NODE_ENV === 'test') return;
      running = true;
      stopPromise = null;
      logger.info({ workerId, pollIntervalMs, concurrency }, '[BackgroundWorker] Started');
      scheduleNextPoll();
    },
    async stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        if (!running && !activePollPromise && activeTasks.size === 0) return;
        stopping = true;
        running = false;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (activePollPromise) {
          await activePollPromise;
        }
        if (activeTasks.size > 0) {
          logger.info({ workerId, activeCount: activeTasks.size }, '[BackgroundWorker] Waiting for active jobs to finish...');
          await Promise.allSettled(Array.from(activeTasks));
        }
        logger.info({ workerId }, '[BackgroundWorker] Stopped');
      })();
      return stopPromise;
    },
    pollOnce,
  };
}
