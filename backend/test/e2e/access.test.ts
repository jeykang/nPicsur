import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Client,
  createUser,
  expectSuccess,
  uniqueName,
  type ApiClient,
} from './helpers/client.js';
import { connectDb } from './helpers/db.js';
import { makePng } from './helpers/images.js';

// Revoked access must stop at once, so these tests never wait after a change,
// and every user whose access is revoked has just used it.
describe('access to images', () => {
  let admin: Client;
  let db: pg.Client;
  let image: string;

  beforeAll(async () => {
    admin = await Client.admin();
    db = await connectDb();
    const { id } = await admin.uploadOk(await makePng());
    image = `/i/${id}.webp?width=8`;
    // Converts it
    expect(await view(admin)).toBe(200);
  });

  afterAll(async () => {
    await db.end();
  });

  const view = async (client: ApiClient) => (await client.get(image)).status;

  const permissionsOf = async (role: string): Promise<string[]> =>
    expectSuccess(await admin.post('/api/roles/info', { name: role }))
      .permissions;

  const throughApi = {
    setPermissions: async (name: string, permissions: string[]) =>
      expectSuccess(
        await admin.post('/api/roles/update', { name, permissions }),
      ),
    deleteRole: async (name: string) =>
      expectSuccess(await admin.post('/api/roles/delete', { name })),
    setRoles: async (id: string, roles: string[]) =>
      expectSuccess(await admin.post('/api/user/update', { id, roles })),
    deleteUser: async (id: string) =>
      expectSuccess(await admin.post('/api/user/delete', { id })),
    logOut: async (id: string) =>
      expectSuccess(
        await admin.post('/api/user/update', { id, password: 'another-one' }),
      ),
    deleteKey: async (id: string) =>
      expectSuccess(await admin.post('/api/apikeys/delete', { id })),
  };

  // Simulates another process that uses the same database, like another server,
  // and does not tell this server what it changes
  const byAnotherProcess: typeof throughApi = {
    setPermissions: (name, permissions) =>
      db.query('UPDATE e_role_backend SET permissions = $2 WHERE name = $1', [
        name,
        permissions,
      ]),
    deleteRole: (name) =>
      db.query('DELETE FROM e_role_backend WHERE name = $1', [name]),
    setRoles: (id, roles) =>
      db.query('UPDATE e_user_backend SET roles = $2 WHERE id = $1', [
        id,
        roles,
      ]),
    deleteUser: (id) =>
      db.query('DELETE FROM e_user_backend WHERE id = $1', [id]),
    logOut: (id) =>
      db.query(
        'UPDATE e_user_backend SET tokens_valid_after = now() WHERE id = $1',
        [id],
      ),
    deleteKey: (id) =>
      db.query('DELETE FROM e_api_key_backend WHERE id = $1', [id]),
  };

  describe.each([
    ['through the API', throughApi],
    ['by another process', byAnotherProcess],
  ])('changed %s', (_, change) => {
    it('stops when the guest role loses the permission', async () => {
      const guest = Client.guest();
      const permissions = await permissionsOf('guest');
      expect(await view(guest)).toBe(200);

      await change.setPermissions(
        'guest',
        permissions.filter((permission) => permission !== 'image-view'),
      );
      try {
        expect(await view(guest)).toBe(403);
      } finally {
        await change.setPermissions('guest', permissions);
      }
      expect(await view(guest)).toBe(200);
    });

    // The guest and user roles do not let anyone view images here, so losing
    // another role does not fall back to guest access
    describe('when only one role gives it', () => {
      const everyone = ['guest', 'user'];
      const defaults = new Map<string, string[]>();
      let role: string;

      beforeAll(async () => {
        for (const name of everyone) {
          const permissions = await permissionsOf(name);
          defaults.set(name, permissions);
          await throughApi.setPermissions(
            name,
            permissions.filter((permission) => permission !== 'image-view'),
          );
        }
      });

      afterAll(async () => {
        for (const [name, permissions] of defaults) {
          await throughApi.setPermissions(name, permissions);
        }
      });

      beforeEach(async () => {
        role = uniqueName('role').slice(0, 32);
        expectSuccess(
          await admin.post('/api/roles/create', {
            name: role,
            permissions: ['image-view'],
          }),
        );
        expect(await view(Client.guest())).toBe(403);
      });

      it('stops when that role loses the permission', async () => {
        const { client } = await createUser(admin, [role]);
        expect(await view(client)).toBe(200);

        await change.setPermissions(role, []);
        expect(await view(client)).toBe(403);
        await change.setPermissions(role, ['image-view']);
        expect(await view(client)).toBe(200);
      });

      it('stops when that role is deleted', async () => {
        const { client } = await createUser(admin, [role]);
        expect(await view(client)).toBe(200);

        await change.deleteRole(role);
        expect(await view(client)).toBe(403);
      });

      it('stops when a user loses that role', async () => {
        const { client, id } = await createUser(admin, [role]);
        expect(await view(client)).toBe(200);

        await change.setRoles(id, ['user']);
        expect(await view(client)).toBe(403);
        await change.setRoles(id, ['user', role]);
        expect(await view(client)).toBe(200);
      });

      it('stops when the guest user loses that role', async () => {
        const guest = Client.guest();
        const { rows } = await db.query(
          "SELECT id FROM e_user_backend WHERE username = 'guest'",
        );
        const { id } = rows[0];

        await change.setRoles(id, ['guest', role]);
        try {
          expect(await view(guest)).toBe(200);
        } finally {
          await change.setRoles(id, ['guest']);
        }
        expect(await view(guest)).toBe(403);
      });

      it('stops when the user is deleted', async () => {
        const { client, id } = await createUser(admin, [role]);
        expect(await view(client)).toBe(200);

        await change.deleteUser(id);
        expect(await view(client)).toBe(403);
      });

      it('stops when the user is logged out everywhere', async () => {
        const { client, id } = await createUser(admin, [role]);
        expect(await view(client)).toBe(200);

        await change.logOut(id);
        expect(await view(client)).toBe(403);
      });

      it('stops for API keys', async () => {
        const { client, id } = await createUser(admin, [role]);
        const key = expectSuccess(await client.post('/api/apikeys/create'));
        const viaKey = Client.withApiKey(key.key);
        expect(await view(viaKey)).toBe(200);

        await change.setRoles(id, ['user']);
        expect(await view(viaKey)).toBe(403);
        await change.setRoles(id, ['user', role]);
        expect(await view(viaKey)).toBe(200);

        await change.deleteKey(key.id);
        expect(await view(viaKey)).toBe(403);
        // Which is only about the key
        expect(await view(client)).toBe(200);
      });
    });
  });

  it('is back as soon as the database is', async () => {
    const guest = Client.guest();
    expect(await view(guest)).toBe(200);

    await db.query('ALTER TABLE e_role_backend RENAME TO e_role_backend_gone');
    try {
      expect(await view(guest)).toBe(500);
      expect(await view(admin)).toBe(500);
    } finally {
      await db.query(
        'ALTER TABLE e_role_backend_gone RENAME TO e_role_backend',
      );
    }
    expect(await view(guest)).toBe(200);
    expect(await view(admin)).toBe(200);
  });

  // Picsur prevents deleting the guest user, so rename it in the database
  it('fails for guests when the guest user is missing', async () => {
    const rename = (from: string, to: string) =>
      db.query('UPDATE e_user_backend SET username = $2 WHERE username = $1', [
        from,
        to,
      ]);
    await rename('guest', 'gone');
    try {
      // Not a 404, as that would be about the image
      expect(await view(Client.guest())).toBe(500);
      expect(await view(admin)).toBe(200);
    } finally {
      await rename('gone', 'guest');
    }
    expect(await view(Client.guest())).toBe(200);
  });
});
