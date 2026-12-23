import { Inject, Injectable, Logger } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy as JwtPassportStrategy } from 'passport-jwt';
import { JwtDataSchema } from 'picsur-shared/dist/dto/jwt.dto';
import {
  FT,
  HasFailed,
  ThrowIfFailed,
} from 'picsur-shared/dist/types/failable';
import {
  Requester,
  UserDbService,
} from '../../../collections/user-db/user-db.service.js';
import { JwtAlgorithm } from '../../../config/late/jwt.config.service.js';

@Injectable()
export class JwtStrategy extends PassportStrategy(JwtPassportStrategy, 'jwt') {
  private readonly logger = new Logger(JwtStrategy.name);

  constructor(
    @Inject('JWT_SECRET') jwtSecret: string,
    private readonly usersService: UserDbService,
  ) {
    // This will validate the jwt token itself
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtSecret,
      algorithms: [JwtAlgorithm],
    });
  }

  async validate(payload: any): Promise<Requester | false> {
    const result = JwtDataSchema.safeParse(payload);
    if (!result.success) {
      this.logger.error('JWT could not be parsed: ' + result.error);
      return false;
    }

    const found = await this.usersService.findRequester(result.data.uid);
    // The user was deleted, so the token is worth as much as an expired one.
    // Other failures say nothing about the token.
    if (HasFailed(found) && found.getType() === FT.NotFound) return false;

    const requester = ThrowIfFailed(found);
    const { user } = requester;
    const { generation, iat } = result.data;
    if (generation !== undefined) {
      if (generation !== user.generation) return false;
    } else if (user.generation && (iat ?? 0) * 1000 <= user.generation) {
      // Older tokens have only second-resolution issue times. An ambiguous
      // token needs a fresh login after a password change.
      return false;
    }
    return requester;
  }
}
