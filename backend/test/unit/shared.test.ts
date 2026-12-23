import { ImageRequestParams } from 'picsur-shared/dist/dto/api/image.dto';
import { URLRegex } from 'picsur-shared/dist/util/common-regex';
import { ParseInt, ParseIntZ } from 'picsur-shared/dist/util/parse-simple';
import {
  IsNewPassword,
  IsPlainTextPwd,
} from 'picsur-shared/dist/validators/user.validators';
import { describe, expect, it } from 'vitest';
import { GetDbConnectionOptions } from '../../src/config/db-connection.js';

describe('reading numbers', () => {
  it('takes them from text, or falls back', () => {
    expect(ParseInt('8080', 1)).toBe(8080);
    expect(ParseInt(' 12.6 ', 1)).toBe(13);
    expect(ParseInt('0', 1)).toBe(0);
    expect(ParseInt('50MB', 1)).toBe(1);
    expect(ParseInt(undefined, 1)).toBe(1);
    expect(ParseIntZ('50MB')).toBeNull();
  });

  // Like PICSUR_PORT= in a compose file, which used to be port 0
  it('does not read blank text as zero', () => {
    for (const blank of ['', ' ', '\t\n']) {
      expect(ParseInt(blank, 8080)).toBe(8080);
    }
    expect(GetDbConnectionOptions(() => '').port).toBe(5432);
  });

  it('still takes image links with an empty rotation', () => {
    const { zodSchema } = ImageRequestParams;
    expect(zodSchema.parse({ rotate: '' })).toEqual({ rotate: 0 });
    expect(zodSchema.safeParse({ width: '' }).success).toBe(false);
  });
});

describe('addresses of images', () => {
  const path = '/i/Abc123.webp?height=480&shrinkonly=yes';

  it.each([
    'http://localhost:8080',
    'https://img.example.com',
    'https://example.com/picsur',
    'http://192.168.1.10:8080',
    'http://[::1]:8080',
    'http://[fd00::5]',
    'https://[2001:db8::ffff:192.0.2.1]/picsur',
  ])('are recognised at %s', (host) => {
    expect(URLRegex.test(host + path)).toBe(true);
  });

  it('are not there yet without a host', () => {
    for (const text of ['', path, 'http://', 'http://[]/i/Abc123']) {
      expect(URLRegex.test(text), text).toBe(false);
    }
  });
});

describe('passwords', () => {
  const accepts = (password: string) =>
    IsNewPassword().safeParse(password).success;

  // Whatever comes after 72 bytes is ignored when logging in
  it('cannot be set to more than counts', () => {
    expect(accepts('x'.repeat(72))).toBe(true);
    expect(accepts('x'.repeat(73))).toBe(false);
    // Bytes, not letters
    expect(accepts('é'.repeat(36))).toBe(true);
    expect(accepts('é'.repeat(37))).toBe(false);
    expect(accepts('🔑'.repeat(18))).toBe(true);
    expect(accepts('🔑'.repeat(19))).toBe(false);
    expect(accepts('abc')).toBe(false);
  });

  it('that were set before are still accepted for logging in', () => {
    expect(IsPlainTextPwd().safeParse('x'.repeat(1024)).success).toBe(true);
  });
});
