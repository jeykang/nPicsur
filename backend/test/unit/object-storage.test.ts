import { randomBytes } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { StorageDriver } from 'picsur-shared/dist/dto/storage-driver.enum';
import { HasFailed, ThrowIfFailed } from 'picsur-shared/dist/types/failable';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectStorageService } from '../../src/collections/object-storage/object-storage.service.js';
import { StorageConfigService } from '../../src/config/early/storage.config.service.js';
import { FakeBucket } from '../e2e/helpers/fake-bucket.js';

const Megabyte = 1024 * 1024;

describe('storing images in a bucket', () => {
  let bucket: FakeBucket;
  let storage: ObjectStorageService;

  beforeEach(async () => {
    bucket = new FakeBucket();
    await bucket.start();
    const { settings } = bucket;
    const config = {
      getS3Config: () => ({
        endpoint: settings.s3_endpoint,
        bucket: settings.s3_bucket,
        region: 'us-east-1',
        prefix: '',
        forcePathStyle: true,
        accessKeyId: settings.s3_access_key_id,
        secretAccessKey: settings.s3_secret_access_key,
      }),
      getDriver: () => StorageDriver.S3,
    } as unknown as StorageConfigService;
    storage = new ObjectStorageService(config);

    // Only the clock is not real, requests are
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    storage.onApplicationShutdown();
    await bucket.stop();
  });

  const requestsWaiting = (amount: number) =>
    vi.waitFor(() => expect(bucket.waiting).toHaveLength(amount));

  it('stores, reads, lists and deletes', async () => {
    const data = randomBytes(3 * Megabyte);
    const id = '0b6f0bb5-3b3f-4a6e-9f55-8a4b1d0c1e2f';
    const key = storage.derivativeKey(id, 'small');
    expect(await storage.put(key, data, 'image/png')).toBe(true);
    expect(data.equals(ThrowIfFailed(await storage.get(key)))).toBe(true);
    const { stream } = ThrowIfFailed(await storage.getStream(key));
    expect(data.equals(await buffer(stream))).toBe(true);
    expect(ThrowIfFailed(await storage.listImageObjects(id))).toMatchObject([
      { key },
    ]);
    expect(await storage.deleteImages([id])).toBe(true);
    expect(bucket.objects.size).toBe(0);
  });

  it('gives up on a bucket that does not answer', async () => {
    bucket.hang();
    const requests = [
      storage.ensureBucket(),
      storage.get('image'),
      storage.getStream('image'),
      storage.delete(['image']),
      storage.listImageIds(),
      storage.listImageObjects('image'),
    ];
    await requestsWaiting(requests.length);

    await vi.advanceTimersByTimeAsync(60_000);
    for (const result of await Promise.all(requests)) {
      if (!HasFailed(result)) throw new Error('Did not fail');
      expect(result.getDebugMessage()).toBe(
        'The bucket did not answer within 60 seconds',
      );
    }
    // And does not try again
    expect(bucket.waiting).toHaveLength(requests.length);
  });

  it('gives large uploads more time', async () => {
    bucket.hang();
    let done = false;
    const upload = storage
      .put('image', randomBytes(8 * Megabyte), 'image/png')
      .finally(() => (done = true));
    await requestsWaiting(1);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(HasFailed(await upload)).toBe(true);
  });

  it('lets visitors take their time to download', async () => {
    // More than fits in the buffers in between
    const data = randomBytes(16 * Megabyte);
    await storage.put('image', data, 'image/png');
    const { stream } = ThrowIfFailed(await storage.getStream('image'));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(data.equals(await buffer(stream))).toBe(true);
  });
});
