import { Body, Controller, Get, Logger, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  UserChangePasswordRequest,
  UserChangePasswordResponse,
  UserCheckNameRequest,
  UserCheckNameResponse,
  UserLoginResponse,
  UserMePermissionsResponse,
  UserMeResponse,
  UserRegisterRequest,
  UserRegisterResponse,
} from 'picsur-shared/dist/dto/api/user.dto';
import type { SessionUser } from '../../../models/transformers/user.transformer.js';
import { Fail, FT, ThrowIfFailed } from 'picsur-shared/dist/types/failable';
import { UserDbService } from '../../../collections/user-db/user-db.service.js';
import { LoginConfigService } from '../../../config/early/login.config.service.js';
import { EasyThrottle } from '../../../decorators/easy-throttle.decorator.js';
import {
  NoPermissions,
  RequiredPermissions,
  UseLocalAuth,
} from '../../../decorators/permissions.decorator.js';
import {
  ReqUser,
  ReqUserID,
} from '../../../decorators/request-user.decorator.js';
import { Returns } from '../../../decorators/returns.decorator.js';
import { AuthManagerService } from '../../../managers/auth/auth-manager.service.js';
import { ApiKeyPrefix } from '../../../managers/auth/guards/apikey.strategy.js';
import { Permission } from '../../../models/constants/permissions.const.js';
import {
  EUserBackend2EUser,
  toSessionUser,
} from '../../../models/transformers/user.transformer.js';

@Controller('api/user')
export class UserController {
  private readonly logger = new Logger(UserController.name);

  constructor(
    private readonly usersService: UserDbService,
    private readonly authService: AuthManagerService,
    private readonly loginConfig: LoginConfigService,
  ) {}

  @Post('login')
  @Returns(UserLoginResponse)
  @UseLocalAuth(Permission.UserLogin)
  @EasyThrottle(30, 300)
  async login(@ReqUser() user: SessionUser): Promise<UserLoginResponse> {
    const jwt_token = ThrowIfFailed(await this.authService.createToken(user));

    return { jwt_token };
  }

  @Post('register')
  @Returns(UserRegisterResponse)
  @RequiredPermissions(Permission.UserRegister)
  @EasyThrottle(5, 300)
  async register(
    @Body() register: UserRegisterRequest,
  ): Promise<UserRegisterResponse> {
    // An account that cannot be logged in to is no use
    if (!this.loginConfig.password) {
      throw Fail(
        FT.Permission,
        'Logging in with a password is turned off, so is registering with one',
      );
    }
    const user = ThrowIfFailed(
      await this.usersService.create(register.username, register.password),
    );

    return EUserBackend2EUser(user);
  }

  @Post('checkname')
  @Returns(UserCheckNameResponse)
  @RequiredPermissions(Permission.UserRegister)
  @EasyThrottle(20)
  async checkName(
    @Body() checkName: UserCheckNameRequest,
  ): Promise<UserCheckNameResponse> {
    return ThrowIfFailed(
      await this.usersService.checkUsername(checkName.username),
    );
  }

  @Get('me')
  @Returns(UserMeResponse)
  @RequiredPermissions(Permission.UserKeepLogin)
  async me(
    @ReqUser() session: SessionUser,
    @Req() req: FastifyRequest,
  ): Promise<UserMeResponse> {
    const backenduser = ThrowIfFailed(
      await this.usersService.findOne(session.id),
    );

    const user = EUserBackend2EUser(backenduser);

    // An api key cannot be exchanged for a session token, that token would
    // keep working after the api key is deleted
    const viaApiKey = req.headers.authorization?.startsWith(ApiKeyPrefix);
    const token = viaApiKey
      ? ''
      : ThrowIfFailed(await this.authService.createToken(session));

    return { user, token };
  }

  @Post('me/password')
  @Returns(UserChangePasswordResponse)
  @RequiredPermissions(Permission.UserKeepLogin)
  @EasyThrottle(10, 300)
  async changePassword(
    @ReqUserID() userid: string,
    @Body() body: UserChangePasswordRequest,
    @Req() req: FastifyRequest,
  ): Promise<UserChangePasswordResponse> {
    // This hands out a session token, which api keys cannot be exchanged for
    if (req.headers.authorization?.startsWith(ApiKeyPrefix)) {
      throw Fail(FT.Permission, 'Log in to change your password');
    }

    const user = ThrowIfFailed(
      await this.usersService.changePassword(
        userid,
        body.current_password,
        body.new_password,
      ),
    );

    // Changing the password logged out every session, this one included
    const jwt_token = ThrowIfFailed(
      await this.authService.createToken(toSessionUser(user)),
    );
    return { jwt_token };
  }

  // You can always check your permissions
  @Get('me/permissions')
  @Returns(UserMePermissionsResponse)
  @NoPermissions()
  async refresh(
    @ReqUserID() userid: string,
  ): Promise<UserMePermissionsResponse> {
    const permissions = ThrowIfFailed(
      await this.usersService.getPermissions(userid),
    );

    return { permissions };
  }
}
