import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { ImageEntryVariant } from 'picsur-shared/dist/dto/image-entry-variant.enum';
import { FileType2Mime } from 'picsur-shared/dist/dto/mimes.dto';
import { ServerSetting } from 'picsur-shared/dist/dto/server-settings.dto';
import { ExternalStorageDriver } from 'picsur-shared/dist/dto/storage-driver.enum';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { QueryFailedError, Repository } from 'typeorm';
import { GetServerSettingDuration } from '../../config/server-settings.js';
import { EImageDerivativeBackend } from '../../database/entities/images/image-derivative.entity.js';
import { EImageFileBackend } from '../../database/entities/images/image-file.entity.js';
import { ExternalStorage } from '../external-storage/external-storage.js';
import { ExternalStorageService } from '../external-storage/external-storage.service.js';

const A_DAY = 24 * 60 * 60 * 1000;

// An image file or derivative together with its data, wherever it is stored.
// Data in a bucket or a directory is read while it is used, like while it is
// sent, so it does not have to fit in memory all at once. A stream has to be
// read or destroyed.
export interface StoredImage {
  filetype: string;
  data: Buffer | Readable;
  // In bytes, when known
  size: number | null;
}

// All of the data of an image at once, like for converting it
export async function ReadImageData(image: StoredImage): AsyncFailable<Buffer> {
  if (Buffer.isBuffer(image.data)) return image.data;
  try {
    return await buffer(image.data);
  } catch (e) {
    return Fail(FT.Internal, 'Could not load image', e);
  }
}

interface StoredRow {
  filetype: string;
  data?: Buffer | null;
  storage: string | null;
  storage_key: string | null;
}

// Database row for a converted version, excluding data stored elsewhere
export interface DerivativeRow extends StoredRow {
  image_id: string;
  key: string;
  last_read: Date;
}

// Where a row's data is outside the database
interface StoredLocation {
  storage: string | null;
  storage_key: string | null;
}

export interface UploadFile {
  variant: ImageEntryVariant;
  data: Buffer;
  filetype: string;
}

// Keeps track of the files belonging to an image (the master and possibly
// the original upload) and of cached derivatives. Their data lives in the
// database, in a bucket or in a directory, depending on the configured
// driver. Rows always say where their data is, so they can be mixed.
@Injectable()
export class ImageFileDBService {
  private readonly logger = new Logger(ImageFileDBService.name);

  constructor(
    @InjectRepository(EImageFileBackend)
    private readonly imageFileRepo: Repository<EImageFileBackend>,

    @InjectRepository(EImageDerivativeBackend)
    private readonly imageDerivativeRepo: Repository<EImageDerivativeBackend>,

    private readonly storages: ExternalStorageService,
  ) {}

  // Stores the data of a file of a new image, and returns the row that says
  // where it is. That still has to be saved, together with the image. Files
  // are only written once, when an image is uploaded.
  public async storeFile(
    imageId: string,
    { variant, data, filetype }: UploadFile,
  ): AsyncFailable<EImageFileBackend> {
    const imageFile = new EImageFileBackend();
    imageFile.image_id = imageId;
    imageFile.variant = variant;
    imageFile.filetype = filetype;

    const location = await this.store(
      (storage) => storage.fileKey(imageId, variant),
      data,
      filetype,
    );
    if (HasFailed(location)) return location;
    imageFile.data = location.data;
    imageFile.storage = location.storage;
    imageFile.storage_key = location.storage_key;
    return imageFile;
  }

  // Removes what storeFile stored, for rows that were not saved after all
  public async discardFiles(files: EImageFileBackend[]): Promise<void> {
    await this.deleteStored(files);
  }

