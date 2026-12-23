import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { fileTypeFromBuffer, FileTypeResult } from 'file-type';
import { Readable } from 'node:stream';
import { ImageListFilters } from 'picsur-shared/dist/dto/api/image-manage.dto';
import { ImageRequestParams } from 'picsur-shared/dist/dto/api/image.dto';
import { ImageEntryVariant } from 'picsur-shared/dist/dto/image-entry-variant.enum';
import {
  AnimFileType,
  FileType,
  FileType2Ext,
  ImageFileType,
  Mime2FileType,
} from 'picsur-shared/dist/dto/mimes.dto';
import { ServerSetting } from 'picsur-shared/dist/dto/server-settings.dto';
import { UsrPreference } from 'picsur-shared/dist/dto/usr-preferences.enum';
import { MaxFileNameLength } from 'picsur-shared/dist/entities/image.entity';
import {
  AsyncFailable,
  Fail,
  Failable,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { FindResult } from 'picsur-shared/dist/types/find-result';
import { ParseFileType } from 'picsur-shared/dist/util/parse-mime';
import {
  ImageDBService,
  ImageView,
} from '../../collections/image-db/image-db.service.js';
import {
  ImageFileDBService,
  ReadImageData,
  StoredImage,
} from '../../collections/image-db/image-file-db.service.js';
import { UsrPreferenceDbService } from '../../collections/preference-db/usr-preference-db.service.js';
import {
  GetServerSettingBool,
  GetServerSettingDuration,
} from '../../config/server-settings.js';
import { EImageBackend } from '../../database/entities/images/image.entity.js';
import { MutexFallBack } from '../../util/mutex-fallback.js';
import { ConversionLimiterService } from './conversion-limiter.service.js';
import { MasterDimensions } from './dimensions.js';
import { ImageConverterService } from './image-converter.service.js';
import { ImageProcessorService } from './image-processor.service.js';
import { IsICO } from '../../workers/codecs/ico.js';
import { IsQOI } from '../../workers/codecs/qoi.js';
import { IsTGA } from '../../workers/codecs/tga.js';
import { IsAnimatedWebP } from './webp.js';

// Images can be resized to at most this many pixels, or their own size when
// that is larger
const MaxUpscalePixels = 4096 * 4096;
// Converted versions kept per image
const MaxDerivativesPerImage = 50;

@Injectable()
export class ImageManagerService {
  private readonly logger = new Logger(ImageManagerService.name);

  constructor(
    private readonly imagesService: ImageDBService,
    private readonly imageFilesService: ImageFileDBService,
    private readonly processService: ImageProcessorService,
    private readonly convertService: ImageConverterService,
    private readonly conversionLimiter: ConversionLimiterService,
    private readonly userPref: UsrPreferenceDbService,
  ) {}

  public async findOne(id: string): AsyncFailable<EImageBackend> {
    return await this.imagesService.findOne(id, undefined);
  }

  // Finds an image together with what getConverted needs to know about it
  public async findView(
    id: string,
    fileType: string,
    options: ImageRequestParams,
  ): AsyncFailable<ImageView> {
    return await this.imagesService.findView(
      id,
      this.getConvertKey(fileType, options),
    );
  }

  public async findMany(
    count: number,
    page: number,
    userid: string | undefined,
    filters?: ImageListFilters,
  ): AsyncFailable<FindResult<EImageBackend>> {
    return await this.imagesService.findMany(count, page, userid, filters);
  }

  public async update(
    id: string,
    userid: string | undefined,
    options: Partial<
      Pick<EImageBackend, 'file_name' | 'expires_at' | 'listed'>
    >,
    byGuest = false,
  ): AsyncFailable<EImageBackend> {
    if (options.expires_at !== undefined && options.expires_at !== null) {
      if (options.expires_at < new Date()) {
        return Fail(FT.UsrValidation, 'Expiration date must be in the future');
      }
    }

    // Guests can not keep an upload for longer than uploading lets them
    const limit = GetServerSettingDuration(ServerSetting.GuestUploadExpiry);
    if (byGuest && limit > 0 && options.expires_at !== undefined) {
      const image = await this.imagesService.findOne(id, userid);
      if (HasFailed(image)) return image;
      const latest = image.created.getTime() + limit;
      if (
        options.expires_at === null ||
        options.expires_at.getTime() > latest
      ) {
        return Fail(
          FT.UsrValidation,
          `Uploads of guests expire at ${new Date(latest).toISOString()} at the latest`,
        );
      }
    }

    return await this.imagesService.update(id, userid, options);
  }

  public async deleteMany(
    ids: string[],
    userid: string | undefined,
  ): AsyncFailable<EImageBackend[]> {
    return await this.imagesService.delete(ids, userid);
  }

  public async deleteWithKey(
    imageId: string,
    key: string,
  ): AsyncFailable<EImageBackend> {
    return await this.imagesService.deleteWithKey(imageId, key);
  }

  public async upload(
    userid: string,
    filename: string,
    image: Buffer,
    withDeleteKey: boolean,
    // Seconds until it expires, 0 for never, otherwise the user's default
    expiresAfter?: number,
    // Uploaded by a visitor who is not logged in
    byGuest = false,
  ): AsyncFailable<EImageBackend> {
    const fileType = await this.getFileTypeFromBuffer(image);
    if (HasFailed(fileType)) return fileType;

    // Check if need to save orignal
    const keepOriginal = await this.userPref.getBooleanPreference(
      userid,
      UsrPreference.KeepOriginal,
    );
    if (HasFailed(keepOriginal)) return keepOriginal;

    const expiresAt = await this.getUploadExpiry(userid, expiresAfter, byGuest);
    if (HasFailed(expiresAt)) return expiresAt;

    // Process
    const processResult = await this.processService.process(image, fileType);
    if (HasFailed(processResult)) return processResult;

    // Strip extension from filename
    const index = filename.lastIndexOf('.');
    const name = (index === -1 ? filename : filename.substring(0, index))
      // Postgres cannot store these
      .replaceAll('\0', '')
      .slice(0, MaxFileNameLength)
      // Cutting it off should not leave half an emoji
      .replace(/[\uD800-\uDBFF]$/, '');

    const files = [
      {
        variant: ImageEntryVariant.MASTER,
        data: processResult.image,
        filetype: processResult.filetype,
      },
    ];
    if (keepOriginal) {
      files.push({
        variant: ImageEntryVariant.ORIGINAL,
        data: image,
        filetype: fileType.identifier,
      });
    }
    return this.imagesService.create(
      userid,
      name,
      withDeleteKey,
      expiresAt,
      files,
    );
  }

  // What the image converted to this file type with these options is cached
  // under. Only the options that are applied count, so it changes when
  // editing is turned on or off.
  public getConvertKey(fileType: string, options: ImageRequestParams): string {
    return this.getConvertHash(fileType, this.getEffectiveOptions(options));
  }

  // When an upload expires: when it asks to, otherwise when its uploader
  // wants new images to. Guest uploads expire at the latest after the time the
  // server settings give.
  private async getUploadExpiry(
    userid: string,
    expiresAfter: number | undefined,
    byGuest: boolean,
  ): AsyncFailable<Date | null> {
    let seconds = expiresAfter;
    if (seconds === undefined) {
      const preference = await this.userPref.getNumberPreference(
        userid,
        UsrPreference.DefaultExpiry,
      );
      if (HasFailed(preference)) return preference;
      seconds = preference;
    }

    if (byGuest) {
      const limit =
        GetServerSettingDuration(ServerSetting.GuestUploadExpiry) / 1000;
      if (limit > 0 && (seconds === 0 || seconds > limit)) seconds = limit;
    }

    return seconds === 0 ? null : new Date(Date.now() + seconds * 1000);
  }

  // Client identifies who asked for it, for rate limiting. Passing view skips
  // looking up what findView already found.
  public async getConverted(
    imageId: string,
    fileType: string,
    options: ImageRequestParams,
    client: string,
    view?: ImageView,
  ): AsyncFailable<StoredImage> {
    const targetFileType = ParseFileType(fileType);
    if (HasFailed(targetFileType)) return targetFileType;

    // The cache key has to match what is actually rendered, otherwise an
    // unedited image would be cached for the edited parameters while editing
    // is disabled.
    const effectiveOptions = this.getEffectiveOptions(options);
    const converted_key = this.getConvertHash(fileType, effectiveOptions);

    // Nothing to convert, serve the master as it is. Nobody has to wait for
    // others who want the same then.
    if (Object.keys(effectiveOptions).length === 0) {
      const isStoredAs = await this.isStoredAs(imageId, targetFileType, view);
      if (HasFailed(isStoredAs)) return isStoredAs;
      if (isStoredAs) return this.getMaster(imageId);
    }

    // The key is another one when editing was turned on or off in the meantime
    if (view?.derivative?.key === converted_key) {
      const found = await this.imageFilesService.loadDerivative(
        view.derivative,
      );
      if (found !== null) return found;
    }

    return MutexFallBack(
      `${imageId}-${converted_key}`,
      () => {
        return this.imageFilesService.getDerivative(imageId, converted_key);
      },
      async () => {
        const masterImage = await this.getMaster(imageId);
        if (HasFailed(masterImage)) return masterImage;

        const sourceFileType = ParseFileType(masterImage.filetype);
        if (HasFailed(sourceFileType)) {
          if (masterImage.data instanceof Readable) masterImage.data.destroy();
          return sourceFileType;
        }

        const masterData = await ReadImageData(masterImage);
        if (HasFailed(masterData)) return masterData;

        const sizeAllowed = this.checkOutputSize(masterData, effectiveOptions);
        if (HasFailed(sizeAllowed)) return sizeAllowed;

        const clientAllowed = this.conversionLimiter.checkClient(client);
        if (HasFailed(clientAllowed)) return clientAllowed;

        const startTime = Date.now();
        const convertResult = await this.convertService.convert(
          masterData,
          sourceFileType,
          targetFileType,
          effectiveOptions,
        );
        if (HasFailed(convertResult)) return convertResult;

        this.logger.verbose(
          `Converted ${imageId} from ${sourceFileType.identifier} to ${
            targetFileType.identifier
          } in ${Date.now() - startTime}ms`,
        );

        const added = await this.imageFilesService.addDerivative(
          imageId,
          converted_key,
          convertResult.filetype,
          convertResult.image,
        );
        if (HasFailed(added)) return added;

        // Don't let a single image collect an unlimited amount of them. The
        // new one is fine when this fails, the next one tries again.
        const trimmed = await this.imageFilesService.trimDerivatives(
          imageId,
          MaxDerivativesPerImage,
        );
        if (HasFailed(trimmed)) {
          trimmed.print(this.logger, { prefix: 'Removing old conversions:' });
        }

        return added;
      },
    );
  }

  // A still WebP is as much a .webp as an animated one is
  private async isStoredAs(
    imageId: string,
    fileType: FileType,
    view?: ImageView,
  ): AsyncFailable<boolean> {
    let stored = view?.master;
    if (!stored) {
      const mimes = await this.getFileMimes(imageId);
      if (HasFailed(mimes)) return mimes;
      stored = mimes[ImageEntryVariant.MASTER];
    }
    const master = ParseFileType(stored);
    return (
      !HasFailed(master) &&
      FileType2Ext(master.identifier) === FileType2Ext(fileType.identifier)
    );
  }

  // Resizing is meant for getting a differently sized version of an image,
  // not for making the server render gigantic ones
  private checkOutputSize(
    master: Buffer,
    options: ImageRequestParams,
  ): Failable<true> {
    if (!options.width && !options.height) return true;

    const source = MasterDimensions(master);
    if (source === null) return true;

    let { width, height } = source;
    if (options.width && options.height) {
      width = options.width;
      height = options.height;
    } else if (options.width) {
      width = options.width;
      height = Math.max(1, Math.round((source.height * width) / source.width));
    } else if (options.height) {
      height = options.height;
      width = Math.max(1, Math.round((source.width * height) / source.height));
    }
    if (options.shrinkonly) {
      width = Math.min(width, source.width);
      height = Math.min(height, source.height);
    }

    const allowed = Math.max(source.width * source.height, MaxUpscalePixels);
    if (width * height > allowed) {
      return Fail(FT.UsrValidation, 'The requested size is too large');
    }
    return true;
  }

  // File getters ==============================================================

  public async getMaster(imageId: string): AsyncFailable<StoredImage> {
    return this.imageFilesService.getFile(imageId, ImageEntryVariant.MASTER);
  }

  public async getOriginal(imageId: string): AsyncFailable<StoredImage> {
    return this.imageFilesService.getFile(imageId, ImageEntryVariant.ORIGINAL);
  }

  public async getOriginalFileType(imageId: string): AsyncFailable<FileType> {
    const filetypes = await this.imageFilesService.getFileTypes(imageId);
    if (HasFailed(filetypes)) return filetypes;

    if (filetypes['original'] === undefined)
      return Fail(FT.NotFound, 'No original file');

    return ParseFileType(filetypes['original']);
  }

  public async getFileMimes(imageId: string): AsyncFailable<{
    [ImageEntryVariant.MASTER]: string;
    [ImageEntryVariant.ORIGINAL]: string | undefined;
  }> {
    const result = await this.imageFilesService.getFileTypes(imageId);
    if (HasFailed(result)) return result;

    if (result[ImageEntryVariant.MASTER] === undefined) {
      return Fail(FT.NotFound, 'The image file is missing');
    }

    return {
      [ImageEntryVariant.MASTER]: result[ImageEntryVariant.MASTER],
      [ImageEntryVariant.ORIGINAL]: result[ImageEntryVariant.ORIGINAL],
    };
  }

  // Util stuff ==================================================================

  private async getFileTypeFromBuffer(image: Buffer): AsyncFailable<FileType> {
    const filetypeResult: FileTypeResult | undefined =
      await fileTypeFromBuffer(image);

    let mime: string | undefined;
    if (filetypeResult === undefined) {
      // Formats that file-type does not know
      if (IsQOI(image)) mime = 'image/x-qoi';
      else if (IsTGA(image)) mime = 'image/x-tga';
    } else if (filetypeResult.mime === 'image/x-icon' && !IsICO(image)) {
      // Only four bytes identify icons, which some TGA images start with too
      if (IsTGA(image)) mime = 'image/x-tga';
    } else {
      mime = filetypeResult.mime;
    }

    if (mime === undefined) mime = 'other/unknown';

    let filetype: string | undefined;
    if (mime === 'image/webp') {
      if (IsAnimatedWebP(image)) filetype = AnimFileType.WEBP;
      else filetype = ImageFileType.WEBP;
    }
    if (filetype === undefined) {
      const parsed = Mime2FileType(mime);
      if (HasFailed(parsed)) {
        return Fail(
          FT.UsrValidation,
          'Unsupported file type',
          parsed.getReason(),
        );
      }
      filetype = parsed;
    }

    return ParseFileType(filetype);
  }

  private getEffectiveOptions(options: ImageRequestParams): ImageRequestParams {
    return GetServerSettingBool(ServerSetting.AllowEditing) ? options : {};
  }

  private getConvertHash(fileType: string, options: ImageRequestParams) {
    // Return a sha256 hash of the stringified options
    const stringified = JSON.stringify({ mime: fileType, ...options });
    const hash = createHash('sha256');
    hash.update(stringified);
    const digest = hash.digest('hex');
    return digest;
  }
}
