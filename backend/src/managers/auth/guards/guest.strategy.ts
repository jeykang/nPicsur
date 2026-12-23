import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { FastifyRequest } from 'fastify';
import { Strategy } from 'passport-strategy';
import {
  Fail,
  FT,
  HasFailed,
  ThrowIfFailed,
} from 'picsur-shared/dist/types/failable';
import {
  Requester,
  UserDbService,
} from '../../../collections/user-db/user-db.service.js';

class GuestPassportStrategy extends Strategy {
  // Will be overridden by the nest implementation
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async validate(req: FastifyRequest): Promise<any> {
    return undefined;
  }

  override authenticate(req: any) {
    this.validate(req)
      .then((requester) => this.success(requester))
      .catch((e) => this.error(e));
  }
}

@Injectable()
export class GuestStrategy extends PassportStrategy(
  GuestPassportStrategy,
  'guest',
) {
  constructor(private readonly usersService: UserDbService) {
    super();
  }

  // Requests without a valid login or API key are made by the guest user
  override async validate(): Promise<Requester> {
    const guest = await this.usersService.findGuestRequester();
    if (HasFailed(guest) && guest.getType() === FT.NotFound) {
      // It is created when the server starts, and cannot be deleted
      throw Fail(FT.Internal, undefined, 'There is no guest user');
    }
    return ThrowIfFailed(guest);
  }
}
