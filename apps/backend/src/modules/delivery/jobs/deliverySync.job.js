import { deliveryRepository } from '../repositories/delivery.repository.js';
import { deliveryService } from '../services/delivery.service.js';
import { delhiveryService } from '../services/delhivery.service.js';
import { deliverySettingsService } from '../../admin/services/deliverySettings.service.js';
import { delhiveryShipmentService } from '../services/delhiveryShipmentService.js';
import prisma from '../../../lib/prisma.js';
import { logger } from '../../../shared/services/logger.js';
import { acquirePgAdvisoryLock } from '../../../shared/utils/pgAdvisoryLock.js';
import { registerJobHandler } from '../../../shared/jobs/jobRegistry.js';
import { backgroundJobService } from '../../../shared/jobs/backgroundJob.service.js';

export const DELIVERY_SYNC_JOB_TYPE = 'sync-deliveries';
const DELIVERY_SYNC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes (*/30 * * * *)

let scheduleTimer = null;

async function ensureScheduledDeliverySyncJob({ delayMs = 0 } = {}) {
  let releaseScheduleLock = null;
  try {
    releaseScheduleLock = await acquirePgAdvisoryLock('schedule:sync-deliveries', {
      conflictMessage: 'Delivery sync scheduling already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') return;
    logger.warn({ err: err?.message }, '[DeliverySyncWorker] Could not acquire schedule lock');
    return;
  }

  try {
    const existing = await prisma.backgroundJob.findFirst({
      where: {
        type: DELIVERY_SYNC_JOB_TYPE,
        status: { in: ['PENDING', 'PROCESSING'] },
      },
      select: { id: true },
    });

    if (!existing) {
      await backgroundJobService.enqueue(
        DELIVERY_SYNC_JOB_TYPE,
        {},
        { delayMs, maxAttempts: 3 }
      );
    }
  } finally {
    await releaseScheduleLock();
  }
}

export async function runDeliverySyncJob() {
  let releaseRunLock = null;
  try {
    releaseRunLock = await acquirePgAdvisoryLock('job:sync-deliveries', {
      conflictMessage: 'Delivery sync run already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') {
      logger.info('[DeliverySyncWorker] Overlapping delivery sync run skipped (lock held)');
      return { skipped: true };
    }
    throw err;
  }

  try {
    try {
      const settings = await deliverySettingsService.get();
      if (!settings.autoSyncTracking) {
        logger.info('[DeliverySyncWorker] Delivery tracking sync is disabled via settings.');
        return { status: 'disabled' };
      }

      logger.info('[DeliverySyncWorker] Starting scheduled delivery sync job');
      
      const activeDeliveries = await prisma.delivery.findMany({
        where: {
          trackingNumber: { not: null },
          status: {
            notIn: ['DELIVERED', 'CANCELLED', 'RETURNED', 'FAILED']
          }
        },
        include: { order: { include: { shop: { include: { seller: true } } } } }
      });

      if (activeDeliveries.length === 0) {
        return { syncedDeliveries: 0 };
      }

      let syncedDeliveries = 0;
      const batchSize = 50;

      for (let i = 0; i < activeDeliveries.length; i += batchSize) {
        const batch = activeDeliveries.slice(i, i + batchSize);
        const waybills = batch.map(d => d.trackingNumber);
        
        try {
          const results = await delhiveryShipmentService.trackShipment(waybills);
          if (!results) continue;
          
          const resultsArray = Array.isArray(results) ? results : [results];
          
          for (const delivery of batch) {
            const trackingData = resultsArray.find(r => String(r.awb) === String(delivery.trackingNumber));
            if (!trackingData) {
              logger.warn({ awb: delivery.trackingNumber }, 'No tracking data returned for AWB in batch');
              continue;
            }

            // Sync Historical Events
            for (const scan of trackingData.events || []) {
              const normalized = deliveryService.normalizeTrackingEvent(delivery.trackingNumber, scan.status, scan.location, scan.date);
              await deliveryService.processTrackingUpdate(delivery, normalized, false);
            }
            
            // Sync Current Status
            if (trackingData.status) {
              const normalizedCurrent = deliveryService.normalizeTrackingEvent(
                delivery.trackingNumber, 
                trackingData.rawStatus || trackingData.status, 
                trackingData.currentLocation, 
                new Date()
              );
              await deliveryService.processTrackingUpdate(delivery, normalizedCurrent, true);
            }
            syncedDeliveries++;
          }
        } catch (err) {
          logger.error({ err: err.message, batchIndex: i }, '[DeliverySyncWorker] Failed to sync delivery batch');
        }
      }
      
      logger.info(`[DeliverySyncWorker] Completed delivery sync job. Synced ${syncedDeliveries} deliveries.`);
      return { syncedDeliveries };
    } catch (error) {
      logger.error({ err: error.message }, '[DeliverySyncWorker] Delivery sync job failed');
      throw error;
    }
  } finally {
    await releaseRunLock();
  }
}

registerJobHandler(DELIVERY_SYNC_JOB_TYPE, async () => {
  const result = await runDeliverySyncJob();
  await ensureScheduledDeliverySyncJob({ delayMs: DELIVERY_SYNC_INTERVAL_MS }).catch((err) => {
    logger.warn({ err: err?.message }, '[DeliverySyncWorker] Failed to schedule next run');
  });
  return result;
});

export const initDeliverySyncWorker = () => {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  ensureScheduledDeliverySyncJob({ delayMs: 0 }).catch((err) => {
    logger.error({ err: err?.message }, 'Failed to schedule initial delivery sync job');
  });

  if (!scheduleTimer) {
    scheduleTimer = setInterval(() => {
      ensureScheduledDeliverySyncJob({ delayMs: 0 }).catch((err) => {
        logger.error({ err: err?.message }, 'Failed to verify scheduled delivery sync job');
      });
    }, DELIVERY_SYNC_INTERVAL_MS);
    if (typeof scheduleTimer.unref === 'function') {
      scheduleTimer.unref();
    }
  }

  logger.info('[DeliverySyncWorker] 30-minute schedule active.');
};

export const stopDeliverySyncScheduler = () => {
  if (scheduleTimer) {
    clearInterval(scheduleTimer);
    scheduleTimer = null;
  }
};
