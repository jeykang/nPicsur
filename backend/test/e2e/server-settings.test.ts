import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { cli } from './helpers/cli.js';
import {
  Client,
  createUser,
  expectFailure,
  expectSuccess,
} from './helpers/client.js';
import { makePng } from './helpers/images.js';
import { getSettings, restart, setting, update } from './helpers/settings.js';

const env = inject('serverEnv');
const s3TestEnv = inject('s3TestEnv');
// Storage set with environment variables
const storageFromEnv = Object.keys(env).some(
  (key) =>
    key === 'PICSUR_STORAGE_DRIVER' ||
    key === 'PICSUR_STORAGE_PATH' ||
    key.startsWith('PICSUR_S3_'),
);
const dockerImage = inject('dockerImage');

type Location = 'database' | 's3' | 'filesystem';

interface StorageResponse {
  driver: Location;
  bucket: string | null;
  path: string | null;
  warning: string | null;
  files: Record<Location, number>;
  derivatives: Record<Location, number>;
  migration: {
    running: boolean;
    stopped: boolean;
    target: Location | null;
    total: number;
    moved: number;
    failed: number;
    error: string | null;
  };
}

async function getStorage(client: Client): Promise<StorageResponse> {
  return expectSuccess(await client.get('/api/server/storage'));
}

async function migrate(client: Client): Promise<StorageResponse> {
  expectSuccess(await client.post('/api/server/storage/migrate'));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const storage = await getStorage(client);
    if (!storage.migration.running) return storage;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Moving images did not finish');
}

function serverLog(): string {
  return readFileSync(inject('serverLog'), 'utf8');
}

