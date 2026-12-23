import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { IsICO } from '../../src/managers/image/ico.js';
import { IsQOI } from '../../src/managers/image/qoi.js';
import { IsTGA } from '../../src/managers/image/tga.js';
import { makePng } from '../e2e/helpers/images.js';

// Formats that the file-type package does not know, or not well enough

async function otherFiles(): Promise<Buffer[]> {
  const png = await makePng();
  return [
    png,
    await sharp(png).jpeg().toBuffer(),
    await sharp(png).webp().toBuffer(),
    await sharp(png).tiff().toBuffer(),
    Buffer.from('hello world, nothing here'),
    Buffer.alloc(100),
    Buffer.alloc(0),
  ];
}

describe('IsQOI', () => {
  it('recognises QOI images', async () => {
    const image = Buffer.concat([Buffer.from('qoif'), Buffer.alloc(18)]);
    expect(IsQOI(image)).toBe(true);
    expect(IsQOI(image.subarray(0, 13))).toBe(false);
    for (const data of await otherFiles()) expect(IsQOI(data)).toBe(false);
  });
});

describe('IsTGA', () => {
  function header(fields: {
    idLength?: number;
    type: number;
    colorMapLength?: number;
    colorMapDepth?: number;
    width: number;
    height: number;
    depth: number;
    descriptor?: number;
  }): Buffer {
    const data = Buffer.alloc(18);
    data[0] = fields.idLength ?? 0;
    data[1] = fields.colorMapLength === undefined ? 0 : 1;
    data[2] = fields.type;
    data.writeUInt16LE(fields.colorMapLength ?? 0, 5);
    data[7] = fields.colorMapDepth ?? 0;
    data.writeUInt16LE(fields.width, 12);
    data.writeUInt16LE(fields.height, 14);
    data[16] = fields.depth;
    data[17] = fields.descriptor ?? 0;
    return data;
  }

  // With exactly as much data as the image needs at least
  const images = {
    'true color': [
      header({ type: 2, width: 10, height: 5, depth: 24 }),
      Buffer.alloc(10 * 5 * 3),
    ],
    '15 bits': [
      header({ type: 2, width: 10, height: 5, depth: 15 }),
      Buffer.alloc(10 * 5 * 2),
    ],
    greyscale: [
      header({ type: 3, width: 10, height: 5, depth: 8, idLength: 4 }),
      Buffer.alloc(4 + 10 * 5),
    ],
    'color-mapped': [
      header({
        type: 1,
        width: 10,
        height: 5,
        depth: 8,
        colorMapLength: 7,
        colorMapDepth: 24,
      }),
      Buffer.alloc(7 * 3 + 10 * 5),
    ],
    'true color with a color map it does not use': [
      header({
        type: 2,
        width: 10,
        height: 5,
        depth: 24,
        colorMapLength: 7,
        colorMapDepth: 16,
      }),
      Buffer.alloc(7 * 2 + 10 * 5 * 3),
    ],
    'run length encoded': [
      header({ type: 10, width: 100, height: 100, depth: 32 }),
      // 79 packets for 128 pixels each
      Buffer.alloc(79 * (1 + 4)),
    ],
  };

  it.each(Object.entries(images))('recognises %s', (_name, [start, rest]) => {
    const image = Buffer.concat([start, rest]);
    expect(IsTGA(image)).toBe(true);
    // Too short for what its header says
    expect(IsTGA(image.subarray(0, -1))).toBe(false);
    // Which does not matter when the end says what it is
    const signature = Buffer.from('TRUEVISION-XFILE.\0');
    expect(IsTGA(Buffer.concat([start, Buffer.alloc(8), signature]))).toBe(
      true,
    );
  });

  it('refuses headers Picsur cannot convert', () => {
    const valid = { type: 2, width: 2, height: 2, depth: 24 };
    const pixels = Buffer.alloc(1000);
    const isTGA = (fields: object) =>
      IsTGA(Buffer.concat([header({ ...valid, ...fields }), pixels]));
    expect(isTGA({})).toBe(true);
    for (const fields of [
      { type: 0 },
      { type: 4 },
      { type: 18 },
      { width: 0 },
      { height: 0 },
      { depth: 8 },
      { type: 3, depth: 24 },
      // Interleaved
      { descriptor: 0x40 },
      // A color map is needed, or of a kind that does not exist
      { type: 1, depth: 8 },
      { type: 1, depth: 8, colorMapLength: 0, colorMapDepth: 24 },
      { type: 1, depth: 16, colorMapLength: 2, colorMapDepth: 24 },
      { colorMapLength: 2, colorMapDepth: 8 },
    ]) {
      expect(isTGA(fields), JSON.stringify(fields)).toBe(false);
    }
  });

  it('does not take other files for TGA images', async () => {
    for (const data of await otherFiles()) expect(IsTGA(data)).toBe(false);
  });
});

describe('IsICO', () => {
  function icon(images: Buffer[], type = 1): Buffer {
    const directory = Buffer.alloc(6 + images.length * 16);
    directory.writeUInt16LE(type, 2);
    directory.writeUInt16LE(images.length, 4);
    let offset = directory.length;
    images.forEach((image, i) => {
      directory.writeUInt32LE(image.length, 6 + i * 16 + 8);
      directory.writeUInt32LE(offset, 6 + i * 16 + 12);
      offset += image.length;
    });
    return Buffer.concat([directory, ...images]);
  }

  it('recognises icons and cursors', async () => {
    const png = await makePng();
    const bitmap = Buffer.alloc(48);
    for (const images of [[png], [bitmap], [bitmap, png, bitmap]]) {
      expect(IsICO(icon(images))).toBe(true);
      expect(IsICO(icon(images, 2))).toBe(true);
      // The last image is not all there
      expect(IsICO(icon(images).subarray(0, -1))).toBe(false);
    }
  });

  it('refuses icons without images, or with too little in them', async () => {
    const png = await makePng();
    expect(IsICO(icon([]))).toBe(false);
    expect(IsICO(icon([png], 3))).toBe(false);
    expect(IsICO(icon([png, Buffer.alloc(39)]))).toBe(false);
    expect(IsICO(icon([png, png.subarray(0, 23)]))).toBe(false);
    expect(IsICO(icon([png, Buffer.alloc(0)]))).toBe(false);
    expect(IsICO(icon([png]).subarray(0, 20))).toBe(false);
  });

  it('does not take other files for icons', async () => {
    for (const data of await otherFiles()) expect(IsICO(data)).toBe(false);
    // A TGA image can start with the same four bytes
    const tga = Buffer.alloc(18 + 256 * 3 + 100 * 100);
    tga.set([0, 0, 1, 0, 1, 0, 24]);
    expect(IsICO(tga)).toBe(false);
  });
});
