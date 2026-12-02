import crypto from "crypto";
import prisma from "../../../lib/prisma.js";
import { hashPassword, comparePassword } from "../../../shared/utils/password.js";

const MAX_OTP_ATTEMPTS = 5;

/**
 * Reusable OTP utility for domain-specific OTP flows
 * (email verification, password reset, seller bank updates).
 * Backed by PostgreSQL via Prisma (`OtpToken`).
 */
export const otpService = {
  /**
   * Generates a random 6-digit OTP securely
   * @returns {string} OTP string
   */
  generateOtp() {
    return crypto.randomInt(100000, 999999).toString();
  },

  /**
   * Hashes the plain OTP securely for DB storage
   */
  async hashOtp(plainOtp) {
    return hashPassword(plainOtp);
  },

  /**
   * Stores the hashed OTP in PostgreSQL under a specific key
   * @param {string} key - Unique OTP key (e.g., 'password-reset:USER_ID')
   * @param {string} hashedOtp - The hashed OTP
   * @param {number} ttlSeconds - Time-To-Live in seconds (Default 10 mins)
   */
  async saveOtp(key, hashedOtp, ttlSeconds = 600) {
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    await prisma.otpToken.upsert({
      where: { key },
      update: {
        otpHash: hashedOtp,
        expiresAt,
        attempts: 0,
      },
      create: {
        key,
        otpHash: hashedOtp,
        expiresAt,
        attempts: 0,
      },
    });
  },

  /**
   * Validates the provided plain-text OTP against the stored hash in PostgreSQL.
   * Enforces expiry, max attempts, and atomic one-time consumption.
   * @param {string} key - Unique OTP key
   * @param {string} plainOtp - The OTP provided by the user
   * @returns {Promise<boolean>} True if valid, false otherwise
   */
  async verifyOtp(key, plainOtp) {
    return prisma.$transaction(async (tx) => {
      const record = await tx.otpToken.findUnique({ where: { key } });

      if (!record) {
        return false;
      }

      const now = new Date();
      if (record.expiresAt <= now) {
        await tx.otpToken.deleteMany({ where: { id: record.id } });
        return false;
      }

      if (record.attempts >= MAX_OTP_ATTEMPTS) {
        return false;
      }

      const isValid = await comparePassword(plainOtp, record.otpHash);
      if (!isValid) {
        await tx.otpToken.updateMany({
          where: { id: record.id, otpHash: record.otpHash },
          data: { attempts: { increment: 1 } },
        });
        return false;
      }

      // Atomic one-time consumption prevents concurrent verification races
      const consumed = await tx.otpToken.deleteMany({
        where: {
          id: record.id,
          otpHash: record.otpHash,
          expiresAt: { gt: now },
        },
      });

      return consumed.count === 1;
    });
  },

  /**
   * Deletes the OTP from PostgreSQL (safe no-op if already consumed)
   * @param {string} key
   */
  async deleteOtp(key) {
    await prisma.otpToken.deleteMany({ where: { key } });
  },
};
