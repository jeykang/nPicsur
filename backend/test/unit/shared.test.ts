import {
  IsNewPassword,
  IsPlainTextPwd,
} from 'picsur-shared/dist/validators/user.validators';
import { describe, expect, it } from 'vitest';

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
