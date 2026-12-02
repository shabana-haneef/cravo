import { prisma } from '../src/config/prisma.js';
import { jest } from '@jest/globals';

// Increase default timeout to 30s to prevent flaky timeouts on DB cold starts or slow network
jest.setTimeout(30000);

beforeAll(async () => {
  // Connect dependencies for testing
  await prisma.$connect();
});
