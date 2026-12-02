import prisma from '../../../lib/prisma.js';
import { orderSettingsService } from '../../admin/services/orderSettings.service.js';
import { deliverySettingsService } from '../../admin/services/deliverySettings.service.js';
import { logger } from '../../../shared/services/logger.js';
import { acquirePgAdvisoryLock } from '../../../shared/utils/pgAdvisoryLock.js';
import { registerJobHandler } from '../../../shared/jobs/jobRegistry.js';
import { backgroundJobService } from '../../../shared/jobs/backgroundJob.service.js';

export const ORDER_MAINTENANCE_JOB_TYPE = 'order-maintenance';
const ORDER_MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes (*/5 * * * *)

let scheduleTimer = null;

async function ensureScheduledOrderMaintenanceJob({ delayMs = 0 } = {}) {
  let releaseScheduleLock = null;
  try {
    releaseScheduleLock = await acquirePgAdvisoryLock('schedule:order-maintenance', {
      conflictMessage: 'Order maintenance scheduling already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') return;
    logger.warn({ err: err?.message }, '[OrderMaintenanceWorker] Could not acquire schedule lock');
    return;
  }

  try {
    const existing = await prisma.backgroundJob.findFirst({
      where: {
        type: ORDER_MAINTENANCE_JOB_TYPE,
        status: { in: ['PENDING', 'PROCESSING'] },
      },
      select: { id: true },
    });

    if (!existing) {
      await backgroundJobService.enqueue(
        ORDER_MAINTENANCE_JOB_TYPE,
        {},
        { delayMs, maxAttempts: 3 }
      );
    }
  } finally {
    await releaseScheduleLock();
  }
}

export async function runOrderMaintenanceJob() {
  let releaseRunLock = null;
  try {
    releaseRunLock = await acquirePgAdvisoryLock('job:order-maintenance', {
      conflictMessage: 'Order maintenance run already in progress.',
      conflictStatus: 409,
      conflictCode: 'CONCURRENT_OPERATION',
    });
  } catch (err) {
    if (err?.errorCode === 'CONCURRENT_OPERATION') {
      logger.info('[OrderMaintenanceWorker] Overlapping order maintenance run skipped (lock held)');
      return { skipped: true };
    }
    throw err;
  }

  try {
    logger.info('[OrderMaintenanceWorker] Starting scheduled order maintenance job');

    try {
      const settings = await orderSettingsService.get();

      // 0. Auto Expire Abandoned Checkout Sessions ( PENDING_PAYMENT older than 15 minutes )
      const checkoutExpiryCutoff = new Date(Date.now() - 15 * 60 * 1000);
      const abandonedCheckouts = await prisma.order.findMany({
        where: {
          status: 'PENDING_PAYMENT',
          createdAt: { lt: checkoutExpiryCutoff }
        },
        include: { items: true }
      });

      for (const order of abandonedCheckouts) {
        try {
          await prisma.$transaction(async (tx) => {
            await tx.order.update({
              where: { id: order.id },
              data: { status: 'CANCELLED' }
            });

            // Release reserved stock back to availableStock
            for (const item of order.items) {
              const inventory = await tx.inventory.findUnique({
                where: { productVariantId: item.productVariantId }
              });
              if (inventory) {
                await tx.inventory.update({
                  where: { id: inventory.id },
                  data: {
                    availableStock: inventory.availableStock + item.quantity,
                    reservedStock: Math.max(0, inventory.reservedStock - item.quantity)
                  }
                });

                await tx.inventoryTransaction.create({
                  data: {
                    inventoryId: inventory.id,
                    type: 'ORDER_RELEASED',
                    quantity: item.quantity,
                    previousStock: inventory.availableStock,
                    newStock: inventory.availableStock + item.quantity,
                    reason: 'Abandoned checkout session auto-expired',
                    createdBy: 'SYSTEM'
                  }
                });
              }
            }
          });
          logger.info({ orderId: order.id }, '[OrderMaintenanceWorker] Abandoned checkout session expired and stock released');
        } catch (err) {
          logger.error({ err: err.message, orderId: order.id }, '[OrderMaintenanceWorker] Failed to expire abandoned checkout');
        }
      }

      // 1. Auto Cancel Unconfirmed Orders ( remain PLACED after X minutes )
      const cancelCutoff = new Date(Date.now() - settings.autoCancelUnconfirmedMins * 60 * 1000);
      const unconfirmedOrders = await prisma.order.findMany({
        where: {
          status: 'PLACED',
          createdAt: { lt: cancelCutoff }
        },
        include: { items: true }
      });

      for (const order of unconfirmedOrders) {
        try {
          await prisma.$transaction(async (tx) => {
            await tx.order.update({
              where: { id: order.id },
              data: { status: 'CANCELLED' }
            });

            // Release stock
            for (const item of order.items) {
              const inventory = await tx.inventory.findUnique({
                where: { productVariantId: item.productVariantId }
              });
              if (inventory) {
                await tx.inventory.update({
                  where: { id: inventory.id },
                  data: {
                    availableStock: inventory.availableStock + item.quantity,
                    reservedStock: inventory.reservedStock - item.quantity
                  }
                });

                await tx.inventoryTransaction.create({
                  data: {
                    inventoryId: inventory.id,
                    type: 'ORDER_RELEASED',
                    quantity: item.quantity,
                    previousStock: inventory.availableStock,
                    newStock: inventory.availableStock + item.quantity,
                    reason: 'Auto cancelled unconfirmed order timeout',
                    createdBy: 'SYSTEM'
                  }
                });
              }
            }
          });
          logger.info({ orderId: order.id }, '[OrderMaintenanceWorker] Order auto-cancelled due to confirmation timeout');
        } catch (err) {
          logger.error({ err: err.message, orderId: order.id }, '[OrderMaintenanceWorker] Failed to auto-cancel order');
        }
      }

      // 1.5. Auto Cancel Unfulfilled Orders (remain unfulfilled after X days)
      const deliverySettings = await deliverySettingsService.get();
      if (deliverySettings.autoCancelUnfulfilledOrders) {
        const unfulfilledCutoff = new Date(Date.now() - deliverySettings.autoCancelWindowDays * 24 * 60 * 60 * 1000);
        const unfulfilledOrders = await prisma.order.findMany({
          where: {
            status: { in: ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP'] },
            updatedAt: { lt: unfulfilledCutoff }
          },
          include: { items: true }
        });

        for (const order of unfulfilledOrders) {
          try {
            await prisma.$transaction(async (tx) => {
              await tx.order.update({
                where: { id: order.id },
                data: { status: 'CANCELLED' }
              });

              // Release stock
              for (const item of order.items) {
                const inventory = await tx.inventory.findUnique({
                  where: { productVariantId: item.productVariantId }
                });
                if (inventory) {
                  await tx.inventory.update({
                    where: { id: inventory.id },
                    data: {
                      availableStock: inventory.availableStock + item.quantity,
                      reservedStock: inventory.reservedStock - item.quantity
                    }
                  });

                  await tx.inventoryTransaction.create({
                    data: {
                      inventoryId: inventory.id,
                      type: 'ORDER_RELEASED',
                      quantity: item.quantity,
                      previousStock: inventory.availableStock,
                      newStock: inventory.availableStock + item.quantity,
                      reason: 'Auto cancelled: Fulfillment timeout',
                      createdBy: 'SYSTEM'
                    }
                  });
                }
              }
            });
            logger.info({ orderId: order.id }, '[OrderMaintenanceWorker] Order auto-cancelled due to fulfillment timeout');
          } catch (err) {
            logger.error({ err: err.message, orderId: order.id }, '[OrderMaintenanceWorker] Failed to auto-cancel unfulfilled order');
          }
        }
      }

      // 2. Auto Complete Delivered Orders ( mark DELIVERED orders as completed after X days )
      // (Since there is no COMPLETED state in OrderStatus enum, we log completion tracking)
      const completeCutoff = new Date(Date.now() - settings.autoCompleteDeliveredDays * 24 * 60 * 60 * 1000);
      const completedOrdersCount = await prisma.order.count({
        where: {
          status: 'DELIVERED',
          updatedAt: { lt: completeCutoff }
        }
      });
      if (completedOrdersCount > 0) {
        logger.info(`[OrderMaintenanceWorker] Auto-completed delivered order checks. Found ${completedOrdersCount} orders matching completion age.`);
      }

      // 3. Auto Expire Seller Acceptance
      const sellerCutoff = new Date(Date.now() - settings.autoExpireSellerAcceptanceMins * 60 * 1000);
      const unacceptedOrders = await prisma.order.findMany({
        where: {
          status: 'PLACED',
          createdAt: { lt: sellerCutoff }
        },
        include: { items: true }
      });

      for (const order of unacceptedOrders) {
        try {
          if (settings.sellerAcceptanceAction === 'CANCEL') {
            await prisma.$transaction(async (tx) => {
              await tx.order.update({
                where: { id: order.id },
                data: { status: 'CANCELLED' }
              });

              // Release stock
              for (const item of order.items) {
                const inventory = await tx.inventory.findUnique({
                  where: { productVariantId: item.productVariantId }
                });
                if (inventory) {
                  await tx.inventory.update({
                    where: { id: inventory.id },
                    data: {
                      availableStock: inventory.availableStock + item.quantity,
                      reservedStock: inventory.reservedStock - item.quantity
                    }
                  });

                  await tx.inventoryTransaction.create({
                    data: {
                      inventoryId: inventory.id,
                      type: 'ORDER_RELEASED',
                      quantity: item.quantity,
                      previousStock: inventory.availableStock,
                      newStock: inventory.availableStock + item.quantity,
                      reason: 'Auto cancelled: Seller acceptance timeout',
                      createdBy: 'SYSTEM'
                    }
                  });
                }
              }
            });
            logger.info({ orderId: order.id }, '[OrderMaintenanceWorker] Order auto-cancelled due to seller acceptance timeout');
          } else {
            // ESCALATE
            logger.warn({ orderId: order.id }, '[OrderMaintenanceWorker] Order escalated due to seller acceptance timeout');
          }
        } catch (err) {
          logger.error({ err: err.message, orderId: order.id }, '[OrderMaintenanceWorker] Failed to expire seller acceptance for order');
        }
      }

      return { processed: true };
    } catch (error) {
      logger.error({ err: error.message }, '[OrderMaintenanceWorker] Order maintenance job failed');
      throw error;
    }
  } finally {
    await releaseRunLock();
  }
}

registerJobHandler(ORDER_MAINTENANCE_JOB_TYPE, async () => {
  const result = await runOrderMaintenanceJob();
  // Schedule next 5-minute run after completion (deduplicated via schedule advisory lock)
  await ensureScheduledOrderMaintenanceJob({ delayMs: ORDER_MAINTENANCE_INTERVAL_MS }).catch((err) => {
    logger.warn({ err: err?.message }, '[OrderMaintenanceWorker] Failed to schedule next run');
  });
  return result;
});

export const initOrderMaintenanceWorker = () => {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  // Ensure initial job is scheduled and keep a 5-minute safety-net check in case a run permanently fails
  ensureScheduledOrderMaintenanceJob({ delayMs: 0 }).catch((err) => {
    logger.error({ err: err?.message }, 'Failed to schedule initial order maintenance job');
  });

  if (!scheduleTimer) {
    scheduleTimer = setInterval(() => {
      ensureScheduledOrderMaintenanceJob({ delayMs: 0 }).catch((err) => {
        logger.error({ err: err?.message }, 'Failed to verify scheduled order maintenance job');
      });
    }, ORDER_MAINTENANCE_INTERVAL_MS);
    if (typeof scheduleTimer.unref === 'function') {
      scheduleTimer.unref();
    }
  }

  logger.info('[OrderMaintenanceWorker] 5-minute schedule active.');
};

export const stopOrderMaintenanceScheduler = () => {
  if (scheduleTimer) {
    clearInterval(scheduleTimer);
    scheduleTimer = null;
  }
};
