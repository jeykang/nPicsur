import { beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  createUser,
  expectFailure,
  expectSuccess,
  uniqueName,
} from './helpers/client.js';
import { connectDb } from './helpers/db.js';

describe('user management', () => {
  let admin: Client;

  beforeAll(async () => {
    admin = await Client.admin();
  });

  it('creates, reads, updates and deletes a user', async () => {
    const username = uniqueName();
    const created = expectSuccess(
      await admin.post('/api/user/create', {
        username,
        password: 'first-password',
        roles: [],
      }),
    );
    expect(created.username).toBe(username);
    expect(created.roles).toEqual(['user']);
    expect(created).not.toHaveProperty('hashed_password');

    const info = expectSuccess(
      await admin.post('/api/user/info', { id: created.id }),
    );
    expect(info.username).toBe(username);

    // Change the password, the old one must stop working
    expectSuccess(
      await admin.post('/api/user/update', {
        id: created.id,
        password: 'second-password',
      }),
    );
    await expect(Client.user(username, 'first-password')).rejects.toThrow();
    await Client.user(username, 'second-password');

    const deleted = expectSuccess(
      await admin.post('/api/user/delete', { id: created.id }),
    );
    expect(deleted.username).toBe(username);

    expectFailure(
      await admin.post('/api/user/info', { id: created.id }),
      404,
      'notfound',
    );
  });

  it('refuses duplicate usernames', async () => {
    const { username } = await createUser(admin);
    const res = await admin.post('/api/user/create', {
      username,
      password: 'correct-horse',
      roles: [],
    });
    expectFailure(res, 409, 'conflict');
  });

  it('creates a user once when asked to at the same time', async () => {
    const user = {
      username: uniqueName(),
      password: 'correct-horse',
      roles: [],
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => admin.post('/api/user/create', user)),
    );
    const refused = results.filter((res) => !res.json.success);
    expect(refused).toHaveLength(4);
    for (const res of refused) expectFailure(res, 409, 'conflict');
  });

  // Someone could pass for someone else with those
  it('refuses usernames that only differ in case', async () => {
    const { username, password } = await createUser(admin);
    for (const name of [username.toUpperCase(), 'Admin', 'GUEST']) {
      expect(name).not.toBe(username);
      expectFailure(
        await admin.post('/api/user/create', {
          username: name,
          password,
          roles: [],
        }),
        409,
        'conflict',
      );
      const check = await admin.post('/api/user/checkname', { username: name });
      expect(expectSuccess(check)).toEqual({ available: false });
    }

    // Users who have such names keep them, so logging in takes the exact one
    await expect(
      Client.user(username.toUpperCase(), password),
    ).rejects.toThrow();
  });

  it('refuses unknown roles', async () => {
    const username = uniqueName();
    const res = await admin.post('/api/user/create', {
      username,
      password: 'correct-horse',
      roles: ['admin', 'nosuchrole', 'orthis'],
    });
    const { message } = expectFailure(res, 400, 'usrvalidation');
    expect(message).toBe('Unknown roles: nosuchrole, orthis');
    const check = await admin.post('/api/user/checkname', { username });
    expect(expectSuccess(check)).toEqual({ available: true });

    // Neither the roles nor the password change
    const { id, client } = await createUser(admin);
    expectFailure(
      await admin.post('/api/user/update', {
        id,
        roles: ['nosuchrole'],
        password: 'another-password',
      }),
      400,
      'usrvalidation',
    );
    const me = expectSuccess(await client.get('/api/user/me'));
    expect(me.user.roles).toEqual(['user']);
  });

  it('can still change users with roles from when they were not checked', async () => {
    const { id } = await createUser(admin);
    const db = await connectDb();
    await db.query('UPDATE e_user_backend SET roles = $1 WHERE id = $2', [
      ['user', 'nosuchrole'],
      id,
    ]);
    await db.end();

    const kept = expectSuccess(
      await admin.post('/api/user/update', {
        id,
        roles: ['user', 'nosuchrole', 'admin'],
      }),
    );
    expect(kept.roles).toEqual(['user', 'nosuchrole', 'admin']);
    const removed = expectSuccess(
      await admin.post('/api/user/update', { id, roles: [] }),
    );
    expect(removed.roles).toEqual(['user']);
  });

  it('does not pretend to rename users', async () => {
    const { id, username } = await createUser(admin);
    const res = await admin.post('/api/user/update', {
      id,
      username: uniqueName(),
      roles: ['admin'],
    });
    const { message } = expectFailure(res, 400, 'usrvalidation');
    expect(message).toBe('Usernames cannot be changed');

    // The one they have is fine, like when sending back the whole user
    const updated = expectSuccess(
      await admin.post('/api/user/update', { id, username, roles: [] }),
    );
    expect(updated).toMatchObject({ username, roles: ['user'] });
  });

  it('validates usernames', async () => {
    const res = await admin.post('/api/user/create', {
      username: 'no spaces allowed',
      password: 'correct-horse',
      roles: [],
    });
    expectFailure(res, 400, 'usrvalidation');
  });

  it('lists users', async () => {
    await createUser(admin);
    const list = expectSuccess(
      await admin.post('/api/user/list', { count: 100, page: 0 }),
    );
    expect(list.total).toBeGreaterThanOrEqual(3);
    const names = list.results.map((u: any) => u.username);
    expect(names).toEqual(expect.arrayContaining(['admin', 'guest']));
    for (const user of list.results) {
      expect(user).not.toHaveProperty('hashed_password');
    }
  });

  it('protects the system users', async () => {
    const list = expectSuccess(
      await admin.post('/api/user/list', { count: 100, page: 0 }),
    );
    const adminUser = list.results.find((u: any) => u.username === 'admin');
    const guestUser = list.results.find((u: any) => u.username === 'guest');

    expectFailure(
      await admin.post('/api/user/delete', { id: adminUser.id }),
      403,
      'permission',
    );
    expectFailure(
      await admin.post('/api/user/delete', { id: guestUser.id }),
      403,
      'permission',
    );

    // The admin cannot be demoted
    const updated = expectSuccess(
      await admin.post('/api/user/update', { id: adminUser.id, roles: [] }),
    );
    expect(updated.roles).toEqual(expect.arrayContaining(['admin']));

    const special = expectSuccess(await admin.get('/api/user/special'));
    expect(special.UndeletableUsersList).toEqual(['guest', 'admin']);
  });

  it('assigns roles but keeps soulbound ones', async () => {
    const { id } = await createUser(admin);
    const updated = expectSuccess(
      await admin.post('/api/user/update', { id, roles: ['admin'] }),
    );
    expect(updated.roles).toEqual(expect.arrayContaining(['user', 'admin']));

    // "guest" can never be added to a user
    const again = expectSuccess(
      await admin.post('/api/user/update', { id, roles: ['guest'] }),
    );
    expect(again.roles).toEqual(['user']);
  });

  it('is off limits to normal users', async () => {
    const { client } = await createUser(admin);
    expectFailure(
      await client.post('/api/user/list', { count: 10, page: 0 }),
      403,
      'permission',
    );
    expectFailure(
      await client.post('/api/user/create', {
        username: uniqueName(),
        password: 'correct-horse',
        roles: ['admin'],
      }),
      403,
      'permission',
    );
    expectFailure(
      await Client.guest().post('/api/user/list', { count: 10, page: 0 }),
      403,
      'permission',
    );
  });
});
