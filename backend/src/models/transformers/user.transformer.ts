import * as z from 'zod';
import { EUser, EUserSchema } from 'picsur-shared/dist/entities/user.entity';
import { EUserBackend } from '../../database/entities/users/user.entity.js';

export function EUserBackend2EUser(eUser: EUserBackend): EUser {
  // Make sure the password hash never ends up in a response
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { hashed_password, tokens_valid_after, ...user } = eUser;
  return user as EUser;
}

export const SessionUserSchema = EUserSchema.extend({
  generation: z.number().int().nonnegative(),
});
export type SessionUser = z.infer<typeof SessionUserSchema>;

export function toSessionUser(user: EUserBackend): SessionUser {
  return {
    ...EUserBackend2EUser(user),
    generation: user.tokens_valid_after?.getTime() ?? 0,
  };
}
