import { createHash } from 'node:crypto';
import pg from 'pg';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { BuildShareX } from '../../../frontend/src/app/routes/settings/sharex/sharex-builder.js';
import {
  Client,
  createUser,
  expectFailure,
  expectSuccess,
  uniqueName,
} from './helpers/client.js';
import { makePng } from './helpers/images.js';

describe('api keys', () => {
  let admin: Client;

  beforeAll(async () => {
    admin = await Client.admin();
  });

  it('creates a key that authenticates as its owner', async () => {
    const { client, id: userId, username } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));
    expect(key.key).toMatch(/^[a-zA-Z0-9]{32}$/);
    expect(key.key_hint).toBe(key.key.slice(-4));
    expect(key.user).toBe(userId);

    const viaKey = Client.withApiKey(key.key);
    const perms = expectSuccess(await viaKey.get('/api/user/me/permissions'));
    expect(perms.permissions).toContain('image-upload');

    const me = expectSuccess(await viaKey.get('/api/user/me'));
    expect(me.user.username).toBe(username);
    // But it cannot be traded in for a session token
    expect(me.token).toBe('');

    // Uploading with an api key is the ShareX use case
    const image = await viaKey.uploadOk(await makePng(), 'sharex.png');
    expect(image.user_id).toBe(userId);
  });

  it('supports both existing and newly exported ShareX configurations', async () => {
    const { client } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));
    const viaKey = Client.withApiKey(key.key);
    const image = await viaKey.uploadOk(await makePng(), 'sharex.png');
    // Both existing configs using data.id and new exports can choose a
    // different format from the upload response's default image link.
    const host = inject('baseUrl');
    const config = BuildShareX(host, key.key, '.webp', true, 3600);
    expect(config.RequestURL).toBe(
      `${host}/api/image/upload?expires_after=3600`,
    );
    expect(config.URL).toBe(`${host}/i/{json:data.short_id}.webp`);
    expect(config.ThumbnailURL).toBe(
      `${host}/i/{json:data.short_id}.jpg?width=128&shrinkonly=yes`,
    );
    expect(config.DeletionURL).toBe(
      `${host}/api/image/delete/{json:data.id}/{json:data.delete_key}`,
    );
    const guest = Client.guest();
    for (const token of [image.id, image.short_id]) {
      const direct = await guest.get(`/i/${token}.webp`);
      expect(direct.headers.get('content-type')).toBe('image/webp');
      const thumb = await guest.get(`/i/${token}.jpg?width=128&shrinkonly=yes`);
      expect(thumb.headers.get('content-type')).toBe('image/jpeg');
    }
    const link = await guest.get(
      `/api/image/delete/${image.id}/${image.delete_key}`,
      { manualRedirect: true },
    );
    expect(link.status).toBe(302);
    expect(BuildShareX(host, key.key, '.png', false)).not.toHaveProperty(
      'DeletionURL',
    );
  });

  it('lists, renames and deletes keys', async () => {
    const { client } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));

    const list = expectSuccess(
      await client.post('/api/apikeys/list', { count: 10, page: 0 }),
    );
    expect(list.total).toBe(1);
    expect(list.results[0].id).toBe(key.id);
    // The key is only shown when it is created
    expect(list.results[0]).not.toHaveProperty('key');
    expect(list.results[0].key_hint).toBe(key.key.slice(-4));

    const renamed = expectSuccess(
      await client.post('/api/apikeys/update', {
        id: key.id,
        name: 'my sharex key',
      }),
    );
    expect(renamed.name).toBe('my sharex key');

    const info = expectSuccess(
      await client.post('/api/apikeys/info', { id: key.id }),
    );
    expect(info.name).toBe('my sharex key');

    expectSuccess(await client.post('/api/apikeys/delete', { id: key.id }));

    // The key no longer authenticates, the request falls back to guest
    const viaKey = Client.withApiKey(key.key);
    const perms = expectSuccess(await viaKey.get('/api/user/me/permissions'));
    expect(perms.permissions).not.toContain('image-upload');
  });

  it('keeps listing keys with short names', async () => {
    const { client } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));
    expectSuccess(
      await client.post('/api/apikeys/update', { id: key.id, name: 'x' }),
    );
    const list = expectSuccess(
      await client.post('/api/apikeys/list', { count: 10, page: 0 }),
    );
    expect(list.results[0].name).toBe('x');
  });

  it('records when a key was last used', async () => {
    const { client } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));
    expect(key.last_used).toBeNull();

    await Client.withApiKey(key.key).get('/api/user/me/permissions');
    // The timestamp is updated in the background
    await new Promise((r) => setTimeout(r, 500));

    const info = expectSuccess(
      await client.post('/api/apikeys/info', { id: key.id }),
    );
    expect(info.last_used).not.toBeNull();
  });

  // When a key was last used is saved in the background. It used to be able to
  // take the whole server down.
  it('can be deleted while they are being used', async () => {
    const { client } = await createUser(admin);
    for (let round = 0; round < 3; round++) {
      const key = expectSuccess(await client.post('/api/apikeys/create'));
      const viaKey = Client.withApiKey(key.key);
      let deleted = false;
      const requests = Array.from({ length: 40 }, async () => {
        while (!deleted) await viaKey.get('/api/user/me/permissions');
      });
      await new Promise((r) => setTimeout(r, 100));
      expectSuccess(await client.post('/api/apikeys/delete', { id: key.id }));
      deleted = true;
      await Promise.all(requests);
    }

    const list = expectSuccess(
      await client.post('/api/apikeys/list', { count: 10, page: 0 }),
    );
    expect(list.total).toBe(0);
  });

  // Whoever finds a key would otherwise keep access after it is deleted
  it('cannot be used to get access that outlasts them', async () => {
    const { client, id, username, password } = await createUser(admin, [
      'admin',
    ]);
    const key = expectSuccess(await client.post('/api/apikeys/create'));
    const viaKey = Client.withApiKey(key.key);
    const name = uniqueName();

    const refused: [string, unknown][] = [
      ['/api/apikeys/create', undefined],
      ['/api/user/create', { username: name, password, roles: ['admin'] }],
      ['/api/user/update', { id, password: 'taken-over' }],
      ['/api/roles/update', { name: 'guest', permissions: ['user-admin'] }],
      ['/api/server/settings', { values: { password_login: 'true' } }],
    ];
    for (const [path, body] of refused) {
      const res = await viaKey.post(path, body);
      const { message } = expectFailure(res, 403, 'permission');
      expect(message, path).toMatch(/^Log in to /);
    }

    // The password still is the same, and nothing was created
    await Client.user(username, password);
    const page = { count: 10, page: 0 };
    const keys = await client.post('/api/apikeys/list', {
      ...page,
      user_id: id,
    });
    expect(expectSuccess(keys).total).toBe(1);
    const check = await admin.post('/api/user/checkname', { username: name });
    expect(expectSuccess(check)).toEqual({ available: true });

    // Anything else their owner may do still works
    expectSuccess(await viaKey.post('/api/user/list', page));
    expectSuccess(await viaKey.get('/api/roles/list'));
    expectSuccess(await viaKey.get('/api/server/settings'));
    const other = await createUser(admin);
    expectSuccess(await viaKey.post('/api/user/delete', { id: other.id }));
  });

  it("hides other users' keys", async () => {
    const alice = await createUser(admin);
    const bob = await createUser(admin);
    const key = expectSuccess(await alice.client.post('/api/apikeys/create'));

    expectFailure(
      await bob.client.post('/api/apikeys/info', { id: key.id }),
      404,
      'notfound',
    );
    expectFailure(
      await bob.client.post('/api/apikeys/update', {
        id: key.id,
        name: 'stolen',
      }),
      404,
      'notfound',
    );
    expectFailure(
      await bob.client.post('/api/apikeys/delete', { id: key.id }),
      404,
      'notfound',
    );

    // Asking for someone else's keys only returns your own
    const list = expectSuccess(
      await bob.client.post('/api/apikeys/list', {
        count: 10,
        page: 0,
        user_id: alice.id,
      }),
    );
    expect(list.total).toBe(0);

    // Admins can see everyone's keys, but not the keys themselves
    const adminList = expectSuccess(
      await admin.post('/api/apikeys/list', {
        count: 10,
        page: 0,
        user_id: alice.id,
      }),
    );
    expect(adminList.total).toBe(1);
    expect(adminList.results[0]).not.toHaveProperty('key');
  });

  it('only stores a hash of the key', async () => {
    const { client } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));

    const env = inject('serverEnv');
    const db = new pg.Client({
      host: env['PICSUR_DB_HOST'],
      port: Number(env['PICSUR_DB_PORT']),
      user: env['PICSUR_DB_USERNAME'],
      password: env['PICSUR_DB_PASSWORD'],
      database: env['PICSUR_DB_DATABASE'],
    });
    await db.connect();
    try {
      const { rows } = await db.query(
        'SELECT * FROM e_api_key_backend WHERE id = $1',
        [key.id],
      );
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0])).not.toContain(key.key);
      expect(rows[0].key_hash).toBe(
        createHash('sha256').update(key.key).digest('hex'),
      );
    } finally {
      await db.end();
    }
  });

  it('deletes the keys of deleted users', async () => {
    const { client, id } = await createUser(admin);
    const key = expectSuccess(await client.post('/api/apikeys/create'));
    expectSuccess(await admin.post('/api/user/delete', { id }));

    const perms = expectSuccess(
      await Client.withApiKey(key.key).get('/api/user/me/permissions'),
    );
    expect(perms.permissions).not.toContain('image-upload');
  });

  it('is not available to guests', async () => {
    expectFailure(
      await Client.guest().post('/api/apikeys/create'),
      403,
      'permission',
    );
  });
});