describe('server settings', () => {
  let admin: Client;
  let db: pg.Client;

  beforeAll(async () => {
    admin = await Client.admin();
    db = new pg.Client({
      host: env['PICSUR_DB_HOST'],
      port: Number(env['PICSUR_DB_PORT']),
      user: env['PICSUR_DB_USERNAME'],
      password: env['PICSUR_DB_PASSWORD'],
      database: env['PICSUR_DB_DATABASE'],
    });
    await db.connect();
  });

  afterAll(async () => {
    await db.end();
  });

  async function storedValue(key: string): Promise<string | null> {
    const result = await db.query(
      'SELECT "value" FROM e_server_setting_backend WHERE "key" = $1',
      [key],
    );
    return result.rows[0]?.value ?? null;
  }

  it('are only for admins', async () => {
    const { client } = await createUser(admin);
    for (const user of [client, Client.guest()]) {
      expectFailure(await user.get('/api/server/settings'), 403, 'permission');
      expectFailure(
        await user.post('/api/server/settings', { values: {} }),
        403,
        'permission',
      );
      expectFailure(await user.post('/api/server/restart'), 403, 'permission');
      expectFailure(await user.get('/api/server/storage'), 403, 'permission');
      expectFailure(
        await user.post('/api/server/storage/migrate'),
        403,
        'permission',
      );
    }
  });

  it('lists every setting, with where it comes from', async () => {
    const settings = await getSettings(admin);
    expect(settings.restart_needed).toBe(false);
    expect(settings.restart_error).toBeNull();

    // Set by the test setup
    expect(setting(settings, 'max_file_size')).toMatchObject({
      value: null,
      saved: false,
      env: 'PICSUR_MAX_FILE_SIZE',
      env_value: env['PICSUR_MAX_FILE_SIZE'],
      env_set: true,
      source: 'environment',
      set: true,
    });
    expect(setting(settings, 'max_concurrent_conversions')).toMatchObject({
      value: null,
      saved: false,
      env_set: false,
      source: 'default',
      set: false,
    });
    expect(setting(settings, 's3_region').default).toBe('us-east-1');
    // Generated, since the tests do not set PICSUR_ENCRYPTION_KEY
    expect(settings.encryption_key).toBe('database');
  });

  async function settingsOrder(): Promise<string | null> {
    const result = await db.query(
      `SELECT "value" FROM e_system_state_backend WHERE "key" = 'server_settings_order'`,
    );
    return result.rows[0]?.value ?? null;
  }

  it('does not save settings from the environment', async () => {
    expect(await storedValue('max_file_size')).toBeNull();
    expect(await storedValue('conversion_rate_limit')).toBeNull();
    expect(await settingsOrder()).toBe('saved-first');
  });

  it('never shows secrets, and only saves them encrypted', async () => {
    const secret = setting(await getSettings(admin), 's3_secret_access_key');
    expect(secret.value).toBeNull();

    const fromEnv = env['PICSUR_S3_SECRET_ACCESS_KEY'];
    expect(secret.set).toBe(fromEnv !== undefined);
    expect(secret.env_set).toBe(fromEnv !== undefined);
    expect(secret.env_value).toBeNull();
    expect(await storedValue('s3_secret_access_key')).toBeNull();

    // The generated key they are encrypted with
    const key = await db.query(
      `SELECT "value" FROM e_system_state_backend WHERE "key" = 'settings_encryption_key'`,
    );
    expect(key.rows).toHaveLength(1);
  });

  it('come before the environment once saved here', async () => {
    const size = String(Number(env['PICSUR_MAX_FILE_SIZE']) + 1000);
    const saved = expectSuccess(await update(admin, { max_file_size: size }));
    expect(saved.restart_needed).toBe(true);
    expect(setting(saved, 'max_file_size')).toMatchObject({
      value: size,
      saved: true,
      env_value: env['PICSUR_MAX_FILE_SIZE'],
      env_set: true,
      source: 'settings',
    });
    expect((await restart(admin)).restart_needed).toBe(false);
    expect(serverLog()).toContain(`Max file size: ${size}`);
    expect(await storedValue('max_file_size')).toBe(size);

    // Removing what is saved uses the environment again
    const removed = expectSuccess(await update(admin, { max_file_size: null }));
    expect(setting(removed, 'max_file_size').source).toBe('environment');
    expect(removed.restart_needed).toBe(true);
    expect((await restart(admin)).restart_needed).toBe(false);
  });

  it('drops copies of the environment saved when it came first, once', async () => {
    // What versions where the environment came first left behind: copies of
    // it, next to settings saved on the page
    await db.query(
      `DELETE FROM e_system_state_backend WHERE "key" = 'server_settings_order'`,
    );
    await db.query(
      'INSERT INTO e_server_setting_backend ("key", "value") VALUES ($1, $2), ($3, $4)',
      [
        'max_file_size',
        env['PICSUR_MAX_FILE_SIZE'],
        'max_concurrent_conversions',
        '2',
      ],
    );

    await restart(admin);
    expect(await storedValue('max_file_size')).toBeNull();
    expect(await storedValue('max_concurrent_conversions')).toBe('2');
    expect(await settingsOrder()).toBe('saved-first');
    expect(serverLog()).toContain(
      'Removed saved copies of these environment variables: PICSUR_MAX_FILE_SIZE.',
    );

    expectSuccess(await update(admin, { max_concurrent_conversions: null }));
    expect((await restart(admin)).restart_needed).toBe(false);
  });

  it('can be listed and reset on the command line', async () => {
    expectSuccess(await update(admin, { max_concurrent_conversions: '5' }));
    const listed = await cli(['settings', 'list']);
    expect(listed.code, listed.output).toBe(0);
    expect(listed.output).toMatch(
      /max_concurrent_conversions\s+5, saved on the settings page/,
    );
    expect(listed.output).toMatch(
      new RegExp(
        `max_file_size\\s+${env['PICSUR_MAX_FILE_SIZE']}, from PICSUR_MAX_FILE_SIZE`,
      ),
    );
    expect(listed.output).toMatch(/s3_region\s+us-east-1, the default/);
    // Secrets are never shown
    if (env['PICSUR_S3_SECRET_ACCESS_KEY'] !== undefined) {
      expect(listed.output).toMatch(
        /s3_secret_access_key\s+\(secret\), from PICSUR_S3_SECRET_ACCESS_KEY/,
      );
    }

    // Takes environment variable names as well
    const reset = await cli([
      'settings',
      'reset',
      'PICSUR_MAX_CONCURRENT_CONVERSIONS',
    ]);
    expect(reset.code, reset.output).toBe(0);
    expect(reset.output).toContain('max_concurrent_conversions: removed');
    expect(await storedValue('max_concurrent_conversions')).toBeNull();
    expect((await getSettings(admin)).restart_needed).toBe(false);

    const unknown = await cli(['settings', 'reset', 'not_a_setting']);
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain(
      'Unknown setting "not_a_setting". Run "settings list" for available settings',
    );

    // Like other environment variables, true and false can be yes and no too
    const no = await cli(['settings', 'list'], { PICSUR_ALLOW_EDITING: 'no' });
    expect(no.output).toMatch(
      /allow_editing\s+false, from PICSUR_ALLOW_EDITING/,
    );
  });

  it('checks values', async () => {
    for (const values of [
      { max_concurrent_conversions: '0' } as Record<string, string>,
      { conversion_rate_limit: 'lots' },
      { trust_proxy: 'my proxy' },
      { not_a_setting: 'value' },
    ]) {
      expectFailure(await update(admin, values), 400, 'usrvalidation');
    }
    expect((await getSettings(admin)).restart_needed).toBe(false);
  });

  it('checks values of the settings that were system settings', async () => {
    for (const [key, value] of [
      ['bcrypt_strength', '40'],
      ['bcrypt_strength', '1'],
      ['conversion_memory_limit', '0'],
      ['jwt_expiry', '1s'],
      ['conversion_time_limit', '5h'],
      ['conversion_time_limit', '0'],
      ['remove_derivatives_after', 'not a duration'],
      ['allow_editing', 'yes'],
      ['host_override', 'javascript:alert(1)'],
      ['host_override', 'not a url at all https://example.com'],
      ['tracking_url', 'ftp://example.com'],
      ['tracking_id', 'not an id'],
      ['verbose', 'loud'],
    ]) {
      expectFailure(
        await update(admin, { [key]: value }),
        400,
        'usrvalidation',
      );
    }

    // These take effect right away
    const saved = expectSuccess(
      await update(admin, {
        host_override: 'https://img.example.com',
        remove_derivatives_after: '0',
        bcrypt_strength: '11',
      }),
    );
    expect(saved.restart_needed).toBe(false);
    const info = () => Client.guest().get('/api/info');
    expect(expectSuccess(await info()).host_override).toBe(
      'https://img.example.com',
    );
    expectSuccess(
      await update(admin, {
        host_override: null,
        remove_derivatives_after: null,
        bcrypt_strength: null,
      }),
    );
    expect(expectSuccess(await info()).host_override).toBeUndefined();
  });

  it('applies how long logins last to new logins', async () => {
    const lasts = (token: string | undefined) => {
      const payload = JSON.parse(
        Buffer.from(token!.split('.')[1], 'base64url').toString(),
      );
      return payload.exp - payload.iat;
    };
    expect(lasts((await Client.admin()).jwt)).toBe(7 * 24 * 60 * 60);

    const saved = expectSuccess(await update(admin, { jwt_expiry: '2h' }));
    expect(saved.restart_needed).toBe(false);
    try {
      expect(lasts((await Client.admin()).jwt)).toBe(2 * 60 * 60);
    } finally {
      expectSuccess(await update(admin, { jwt_expiry: null }));
    }
  });

  it('lists what can only be set with environment variables', async () => {
    const settings = await getSettings(admin);
    const option = (name: string) =>
      settings.environment.find((option) => option.env === name);

    expect(option('PICSUR_DB_DATABASE')).toEqual({
      env: 'PICSUR_DB_DATABASE',
      value: env['PICSUR_DB_DATABASE'],
      set: true,
    });
    expect(option('PICSUR_PRODUCTION')).toEqual({
      env: 'PICSUR_PRODUCTION',
      value: 'true',
      set: true,
    });
    expect(option('PICSUR_DEMO')).toMatchObject({ value: 'false', set: false });
    // Secrets only say whether they are set
    expect(option('PICSUR_JWT_SECRET')).toEqual({
      env: 'PICSUR_JWT_SECRET',
      value: null,
      set: true,
    });
    expect(option('PICSUR_ENCRYPTION_KEY')).toMatchObject({
      value: null,
      set: false,
    });
    expect(option('PICSUR_DB_PASSWORD')?.value).toBeNull();
    expect(JSON.stringify(settings)).not.toContain(env['PICSUR_JWT_SECRET']);
  });

  it('moves the system settings of earlier versions over', async () => {
    // What earlier versions left: the system settings in a table of their
    // own, which this version moves when it first starts
    await db.query(
      `CREATE TABLE "e_sys_preference_backend" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "key" character varying NOT NULL UNIQUE, "value" character varying NOT NULL, PRIMARY KEY ("id"))`,
    );
    await db.query(
      `INSERT INTO "e_sys_preference_backend" ("key", "value") VALUES
        ('allow_editing', 'false'),
        ('jwt_expires_in', '2d'),
        ('remove_derivatives_after', '0s'),
        ('host_override', 'https://old.example.com'),
        ('bcrypt_strength', '10'),
        ('conversion_time_limit', '0'),
        ('tracking_url', ''),
        ('enable_tracking', 'true'),
        ('jwt_secret', 'a secret the database had, long enough for logins')`,
    );
    await db.query(
      `DELETE FROM "migrations" WHERE "name" = 'V070D1790915263104'`,
    );

    const restarted = await restart(admin);
    expect(restarted.restart_needed).toBe(false);
    expect(restarted.restart_error).toBeNull();
    expect(await storedValue('allow_editing')).toBe('false');
    expect(await storedValue('jwt_expiry')).toBe('2d');
    expect(await storedValue('remove_derivatives_after')).toBe('0');
    expect(await storedValue('host_override')).toBe('https://old.example.com');
    // Defaults were saved as well, those keep following the default
    expect(await storedValue('bcrypt_strength')).toBeNull();
    expect(await storedValue('conversion_time_limit')).toBeNull();
    expect(await storedValue('tracking_url')).toBeNull();
    expect(await storedValue('enable_tracking')).toBeNull();
    // The saved secret was a copy of PICSUR_JWT_SECRET, which still applies
    const secret = await db.query(
      `SELECT "value" FROM e_system_state_backend WHERE "key" = 'jwt_secret'`,
    );
    expect(secret.rows).toHaveLength(0);
    const table = await db.query(
      `SELECT to_regclass('e_sys_preference_backend') AS "table"`,
    );
    expect(table.rows[0].table).toBeNull();
    expect(serverLog()).toContain(
      'The system settings are server settings now: ',
    );

    // In use from the start, logins included
    expect(
      expectSuccess(await Client.guest().get('/api/info')).host_override,
    ).toBe('https://old.example.com');
    expectSuccess(await admin.get('/api/server/settings'));

    expectSuccess(
      await update(admin, {
        allow_editing: null,
        jwt_expiry: null,
        remove_derivatives_after: null,
        host_override: null,
      }),
    );
    expect((await getSettings(admin)).restart_needed).toBe(false);
  });

  it('applies changes when restarting', async () => {
    const changed = expectSuccess(
      await update(admin, { max_concurrent_conversions: '3' }),
    );
    expect(changed.restart_needed).toBe(true);
    expect(setting(changed, 'max_concurrent_conversions')).toMatchObject({
      value: '3',
      source: 'settings',
    });

    const restarted = await restart(admin);
    expect(restarted.restart_needed).toBe(false);
    expect(restarted.restart_error).toBeNull();
    expect(serverLog()).toContain('At most 3 conversions at once');

    // Logins survive restarts
    const { id } = await admin.uploadOk(await makePng());
    expect((await Client.guest().get(`/i/${id}.png`)).status).toBe(200);

    // Back to the default
    expect(
      expectSuccess(await update(admin, { max_concurrent_conversions: null }))
        .restart_needed,
    ).toBe(true);
    expect((await restart(admin)).restart_needed).toBe(false);
  });

  it('moves images with nothing to move', async () => {
    const storage = await migrate(admin);
    expect(storage.migration).toMatchObject({
      running: false,
      failed: 0,
      error: null,
    });
    for (const [location, count] of Object.entries(storage.files)) {
      if (location !== storage.driver) expect(count, location).toBe(0);
    }
  });

  describe.skipIf(!storageFromEnv)('with storage from the environment', () => {
    it('can change the storage here as well', async () => {
      const saved = expectSuccess(
        await update(admin, { storage_driver: 'database' }),
      );
      expect(setting(saved, 'storage_driver')).toMatchObject({
        value: 'database',
        saved: true,
        env_value: env['PICSUR_STORAGE_DRIVER'],
        env_set: true,
        source: 'settings',
      });
      expect(saved.restart_needed).toBe(true);

      const removed = expectSuccess(
        await update(admin, { storage_driver: null }),
      );
      expect(setting(removed, 'storage_driver').source).toBe('environment');
      expect(removed.restart_needed).toBe(false);
    });
  });

  describe.skipIf(storageFromEnv)('with storage set here', () => {
    it('needs a bucket to store images in S3', async () => {
      const res = await update(admin, { storage_driver: 's3' });
      expectFailure(res, 400, 'usrvalidation');
      expect(res.json.data.message).toContain('bucket');
    });

    const unreachable = {
      storage_driver: 's3',
      s3_endpoint: 'http://127.0.0.1:9',
      s3_bucket: 'picsur-unreachable',
      s3_force_path_style: 'true',
      s3_access_key_id: 'key',
      s3_secret_access_key: 'secret',
    };

    it('saves secrets encrypted', async () => {
      // Without a bucket nothing is tried out
      const saved = expectSuccess(
        await update(admin, {
          s3_access_key_id: 'e2e-key-id',
          s3_secret_access_key: 'e2e-secret-value',
        }),
      );
      expect(setting(saved, 's3_secret_access_key')).toMatchObject({
        value: null,
        set: true,
        source: 'settings',
        saved: true,
      });
      const stored = await storedValue('s3_secret_access_key');
      expect(stored).toMatch(/^enc:v1:db:/);
      expect(stored).not.toContain('e2e-secret-value');

      const removed = expectSuccess(
        await update(admin, {
          s3_access_key_id: null,
          s3_secret_access_key: null,
        }),
      );
      expect(setting(removed, 's3_secret_access_key').set).toBe(false);
      expect(removed.restart_needed).toBe(false);
    });

    it('only stores storage that works', async () => {
      const tested = await admin.post('/api/server/settings/test-storage', {
        values: unreachable,
        storage: 's3',
      });
      expectFailure(tested, 500, 'network');
      expect(tested.json.data.message).toContain(
        'Cannot access bucket "picsur-unreachable"',
      );

      expectFailure(await update(admin, unreachable), 500, 'network');
      const settings = await getSettings(admin);
      expect(setting(settings, 'storage_driver').source).toBe('default');
      expect(settings.restart_needed).toBe(false);
    });

    it('goes back to the previous settings when the new ones fail', async () => {
      // Settings that could not be saved through the api, except for the
      // credentials, which are saved encrypted
      const { s3_access_key_id, s3_secret_access_key, ...rest } = unreachable;
      expectSuccess(
        await update(admin, { s3_access_key_id, s3_secret_access_key }),
      );
      for (const [key, value] of Object.entries(rest)) {
        await db.query(
          'INSERT INTO e_server_setting_backend ("key", "value") VALUES ($1, $2)',
          [key, value],
        );
      }
      expect((await getSettings(admin)).restart_needed).toBe(true);

      const restarted = await restart(admin);
      expect(restarted.restart_error).toContain(
        'Cannot access bucket "picsur-unreachable"',
      );
      expect(restarted.restart_needed).toBe(false);
      expect(setting(restarted, 'storage_driver').source).toBe('default');
      const keys = (
        await db.query('SELECT "key" FROM e_server_setting_backend')
      ).rows.map((row) => row.key);
      for (const key of Object.keys(unreachable)) {
        expect(keys).not.toContain(key);
      }
      expect((await getStorage(admin)).driver).toBe('database');

      // A restart that works clears the error
      expect((await restart(admin)).restart_error).toBeNull();
    });

    describe('and a directory', () => {
      // Inside the container when testing the Docker image
      const directory = join(
        tmpdir(),
        `picsur-e2e-images-${randomBytes(4).toString('hex')}`,
      );

      afterAll(() => {
        rmSync(directory, { recursive: true, force: true });
      });

      it('needs a directory to store images on disk', async () => {
        const res = await update(admin, { storage_driver: 'filesystem' });
        expectFailure(res, 400, 'usrvalidation');
        expect(res.json.data.message).toContain('directory');

        const relative = await update(admin, { storage_path: 'images' });
        expectFailure(relative, 400, 'usrvalidation');
      });

      it('only stores directories that work', async () => {
        // A file, in the container as well
        const values = {
          storage_driver: 'filesystem',
          storage_path: '/etc/hostname',
        };
        const tested = await admin.post('/api/server/settings/test-storage', {
          values,
          storage: 'filesystem',
        });
        expectFailure(tested, 400, 'badrequest');
        expect(tested.json.data.message).toContain(
          '"/etc/hostname" is not a directory',
        );

        expectFailure(await update(admin, values), 400, 'badrequest');
        const settings = await getSettings(admin);
        expect(setting(settings, 'storage_driver').source).toBe('default');
        expect(settings.restart_needed).toBe(false);
      });

      it('moves images to a directory and back', async () => {
        const { id } = await admin.uploadOk(await makePng(), 'to-disk.png');
        const image = (await Client.guest().get(`/i/${id}.png`)).body;

        const values = {
          storage_driver: 'filesystem',
          storage_path: directory,
        };
        const tested = expectSuccess(
          await admin.post('/api/server/settings/test-storage', {
            values,
            storage: 'filesystem',
          }),
        );
        expect(tested).toMatchObject({
          driver: 'filesystem',
          location: directory,
          created: true,
        });
        // In a container, but not on a volume
        if (dockerImage === null) expect(tested.warning).toBeNull();
        else expect(tested.warning).toContain('is not on a volume');

        expectSuccess(await update(admin, values));
        await restart(admin);
        let storage = await getStorage(admin);
        expect(storage).toMatchObject({
          driver: 'filesystem',
          path: directory,
        });
        expect(storage.warning === null).toBe(dockerImage === null);

        const files = storage.files.database;
        expect(files).toBeGreaterThan(0);
        storage = await migrate(admin);
        expect(storage.migration).toMatchObject({
          target: 'filesystem',
          total: files,
          moved: files,
          failed: 0,
          error: null,
        });
        expect(storage.files).toMatchObject({ database: 0, filesystem: files });
        const served = await Client.guest().get(`/i/${id}.png`);
        expect(served.body.equals(image)).toBe(true);
        // Conversions are stored there as well
        expect((await Client.guest().get(`/i/${id}.webp?width=8`)).status).toBe(
          200,
        );
        expect((await getStorage(admin)).derivatives.filesystem).toBe(1);

        // What is in the directory would not be found anymore
        const moved = await update(admin, {
          storage_path: `${directory}-other`,
        });
        expectFailure(moved, 409, 'conflict');
        expect(moved.json.data.message).toContain(`"${directory}" still holds`);

        expectSuccess(await update(admin, { storage_driver: null }));
        await restart(admin);
        storage = await migrate(admin);
        expect(storage).toMatchObject({ driver: 'database', path: directory });
        expect(storage.files.filesystem).toBe(0);
        expect(storage.derivatives.filesystem).toBe(0);

        // Now the directory can go
        expectSuccess(await update(admin, { storage_path: null }));
        await restart(admin);
        expect(await getStorage(admin)).toMatchObject({
          driver: 'database',
          path: null,
          warning: null,
        });
        expect(
          (await Client.guest().get(`/i/${id}.png`)).body.equals(image),
        ).toBe(true);
      });
    });

    describe.skipIf(s3TestEnv === null)('and an S3 service', () => {
      const bucket = `picsur-e2e-settings-${randomBytes(4).toString('hex')}`;
      const nextBucket = `${bucket}-next`;
      const s3Settings = {
        s3_endpoint: s3TestEnv?.['PICSUR_S3_ENDPOINT'] ?? null,
        s3_region: s3TestEnv?.['PICSUR_S3_REGION'] ?? null,
        s3_force_path_style: s3TestEnv?.['PICSUR_S3_FORCE_PATH_STYLE'] ?? null,
        s3_access_key_id: s3TestEnv?.['PICSUR_S3_ACCESS_KEY_ID'] ?? null,
        s3_secret_access_key:
          s3TestEnv?.['PICSUR_S3_SECRET_ACCESS_KEY'] ?? null,
        s3_bucket: bucket,
      };

      afterAll(async () => {
        const s3 = new S3Client({
          region: s3Settings.s3_region ?? 'us-east-1',
          endpoint: s3Settings.s3_endpoint ?? undefined,
          forcePathStyle: s3Settings.s3_force_path_style === 'true',
          credentials: {
            accessKeyId: s3Settings.s3_access_key_id ?? '',
            secretAccessKey: s3Settings.s3_secret_access_key ?? '',
          },
        });
        for (const Bucket of [bucket, nextBucket]) {
          try {
            const list = await s3.send(new ListObjectsV2Command({ Bucket }));
            const keys = (list.Contents ?? []).map((o) => ({ Key: o.Key }));
            if (keys.length > 0) {
              await s3.send(
                new DeleteObjectsCommand({
                  Bucket,
                  Delete: { Objects: keys },
                }),
              );
            }
            await s3.send(new DeleteBucketCommand({ Bucket }));
          } catch {
            // It was not created
          }
        }
        s3.destroy();
      });

      it('moves images to a bucket and back', async () => {
        const { id } = await admin.uploadOk(await makePng(), 'moving.png');
        const image = (await Client.guest().get(`/i/${id}.png`)).body;

        const tested = expectSuccess(
          await admin.post('/api/server/settings/test-storage', {
            values: { ...s3Settings, storage_driver: 's3' },
            storage: 's3',
          }),
        );
        expect(tested).toEqual({
          driver: 's3',
          location: bucket,
          created: true,
          warning: null,
        });

        expectSuccess(
          await update(admin, { ...s3Settings, storage_driver: 's3' }),
        );
        await restart(admin);

        let storage = await getStorage(admin);
        expect(storage).toMatchObject({ driver: 's3', bucket });
        expect(storage.files.database).toBeGreaterThan(0);

        // The command line tool uses the same settings
        const status = await cli(['storage', 'status']);
        expect(status.output).toContain('New images are stored in: s3');

        const files = storage.files.database;
        storage = await migrate(admin);
        expect(storage.migration).toMatchObject({
          target: 's3',
          total: files,
          moved: files,
          failed: 0,
          stopped: false,
          error: null,
        });
        expect(storage.files.database).toBe(0);
        const served = await Client.guest().get(`/i/${id}.png`);
        expect(served.status).toBe(200);
        expect(served.body.equals(image)).toBe(true);

        // What is in the bucket would not be found anymore
        const moved = await update(admin, { s3_bucket: `${bucket}-other` });
        expectFailure(moved, 409, 'conflict');
        expect(moved.json.data.message).toContain(`"${bucket}" still holds`);

        expectSuccess(await update(admin, { storage_driver: null }));
        await restart(admin);
        storage = await migrate(admin);
        expect(storage).toMatchObject({ driver: 'database', bucket });
        expect(storage.files.s3).toBe(0);
        expect(storage.derivatives.s3).toBe(0);

        // Now the bucket can go
        const removed = expectSuccess(
          await update(
            admin,
            Object.fromEntries(Object.keys(s3Settings).map((k) => [k, null])),
          ),
        );
        expect(removed.restart_needed).toBe(true);
        await restart(admin);
        expect((await getStorage(admin)).bucket).toBeNull();
        expect(
          (await Client.guest().get(`/i/${id}.png`)).body.equals(image),
        ).toBe(true);
      });

      it('does not restart away from a bucket that got used', async () => {
        expectSuccess(
          await update(admin, { ...s3Settings, storage_driver: 's3' }),
        );
        await restart(admin);
        expect((await getStorage(admin)).files.s3).toBe(0);

        // Nothing is stored in the bucket yet, so it can still change
        expectSuccess(await update(admin, { s3_bucket: nextBucket }));
        // But then an image is stored in it before restarting
        const { id } = await admin.uploadOk(await makePng());
        const refused = await admin.post('/api/server/restart');
        expectFailure(refused, 409, 'conflict');
        expect(refused.json.data.message).toContain(
          `"${bucket}" still holds 1 image file`,
        );

        // Back to how it was
        expectSuccess(await admin.post('/api/image/delete', { ids: [id] }));
        expectSuccess(
          await update(
            admin,
            Object.fromEntries(
              ['storage_driver', ...Object.keys(s3Settings)].map((k) => [
                k,
                null,
              ]),
            ),
          ),
        );
        await restart(admin);
        expect(await getStorage(admin)).toMatchObject({
          driver: 'database',
          bucket: null,
        });
      });

      it('moves images from a directory to a bucket', async () => {
        const directory = join(
          tmpdir(),
          `picsur-e2e-images-${randomBytes(4).toString('hex')}`,
        );
        try {
          const { id } = await admin.uploadOk(await makePng(), 'across.png');
          const image = (await Client.guest().get(`/i/${id}.png`)).body;

          expectSuccess(
            await update(admin, {
              storage_driver: 'filesystem',
              storage_path: directory,
            }),
          );
          await restart(admin);
          let storage = await migrate(admin);
          const files = storage.files.filesystem;
          expect(files).toBeGreaterThan(0);
          expect(storage.files.database).toBe(0);

          expectSuccess(
            await update(admin, { ...s3Settings, storage_driver: 's3' }),
          );
          await restart(admin);
          storage = await migrate(admin);
          expect(storage.migration).toMatchObject({
            target: 's3',
            total: files,
            moved: files,
            failed: 0,
          });
          expect(storage.files).toMatchObject({
            database: 0,
            filesystem: 0,
            s3: files,
          });
          const served = await Client.guest().get(`/i/${id}.png`);
          expect(served.body.equals(image)).toBe(true);

          // Back to how it was
          expectSuccess(await update(admin, { storage_driver: null }));
          await restart(admin);
          storage = await migrate(admin);
          expect(storage.files).toMatchObject({ s3: 0, filesystem: 0 });
          expectSuccess(
            await update(
              admin,
              Object.fromEntries(
                ['storage_path', ...Object.keys(s3Settings)].map((k) => [
                  k,
                  null,
                ]),
              ),
            ),
          );
          await restart(admin);
          expect(await getStorage(admin)).toMatchObject({
            driver: 'database',
            bucket: null,
            path: null,
          });
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      });
    });
  });
});
