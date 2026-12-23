import { Injectable, Logger } from '@nestjs/common';
import { ServerSetting } from 'picsur-shared/dist/dto/server-settings.dto';
import { GetServerSettingAnyNumber } from '../server-settings.js';

@Injectable()
export class MultipartConfigService {
  private readonly logger = new Logger(MultipartConfigService.name);

  constructor() {
    this.logger.log('Max file size: ' + this.getMaxFileSize());
  }

  public getMaxFileSize(): number {
    return GetServerSettingAnyNumber(ServerSetting.MaxFileSize);
  }

  public getLimits(fileLimit?: number) {
    return {
      fieldNameSize: 128,
      fieldSize: 1024,
      fields: 20,
      files: fileLimit ?? 20,
      fileSize: this.getMaxFileSize(),
    };
  }
}