  public async getFile(
    imageId: string,
    variant: ImageEntryVariant,
  ): AsyncFailable<StoredImage> {
    let found: StoredRow | null;
    try {
      found = await this.imageFileRepo.findOne({
        where: { image_id: imageId ?? '', variant: variant ?? '' },
        select: {
          filetype: true,
          data: true,
          storage: true,
          storage_key: true,
        },
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }

    if (!found) return Fail(FT.NotFound, 'Image not found');
    return this.load(found);
  }

  // This is useful because you dont have to pull the whole image file
  public async getFileTypes(
    imageId: string,
  ): AsyncFailable<{ [key in ImageEntryVariant]?: string }> {
    try {
      const found = await this.imageFileRepo.find({
        where: { image_id: imageId },
        select: { variant: true, filetype: true },
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');

      const result: { [key in ImageEntryVariant]?: string } = {};
      for (const file of found) {
        result[file.variant] = file.filetype;
      }

      return result;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async addDerivative(
    imageId: string,
    key: string,
    filetype: string,
    file: Buffer,
  ): AsyncFailable<StoredImage> {
    const imageDerivative = new EImageDerivativeBackend();
    imageDerivative.image_id = imageId;
    imageDerivative.key = key;
    imageDerivative.filetype = filetype;
    imageDerivative.last_read = new Date();

    const location = await this.store(
      (storage) => storage.derivativeKey(imageId, key),
      file,
      filetype,
    );
    if (HasFailed(location)) return location;
    imageDerivative.data = location.data;
    imageDerivative.storage = location.storage;
    imageDerivative.storage_key = location.storage_key;

    try {
      await this.imageDerivativeRepo.save(imageDerivative);
    } catch (e) {
      // Without its row the stored file is never used
      await this.deleteStored([location]);
      // The image was deleted while it was being converted
      if (e instanceof QueryFailedError && e.driverError?.code === '23503') {
        return Fail(FT.NotFound, 'Image not found');
      }
      return Fail(FT.Database, e);
    }

    return { filetype, data: file, size: file.length };
  }

  // Returns null when derivative is not found
  public async getDerivative(
    imageId: string,
    key: string,
  ): AsyncFailable<StoredImage | null> {
    let derivative: DerivativeRow | null;
    try {
      derivative = await this.imageDerivativeRepo.findOne({
        where: { image_id: imageId, key },
        select: {
          image_id: true,
          key: true,
          filetype: true,
          data: true,
          storage: true,
          storage_key: true,
          last_read: true,
        },
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }
    if (!derivative) return null;
    return this.loadDerivative(derivative);
  }

  // Returns null when its data is gone
  public async loadDerivative(
    derivative: DerivativeRow,
  ): AsyncFailable<StoredImage | null> {
    const { image_id, key } = derivative;

    // Keep track of when it was last read, but not of every view, so those do
    // not all have to write to the database. Only the timestamp is written,
    // saving the entity would write the whole image again. Done first, as
    // nothing may fail anymore once its data is being read.
    if (
      Date.now() - derivative.last_read.getTime() >
      this.lastReadPrecision()
    ) {
      try {
        await this.imageDerivativeRepo.update(
          { image_id, key },
          { last_read: new Date() },
        );
      } catch (e) {
        return Fail(FT.Database, e);
      }
    }

    // Also when it is in storage that is not configured anymore
    const loaded =
      derivative.data === null &&
      !this.storages.get(derivative.storage)?.isConfigured
        ? Fail(
            FT.NotFound,
            'This converted version is in storage that is not used',
          )
        : await this.load(derivative);
    if (HasFailed(loaded)) {
      // The object is gone, e.g. the bucket was cleaned up. Forget about it
      // so it gets generated again.
      if (loaded.getType() === FT.NotFound) {
        await this.imageDerivativeRepo
          .delete({ image_id, key })
          .catch(() => undefined);
        return null;
      }
      return loaded;
    }

    return loaded;
  }

  // Removes the converted versions of an image that were not used for longest,
  // when there are more than this many
  public async trimDerivatives(
    imageId: string,
    keep: number,
  ): AsyncFailable<true> {
    try {
      const unused = this.imageDerivativeRepo
        .createQueryBuilder('candidate')
        .select('candidate._id')
        .where('candidate.image_id = :imageId')
        .orderBy('candidate.last_read', 'DESC')
        .addOrderBy('candidate._id', 'DESC')
        .offset(keep);
      const result = await this.imageDerivativeRepo
        .createQueryBuilder()
        .delete()
        .where(`_id IN (${unused.getQuery()})`, { imageId })
        .returning(['storage', 'storage_key'])
        .execute();
      await this.deleteStored(result.raw);
      return true;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async cleanupDerivatives(
    olderThanSeconds: number,
  ): AsyncFailable<number> {
    try {
      return await this.dropDerivatives('last_read < :cutoff', {
        cutoff: new Date(Date.now() - olderThanSeconds * 1000),
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async dropDerivatives(
    condition: string,
    parameters: Record<string, unknown>,
    derivatives = this.imageDerivativeRepo,
  ): Promise<number> {
    const batchSize = 500;
    let total = 0;
    for (;;) {
      const batch = derivatives
        .createQueryBuilder('candidate')
        .select('candidate._id')
        .where(condition)
        .orderBy('candidate._id', 'ASC')
        .limit(batchSize)
        .setLock('pessimistic_write');
      const result = await derivatives
        .createQueryBuilder()
        .delete()
        .where(`_id IN (${batch.getQuery()})`, parameters)
        .returning(['storage', 'storage_key'])
        .execute();
      const rows: StoredLocation[] = result.raw;
      await this.deleteStored(rows);
      total += rows.length;
      if (rows.length < batchSize) return total;
    }
  }

  // Removes the stored data of images that were deleted from the database
  public async deleteStoredData(imageIds: string[]): Promise<void> {
    if (imageIds.length === 0) return;

    for (const storage of this.storages.configured) {
      const result = await storage.deleteImages(imageIds);
      if (HasFailed(result)) {
        // Nothing refers to these files anymore, they only take up space.
        // The storage gc command cleans them up later.
        result.print(this.logger, {
          prefix: `Cleaning up deleted images in ${storage.description}:`,
        });
      }
    }
  }

  // How far, in milliseconds, the time a converted version was last read may
  // be behind. A day, unless those that are not used get removed so soon that
  // this would remove versions that are.
  private lastReadPrecision(): number {
    const removeAfter = GetServerSettingDuration(
      ServerSetting.RemoveDerivativesAfter,
    );
    return removeAfter === 0 ? A_DAY : Math.min(A_DAY, removeAfter / 7);
  }

  // Writes image data to where new data goes, and returns what the row should
  // contain to find it again
  private async store(
    keyIn: (storage: ExternalStorage) => string,
    data: Buffer,
    filetype: string,
  ): AsyncFailable<{
    data: Buffer | null;
    storage: ExternalStorageDriver | null;
    storage_key: string | null;
  }> {
    const target = this.storages.writeTarget;
    if (target === null) return { data, storage: null, storage_key: null };

    const key = keyIn(target);
    const mime = FileType2Mime(filetype);
    const stored = await target.put(
      key,
      data,
      HasFailed(mime) ? 'application/octet-stream' : mime,
    );
    if (HasFailed(stored)) return stored;

    return { data: null, storage: target.driver, storage_key: key };
  }

  private async load(row: StoredRow): AsyncFailable<StoredImage> {
    if (row.data !== null && row.data !== undefined) {
      return { filetype: row.filetype, data: row.data, size: row.data.length };
    }
    if (row.storage_key === null) {
      return Fail(FT.Internal, 'Image data is missing');
    }

    const storage = this.storages.get(row.storage);
    if (!storage?.isConfigured) {
      // Only happens when the database refers to files in storage that is
      // not configured anymore
      return Fail(
        FT.Internal,
        'Image storage is not configured',
        `Image data is stored in ${row.storage}, which is not configured`,
      );
    }
    const stored = await storage.getStream(row.storage_key);
    if (HasFailed(stored)) return stored;
    return { filetype: row.filetype, data: stored.stream, size: stored.size };
  }

  // Deletes what is stored outside the database for these rows
  private async deleteStored(locations: StoredLocation[]) {
    const keys = new Map<string, string[]>();
    for (const { storage, storage_key } of locations) {
      if (storage === null || storage_key === null) continue;
      const group = keys.get(storage);
      if (group) group.push(storage_key);
      else keys.set(storage, [storage_key]);
    }

    for (const [driver, storageKeys] of keys) {
      const storage = this.storages.get(driver);
      if (!storage?.isConfigured) continue;
      const result = await storage.delete(storageKeys);
      if (HasFailed(result)) {
        result.print(this.logger, { prefix: 'Deleting stored files:' });
      }
    }
  }
}
