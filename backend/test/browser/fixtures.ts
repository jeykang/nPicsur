import { test as base, expect } from '@playwright/test';
import { join } from 'node:path';
import {
  ApiClient,
  createUser,
  expectSuccess,
  randomClientIp,
} from '../e2e/helpers/api-client.js';
import {
  ADMIN_PASSWORD,
  startServer,
  type TestServer,
} from '../e2e/helpers/server.js';

export { expect };

type User = Awaited<ReturnType<typeof createUser>>;

interface WorkerFixtures {
  server: TestServer;
  // The api as the admin, to prepare what a test needs
  admin: ApiClient;
}

interface TestFixtures {
  // Someone with an account and no images yet
  user: User;
  // Changes what a role may do, until the end of the test
  changeRole: (
    name: string,
    change: (permissions: string[]) => string[],
  ) => Promise<void>;
  noExceptions: void;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  server: [
    async ({}, use, { project, workerIndex }) => {
      const server = await startServer(
        join(project.outputDir, `server-${workerIndex}.log`),
        { withFrontend: true },
      );
      await use(server);
      await server.stop();
    },
    { scope: 'worker', timeout: 200_000 },
  ],

  admin: [
    async ({ server }, use) => {
      const admin = new ApiClient(server.baseUrl);
      await admin.login('admin', ADMIN_PASSWORD);
      await use(admin);
    },
    { scope: 'worker' },
  ],

  // Picsur can have a path of its own, so tests go to 'gallery', not '/gallery'
  baseURL: async ({ server }, use) => {
    await use(`${server.baseUrl}/`);
  },

  // Everyone has an address of their own, or the rate limits get in the way
  extraHTTPHeaders: async ({}, use) => {
    await use({ 'X-Forwarded-For': randomClientIp() });
  },

  user: async ({ admin }, use) => {
    const user = await createUser(admin);
    await use(user);
    // Fails when the test deleted them already
    await admin.post('/api/user/delete', { id: user.id });
  },

  changeRole: async ({ admin }, use) => {
    const original = new Map<string, string[]>();
    await use(async (name, change) => {
      const { permissions } = expectSuccess(
        await admin.post('/api/roles/info', { name }),
      );
      if (!original.has(name)) original.set(name, permissions);
      expectSuccess(
        await admin.post('/api/roles/update', {
          name,
          permissions: change(permissions),
        }),
      );
    });
    for (const [name, permissions] of original) {
      expectSuccess(
        await admin.post('/api/roles/update', { name, permissions }),
      );
    }
  },

  // Fails a test when something broke in a page, even when it looks fine
  noExceptions: [
    async ({ context }, use) => {
      const exceptions: string[] = [];
      context.on('weberror', (e) => exceptions.push(String(e.error())));
      // Angular catches them, and only logs them
      context.on('console', (message) => {
        if (message.type() !== 'error') return;
        if (message.text().startsWith('ERROR')) exceptions.push(message.text());
      });
      await use();
      expect(exceptions).toEqual([]);
    },
    { auto: true },
  ],
});
