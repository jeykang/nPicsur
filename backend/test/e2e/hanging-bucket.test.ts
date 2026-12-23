import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  Client,
  createUser,
  expectFailure,
  expectSuccess,
} from './helpers/client.js';
import { FakeBucket } from './helpers/fake-bucket.js';
import { makePng } from './helpers/images.js';
import { restart, update } from './helpers/settings.js';

const storageFromEnv = Object.keys(inject('serverEnv')).some(
  (key) => key === 'PICSUR_STORAGE_DRIVER' || key.startsWith('PICSUR_S3_'),
);
// More than the server has database connections
const Uploads = 15;

// Object storage is reached over the network, and can stop answering at any
// moment without closing connections
describe.skipIf(storageFromEnv)('a bucket that stops answering', () => {
  const bucket = new FakeBucket();
  let admin: Client;
  // Uploaded before, so it is in the database
  let earlier: string;
  let uploader: Awaited<ReturnType<typeof createUser>>;

  beforeAll(async () => {
    await bucket.start();
    admin = await Client.admin();
    earlier = (await admin.uploadOk(await makePng())).id;
    expectSuccess(
      await update(admin, { ...bucket.settings, storage_driver: 's3' }),
    );
    await restart(admin);
    uploader = await createUser(admin);
  });

  afterAll(async () => {
    bucket.recover();
    // The bucket has to be empty to stop using it, also when a test failed
    await admin.post('/api/user/delete', { id: uploader.id });
    expectSuccess(
      await update(admin, {
        ...Object.fromEntries(
          Object.keys(bucket.settings).map((key) => [key, null]),
        ),
        storage_driver: null,
      }),
    );
    await restart(admin);
    await bucket.stop();
  });

  it('only holds up what needs the bucket', async () => {
    const { client, username, password } = uploader;
    const image = await makePng();

    bucket.hang();
    const uploads = Array.from({ length: Uploads }, () => client.upload(image));
    await expect
      .poll(() => bucket.waiting.length, { timeout: 10_000 })
      .toBe(Uploads);

    const guest = Client.guest();
    expectSuccess(await guest.get('/api/info'));
    expect((await guest.get(`/i/${earlier}.png`)).status).toBe(200);
    await Client.user(username, password);

    // Uploads are finished once it answers
    bucket.recover();
    const ids = (await Promise.all(uploads)).map(
      (upload) => expectSuccess(upload).id,
    );
    expect(new Set(ids).size).toBe(Uploads);
    for (const id of ids) {
      expect((await guest.get(`/i/${id}.png`)).body.equals(image)).toBe(true);
    }

    expectSuccess(await client.post('/api/image/delete', { ids }));
    expect(bucket.objects.size).toBe(0);
  });

  it('keeps nothing of an upload whose user is deleted meanwhile', async () => {
    const { client, id } = await createUser(admin);

    bucket.hang();
    const upload = client.upload(await makePng());
    await expect.poll(() => bucket.waiting.length, { timeout: 10_000 }).toBe(1);
    expectSuccess(await admin.post('/api/user/delete', { id }));

    bucket.recover();
    expectFailure(await upload, 404, 'notfound');
    expect(bucket.objects.size).toBe(0);
  });
});
