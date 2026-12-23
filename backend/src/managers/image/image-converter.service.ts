import { Injectable } from '@nestjs/common';
import {
  AnimFileType,
  FileType,
  ImageFileType,
  SupportedFileTypeCategory,
} from 'picsur-shared/dist/dto/mimes.dto';
import { ServerSetting } from 'picsur-shared/dist/dto/server-settings.dto';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { ParseFileType } from 'picsur-shared/dist/util/parse-mime';
import {
  GetServerSettingDuration,
  GetServerSettingNumber,
} from '../../config/server-settings.js';
import { ConvertOptions } from '../../workers/image-worker.js';
import { ImageWorkerPool } from '../../workers/image-worker.pool.js';
import { ConversionLimiterService } from './conversion-limiter.service.js';
import { ImageResult } from './imageresult.js';

@Injectable()
export class ImageConverterService {
  constructor(
    private readonly limiter: ConversionLimiterService,
    private readonly workers: ImageWorkerPool,
  ) {}

  public async convert(
    image: Buffer,
    sourceFiletype: FileType,
    targetFiletype: FileType,
    options: ConvertOptions,
  ): AsyncFailable<ImageResult> {
    if (
      sourceFiletype.identifier === targetFiletype.identifier &&
      Object.keys(options).length === 0
    ) {
      return {
        filetype: targetFiletype.identifier,
        image,
      };
    }

    if (
      targetFiletype.category === SupportedFileTypeCategory.Image ||
      targetFiletype.category === SupportedFileTypeCategory.Animation
    ) {
      return this.convertImage(image, sourceFiletype, targetFiletype, options);
      //return this.convertAnimation(image, targetmime, options);
    } else {
      return Fail(FT.SysValidation, 'Unsupported mime type');
    }
  }

  // Makes sure an image can be read, by making a tiny version of it
  public async check(image: Buffer, filetype: FileType): AsyncFailable<true> {
    const target = ParseFileType(
      filetype.category === SupportedFileTypeCategory.Animation
        ? AnimFileType.WEBP
        : ImageFileType.WEBP,
    );
    if (HasFailed(target)) return target;

    const result = await this.convertImage(image, filetype, target, {
      width: 16,
    });
    return HasFailed(result) ? result : true;
  }

  // Only a limited amount of conversions run at the same time, each one runs
  // in a worker process and can take a lot of memory
  private async convertImage(
    image: Buffer,
    sourceFiletype: FileType,
    targetFiletype: FileType,
    options: ConvertOptions,
  ): AsyncFailable<ImageResult> {
    const release = await this.limiter.acquire();
    if (HasFailed(release)) return release;
    try {
      return await this.runConversion(
        image,
        sourceFiletype,
        targetFiletype,
        options,
      );
    } finally {
      release();
    }
  }

  private async runConversion(
    image: Buffer,
    sourceFiletype: FileType,
    targetFiletype: FileType,
    options: ConvertOptions,
  ): AsyncFailable<ImageResult> {
    const result = await this.workers.convert(
      image,
      {
        from: sourceFiletype.identifier,
        to: targetFiletype.identifier,
        options,
      },
      {
        time: GetServerSettingDuration(ServerSetting.ConversionTimeLimit),
        memory: GetServerSettingNumber(ServerSetting.ConversionMemoryLimit),
      },
    );
    if (HasFailed(result)) return result;

    return {
      image: result,
      filetype: targetFiletype.identifier,
    };
  }
}
