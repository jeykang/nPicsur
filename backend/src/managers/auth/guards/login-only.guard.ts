import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Fail, FT } from 'picsur-shared/dist/types/failable';
import { UsesApiKey } from './apikey.strategy.js';

// Refuses api keys on the routes marked with the LoginOnly decorator
@Injectable()
export class LoginOnlyGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (!UsesApiKey(context.switchToHttp().getRequest())) return true;

    const what = this.reflector.get<string>('login-only', context.getHandler());
    throw Fail(FT.Permission, `Log in to ${what}`);
  }
}
