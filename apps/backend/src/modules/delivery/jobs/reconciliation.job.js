import prisma from '../../../lib/prisma.js';
import { logger } from '../../../shared/services/logger.js';
import { delhiveryShipmentService } from '../services/delhiveryShipmentService.js';
import { deliveryService } from '../services/delivery.service.js';
import { acquirePgAdvisoryLock } from '../../../shared/utils/pgAdvisoryLock.js';
import { registerJobHandler } from '../../../shared/jobs/jobRegistry.js';
import { backgroundJobService } from '../../../shared/jobs/backgroundJob.service.js';

export const RECONCILE_DELIVERIES_JOB_TYPE = 'reconcile-deliveries';
export const RECONCILE_EWAYBILL_JOB_TYPE = 'reconcile-ewaybill';
export const RECONCILE_CANCELLED_SHIPMENT_JOB_TYPE = 'reconcile-cancelled-shipment';
export const RECONCILE_EDITED_SHIPMENT_JOB_TYPE = 'reconcile-edited-shipment';
export const RECONCILE_PICKUP_JOB_TYPE = 'reconcile-pickup';

const RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000; // 1 hour (0 * * * *)

let scheduleTimer = null;

async function handleReconcileEwaybill(jobData = {}) {
  const { deliveryId, waybill, dcn, ewbn, flow, reason } = jobData;
  logger.info({ deliveryId, waybill, dcn, ewbn, flow, reason }, '[ReconciliationWorker] Processing reconcile-ewaybill');

  try {
    if (reason === 'POST_DELHIVERY_DB_SYNC_FAILED' && deliveryId && ewbn) {
      const updateData = (flow === 'RETURN')
        ? { returnEwaybillNumber: ewbn, updatedAt: new Date() }
        : { ewaybillNumber: ewbn, updatedAt: new Date() };

      await prisma.delivery.update({
        where: { id: deliveryId },
        data: updateData
      });

      await prisma.integrationLog.create({
        data: {
          id: `reconcile-ewb-resolved-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          service: 'Delhivery',
          event: 'RECONCILIATION_EWAYBILL_SYNCED',
          status: 'RESOLVED',
          timestamp: new Date()
        }
      }).catch(() => {});
      logger.info({ deliveryId, ewbn }, '[ReconciliationWorker] Successfully reconciled e-waybill local state');
    }
  } catch (ewbErr) {
    logger.error({ err: ewbErr.message, deliveryId }, '[ReconciliationWorker] Failed to reconcile e-waybill');
    throw ewbErr;
  }
}

async function handleReconcileCancelledShipment(jobData = {}) {
  logger.info({ data: jobData }, '[ReconciliationWorker] Processing reconcile-cancelled-shipment');
}

async function handleReconcileEditedShipment(jobData = {}) {
  logger.info({ data: jobData }, '[ReconciliationWorker] Processing reconcile-edited-shipment');
}

async function handleReconcilePickup(jobData = {}) {
  logger.info({ data: jobData }, '[ReconciliationWorker] Processing reconcile-pickup');
}

export async function runPeriodicReconciliationJob() {
  let releaseRunLock = null;
  try {
    releaseRunLock = await acquirePgAdvisoryLock('job:reconcile-deliveries', {
      conflictMessage: 'Delivery reconciliation run already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') {
      logger.info('[ReconciliationWorker] Overlapping reconciliation run skipped (lock held)');
      return { skipped: true };
    }
    throw err;
  }

  try {
    // Fetch active deliveries that might have missed webhooks
    const activeDeliveries = await prisma.delivery.findMany({
      where: {
        status: {
          in: ['CREATED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'NDR']
        },
        trackingNumber: { not: null },
        updatedAt: {
          // Only reconcile shipments that haven't been updated in the last 4 hours
          lt: new Date(Date.now() - 4 * 60 * 60 * 1000)
        }
      },
      take: 50 // Batch limit to prevent rate limits
    });

    if (activeDeliveries.length === 0) {
      return { reconciled: 0 };
    }

    logger.info(`Reconciling ${activeDeliveries.length} active shipments`);

    const waybills = activeDeliveries.map(d => d.trackingNumber);

    try {
      const results = await delhiveryShipmentService.trackShipment(waybills);
      if (!results) return { reconciled: 0 };

      const resultsArray = Array.isArray(results) ? results : [results];

      for (const delivery of activeDeliveries) {
        const trackingData = resultsArray.find(r => String(r.awb) === String(delivery.trackingNumber));
        if (!trackingData) continue;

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
      }
      return { reconciled: activeDeliveries.length };
    } catch (err) {
      logger.warn({ err: err.message }, 'Failed to batch reconcile shipments');
      throw err;
    }
  } catch (error) {
    logger.error({ err: error.message }, '[ReconciliationWorker] Delivery Reconciliation Job failed');
    throw error;
  } finally {
    await releaseRunLock();
  }
}

async function ensureScheduledReconciliationJob({ delayMs = 0 } = {}) {
  let releaseScheduleLock = null;
  try {
    releaseScheduleLock = await acquirePgAdvisoryLock('schedule:reconcile-deliveries', {
      conflictMessage: 'Delivery reconciliation scheduling already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') return;
    logger.warn({ err: err?.message }, '[ReconciliationWorker] Could not acquire schedule lock');
    return;
  }

  try {
    const existing = await prisma.backgroundJob.findFirst({
      where: {
        type: RECONCILE_DELIVERIES_JOB_TYPE,
        status: { in: ['PENDING', 'PROCESSING'] },
      },
      select: { id: true },
    });

    if (!existing) {
      await backgroundJobService.enqueue(
        RECONCILE_DELIVERIES_JOB_TYPE,
        {},
        { delayMs, maxAttempts: 3 }
      );
    }
  } finally {
    await releaseScheduleLock();
  }
}

registerJobHandler(RECONCILE_EWAYBILL_JOB_TYPE, (payload) => handleReconcileEwaybill(payload));
registerJobHandler(RECONCILE_CANCELLED_SHIPMENT_JOB_TYPE, (payload) => handleReconcileCancelledShipment(payload));
registerJobHandler(RECONCILE_EDITED_SHIPMENT_JOB_TYPE, (payload) => handleReconcileEditedShipment(payload));
registerJobHandler(RECONCILE_PICKUP_JOB_TYPE, (payload) => handleReconcilePickup(payload));
registerJobHandler(RECONCILE_DELIVERIES_JOB_TYPE, async () => {
  const result = await runPeriodicReconciliationJob();
  await ensureScheduledReconciliationJob({ delayMs: RECONCILIATION_INTERVAL_MS }).catch((err) => {
    logger.warn({ err: err?.message }, '[ReconciliationWorker] Failed to schedule next run');
  });
  return result;
});

/**
 * Durably enqueues an event-triggered reconciliation job in PostgreSQL BackgroundJob.
 */
export async function enqueueReconciliationJob(jobType, payload = {}, options = {}) {
  return backgroundJobService.enqueue(jobType, payload, {
    maxAttempts: 3,
    ...options,
  });
}

/**
 * Reconciliation Job
 * Runs every hour to sync pending/active shipments with Delhivery
 * and processes durable event-triggered reconciliation jobs.
 */
export const startReconciliationJob = () => {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  ensureScheduledReconciliationJob({ delayMs: 0 }).catch((err) => {
    logger.error({ err: err?.message }, 'Failed to schedule initial reconciliation job');
  });

  if (!scheduleTimer) {
    scheduleTimer = setInterval(() => {
      ensureScheduledReconciliationJob({ delayMs: 0 }).catch((err) => {
        logger.error({ err: err?.message }, 'Failed to verify scheduled reconciliation job');
      });
    }, RECONCILIATION_INTERVAL_MS);
    if (typeof scheduleTimer.unref === 'function') {
      scheduleTimer.unref();
    }
  }

  logger.info('[ReconciliationWorker] Hourly schedule active.');
};

export const stopReconciliationScheduler = () => {
  if (scheduleTimer) {
    clearInterval(scheduleTimer);
    scheduleTimer = null;
  }
};
