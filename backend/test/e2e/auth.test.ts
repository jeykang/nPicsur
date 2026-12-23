import { describe, expect, inject, it } from 'vitest';
import {
  Client,
  createUser,
  expectFailure,
  expectSuccess,
} from './helpers/client.js';
import { makePng } from './helpers/images.js';

describe('authentication', () => {
  it('logs in the admin user', async () => {
    const admin = await Client.admin();
    expect(admin.jwt).toBeTypeOf('string');

    const me = expectSuccess(await admin.get('/api/user/me'));
    expect(me.user.username).toBe('admin');
    expect(me.user.roles).toEqual(expect.arrayContaining(['admin', 'user']));
    expect(me.user).not.toHaveProperty('hashed_password');
    expect(me.token).toBeTypeOf('string');
  });

  it('rejects a wrong password', async () => {
    const res = await Client.guest().post('/api/user/login', {
      username: 'admin',
      password: 'definitely-wrong',
    });
    expect(res.json.success).toBe(false);
    expect(res.json.data.type).toBe('authentication');
  });

  it('rejects an unknown user with the same message', async () => {
    const res = await Client.guest().post('/api/user/login', {
      username: 'nosuchuser',
      password: 'definitely-wrong',
    });
    expect(res.json.success).toBe(false);
    expect(res.json.data.type).toBe('authentication');
    expect(res.json.data.message).toBe('Wrong username or password');
  });

  it('never lets anyone log in as guest', async () => {
    const res = await Client.guest().post('/api/user/login', {
      username: 'guest',
      password: 'whatever-it-is',
    });
    expect(res.json.success).toBe(false);
  });

  it('validates the login body', async () => {
    const res = await Client.guest().post('/api/user/login', {
      username: 'x',
    });
    expect(res.json.success).toBe(false);

    for (const body of [
      { username: 'admin', password: 12345678 },
      { username: 12345678, password: 'some-password' },
      { username: 'ad\0min', password: 'some-password' },
    ]) {
      const refused = await Client.guest().post('/api/user/login', body);
      expectFailure(refused, 400, 'usrvalidation');
    }
  });

  // Only that much of a password is used, the rest could be anything
  it('only lets passwords of up to 72 bytes be set', async () => {
    const admin = await Client.admin();
    const longest = 'é'.repeat(36);
    const user = await createUser(admin, [], longest);

    expectFailure(
      await user.client.post('/api/user/me/password', {
        current_password: longest,
        new_password: longest + '!',
      }),
      400,
      'usrvalidation',
    );
    expectFailure(
      await admin.post('/api/user/update', {
        id: user.id,
        password: longest + '!',
      }),
      400,
      'usrvalidation',
    );
    expectFailure(
      await admin.post('/api/user/create', {
        username: user.username + 'x',
        password: longest + '!',
        roles: [],
      }),
      400,
      'usrvalidation',
    );

    // Longer ones from before still work, both to log in and to change them
    const older = longest + ' and what was typed after it';
    const client = await Client.user(user.username, older);
    expectSuccess(
      await client.post('/api/user/me/password', {
        current_password: older,
        new_password: 'my-new-password',
      }),
    );
  });

  it('treats anonymous requests as the guest user', async () => {
    const guest = Client.guest();
    const perms = expectSuccess(await guest.get('/api/user/me/permissions'));
    expect(perms.permissions).toEqual(
      expect.arrayContaining(['image-view', 'user-login']),
    );
    expect(perms.permissions).not.toContain('image-upload');

    // Guests may not see their own "account"
    expectFailure(await guest.get('/api/user/me'), 403, 'permission');
  });

  it('falls back to guest for an invalid token', async () => {
    const client = Client.guest();
    client.jwt = 'not.a.jwt';
    const perms = expectSuccess(await client.get('/api/user/me/permissions'));
    expect(perms.permissions).not.toContain('image-upload');
  });

  it('falls back to guest for the token of a deleted user', async () => {
    const admin = await Client.admin();
    const { client, id } = await createUser(admin);
    const image = await admin.uploadOk(await makePng());
    expectSuccess(await admin.post('/api/user/delete', { id }));

    const guest = expectSuccess(
      await Client.guest().get('/api/user/me/permissions'),
    );
    expect(expectSuccess(await client.get('/api/user/me/permissions'))).toEqual(
      guest,
    );
    // Guests may not, which tells the frontend to forget the token
    expectFailure(await client.get('/api/user/me'), 403, 'permission');

    expectSuccess(await client.get('/api/info'));
    expect((await client.get(`/i/${image.id}.png`)).status).toBe(200);
    // Browsers send the old token along when logging in again
    await client.login('admin', inject('adminPassword'));
    expect(expectSuccess(await client.get('/api/user/me')).user.username).toBe(
      'admin',
    );
  });

  it('keeps working with the refreshed token from /me', async () => {
    const admin = await Client.admin();
    const { token } = expectSuccess(await admin.get('/api/user/me'));
    const client = Client.guest();
    client.jwt = token;
    const me = expectSuccess(await client.get('/api/user/me'));
    expect(me.user.username).toBe('admin');
  });

  it('logs out everywhere when the password changes', async () => {
    const admin = await Client.admin();
    const user = await createUser(admin);
    const stolen = user.client.jwt;
    expectSuccess(await user.client.get('/api/user/me'));

    expectSuccess(
      await admin.post('/api/user/update', {
        id: user.id,
        password: 'a-new-password',
      }),
    );

    const old = Client.guest();
    old.jwt = stolen;
    expectFailure(await old.get('/api/user/me'), 403, 'permission');

    // Logging in again works right away
    const again = await Client.user(user.username, 'a-new-password');
    const me = expectSuccess(await again.get('/api/user/me'));
    expect(me.user.id).toBe(user.id);
    expect(me.user).not.toHaveProperty('tokens_valid_after');
  });

  it('lets users change their own password', async () => {
    const admin = await Client.admin();
    const user = await createUser(admin);
    const otherSession = await Client.user(user.username, user.password);

    const { jwt_token } = expectSuccess(
      await user.client.post('/api/user/me/password', {
        current_password: user.password,
        new_password: 'my-new-password',
      }),
    );

    // The session that changed it goes on with a new token, the others are
    // logged out
    const current = Client.guest();
    current.jwt = jwt_token;
    const me = expectSuccess(await current.get('/api/user/me'));
    expect(me.user.id).toBe(user.id);
    expectFailure(await otherSession.get('/api/user/me'), 403, 'permission');
    expectFailure(await user.client.get('/api/user/me'), 403, 'permission');

    await Client.user(user.username, 'my-new-password');
    const old = await Client.guest().post('/api/user/login', {
      username: user.username,
      password: user.password,
    });
    expect(old.json.success).toBe(false);
  });

  it('needs the current password to change it', async () => {
    const admin = await Client.admin();
    const user = await createUser(admin);

    const res = await user.client.post('/api/user/me/password', {
      current_password: 'not-the-password',
      new_password: 'my-new-password',
    });
    expect(res.json.success).toBe(false);
    expect(res.json.data.type).toBe('authentication');
    expect(res.json.data.message).toBe('The current password is wrong');

    expectSuccess(await user.client.get('/api/user/me'));
    await Client.user(user.username, user.password);
  });

  it('does not let guests or api keys change passwords', async () => {
    expectFailure(
      await Client.guest().post('/api/user/me/password', {
        current_password: 'whatever',
        new_password: 'whatever-else',
      }),
      403,
      'permission',
    );

    const admin = await Client.admin();
    const user = await createUser(admin);
    const key = expectSuccess(await user.client.post('/api/apikeys/create'));
    expectFailure(
      await Client.withApiKey(key.key).post('/api/user/me/password', {
        current_password: user.password,
        new_password: 'my-new-password',
      }),
      403,
      'permission',
    );
    await Client.user(user.username, user.password);
  });

  it('gives new users the default user role', async () => {
    const admin = await Client.admin();
    const { client } = await createUser(admin);
    const perms = expectSuccess(await client.get('/api/user/me/permissions'));
    expect(perms.permissions).toEqual(
      expect.arrayContaining(['image-upload', 'image-manage', 'apikey']),
    );
    expect(perms.permissions).not.toContain('user-admin');
  });

  it('checks the login permission of the user logging in', async () => {
    const admin = await Client.admin();
    const { username, password } = await createUser(admin);
    const userRole = expectSuccess(
      await admin.post('/api/roles/info', { name: 'user' }),
    );
    expect(userRole.permissions).toContain('user-login');

    expectSuccess(
      await admin.post('/api/roles/update', {
        name: 'user',
        permissions: userRole.permissions.filter(
          (p: string) => p !== 'user-login',
        ),
      }),
    );
    try {
      const res = await Client.guest().post('/api/user/login', {
        username,
        password,
      });
      expect(res.json.success).toBe(false);
      expect(res.json.data.type).toBe('permission');
    } finally {
      expectSuccess(
        await admin.post('/api/roles/update', {
          name: 'user',
          permissions: userRole.permissions,
        }),
      );
    }
    await Client.user(username, password);
  });

  it('does not allow registration by default', async () => {
    const res = await Client.guest().post('/api/user/register', {
      username: 'newperson',
      password: 'correct-horse',
    });
    expectFailure(res, 403, 'permission');
  });
});
