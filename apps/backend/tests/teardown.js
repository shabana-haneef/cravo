import { prisma } from '../src/config/prisma.js';
import { closeAdvisoryLockPool } from '../src/shared/utils/pgAdvisoryLock.js';

export default async () => {
  // Disconnect Database
  await prisma.$disconnect();
  await closeAdvisoryLockPool();

  // Force exit to ensure jest stops hanging process
  setTimeout(() => process.exit(0), 500);
};
