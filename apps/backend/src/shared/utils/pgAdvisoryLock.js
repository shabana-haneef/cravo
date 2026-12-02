import crypto from 'crypto';
import pg from 'pg';
import { AppError } from '../errors/AppError.js';
import { logger } from '../services/logger.js';

const { Pool } = pg;

let lockPool = null;

function getLockPool() {
  if (!lockPool) {
    const connectionString = process.env.DIRECT_URL || process.env.DATABASE_URL;
    if (!connectionString) {
      throw new AppError('Database connection string is missing for advisory lock.', 500, 'LOCK_UNAVAILABLE');
    }
    lockPool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    lockPool.on('error', (err) => {
      logger.error({ err: err.message }, 'PostgreSQL advisory lock pool error');
    });
  }
  return lockPool;
}

/**
 * Deterministically maps an arbitrary lock key string to two signed 32-bit integers
 * (64-bit effective keyspace) for PostgreSQL `pg_try_advisory_lock(int4, int4)`.
 * @param {string} lockKey
 * @returns {[number, number]}
 */
export function hashLockKeyToInt32Pair(lockKey) {
  const digest = crypto.createHash('sha256').update(String(lockKey)).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Acquires a non-blocking, session-scoped PostgreSQL advisory lock on a dedicated
 * pooled `pg` client held for the lifetime of the lock. Fails closed if the DB
 * connection or lock query fails.
 *
 * @param {string} lockKey - Logical lock key
 * @param {Object} options
 * @param {string} options.conflictMessage - Error message when lock is already held
 * @param {number} [options.conflictStatus=409] - HTTP status code on conflict
 * @param {string} [options.conflictCode='CONCURRENT_OPERATION'] - Application error code on conflict
 * @returns {Promise<() => Promise<void>>} Idempotent release callback
 */
export async function acquirePgAdvisoryLock(
  lockKey,
  {
    conflictMessage = 'Another operation is currently in progress. Please wait.',
    conflictStatus = 409,
    conflictCode = 'CONCURRENT_OPERATION',
  } = {}
) {
  const [key1, key2] = hashLockKeyToInt32Pair(lockKey);
  const pool = getLockPool();

  let client;
  try {
    client = await pool.connect();
  } catch (err) {
    logger.error({ err: err.message, lockKey }, 'Failed to connect to PostgreSQL for advisory lock');
    throw new AppError('Unable to acquire operation lock. Please try again.', 503, 'LOCK_UNAVAILABLE');
  }

  let acquired = false;
  try {
    const result = await client.query(
      'SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired',
      [key1, key2]
    );
    acquired = Boolean(result.rows?.[0]?.acquired);
  } catch (err) {
    client.release(true);
    logger.error({ err: err.message, lockKey }, 'PostgreSQL advisory lock query failed');
    throw new AppError('Unable to acquire operation lock. Please try again.', 503, 'LOCK_UNAVAILABLE');
  }

  if (!acquired) {
    client.release();
    throw new AppError(conflictMessage, conflictStatus, conflictCode);
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    let destroyClient = false;
    try {
      await client.query('SELECT pg_advisory_unlock($1::int4, $2::int4)', [key1, key2]);
    } catch (unlockErr) {
      destroyClient = true;
      logger.warn({ err: unlockErr.message, lockKey }, 'Failed to unlock PostgreSQL advisory lock; destroying client');
    } finally {
      client.release(destroyClient);
    }
  };
}

export async function closeAdvisoryLockPool() {
  if (lockPool) {
    const poolToClose = lockPool;
    lockPool = null;
    await poolToClose.end();
  }
}
