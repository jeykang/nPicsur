import { Injectable, Logger } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import type { IncomingHttpHeaders } from 'node:http';
import { Strategy } from 'passport-strategy';
import { HasFailed } from 'picsur-shared/dist/types/failable';
import { IsApiKey } from 'picsur-shared/dist/validators/api-key.validator';
import { ApiKeyDbService } from '../../../collections/apikey-db/apikey-db.service.js';
import { Requester } from '../../../collections/user-db/user-db.service.js';
import { SessionUserSchema } from '../../../models/transformers/user.transformer.js';

const ApiKeyPrefix = 'Api-Key ';

// Whether a request is made with an api key, instead of by someone who is
// logged in
export function UsesApiKey(req: { headers: IncomingHttpHeaders }): boolean {
  return req.headers.authorization?.startsWith(ApiKeyPrefix) ?? false;
}

// Authenticates requests with an "Authorization: Api-Key <key>" header
class ApiKeyPassportStrategy extends Strategy {
  // Overridden by the nest implementation below
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async validate(apikey: string): Promise<Requester | false> {
    return false;
  }

  override authenticate(req: any) {
    const header = req.headers?.authorization;
    if (typeof header !== 'string' || !header.startsWith(ApiKeyPrefix)) {
      return this.fail(401);
    }

    this.validate(header.slice(ApiKeyPrefix.length))
      .then((found) => (found ? this.success(found) : this.fail(401)))
      .catch((e) => this.error(e));
  }
}

@Injectable()
export class ApiKeyStrategy extends PassportStrategy(
  ApiKeyPassportStrategy,
  'apikey',
) {
  private readonly logger = new Logger(ApiKeyStrategy.name);

  constructor(private readonly apikeyDB: ApiKeyDbService) {
    super();
  }

  override async validate(apikey: string): Promise<Requester | false> {
    if (!IsApiKey().safeParse(apikey).success) {
      this.logger.warn('Invalid apikey format');
      return false;
    }

    const requester = await this.apikeyDB.resolve(apikey);
    if (HasFailed(requester)) {
      this.logger.warn('Invalid apikey');
      return false;
    }

    if (!SessionUserSchema.safeParse(requester.user).success) {
      this.logger.error('Invalid user: ' + JSON.stringify(requester.user));
      return false;
    }

    return requester;
  }
}
