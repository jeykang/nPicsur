import * as z from 'zod';
import { AlphaNumericRegex } from '../util/common-regex.js';

// Match this with user validators in frontend
// (Frontend is not security focused, but it tells the user what is wrong)

export const IsUsername = () =>
  z.string().min(4).max(32).regex(AlphaNumericRegex);

export const IsPlainTextPwd = () => z.string().min(4).max(1024);

// Passwords are hashed with bcrypt, which ignores whatever comes after this
export const MaxPasswordBytes = 72;

export const PasswordBytes = (password: string) =>
  new TextEncoder().encode(password).length;

// For passwords that are being set. Older ones can be longer, those still work
// for logging in.
export const IsNewPassword = () =>
  z
    .string()
    .min(4)
    .max(MaxPasswordBytes)
    .refine(
      (value) => PasswordBytes(value) <= MaxPasswordBytes,
      `Use at most ${MaxPasswordBytes} bytes for a new password`,
    );
