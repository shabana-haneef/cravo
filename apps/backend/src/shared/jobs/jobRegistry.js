import { AppError } from '../errors/AppError.js';

const handlers = new Map();

/**
 * Registers a named handler for a background job type.
 * @param {string} type - Explicit static job type identifier
 * @param {(payload: object, job: object) => Promise<any>} handler
 */
export function registerJobHandler(type, handler) {
  if (typeof type !== 'string' || !type.trim()) {
    throw new AppError('Job type must be a non-empty string.', 400, 'INVALID_JOB_TYPE');
  }
  if (typeof handler !== 'function') {
    throw new AppError(`Handler for job type "${type}" must be a function.`, 400, 'INVALID_JOB_HANDLER');
  }
  handlers.set(type.trim(), handler);
}

/**
 * Returns the registered handler for a job type, or null if not found.
 * @param {string} type
 */
export function getJobHandler(type) {
  return handlers.get(type) ?? null;
}

/**
 * Checks whether a job type has a registered handler.
 * @param {string} type
 */
export function hasJobHandler(type) {
  return handlers.has(type);
}

/**
 * Lists all registered job types.
 * @returns {string[]}
 */
export function listRegisteredJobTypes() {
  return Array.from(handlers.keys());
}
