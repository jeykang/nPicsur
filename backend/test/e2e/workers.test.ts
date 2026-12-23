import { Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import type { Failable } from 'picsur-shared/dist/types/failable';
import sharp, { type Sharp } from 'sharp';
import { afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import type {
  ConvertOptions,
  ImageWorker,
} from '../../dist/workers/image-worker.js';
import type { ImageWorkerPool } from '../../dist/workers/image-worker.pool.js';
import {
  makeAnimatedGif,
  makeAnimatedWebp,
  makeJpeg,
  makePng,
} from './helpers/images.js';

// The conversion workers of the compiled backend, without a server around
// them. Loaded when the tests run, the Docker image has its backend inside the
// container and these tests are skipped for it.

let HasFailed: typeof import('picsur-shared/dist/types/failable').HasFailed;
let WorkerPath: string;

// Remembers which workers conversions ran in
interface TestPool extends ImageWorkerPool {
  readonly used: ImageWorker[];
}
let TestPool: new () => TestPool;

function convert(
  pool: ImageWorkerPool,
  image: Buffer,
  request: {
    from?: string;
    to?: string;
    options?: ConvertOptions;
    memoryLimit?: number;
    timeout?: number;
  } = {},
): Promise<Failable<Buffer>> {
  return pool.convert(
    image,
    {
      from: request.from ?? 'image:png',
      to: request.to ?? 'image:webp',
      options: request.options ?? { width: 32 },
    },
    { time: request.timeout ?? 15_000, memory: request.memoryLimit ?? 512 },
  );
}

function exited(worker: ImageWorker): Promise<void> {
  if (!worker.isRunning) return Promise.resolve();
  return new Promise((resolve) => worker.process.once('exit', () => resolve()));
}

let pools: TestPool[] = [];
function newPool() {
  const pool = new TestPool();
  pools.push(pool);
  return pool;
}

beforeAll(async () => {
  if (inject('dockerImage') !== null) return;
  Logger.overrideLogger(['error']);

  ({ HasFailed } = await import('picsur-shared/dist/types/failable'));
  ({ WorkerPath } = await import('../../dist/workers/image-worker.js'));
  const { ImageWorkerPool } =
    await import('../../dist/workers/image-worker.pool.js');
  TestPool = class extends ImageWorkerPool {
    public readonly used: ImageWorker[] = [];

    public override async acquire(memoryLimit: number, timeout: number) {
      const worker = await super.acquire(memoryLimit, timeout);
      if (!HasFailed(worker)) this.used.push(worker);
      return worker;
    }
  };
});

afterEach(() => {
  for (const pool of pools) pool.onApplicationShutdown();
  pools = [];
});

describe.skipIf(inject('dockerImage') !== null)('conversion workers', () => {
  it('convert one image after another', async () => {
    const pool = newPool();
    const image = await makePng();
    for (let i = 0; i < 3; i++) {
      const result = await convert(pool, image);
      if (HasFailed(result)) throw result;
      expect((await sharp(result).metadata()).width).toBe(32);
    }
    expect(pool.used).toHaveLength(3);
    expect(new Set(pool.used)).toEqual(new Set([pool.used[0]]));
  });

  it('are replaced when a conversion fails', async () => {
    const pool = newPool();
    const broken = await convert(pool, Buffer.from('not an image at all'));
    expect(HasFailed(broken)).toBe(true);
    await exited(pool.used[0]);

    const result = await convert(pool, await makePng());
    expect(HasFailed(result)).toBe(false);
    expect(pool.used[1]).not.toBe(pool.used[0]);
  });

  it('are stopped when a conversion takes too long', async () => {
    const pool = newPool();
    // Started beforehand, so the short time limit is all for the conversion
    expect(HasFailed(await convert(pool, await makePng()))).toBe(false);

    const noise = await sharp({
      create: {
        width: 1500,
        height: 1500,
        channels: 3,
        background: '#000',
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .png()
      .toBuffer();
    const slow = await convert(pool, noise, {
      timeout: 100,
      to: 'image:avif',
      options: {},
    });
    expect(HasFailed(slow) && slow.getDebugMessage()).toContain('took longer');
    expect(pool.used[1]).toBe(pool.used[0]);
    await exited(pool.used[1]);

    expect(HasFailed(await convert(pool, await makePng()))).toBe(false);
  });

  it.runIf(process.platform === 'linux')(
    'cannot use more memory than allowed',
    async () => {
      const pool = newPool();
      // Flipping needs the whole image in memory, 48 MB here
      const big = await sharp({
        create: { width: 4000, height: 4000, channels: 3, background: '#f80' },
      })
        .png()
        .toBuffer();

      const flip = { to: 'image:png', options: { flipy: true } };
      const limited = await convert(pool, big, { ...flip, memoryLimit: 16 });
      expect(HasFailed(limited)).toBe(true);
      await exited(pool.used[0]);

      const allowed = await convert(pool, big, { ...flip, memoryLimit: 256 });
      if (HasFailed(allowed)) throw allowed;
      expect((await sharp(allowed).metadata()).width).toBe(4000);
    },
  );

  it.runIf(process.platform === 'linux')(
    'can be allowed more than 2 GB of memory',
    async () => {
      const pool = newPool();
      const worker = await pool.acquire(4096, 15_000);
      if (HasFailed(worker)) throw worker;

      const limits = readFileSync(`/proc/${worker.process.pid}/limits`, 'utf8');
      const soft = Number(/^Max data size\s+(\d+)/m.exec(limits)?.[1]);
      // On top of what the worker already uses
      expect(soft).toBeGreaterThan(4096e6);
      expect(soft).toBeLessThan(2 * 4096e6);
      pool.stop(worker);
    },
  );

  it('are replaced when they hold on to a lot of memory', async () => {
    const pool = newPool();
    const grown = await pool.acquire(512, 15_000);
    if (HasFailed(grown)) throw grown;
    pool.release(grown, 400e6);
    await exited(grown);

    const kept = await pool.acquire(512, 15_000);
    if (HasFailed(kept)) throw kept;
    expect(kept).not.toBe(grown);
    pool.release(kept, 20e6);
    expect(kept.isRunning).toBe(true);
    expect(await pool.acquire(512, 15_000)).toBe(kept);
    pool.stop(kept);
  });

  it('only take conversions with the same memory limit', async () => {
    const pool = newPool();
    const worker = await pool.acquire(512, 15_000);
    if (HasFailed(worker)) throw worker;
    pool.release(worker, 0);

    const other = await pool.acquire(256, 15_000);
    if (HasFailed(other)) throw other;
    expect(other).not.toBe(worker);
    pool.stop(other);
  });

  it('are replaced when they stop while getting an image', async () => {
    const pool = newPool();
    expect(HasFailed(await convert(pool, await makePng()))).toBe(false);

    // More than fits in the pipe to the worker, so some of it is left to send
    const result = convert(pool, Buffer.alloc(50_000_000));
    pool.used[0].process.kill('SIGKILL');
    const stopped = await result;
    expect(HasFailed(stopped) && stopped.getDebugMessage()).toContain(
      'signal SIGKILL',
    );
    expect(pool.used).toHaveLength(2);

    expect(HasFailed(await convert(pool, await makePng()))).toBe(false);
  });

  it.runIf(process.platform === 'linux')(
    'only get settings for libvips from the environment',
    async () => {
      vi.stubEnv('PICSUR_DB_PASSWORD', 'secret');
      vi.stubEnv('VIPS_CONCURRENCY', '1');
      const worker = await newPool().acquire(512, 15_000);
      vi.unstubAllEnvs();
      if (HasFailed(worker)) throw worker;

      const { pid } = worker.process;
      const environment = readFileSync(`/proc/${pid}/environ`, 'utf8');
      expect(environment.split('\0').filter(Boolean).sort()).toEqual([
        'MEMORY_LIMIT_MB=512',
        'VIPS_CONCURRENCY=1',
      ]);
    },
  );

  it('stop when Picsur stops', async () => {
    const pool = newPool();
    expect(HasFailed(await convert(pool, await makePng()))).toBe(false);
    const idle = pool.used[0];
    expect(idle.isRunning).toBe(true);

    pool.onApplicationShutdown();
    await exited(idle);
    expect(HasFailed(await pool.acquire(512, 15_000))).toBe(true);

    // And on their own when Picsur is gone without stopping them
    const orphan = await newPool().acquire(512, 15_000);
    if (HasFailed(orphan)) throw orphan;
    orphan.process.stdin?.end();
    await exited(orphan);
    expect(orphan.process.exitCode).toBe(0);
  });

  // Workers do the same with an image as sharp, which Picsur used before. The
  // files can only be the same when both use the same libvips, and not one that
  // is installed on the system.
  it('convert images like sharp', async ({ skip }) => {
    if (!readFileSync(WorkerPath).includes('sharp-libvips')) skip();
    const pool = newPool();
    const [png, jpeg] = [await makePng(300, 200), await makeJpeg(1200, 900)];
    const gif = makeAnimatedGif(3, 60, 40);
    const webp = await makeAnimatedWebp();
    // Both sideways and with another way to store colours
    const photo = await sharp(jpeg)
      .withIccProfile('p3')
      .withExif({ IFD0: { Orientation: '6' } })
      .jpeg()
      .toBuffer();
    const cmyk = await sharp(jpeg).toColourspace('cmyk').jpeg().toBuffer();
    const deep = await sharp(png).toColourspace('rgb16').png().toBuffer();
    // With an alpha channel, like the PNG they are made from
    const grey = await sharp(png).toColourspace('b-w').png().toBuffer();
    const frames = await sharp(await sharp(png).raw().toBuffer(), {
      animated: true,
      raw: { width: 300, height: 200, channels: 4, pageHeight: 100 },
    })
      .webp({ lossless: true })
      .toBuffer();

    const cubic = { kernel: 'cubic', fit: 'fill' } as const;
    const cases: [Buffer, string, string, ConvertOptions, Sharp][] = [
      [png, 'image:png', 'image:png', {}, sharp(png).png()],
      [
        png,
        'image:png',
        'image:webp',
        { width: 100, height: 100, quality: 50 },
        sharp(png).resize(100, 100, cubic).webp({ quality: 50 }),
      ],
      [
        jpeg,
        'image:jpeg',
        'image:jpeg',
        { width: 240 },
        sharp(jpeg).resize(240, null, { kernel: 'cubic' }).jpeg(),
      ],
      [
        photo,
        'image:jpeg',
        'image:webp',
        { height: 500, greyscale: true },
        sharp(photo)
          .autoOrient()
          .resize(null, 500, { kernel: 'cubic' })
          .greyscale()
          .webp(),
      ],
      [
        photo,
        'image:jpeg',
        'image:tiff',
        { rotate: 90, flipx: true },
        sharp(await sharp(photo).autoOrient().png().toBuffer())
          .flop()
          .rotate(90)
          .tiff(),
      ],
      [cmyk, 'image:jpeg', 'image:png', {}, sharp(cmyk).png()],
      [
        deep,
        'image:png',
        'image:avif',
        { noalpha: true, negative: true },
        sharp(deep).removeAlpha().negate({ alpha: false }).avif(),
      ],
      [
        png,
        'image:png',
        'image:webp',
        { width: 100, negative: true },
        sharp(png)
          .resize(100, null, { kernel: 'cubic' })
          .negate({ alpha: false })
          .webp(),
      ],
      [
        grey,
        'image:png',
        'image:jpeg',
        { negative: true },
        sharp(grey).negate({ alpha: false }).jpeg(),
      ],
      [
        frames,
        'anim:webp',
        'anim:webp',
        { negative: true },
        sharp(frames, { animated: true }).negate({ alpha: false }).webp(),
      ],
      [
        gif,
        'anim:gif',
        'anim:webp',
        { width: 30 },
        sharp(gif, { animated: true })
          .resize(30, null, { kernel: 'cubic' })
          .webp(),
      ],
      [
        webp,
        'anim:webp',
        'anim:gif',
        { negative: true },
        sharp(webp, { animated: true })
          .negate({ alpha: false })
          .gif({ effort: 4 }),
      ],
    ];
    for (const [image, from, to, options, expected] of cases) {
      const result = await convert(pool, image, { from, to, options });
      if (HasFailed(result)) throw result;
      expect(
        result.equals(await expected.toBuffer()),
        `${from} to ${to} with ${JSON.stringify(options)}`,
      ).toBe(true);
    }
  });
});
