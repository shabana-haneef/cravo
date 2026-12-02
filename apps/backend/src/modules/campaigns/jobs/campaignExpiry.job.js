import { logger } from '../../../shared/services/logger.js';
import prisma from '../../../lib/prisma.js';
import { acquirePgAdvisoryLock } from '../../../shared/utils/pgAdvisoryLock.js';
import { registerJobHandler } from '../../../shared/jobs/jobRegistry.js';
import { backgroundJobService } from '../../../shared/jobs/backgroundJob.service.js';

export const CAMPAIGN_EXPIRY_JOB_TYPE = 'check-expired-campaigns';
const CAMPAIGN_EXPIRY_INTERVAL_MS = 60 * 60 * 1000; // 1 hour (0 * * * *)

let scheduleTimer = null;

async function ensureScheduledCampaignExpiryJob({ delayMs = 0 } = {}) {
  let releaseScheduleLock = null;
  try {
    releaseScheduleLock = await acquirePgAdvisoryLock('schedule:check-expired-campaigns', {
      conflictMessage: 'Campaign expiry scheduling already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') return;
    logger.warn({ err: err?.message }, '[CampaignExpiryWorker] Could not acquire schedule lock');
    return;
  }

  try {
    const existing = await prisma.backgroundJob.findFirst({
      where: {
        type: CAMPAIGN_EXPIRY_JOB_TYPE,
        status: { in: ['PENDING', 'PROCESSING'] },
      },
      select: { id: true },
    });

    if (!existing) {
      await backgroundJobService.enqueue(
        CAMPAIGN_EXPIRY_JOB_TYPE,
        {},
        { delayMs, maxAttempts: 3 }
      );
    }
  } finally {
    await releaseScheduleLock();
  }
}

export async function runCampaignExpiryJob() {
  let releaseRunLock = null;
  try {
    releaseRunLock = await acquirePgAdvisoryLock('job:check-expired-campaigns', {
      conflictMessage: 'Campaign expiry run already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') {
      logger.info('[CampaignExpiryWorker] Overlapping campaign expiry run skipped (lock held)');
      return { skipped: true };
    }
    throw err;
  }

  try {
    logger.info('[CampaignExpiryWorker] Checking for expired campaigns...');

    const now = new Date();

    // Find active campaigns that have passed their end date
    const expiredCampaigns = await prisma.campaign.findMany({
      where: {
        status: 'ACTIVE',
        endDate: { lt: now }
      },
      select: { id: true, sellerId: true }
    });

    if (expiredCampaigns.length === 0) {
      logger.info('[CampaignExpiryWorker] No campaigns to expire.');
      return { expired: 0 };
    }

    logger.info(`[CampaignExpiryWorker] Found ${expiredCampaigns.length} campaigns to expire. Processing...`);

    const campaignIds = expiredCampaigns.map(c => c.id);

    await prisma.$transaction(async (tx) => {
      // 1. Bulk update status
      await tx.campaign.updateMany({
        where: { id: { in: campaignIds } },
        data: { status: 'EXPIRED' }
      });

      // 2. Bulk insert status history
      const historyRecords = campaignIds.map(id => ({
        campaignId: id,
        status: 'EXPIRED',
        reason: 'Campaign automatically expired (endDate reached)',
        changedBy: 'SYSTEM'
      }));
      await tx.campaignStatusHistory.createMany({ data: historyRecords });
    });

    logger.info(`[CampaignExpiryWorker] Successfully expired ${campaignIds.length} campaigns.`);

    return { expired: campaignIds.length };
  } finally {
    await releaseRunLock();
  }
}

registerJobHandler(CAMPAIGN_EXPIRY_JOB_TYPE, async () => {
  const result = await runCampaignExpiryJob();
  await ensureScheduledCampaignExpiryJob({ delayMs: CAMPAIGN_EXPIRY_INTERVAL_MS }).catch((err) => {
    logger.warn({ err: err?.message }, '[CampaignExpiryWorker] Failed to schedule next run');
  });
  return result;
});

export const initCampaignExpiryWorker = () => {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  ensureScheduledCampaignExpiryJob({ delayMs: 0 }).catch((err) => {
    logger.error({ err: err?.message }, 'Failed to schedule initial campaign expiry job');
  });

  if (!scheduleTimer) {
    scheduleTimer = setInterval(() => {
      ensureScheduledCampaignExpiryJob({ delayMs: 0 }).catch((err) => {
        logger.error({ err: err?.message }, 'Failed to verify scheduled campaign expiry job');
      });
    }, CAMPAIGN_EXPIRY_INTERVAL_MS);
    if (typeof scheduleTimer.unref === 'function') {
      scheduleTimer.unref();
    }
  }

  logger.info('[CampaignExpiryWorker] Hourly schedule active.');
};

export const stopCampaignExpiryScheduler = () => {
  if (scheduleTimer) {
    clearInterval(scheduleTimer);
    scheduleTimer = null;
  }
};
