import { randomUUID } from 'node:crypto';
import { ParseImageId, ShortImageId } from 'picsur-shared/dist/util/image-id';
import { describe, expect, it } from 'vitest';

describe('image link IDs', () => {
  it.each([
    ['123e4567-e89b-42d3-a456-426614174000', 'Ej5FZ-ibQtOkVkJmFBdAAA'],
    ['123e4567-e89b-12d3-8456-426614174001', 'Ej5FZ-ibEtOEVkJmFBdAAQ'],
    ['fbffffff-ffff-4fff-bfff-ffffffffffff', '-_______T_-__________w'],
  ])('accepts both spellings of %s', (id, short) => {
    expect(ShortImageId(id)).toBe(short);
    expect(ShortImageId(id.toUpperCase())).toBe(short);
    expect(ParseImageId(short)).toBe(id);
    expect(ParseImageId(id)).toBe(id);
    expect(ParseImageId(id.toUpperCase())).toBe(id);
  });

  it('matches unpadded Base64URL of the UUID bytes', () => {
    for (let i = 0; i < 100; i++) {
      const id = randomUUID();
      const expected = Buffer.from(id.replaceAll('-', ''), 'hex').toString(
        'base64url',
      );
      expect(ShortImageId(id)).toBe(expected);
      expect(ParseImageId(expected)).toBe(id);
    }
  });

  it.each([
    'Ej5FZ-ibQtOkVkJmFBdAA',
    'Ej5FZ-ibQtOkVkJmFBdAAA==',
    'Ej5FZ+ibQtOkVkJmFBdAAA',
    'Ej5FZ-ibQtOkVkJmFBdAAB', // Nonzero padding bits
    'Ej5FZ-ibAtOkVkJmFBdAAA', // Invalid UUID version
    'Ej5FZ-ibQtMEVkJmFBdAAA', // Invalid UUID variant
  ])('rejects %s', (value) => {
    expect(ParseImageId(value)).toBeNull();
  });
});
