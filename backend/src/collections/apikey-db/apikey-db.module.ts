import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EApiKeyBackend } from '../../database/entities/apikey.entity.js';
import { UserDbModule } from '../user-db/user-db.module.js';
import { ApiKeyDbService } from './apikey-db.service.js';

@Module({
  imports: [UserDbModule, TypeOrmModule.forFeature([EApiKeyBackend])],
  providers: [ApiKeyDbService],
  exports: [ApiKeyDbService],
})
export class ApiKeyDbModule {}
