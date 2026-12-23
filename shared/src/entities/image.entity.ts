import * as z from 'zod';
import { IsEntityID } from '../validators/entity-id.validator.js';

// Of new names, there was no limit before
export const MaxFileNameLength = 255;

export const EImageSchema = z.object({
  id: IsEntityID(),
  user_id: IsEntityID(),
  created: z.preprocess((data: any) => new Date(data), z.date()),
  file_name: z.string(),
  expires_at: z.preprocess((data: any) => new Date(data), z.date()).nullable(),
  // Shown in the public gallery, otherwise only whoever has the link can see
  // it
  listed: z.boolean(),
});
export type EImage = z.infer<typeof EImageSchema>;
