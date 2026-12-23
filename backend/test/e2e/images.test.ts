import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  Client,
  createUser,
  expectFailure,
  expectSuccess,
} from './helpers/client.js';
import {
  convertTo,
  makeAnimatedGif,
  makeAnimatedWebp,
  makeHevcHeic,
  makeJpeg,
  makePng,
  makeSolidPng,
  makeSolidWebp,
  metadata,
  withPngOrientation,
  withWebpOrientation,
} from './helpers/images.js';
import { update } from './helpers/settings.js';

describe('image upload and retrieval', () => {
  let admin: Client;
  let user: Awaited<ReturnType<typeof createUser>>;
  let png: Buffer;
  let imageId: string;

  beforeAll(async () => {
    admin = await Client.admin();
    user = await createUser(admin);
    png = await makePng(64, 48);
    imageId = (await user.client.uploadOk(png, 'holiday.final.png')).id;
  });

  it('returns the new image, with a delete key', async () => {
    const res = await user.client.upload(png, 'another.png');
    const image = expectSuccess(res);
    expect(image.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(image.user_id).toBe(user.id);
    // The extension is stripped from the name
    expect(image.file_name).toBe('another');
    expect(image.expires_at).toBeNull();
    expect(image.delete_key).toMatch(/^[a-zA-Z0-9]{32}$/);
  });

  it('says where the new image can be found', async () => {
    const base = inject('baseUrl');
    const image = expectSuccess(await user.client.upload(png, 'linked.png'));
    expect(image.short_id).toBe(
      Buffer.from(image.id.replaceAll('-', ''), 'hex').toString('base64url'),
    );
    expect(image.links).toEqual({
      view: `${base}/view/${image.short_id}`,
      image: `${base}/i/${image.short_id}.png`,
      delete: `${base}/api/image/delete/${image.id}/${image.delete_key}`,
    });
    const served = await Client.guest().get(
      image.links.image.slice(base.length),
    );
    expect(served.headers.get('content-type')).toBe('image/png');

    // Formats browsers do not show are converted for the link
    const tiff = expectSuccess(
      await user.client.upload(await convertTo(png, 'tiff'), 'scan.tiff'),
    );
    expect(tiff.links.image).toBe(`${base}/i/${tiff.short_id}.jpg`);
    const animation = expectSuccess(
      await user.client.upload(await makeAnimatedWebp(), 'moving.webp'),
    );
    expect(animation.links.image).toBe(`${base}/i/${animation.short_id}.webp`);

    // At the public address when it is set
    try {
      for (const publicBase of [
        'https://img.example.com',
        'https://img.example.com/apps/picsur',
      ]) {
        expectSuccess(await update(admin, { host_override: `${publicBase}/` }));
        // The frontend builds image and album links from this address too.
        const info = expectSuccess(await Client.guest().get('/api/info'));
        expect(info.host_override).toBe(publicBase);
        const linked = expectSuccess(await user.client.upload(png));
        expect(linked.links).toEqual({
          view: `${publicBase}/view/${linked.short_id}`,
          image: `${publicBase}/i/${linked.short_id}.png`,
          delete: `${publicBase}/api/image/delete/${linked.id}/${linked.delete_key}`,
        });
      }
    } finally {
      expectSuccess(await update(admin, { host_override: null }));
    }
  });

  it('serves the same image, metadata and validators at old and short URLs', async () => {
    const { id, short_id } = await user.client.uploadOk(png);
    const guest = Client.guest();
    const suffix = '.webp?width=32&shrinkonly=yes';
    const old = await guest.get(`/i/${id}${suffix}`);
    const path = `/i/${short_id}${suffix}`;
    const current = await guest.get(path, { manualRedirect: true });
    expect(current.status).toBe(200);
    expect(current.body.equals(old.body)).toBe(true);
    expect((await metadata(current.body)).width).toBe(32);
    const etag = old.headers.get('etag')!;
    expect(current.headers.get('etag')).toBe(etag);
    const cached = await guest.head(path, {
      headers: { 'If-None-Match': etag },
    });
    expect(cached.status).toBe(304);
    const meta = expectSuccess(await guest.get(`/i/meta/${short_id}`));
    expect(meta.image.id).toBe(id);
    expect(meta.image).not.toHaveProperty('delete_key');
  });

  it('requires viewing permission with either kind of link', async () => {
    const { id, short_id } = await user.client.uploadOk(png);
    const guest = Client.guest();
    const { permissions } = expectSuccess(
      await admin.post('/api/roles/info', { name: 'guest' }),
    );
    try {
      expectSuccess(
        await admin.post('/api/roles/update', {
          name: 'guest',
          permissions: permissions.filter((p: string) => p !== 'image-view'),
        }),
      );
      for (const token of [id, short_id]) {
        expect((await guest.get(`/i/${token}.png`)).status).toBe(403);
        expect((await guest.get(`/i/meta/${token}`)).status).toBe(403);
      }
    } finally {
      expectSuccess(
        await admin.post('/api/roles/update', { name: 'guest', permissions }),
      );
    }
  });

  it('only strips the last extension', async () => {
    const meta = expectSuccess(await user.client.get(`/i/meta/${imageId}`));
    expect(meta.image.file_name).toBe('holiday.final');
  });

  it('shortens long names, and leaves out what cannot be stored', async () => {
    // Would cut the emoji in half
    const name = 'x'.repeat(254) + '🌴' + 'y'.repeat(100_000) + '.png';
    const long = await user.client.uploadOk(png, name);
    expect(long.file_name).toBe('x'.repeat(254));

    const raw = Buffer.concat([
      Buffer.from('--picsur\r\nContent-Disposition: form-data; name="image"; '),
      Buffer.from("filename*=UTF-8''with%00nul.png\r\n\r\n"),
      png,
      Buffer.from('\r\n--picsur--\r\n'),
    ]);
    const nul = await user.client.request('POST', '/api/image/upload', {
      headers: { 'Content-Type': 'multipart/form-data; boundary=picsur' },
      raw,
    });
    expect(expectSuccess(nul).file_name).toBe('withnul');
  });

  it('does not let guests upload by default', async () => {
    expectFailure(await Client.guest().upload(png), 403, 'permission');
  });

  it('refuses files that are not images', async () => {
    const res = await user.client.upload(
      Buffer.from('this is not an image, just some text'),
      'notes.txt',
    );
    expect(res.json.success).toBe(false);
    expect(res.status).toBe(400);
  });

  it('refuses files over the size limit', async () => {
    // Random pixels don't compress, so this stays over the limit
    const height = Math.ceil(inject('maxFileSize') / 3000) + 1;
    const big = await sharp(randomBytes(1000 * height * 3), {
      raw: { width: 1000, height, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(big.length).toBeGreaterThan(inject('maxFileSize'));

    const res = await user.client.upload(big, 'big.png');
    expect(res.json.success).toBe(false);
    expect(res.status).toBe(400);
  });

  it('refuses requests without a file', async () => {
    const res = await user.client.request('POST', '/api/image/upload', {
      form: new FormData(),
    });
    expect(res.json.success).toBe(false);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it('serves image metadata', async () => {
    const meta = expectSuccess(await Client.guest().get(`/i/meta/${imageId}`));
    expect(meta.image.id).toBe(imageId);
    expect(meta.image).not.toHaveProperty('delete_key');
    // Only who uploaded it, not their roles
    expect(meta.user).toEqual({ id: user.id, username: user.username });
    // Kept as it was uploaded
    expect(meta.fileTypes).toEqual({ master: 'image:png' });
  });

  it.each([
    ['png', 'image/png', 'png'],
    ['jpg', 'image/jpeg', 'jpeg'],
    ['webp', 'image/webp', 'webp'],
    ['gif', 'image/gif', 'gif'],
    ['tiff', 'image/tiff', 'tiff'],
    ['avif', 'image/avif', 'heif'],
  ])('converts to %s', async (ext, mime, sharpFormat) => {
    const res = await Client.guest().get(`/i/${imageId}.${ext}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(mime);
    const meta = await metadata(res.body);
    expect(meta.format).toBe(sharpFormat);
    expect(meta.width).toBe(64);
    expect(meta.height).toBe(48);
  });

  it.each([
    ['qoi', 'image/x-qoi', 'qoif'],
    ['bmp', 'image/bmp', 'BM'],
  ])('converts to %s', async (ext, mime, magic) => {
    const res = await Client.guest().get(`/i/${imageId}.${ext}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(mime);
    expect(res.body.subarray(0, magic.length).toString('latin1')).toBe(magic);
  });

  // Formats that Picsur reads and writes itself, which are read back the same
  it.each([
    ['tga', 'image/x-tga'],
    ['ico', 'image/x-icon'],
    ['apng', 'image/apng'],
  ])('converts to %s, and reads it back', async (ext, mime) => {
    const res = await Client.guest().get(`/i/${imageId}.${ext}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(mime);

    const copy = await user.client.uploadOk(res.body, `copy.${ext}`);
    const back = await Client.guest().get(`/i/${copy.id}.png`);
    const [served, source] = await Promise.all(
      [back.body, png].map((image) => sharp(image).raw().toBuffer()),
    );
    expect(served.equals(source)).toBe(true);
  });

  // These need a libvips with every codec, which the Docker image has
  describe.runIf(inject('fullCodecs'))('with every codec', () => {
    it.each([
      ['heif', 'image/heic'],
      ['jxl', 'image/jxl'],
      ['jp2', 'image/jp2'],
    ])('converts to %s', async (ext, mime) => {
      const res = await Client.guest().get(`/i/${imageId}.${ext}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(mime);

      // Sharp's own builds cannot read these, so the server checks them
      const copy = await user.client.uploadOk(res.body, `copy.${ext}`);
      const png = await Client.guest().get(`/i/${copy.id}.png`);
      expect(png.status).toBe(200);
      const meta = await metadata(png.body);
      expect(meta.width).toBe(64);
      expect(meta.height).toBe(48);
    });

    it('reads HEIC photos', async () => {
      const heic = await user.client.uploadOk(makeHevcHeic(), 'photo.heic');
      const res = await Client.guest().get(`/i/${heic.id}.png`);
      expect(res.status).toBe(200);

      const { data, info } = await sharp(res.body)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([64, 48]);
      // The pixel at (32, 24) was (128, 120, 128) before compression
      const i = (24 * 64 + 32) * info.channels;
      const pixel = [data[i], data[i + 1], data[i + 2]];
      [128, 120, 128].forEach((expected, channel) =>
        expect(Math.abs(pixel[channel] - expected)).toBeLessThan(12),
      );
    });
  });

  it('keeps the pixels intact in lossless formats', async () => {
    const res = await Client.guest().get(`/i/${imageId}.png`);
    const served = await sharp(res.body).raw().toBuffer();
    const source = await sharp(png).raw().toBuffer();
    expect(served.equals(source)).toBe(true);
  });

  it('answers HEAD requests with the right type', async () => {
    const res = await Client.guest().head(`/i/${imageId}.webp`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
  });

  it('serves images cross origin and cacheable', async () => {
    const res = await Client.guest().get(`/i/${imageId}.png`, {
      headers: { Origin: 'https://example.com' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cross-origin-resource-policy')).toBe(
      'cross-origin',
    );
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
  });

  it('rejects malformed image ids', async () => {
    for (const path of [
      '/i/Ej5FZ-ibQtOkVkJmFBdAAB.png',
      '/i/meta/Ej5FZ-ibQtOkVkJmFBdAAB',
      '/i/Ej5FZ-ibQtOkVkJmFBdAAA.jpg.png',
    ]) {
      expectFailure(await Client.guest().get(path), 400, 'usrvalidation');
    }
    expectFailure(
      await Client.guest().get('/i/not-an-id.png'),
      400,
      'usrvalidation',
    );
    expectFailure(
      await Client.guest().get(`/i/${imageId}.exe`),
      400,
      'usrvalidation',
    );
    expectFailure(
      await Client.guest().get('/i/meta/not-an-id'),
      400,
      'usrvalidation',
    );
  });

  it('serves an uncacheable placeholder for unknown images', async () => {
    const res = await Client.guest().get(`/i/${randomUUID()}.png`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await metadata(res.body)).format).toBe('png');
  });

  it('answers cross origin preflight requests for images', async () => {
    const res = await Client.guest().request('OPTIONS', `/i/${imageId}.png`, {
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'GET',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-methods')).toContain('GET');
  });

  it('does not cache image metadata', async () => {
    const res = await Client.guest().get(`/i/meta/${imageId}`);
    expect(res.headers.get('cache-control') ?? '').not.toMatch(/max-age=[1-9]/);
  });

  it('reports unknown images in the metadata endpoint', async () => {
    expectFailure(
      await Client.guest().get(`/i/meta/${randomUUID()}`),
      404,
      'notfound',
    );
  });
});

describe('image editing parameters', () => {
  let imageId: string;

  beforeAll(async () => {
    const admin = await Client.admin();
    imageId = (await admin.uploadOk(await makePng(64, 48))).id;
  });

  async function fetchMeta(query: string) {
    const res = await Client.guest().get(`/i/${imageId}.png?${query}`);
    expect(res.status).toBe(200);
    return metadata(res.body);
  }

  it('resizes keeping the aspect ratio', async () => {
    const meta = await fetchMeta('width=32');
    expect([meta.width, meta.height]).toEqual([32, 24]);
  });

  it('resizes to exact dimensions', async () => {
    const meta = await fetchMeta('width=10&height=30');
    expect([meta.width, meta.height]).toEqual([10, 30]);
  });

  it('only shrinks when asked to', async () => {
    const grown = await fetchMeta('width=128');
    expect(grown.width).toBe(128);
    const notGrown = await fetchMeta('width=128&shrinkonly=true');
    expect(notGrown.width).toBe(64);
  });

  it('rotates', async () => {
    const meta = await fetchMeta('rotate=90');
    expect([meta.width, meta.height]).toEqual([48, 64]);
  });

  it('removes the alpha channel', async () => {
    const meta = await fetchMeta('noalpha=true');
    expect(meta.hasAlpha).toBe(false);
  });

  it('converts to greyscale', async () => {
    const res = await Client.guest().get(`/i/${imageId}.png?greyscale=true`);
    const { data, info } = await sharp(res.body)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    for (let i = 0; i < data.length; i += info.channels) {
      if (info.channels === 1) break;
      expect(data[i]).toBe(data[i + 1]);
      expect(data[i]).toBe(data[i + 2]);
    }
  });

  describe('inverting colours', () => {
    // The first pixel of every frame of 16 by 16 pixels, with its alpha
    async function firstPixels(image: Buffer): Promise<number[][]> {
      const pixels = await sharp(image, { animated: true })
        .ensureAlpha()
        .raw()
        .toBuffer();
      const size = 16 * 16 * 4;
      return Array.from({ length: pixels.length / size }, (_, frame) => [
        ...pixels.subarray(frame * size, frame * size + 4),
      ]);
    }

    // Lossy formats change colours a little, by less than 5 here, but not alpha
    const about = ([red, green, blue, alpha]: number[]) => [
      ...[red, green, blue].map((colour) => expect.closeTo(colour, -1)),
      alpha,
    ];

    it.each([
      ['opaque images', [200, 100, 50, 255], [55, 155, 205]],
      ['partly transparent images', [200, 100, 50, 100], [55, 155, 205]],
      ['opaque images in grey', [90, 255], [165, 165, 165]],
      ['partly transparent images in grey', [90, 100], [165, 165, 165]],
    ])('leaves the alpha channel of %s alone', async (_, original, colours) => {
      const png = await makeSolidPng(original);
      const { channels, hasAlpha } = await metadata(png);
      expect([channels, hasAlpha]).toEqual([original.length, true]);
      const { id } = await (await Client.admin()).uploadOk(png);

      const alpha = original[original.length - 1];
      // Without an alpha channel there is black behind the image
      const onBlack = colours.map((colour) => (colour * alpha) / 255);
      const expected = {
        png: [...colours, alpha],
        webp: [...colours, alpha],
        jpg: [...onBlack, 255],
      };
      for (const [ext, pixel] of Object.entries(expected)) {
        const res = await Client.guest().get(`/i/${id}.${ext}?negative=true`);
        expect(res.status, ext).toBe(200);
        expect(await firstPixels(res.body), ext).toEqual([about(pixel)]);
      }
    });

    it('leaves the alpha channel of animations alone', async () => {
      const webp = await makeSolidWebp([
        [200, 100, 50, 255],
        [10, 20, 30, 100],
      ]);
      const { id } = await (await Client.admin()).uploadOk(webp);

      // Turning animations has a step of its own for every frame
      for (const query of ['negative=true', 'negative=true&rotate=90']) {
        const asWebp = await Client.guest().get(`/i/${id}.webp?${query}`);
        expect(await firstPixels(asWebp.body), query).toEqual([
          about([55, 155, 205, 255]),
          about([245, 235, 225, 100]),
        ]);

        // Every pixel of a GIF is either opaque or not there at all
        const asGif = await Client.guest().get(`/i/${id}.gif?${query}`);
        const [first, second] = await firstPixels(asGif.body);
        expect(first, query).toEqual(about([55, 155, 205, 255]));
        expect(second[3], query).toBe(0);
      }
    });
  });

  it('rejects out of range parameters', async () => {
    for (const query of ['width=0', 'width=100000', 'rotate=45', 'quality=0']) {
      const res = await Client.guest().get(`/i/${imageId}.png?${query}`);
      expect(res.status, query).toBe(400);
    }
  });

  it('allows upscaling, but not to gigantic sizes', async () => {
    const big = await fetchMeta('width=4000');
    expect([big.width, big.height]).toEqual([4000, 3000]);

    for (const query of [
      'width=30000',
      'height=20000',
      'width=5000&height=5000',
    ]) {
      const res = await Client.guest().get(`/i/${imageId}.png?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.json.data.message).toContain('too large');
    }

    // Unless it would not be upscaled anyway
    const shrunk = await fetchMeta('width=30000&shrinkonly=true');
    expect(shrunk.width).toBe(64);
  });

  it('limits how many new conversions a client can ask for', async () => {
    const client = Client.pinned();
    const statuses: number[] = [];
    for (let width = 100; width < 140; width++) {
      statuses.push(
        (await client.get(`/i/${imageId}.jpg?width=${width}`)).status,
      );
    }
    expect(statuses.filter((s) => s === 200).length).toBe(30);
    expect(statuses.filter((s) => s === 429).length).toBe(10);

    // Conversions that already exist are not limited
    expect((await client.get(`/i/${imageId}.jpg?width=100`)).status).toBe(200);
    // Other clients are not affected
    expect(
      (await Client.guest().get(`/i/${imageId}.jpg?width=139`)).status,
    ).toBe(200);
  });

  it('handles many conversions at once', async () => {
    const results = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        Client.guest().get(`/i/${imageId}.webp?width=${200 + i}`),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(24).fill(200));
  });

  it('ignores editing parameters when editing is disabled', async () => {
    const admin = await Client.admin();
    // Takes effect without restarting
    const saved = expectSuccess(
      await update(admin, { allow_editing: 'false' }),
    );
    expect(saved.restart_needed).toBe(false);
    try {
      const meta = await fetchMeta('width=16');
      expect(meta.width).toBe(64);
    } finally {
      expectSuccess(await update(admin, { allow_editing: null }));
    }
    const meta = await fetchMeta('width=16');
    expect(meta.width).toBe(16);
  });
});

describe('caching', () => {
  const cachePolicy = 'private, no-cache';
  const env = inject('serverEnv');
  // The directory is only reachable from here when the server is not in a
  // container
  const diskPath = env['PICSUR_STORAGE_PATH'] ?? '';
  const onDisk =
    env['PICSUR_STORAGE_DRIVER'] === 'filesystem' &&
    diskPath !== '' &&
    inject('dockerImage') === null;
  let admin: Client;
  let user: Awaited<ReturnType<typeof createUser>>;
  let png: Buffer;
  let imageId: string;
  let db: pg.Client;

  beforeAll(async () => {
    admin = await Client.admin();
    user = await createUser(admin);
    png = await makePng(64, 48);
    imageId = (await user.client.uploadOk(png)).id;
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

  const derivatives = async (id: string) =>
    Number(
      (
        await db.query(
          'SELECT COUNT(*) AS count FROM e_image_derivative_backend WHERE image_id = $1',
          [id],
        )
      ).rows[0].count,
    );

  const get = (path: string, headers: Record<string, string> = {}) =>
    Client.guest().get(path, { headers });

  it('says how long images may be kept, and how to check them', async () => {
    const meta = expectSuccess(await get(`/i/meta/${imageId}`));
    // Served as it was uploaded, converted, and converted with options
    for (const path of ['.png', '.webp', '.png?width=32']) {
      const res = await get(`/i/${imageId}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('cache-control'), path).toBe(cachePolicy);
      expect(res.headers.get('etag'), path).toMatch(
        new RegExp(`^W/"${imageId}-[0-9a-f]{16}"$`),
      );
      expect(res.headers.get('last-modified'), path).toBe(
        new Date(meta.image.created).toUTCString(),
      );
      expect(Number(res.headers.get('content-length')), path).toBe(
        res.body.length,
      );
    }
  });

  it('answers 304 when the copy is still current', async () => {
    const first = await get(`/i/${imageId}.webp`);
    const etag = first.headers.get('etag')!;

    const tagged = await get(`/i/${imageId}.webp`, { 'If-None-Match': etag });
    expect(tagged.status).toBe(304);
    expect(tagged.body.length).toBe(0);
    expect(tagged.headers.get('etag')).toBe(etag);
    expect(tagged.headers.get('cache-control')).toBe(cachePolicy);

    const dated = await get(`/i/${imageId}.webp`, {
      'If-Modified-Since': first.headers.get('last-modified')!,
    });
    expect(dated.status).toBe(304);
  });

  it('answers 304 without converting the image', async () => {
    const { id } = await user.client.uploadOk(png);
    // HEAD tells the tag without converting either
    const head = await Client.guest().head(`/i/${id}.webp?width=33`);
    expect(head.status).toBe(200);
    const etag = head.headers.get('etag')!;

    const current = await get(`/i/${id}.webp?width=33`, {
      'If-None-Match': etag,
    });
    expect(current.status).toBe(304);
    expect(await derivatives(id)).toBe(0);

    // Which is not because converting is not counted
    const full = await get(`/i/${id}.webp?width=33`);
    expect(full.status).toBe(200);
    expect(full.headers.get('etag')).toBe(etag);
    expect(await derivatives(id)).toBe(1);
  });

  it.runIf(onDisk)('does not cache a failure to read the image', async () => {
    const { id } = await user.client.uploadOk(png);
    // The stored file becomes a directory, which opens but cannot be read
    const [file] = (
      await readdir(join(diskPath, 'images', id), {
        recursive: true,
        withFileTypes: true,
      })
    ).filter((entry) => entry.isFile());
    const path = join(file!.parentPath, file!.name);
    const data = await readFile(path);
    await rm(path);
    await mkdir(path);

    try {
      // Sent as it is stored, so read from the start
      const res = await get(`/i/${id}.png`);
      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control') ?? '').not.toContain('max-age');
      expect(res.headers.get('etag')).toBeNull();
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(res.json.success).toBe(false);
    } finally {
      // Other tests move every stored file
      await rm(path, { recursive: true });
      await writeFile(path, data);
    }
    expect((await get(`/i/${id}.png`)).body.equals(data)).toBe(true);
  });

  it('sends the image when the copy is not current', async () => {
    const tagged = await get(`/i/${imageId}.webp`, {
      'If-None-Match': `W/"${imageId}-0000000000000000"`,
    });
    expect(tagged.status).toBe(200);
    expect((await metadata(tagged.body)).format).toBe('webp');
    // Converted before, so sent from where it is stored
    expect(Number(tagged.headers.get('content-length'))).toBe(
      tagged.body.length,
    );

    const dated = await get(`/i/${imageId}.webp`, {
      'If-Modified-Since': new Date(Date.now() - 60 * 60 * 1000).toUTCString(),
    });
    expect(dated.status).toBe(200);
  });

  it('tags every format and set of options differently', async () => {
    const paths = ['.png', '.webp', '.png?width=32', '.png?width=16'];
    const tags = await Promise.all(
      paths.map(async (path) =>
        (await get(`/i/${imageId}${path}`)).headers.get('etag'),
      ),
    );
    expect(new Set(tags).size).toBe(paths.length);

    const again = await get(`/i/${imageId}.png?width=32`);
    expect(again.headers.get('etag')).toBe(tags[2]);
  });

  it('answers HEAD requests with the headers of GET requests', async () => {
    const full = await get(`/i/${imageId}.png`);
    const head = await Client.guest().head(`/i/${imageId}.png`);
    expect(head.status).toBe(200);
    for (const header of [
      'etag',
      'last-modified',
      'cache-control',
      'content-type',
    ]) {
      expect(head.headers.get(header), header).toBe(full.headers.get(header));
    }

    const current = await Client.guest().head(`/i/${imageId}.png`, {
      headers: { 'If-None-Match': full.headers.get('etag')! },
    });
    expect(current.status).toBe(304);

    const unknown = await Client.guest().head(`/i/${randomUUID()}.png`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
  });

  it('stops serving bytes, validators and metadata at expiry', async () => {
    const { id, short_id } = await user.client.uploadOk(png);
    const path = `/i/${id}.png`;
    const etag = (await get(path)).headers.get('etag')!;
    expect((await get(`/i/${id}.webp`)).status).toBe(200);
    await db.query(
      'UPDATE e_image_backend SET expires_at = now() WHERE id = $1',
      [id],
    );
    for (const token of [id, short_id]) {
      const url = `/i/${token}.png`;
      expect((await get(url)).status).toBe(404);
      // This converted version is still stored
      expect((await get(`/i/${token}.webp`)).status).toBe(404);
      expect((await get(url, { 'If-None-Match': etag })).status).toBe(404);
      expect((await Client.guest().head(url)).status).toBe(404);
      expectFailure(await get(`/i/meta/${token}`), 404, 'notfound');
    }
  });

  it('does not answer 304 for images that were deleted', async () => {
    const { id } = await user.client.uploadOk(png);
    const etag = (await get(`/i/${id}.png`)).headers.get('etag')!;
    expectSuccess(await user.client.post('/api/image/delete', { ids: [id] }));

    const gone = await get(`/i/${id}.png`, { 'If-None-Match': etag });
    expect(gone.status).toBe(404);
    expect(gone.headers.get('etag')).toBeNull();
    expect(gone.headers.get('cache-control')).toBe('no-store');
  });

  it('changes the tag when editing is turned off', async () => {
    const edited = await get(`/i/${imageId}.png?width=16`);
    const unedited = await get(`/i/${imageId}.png`);

    expectSuccess(await update(admin, { allow_editing: 'false' }));
    try {
      const res = await get(`/i/${imageId}.png?width=16`, {
        'If-None-Match': edited.headers.get('etag')!,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('etag')).toBe(unedited.headers.get('etag'));
    } finally {
      expectSuccess(await update(admin, { allow_editing: null }));
    }
  });

  it('is kept no longer than until the image expires', async () => {
    const { id } = await user.client.uploadOk(png);
    expectSuccess(
      await user.client.post('/api/image/update', {
        id,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }),
    );

    const res = await get(`/i/${id}.png`);
    expect(res.headers.get('cache-control')).toBe(cachePolicy);
    const authenticated = await user.client.head(`/i/${id}.png`);
    expect(authenticated.headers.get('cache-control')).toBe(cachePolicy);
  });

  it('tags originals by their image', async () => {
    const { client } = await createUser(admin);
    expectSuccess(
      await client.post('/api/pref/usr/keep_original', { value: true }),
    );
    const jpeg = await makeJpeg();
    const { id, short_id } = await client.uploadOk(jpeg, 'original.jpg');

    const res = await get(`/i/${id}`);
    expect(res.body.equals(jpeg)).toBe(true);
    expect(Number(res.headers.get('content-length'))).toBe(jpeg.length);
    expect(res.headers.get('etag')).toBe(`"${id}-original"`);

    expect((await get(`/i/${short_id}`)).body.equals(jpeg)).toBe(true);
    const current = await get(`/i/${short_id}`, {
      'If-None-Match': `"${id}-original"`,
    });
    expect(current.status).toBe(304);
    // An image without a kept original has none to compare with
    const without = await get(`/i/${imageId}`, { 'If-None-Match': '*' });
    expect(without.status).toBe(404);
  });
});

describe('formats', () => {
  let client: Client;

  beforeAll(async () => {
    client = await Client.admin();
  });

  it.each(['jpeg', 'webp', 'gif', 'tiff', 'avif'] as const)(
    'accepts %s uploads',
    async (format) => {
      const source =
        format === 'jpeg'
          ? await makeJpeg(40, 30)
          : await convertTo(await makePng(40, 30), format);
      const { id } = await client.uploadOk(source, `upload.${format}`);
      const meta = await metadata(
        (await Client.guest().get(`/i/${id}.png`)).body,
      );
      expect([meta.width, meta.height]).toEqual([40, 30]);
    },
  );

  it('keeps animations animated', async () => {
    const gif = makeAnimatedGif(3);
    const { id } = await client.uploadOk(gif, 'animated.gif');

    const meta = expectSuccess(await Client.guest().get(`/i/meta/${id}`));
    expect(meta.fileTypes.master).toBe('anim:gif');

    // Served as it was uploaded
    const servedGif = (await Client.guest().get(`/i/${id}.gif`)).body;
    expect(servedGif.equals(gif)).toBe(true);
    const asGif = await metadata(servedGif);
    expect(asGif.format).toBe('gif');
    expect(asGif.pages).toBe(3);

    const asWebp = await metadata(
      (await Client.guest().get(`/i/${id}.webp`)).body,
    );
    expect(asWebp.format).toBe('webp');
    expect(asWebp.pages).toBe(3);

    // Still formats get the first frame
    const asPng = await metadata(
      (await Client.guest().get(`/i/${id}.png`)).body,
    );
    expect(asPng.format).toBe('png');
    expect(asPng.pages ?? 1).toBe(1);
  });

  // The number of frames an APNG says it has
  function apngFrames(image: Buffer): number {
    const control = image.indexOf('acTL');
    return control === -1 ? 0 : image.readUInt32BE(control + 4);
  }

  it('keeps APNG animations animated', async () => {
    const gif = makeAnimatedGif(3);
    const { id: gifId } = await client.uploadOk(gif, 'animated.gif');
    const apng = (await Client.guest().get(`/i/${gifId}.apng`)).body;
    expect(apngFrames(apng)).toBe(3);

    const { id } = await client.uploadOk(apng, 'animated.png');
    const meta = expectSuccess(await Client.guest().get(`/i/meta/${id}`));
    expect(meta.fileTypes.master).toBe('anim:apng');
    // Kept as it was uploaded
    expect((await Client.guest().get(`/i/${id}.apng`)).body.equals(apng)).toBe(
      true,
    );

    for (const ext of ['gif', 'webp']) {
      const converted = await metadata(
        (await Client.guest().get(`/i/${id}.${ext}`)).body,
      );
      expect(converted.pages, ext).toBe(3);
      expect(converted.delay, ext).toEqual((await metadata(gif)).delay);
    }
    // The frames are the same as in the GIF
    const [fromApng, fromGif] = await Promise.all(
      [`/i/${id}.gif`, `/i/${gifId}.gif`].map(async (path) =>
        sharp((await Client.guest().get(path)).body, { animated: true })
          .removeAlpha()
          .raw()
          .toBuffer(),
      ),
    );
    expect(fromApng.equals(fromGif)).toBe(true);

    // And resizing keeps every frame
    const small = await Client.guest().get(`/i/${id}.apng?width=16`);
    expect(apngFrames(small.body)).toBe(3);
    expect((await metadata(small.body)).width).toBe(16);

    // Still formats get the first frame
    const still = await metadata(
      (await Client.guest().get(`/i/${id}.png`)).body,
    );
    expect([still.width, still.pages ?? 1]).toEqual([32, 1]);
  });

  it('accepts ICO and TGA uploads', async () => {
    const png = await makePng(40, 30);
    const { id } = await client.uploadOk(png, 'source.png');

    for (const ext of ['ico', 'tga']) {
      const file = (await Client.guest().get(`/i/${id}.${ext}`)).body;
      const upload = await client.uploadOk(file, `upload.${ext}`);
      const meta = expectSuccess(
        await Client.guest().get(`/i/meta/${upload.id}`),
      );
      // Converted to a lossless master, like other formats browsers cannot
      // show
      expect(meta.fileTypes.master, ext).toBe('image:qoi');
      const served = await metadata(
        (await Client.guest().get(`/i/${upload.id}.png`)).body,
      );
      expect([served.width, served.height], ext).toEqual([40, 30]);
    }

    // Older TGA files have nothing at the end that says what they are
    const tga = (await Client.guest().get(`/i/${id}.tga`)).body;
    const withoutFooter = tga.subarray(0, tga.length - 26);
    const upload = await client.uploadOk(withoutFooter, 'old.tga');
    expect(
      (await metadata((await Client.guest().get(`/i/${upload.id}.png`)).body))
        .width,
    ).toBe(40);
  });

  it('makes icons of large images small enough', async () => {
    const { id } = await client.uploadOk(await makePng(600, 300), 'wide.png');
    const res = await Client.guest().get(`/i/${id}.ico`);
    // One image of at most 256 pixels
    expect(res.body.readUInt16LE(4)).toBe(1);
    expect([res.body[6], res.body[7]]).toEqual([0, 128]);
    // And asked for sizes are kept
    const small = await Client.guest().get(`/i/${id}.ico?width=32`);
    expect([small.body[6], small.body[7]]).toEqual([32, 16]);
  });

  it('keeps uploads as they are, without their metadata', async () => {
    const secret = 'Somewhere secret';
    const photo = await sharp(await makePng(120, 80))
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: { ImageDescription: secret },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '52/1 22/1 0/1' },
      })
      .withXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${secret}</x:xmpmeta>`)
      .toBuffer();
    // With a video after the end of the image, like a motion photo
    const upload = Buffer.concat([photo, Buffer.from(secret)]);

    const { id } = await client.uploadOk(upload, 'photo.jpg');
    const meta = expectSuccess(await Client.guest().get(`/i/meta/${id}`));
    expect(meta.fileTypes.master).toBe('image:jpeg');

    const served = (await Client.guest().get(`/i/${id}.jpg`)).body;
    expect(served.includes(Buffer.from(secret))).toBe(false);
    const servedMeta = await metadata(served);
    expect(servedMeta.exif).toBeUndefined();
    expect(servedMeta.xmp).toBeUndefined();
    // The very same image, not converted again
    expect(served.length).toBeLessThan(photo.length);
    expect(await sharp(served).raw().toBuffer()).toEqual(
      await sharp(photo).raw().toBuffer(),
    );
  });

  it('turns photos the way their orientation says', async () => {
    // Stored sideways, to be turned a quarter clockwise when shown
    const sideways = await sharp(await makePng(300, 100))
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const { id } = await client.uploadOk(sideways, 'portrait.jpg');

    const asPng = await metadata(
      (await Client.guest().get(`/i/${id}.png`)).body,
    );
    expect([asPng.width, asPng.height]).toEqual([100, 300]);

    const resized = await metadata(
      (await Client.guest().get(`/i/${id}.webp?width=50`)).body,
    );
    expect([resized.width, resized.height]).toEqual([50, 150]);

    // Kept as it is, browsers turn it
    const asJpeg = await metadata(
      (await Client.guest().get(`/i/${id}.jpg`)).body,
    );
    expect(asJpeg.orientation).toBe(6);
  });

  it('turns animations the way their orientation says', async () => {
    const webp = await makeAnimatedWebp(40, 20);
    const { id: plainId } = await client.uploadOk(webp, 'plain.webp');
    const apng = (await Client.guest().get(`/i/${plainId}.apng`)).body;

    // Where the black corner at the top left ends up, and the size of the
    // frames after
    const cases = [
      { orientation: 3, corner: 'bottom right', size: [40, 20] },
      { orientation: 6, corner: 'top right', size: [20, 40] },
      { orientation: 7, corner: 'bottom right', size: [20, 40] },
    ];
    for (const { orientation, corner, size } of cases) {
      for (const [upload, name] of [
        [withWebpOrientation(webp, orientation), 'turned.webp'],
        [withPngOrientation(apng, orientation), 'turned.png'],
      ] as const) {
        const what = `${name} with orientation ${orientation}`;
        const { id } = await client.uploadOk(upload, name);
        const served = (await Client.guest().get(`/i/${id}.webp`)).body;

        const meta = await metadata(served);
        expect([meta.width, meta.pageHeight], what).toEqual(size);
        expect(meta.pages, what).toBe(3);
        expect(meta.delay, what).toEqual([100, 200, 300]);

        // Every frame turned by itself, still in the same order
        const [width, height] = size;
        const { data, info } = await sharp(served, { animated: true })
          .raw()
          .toBuffer({ resolveWithObject: true });
        const pixel = (frame: number, x: number, y: number) => {
          const at = ((frame * height + y) * width + x) * info.channels;
          return [data[at], data[at + 1], data[at + 2]];
        };
        const [cornerX, cornerY] = {
          'top right': [width - 1, 0],
          'bottom right': [width - 1, height - 1],
        }[corner]!;
        for (const [frame, colour] of [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
        ].entries()) {
          expect(pixel(frame, cornerX, cornerY), what).toEqual([0, 0, 0]);
          expect(pixel(frame, width >> 1, height >> 1), what).toEqual(colour);
        }
      }
    }
  });

  it('turns and mirrors animations frame by frame', async () => {
    const webp = await makeAnimatedWebp(40, 20);
    const { id } = await client.uploadOk(webp, 'edited.webp');
    const colours = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
    ];

    for (const query of [
      'rotate=90',
      'rotate=180',
      'rotate=270',
      'flipx=yes',
      'flipy=yes',
      'rotate=90&flipx=yes',
      'rotate=270&flipy=yes',
      'rotate=90&width=10',
    ]) {
      // How libvips does it for still images, which is the first frame
      const still = await sharp(
        (await Client.guest().get(`/i/${id}.png?${query}`)).body,
      )
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const animated = (await Client.guest().get(`/i/${id}.gif?${query}`)).body;
      const meta = await metadata(animated);
      expect([meta.width, meta.pageHeight], query).toEqual([
        still.info.width,
        still.info.height,
      ]);
      expect(meta.pages, query).toBe(3);
      expect(meta.delay, query).toEqual([100, 200, 300]);
      // Resized frames have colours in between at the corner
      if (query.includes('width')) continue;

      // Every frame the same as the first one, in its own colour, and still
      // in the same order
      const frames = await sharp(animated, { animated: true })
        .removeAlpha()
        .raw()
        .toBuffer();
      const size = still.data.length;
      for (const [frame, colour] of colours.entries()) {
        const expected = Buffer.from(still.data);
        for (let i = 0; i < size; i += 3) {
          if (expected[i] + expected[i + 1] + expected[i + 2] !== 0) {
            expected.set(colour, i);
          }
        }
        const pixels = frames.subarray(frame * size, (frame + 1) * size);
        expect(pixels.equals(expected), `${query}, frame ${frame}`).toBe(true);
      }
    }
  });

  it('converts uploads it cannot keep as they are', async () => {
    const tiff = await convertTo(await makePng(), 'tiff');
    const { id } = await client.uploadOk(tiff, 'scan.tiff');
    const meta = expectSuccess(await Client.guest().get(`/i/meta/${id}`));
    expect(meta.fileTypes.master).toBe('image:qoi');
  });

  it('strips exif data', async () => {
    const withExif = await sharp(await makeJpeg())
      .withExif({ IFD0: { Copyright: 'secret location' } })
      .jpeg()
      .toBuffer();
    expect((await metadata(withExif)).exif).toBeDefined();

    const { id } = await client.uploadOk(withExif, 'exif.jpg');
    const served = await Client.guest().get(`/i/${id}.jpg`);
    const meta = await metadata(served.body);
    expect(meta.exif).toBeUndefined();
    expect(served.body.includes(Buffer.from('secret location'))).toBe(false);
  });
});

describe('keeping originals', () => {
  it('stores and serves the original file when enabled', async () => {
    const admin = await Client.admin();
    const { client } = await createUser(admin);
    expectSuccess(
      await client.post('/api/pref/usr/keep_original', { value: true }),
    );

    const jpeg = await makeJpeg();
    const { id } = await client.uploadOk(jpeg, 'original.jpg');

    const meta = expectSuccess(await Client.guest().get(`/i/meta/${id}`));
    expect(meta.fileTypes).toEqual({
      master: 'image:jpeg',
      original: 'image:jpeg',
    });

    const res = await Client.guest().get(`/i/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.body.equals(jpeg)).toBe(true);

    const head = await Client.guest().head(`/i/${id}`);
    expect(head.headers.get('content-type')).toBe('image/jpeg');
  });

  it('does not keep the original by default', async () => {
    const admin = await Client.admin();
    const { client } = await createUser(admin);
    const { id } = await client.uploadOk(await makeJpeg(), 'photo.jpg');

    const meta = expectSuccess(await Client.guest().get(`/i/meta/${id}`));
    expect(meta.fileTypes).toEqual({ master: 'image:jpeg' });

    // Asking for the original gives the "not found" placeholder
    const res = await Client.guest().get(`/i/${id}`);
    expect(res.headers.get('content-type')).toBe('image/png');
  });
});

describe('image management', () => {
  let admin: Client;
  let alice: Awaited<ReturnType<typeof createUser>>;
  let bob: Awaited<ReturnType<typeof createUser>>;
  let png: Buffer;

  beforeAll(async () => {
    admin = await Client.admin();
    alice = await createUser(admin);
    bob = await createUser(admin);
    png = await makePng(16, 16);
  });

  it('lists your own images, newest first', async () => {
    const first = await alice.client.uploadOk(png, 'first.png');
    const second = await alice.client.uploadOk(png, 'second.png');
    await bob.client.uploadOk(png, 'bobs.png');

    const list = expectSuccess(
      await alice.client.post('/api/image/list', { count: 10, page: 0 }),
    );
    const ids = list.results.map((i: any) => i.id);
    expect(ids.slice(0, 2)).toEqual([second.id, first.id]);
    expect(list.results.every((i: any) => i.user_id === alice.id)).toBe(true);

    // Trying to peek at someone else's images still only shows your own
    const peek = expectSuccess(
      await alice.client.post('/api/image/list', {
        count: 10,
        page: 0,
        user_id: bob.id,
      }),
    );
    expect(peek.results.every((i: any) => i.user_id === alice.id)).toBe(true);

    // Admins can look at everyone's images
    const bobs = expectSuccess(
      await admin.post('/api/image/list', {
        count: 10,
        page: 0,
        user_id: bob.id,
      }),
    );
    expect(bobs.results.map((i: any) => i.file_name)).toEqual(['bobs']);
  });

  it('paginates', async () => {
    const carol = await createUser(admin);
    for (let i = 0; i < 5; i++) await carol.client.uploadOk(png, `${i}.png`);

    const page = expectSuccess(
      await carol.client.post('/api/image/list', { count: 2, page: 1 }),
    );
    expect(page).toMatchObject({ total: 5, page: 1, pages: 3 });
    expect(page.results.map((i: any) => i.file_name)).toEqual(['2', '1']);

    expectFailure(
      await carol.client.post('/api/image/list', { count: 1000, page: 0 }),
      400,
      'usrvalidation',
    );
  });

  it('finds images by name, type, album and date', async () => {
    const dave = await createUser(admin);
    const list = async (filters: object) =>
      expectSuccess(
        await dave.client.post('/api/image/list', {
          count: 50,
          page: 0,
          ...filters,
        }),
      );
    const names = (found: any) =>
      found.results.map((i: any) => i.file_name).sort();

    const beach = await dave.client.uploadOk(png, 'Beach day.png');
    const party = await dave.client.uploadOk(
      await makeJpeg(),
      'party_2026.jpg',
    );
    const done = await dave.client.uploadOk(png, '100% done.png');
    await dave.client.uploadOk(png, '100 done.png');
    await bob.client.uploadOk(png, 'beach of bob.png');

    // Part of the name, in any case, with % and _ as they are
    expect(names(await list({ search: 'BEACH' }))).toEqual(['Beach day']);
    expect(names(await list({ search: '100%' }))).toEqual(['100% done']);
    expect(names(await list({ search: '0_d' }))).toEqual([]);
    expect(names(await list({ search: 'y_2' }))).toEqual(['party_2026']);

    // How they are stored
    expect(names(await list({ filetypes: ['image:jpeg'] }))).toEqual([
      'party_2026',
    ]);
    expect(
      names(await list({ filetypes: ['image:png', 'image:jpeg'] })),
    ).toHaveLength(4);

    const album = expectSuccess(
      await dave.client.post('/api/album/create', { name: 'Trip' }),
    );
    expectSuccess(
      await dave.client.post('/api/album/images/add', {
        id: album.id,
        image_ids: [beach.id, party.id],
      }),
    );
    expect(names(await list({ album_id: album.id }))).toEqual([
      'Beach day',
      'party_2026',
    ]);
    // Every filter applies
    expect(
      names(await list({ album_id: album.id, filetypes: ['image:png'] })),
    ).toEqual(['Beach day']);

    const meta = expectSuccess(await dave.client.get(`/i/meta/${done.id}`));
    const created = new Date(meta.image.created).toISOString();
    expect(names(await list({ uploaded_after: created }))).toEqual([
      '100 done',
      '100% done',
    ]);
    expect(names(await list({ uploaded_before: created }))).toEqual([
      'Beach day',
      'party_2026',
    ]);

    // Counted after filtering
    expect(await list({ search: 'done', count: 1 })).toMatchObject({
      total: 2,
      pages: 2,
    });

    for (const filters of [
      { filetypes: ['image:exe'] },
      { search: '  ' },
      // Dates need a time and its offset, so they mean the same everywhere
      { uploaded_after: null },
      { uploaded_after: Date.now() },
      { uploaded_after: '2026-10-03' },
      { uploaded_before: '2026-10-03T12:00:00' },
    ]) {
      expectFailure(
        await dave.client.post('/api/image/list', {
          count: 10,
          page: 0,
          ...filters,
        }),
        400,
        'usrvalidation',
      );
    }
  });

  it('renames images and sets an expiry date', async () => {
    const { id } = await alice.client.uploadOk(png, 'before.png');
    const expires = new Date(Date.now() + 60 * 60 * 1000);

    const updated = expectSuccess(
      await alice.client.post('/api/image/update', {
        id,
        file_name: 'after',
        expires_at: expires.toISOString(),
      }),
    );
    expect(updated.file_name).toBe('after');
    expect(new Date(updated.expires_at).getTime()).toBe(expires.getTime());

    // Removing the expiry again
    const cleared = expectSuccess(
      await alice.client.post('/api/image/update', { id, expires_at: null }),
    );
    expect(cleared.expires_at).toBeNull();
  });

  it('refuses names that are too long or cannot be stored', async () => {
    const { id } = await alice.client.uploadOk(png);
    const rename = (file_name: string) =>
      alice.client.post('/api/image/update', { id, file_name });
    expectFailure(await rename('x'.repeat(256)), 400, 'usrvalidation');
    expectFailure(await rename('with\0nul'), 400, 'usrvalidation');
    const name = 'x'.repeat(255);
    expect(expectSuccess(await rename(name)).file_name).toBe(name);
  });

  it('refuses expiry dates in the past', async () => {
    const { id } = await alice.client.uploadOk(png);
    expectFailure(
      await alice.client.post('/api/image/update', {
        id,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
      400,
      'usrvalidation',
    );
  });

  // Seconds until an uploaded image expires
  const expiresIn = (image: { expires_at: string }) =>
    (new Date(image.expires_at).getTime() - Date.now()) / 1000;

  it('lets uploads expire by default, or when they ask to', async () => {
    const erin = await createUser(admin);
    expect(expectSuccess(await erin.client.upload(png)).expires_at).toBeNull();

    expectSuccess(
      await erin.client.post('/api/pref/usr/default_expiry', { value: 3600 }),
    );
    const byDefault = expectSuccess(await erin.client.upload(png));
    expect(expiresIn(byDefault)).toBeGreaterThan(3600 - 60);
    expect(expiresIn(byDefault)).toBeLessThanOrEqual(3600);

    // Asking when uploading comes first, also asking for never
    const asked = expectSuccess(
      await erin.client.upload(png, 'a.png', '?expires_after=60'),
    );
    expect(expiresIn(asked)).toBeLessThanOrEqual(60);
    expect(expiresIn(asked)).toBeGreaterThan(0);
    const never = expectSuccess(
      await erin.client.upload(png, 'b.png', '?expires_after=0'),
    );
    expect(never.expires_at).toBeNull();
    // Empty is not asking, not never
    const empty = expectSuccess(
      await erin.client.upload(png, 'd.png', '?expires_after='),
    );
    expect(expiresIn(empty)).toBeGreaterThan(3600 - 60);

    for (const query of [
      '?expires_after=-5',
      '?expires_after=soon',
      '?expires_after=1.5',
      '?expires_after=1e3',
      '?expires_after=0x10',
    ]) {
      expectFailure(
        await erin.client.upload(png, 'c.png', query),
        400,
        'usrvalidation',
      );
    }
    expectFailure(
      await erin.client.post('/api/pref/usr/default_expiry', { value: -1 }),
      400,
      'usrvalidation',
    );
  });

  it('keeps guest uploads only as long as the server settings say', async () => {
    const guestRole = expectSuccess(
      await admin.post('/api/roles/info', { name: 'guest' }),
    );
    expectSuccess(
      await admin.post('/api/roles/update', {
        name: 'guest',
        permissions: [...guestRole.permissions, 'image-upload', 'image-manage'],
      }),
    );
    expectSuccess(await update(admin, { guest_upload_expiry: '1h' }));
    try {
      const guest = Client.guest();
      const kept = expectSuccess(await guest.upload(png));
      expect(expiresIn(kept)).toBeGreaterThan(3600 - 60);
      expect(expiresIn(kept)).toBeLessThanOrEqual(3600);

      // Sooner when asked, never is not longer than the limit
      const sooner = expectSuccess(
        await guest.upload(png, 'a.png', '?expires_after=60'),
      );
      expect(expiresIn(sooner)).toBeLessThanOrEqual(60);
      const never = expectSuccess(
        await guest.upload(png, 'b.png', '?expires_after=0'),
      );
      expect(expiresIn(never)).toBeGreaterThan(3600 - 60);

      // Nor when guests may edit images
      for (const expires_at of [
        null,
        new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      ]) {
        expectFailure(
          await guest.post('/api/image/update', { id: kept.id, expires_at }),
          400,
          'usrvalidation',
        );
      }
      const shorter = expectSuccess(
        await guest.post('/api/image/update', {
          id: kept.id,
          expires_at: new Date(Date.now() + 600 * 1000).toISOString(),
        }),
      );
      expect(expiresIn(shorter)).toBeLessThanOrEqual(600);

      // Users that are logged in are not limited
      expect(
        expectSuccess(await alice.client.upload(png)).expires_at,
      ).toBeNull();
    } finally {
      expectSuccess(await update(admin, { guest_upload_expiry: null }));
      expectSuccess(
        await admin.post('/api/roles/update', {
          name: 'guest',
          permissions: guestRole.permissions,
        }),
      );
    }
  });

  it("does not let you touch other people's images", async () => {
    const { id } = await alice.client.uploadOk(png);
    expectFailure(
      await bob.client.post('/api/image/update', { id, file_name: 'mine' }),
      404,
      'notfound',
    );
    expectFailure(
      await bob.client.post('/api/image/delete', { ids: [id] }),
      404,
      'notfound',
    );
    // Still there
    expectSuccess(await Client.guest().get(`/i/meta/${id}`));
  });

  it('deletes images', async () => {
    const one = await alice.client.uploadOk(png);
    const two = await alice.client.uploadOk(png);
    // Fetch a derivative first, so it has cached data to clean up
    await Client.guest().get(`/i/${one.id}.webp`);

    const res = expectSuccess(
      await alice.client.post('/api/image/delete', { ids: [one.id, two.id] }),
    );
    expect(res.images.map((i: any) => i.id).sort()).toEqual(
      [one.id, two.id].sort(),
    );

    expectFailure(
      await Client.guest().get(`/i/meta/${one.id}`),
      404,
      'notfound',
    );
    const gone = await Client.guest().get(`/i/${one.id}.webp`);
    expect(gone.headers.get('content-type')).toBe('image/png');
  });

  it('deletes the images of deleted users', async () => {
    const carol = await createUser(admin);
    const { id } = await carol.client.uploadOk(png);
    const kept = await bob.client.uploadOk(png);
    expectSuccess(await admin.post('/api/user/delete', { id: carol.id }));

    const guest = Client.guest();
    expectFailure(await guest.get(`/i/meta/${id}`), 404, 'notfound');
    expect((await guest.get(`/i/${id}.png`)).status).toBe(404);
    expectSuccess(await guest.get(`/i/meta/${kept.id}`));
  });

  it("lets admins delete anyone's images", async () => {
    const { id } = await bob.client.uploadOk(png);
    expectSuccess(await admin.post('/api/image/delete', { ids: [id] }));
    expectFailure(await Client.guest().get(`/i/meta/${id}`), 404, 'notfound');
  });

  it('deletes images with their delete key', async () => {
    const { id, delete_key } = await alice.client.uploadOk(png);
    const guest = Client.guest();

    expectFailure(
      await guest.post('/api/image/delete/key', {
        id,
        key: 'A'.repeat(32),
      }),
      404,
      'notfound',
    );

    const deleted = expectSuccess(
      await guest.post('/api/image/delete/key', { id, key: delete_key }),
    );
    expect(deleted.id).toBe(id);
    expect(deleted).not.toHaveProperty('delete_key');
    expectFailure(await guest.get(`/i/meta/${id}`), 404, 'notfound');
  });

  it('asks to confirm before deleting through the delete link', async () => {
    const { id, delete_key } = await alice.client.uploadOk(png);
    const guest = Client.guest();

    const link = await guest.get(`/api/image/delete/${id}/${delete_key}`, {
      manualRedirect: true,
    });
    expect(link.status).toBe(302);
    // The page is under the base path, when Picsur is served under one
    const basePath = new URL(inject('baseUrl')).pathname.replace(/\/+$/, '');
    expect(link.headers.get('location')).toBe(
      `${basePath}/delete/${id}/${delete_key}`,
    );

    // Like a chat app fetching a preview of the link
    const preview = await guest.get(`/api/image/delete/${id}/${delete_key}`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toContain('text/html');
    expectSuccess(await guest.get(`/i/meta/${id}`));

    // The confirmation page deletes it
    expectSuccess(
      await guest.post('/api/image/delete/key', { id, key: delete_key }),
    );
    expectFailure(await guest.get(`/i/meta/${id}`), 404, 'notfound');
  });
});
