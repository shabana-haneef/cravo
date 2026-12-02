import { logger } from '../../../shared/services/logger.js';
import { SitemapService } from '../services/sitemap.service.js';

let sitemapTimer = null;
let stopped = false;
let inFlightRun = null;

/**
 * Computes milliseconds until the next 02:00:00.000 local time.
 */
export function getMsUntilNext2Am(now = new Date()) {
  const next = new Date(now);
  next.setHours(2, 0, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime() - now.getTime();
}

export async function runSitemapJob() {
  if (inFlightRun) return inFlightRun;

  inFlightRun = (async () => {
    try {
      logger.info('[SitemapWorker] Starting daily sitemap generation...');
      await SitemapService.buildAllAndCache();
      logger.info('[SitemapWorker] Sitemap generation completed successfully.');
      return { success: true };
    } catch (error) {
      logger.error({ err: error?.message || error }, '[SitemapWorker] Sitemap generation failed.');
      return { success: false };
    } finally {
      inFlightRun = null;
    }
  })();

  return inFlightRun;
}

function scheduleNextSitemapRun() {
  if (stopped || process.env.NODE_ENV === 'test') return;

  const delayMs = getMsUntilNext2Am();
  sitemapTimer = setTimeout(async () => {
    sitemapTimer = null;
    if (stopped) return;
    await runSitemapJob();
    scheduleNextSitemapRun();
  }, delayMs);

  if (typeof sitemapTimer.unref === 'function') {
    sitemapTimer.unref();
  }
}

export const initSitemapWorker = () => {
  if (process.env.NODE_ENV === 'test') {
    return;
  }

  if (sitemapTimer) return;
  stopped = false;
  scheduleNextSitemapRun();
  logger.info('[SitemapWorker] Per-instance daily 2:00 AM sitemap refresh scheduled.');
};

export const stopSitemapWorker = async () => {
  stopped = true;
  if (sitemapTimer) {
    clearTimeout(sitemapTimer);
    sitemapTimer = null;
  }
  if (inFlightRun) {
    await inFlightRun;
  }
};
