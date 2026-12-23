import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { ImageListFilters } from 'picsur-shared/dist/dto/api/image-manage.dto';
import { ImageEntryVariant } from 'picsur-shared/dist/dto/image-entry-variant.enum';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
  IsFailure,
} from 'picsur-shared/dist/types/failable';
import { FindResult } from 'picsur-shared/dist/types/find-result';
import { generateRandomString } from 'picsur-shared/dist/util/random';
import {
  EntityManager,
  In,
  IsNull,
  LessThan,
  MoreThan,
  Or,
  Repository,
} from 'typeorm';
import { EAlbumImageBackend } from '../../database/entities/albums/album-image.entity.js';
import { EImageFileBackend } from '../../database/entities/images/image-file.entity.js';
import { EImageBackend } from '../../database/entities/images/image.entity.js';
import { EUserBackend } from '../../database/entities/users/user.entity.js';
import { OwnedBy } from '../../util/collection.js';
import {
  DerivativeRow,
  ImageFileDBService,
  UploadFile,
} from './image-file-db.service.js';

// What it takes to show an image in some format
export interface ImageView {
  image: Pick<EImageBackend, 'id' | 'created'>;
  // The file type of its master, null when that is missing
  master: string | null;
  // The converted version that was asked for, null when there is none yet
  derivative: DerivativeRow | null;
}

// The same as one row. Without a converted version, its columns are null.
type ImageViewRow = ImageView['image'] &
  Pick<ImageView, 'master'> &
  (DerivativeRow | { key: null });

// Deleting an image deletes its rows first, and only then the data in object
// storage (if any). A failure halfway leaves unused objects behind, instead
// of images that are still listed but broken.
@Injectable()
export class ImageDBService {
  constructor(
    @InjectRepository(EImageBackend)
    private readonly imageRepo: Repository<EImageBackend>,
    private readonly imageFiles: ImageFileDBService,
  ) {}

  public async create(
    userid: string,
    filename: string,
    withDeleteKey: boolean,
    expiresAt: Date | null,
    files: UploadFile[],
  ): AsyncFailable<EImageBackend> {
    const imageEntity = new EImageBackend();
    imageEntity.id = randomUUID();
    imageEntity.user_id = userid;
    imageEntity.created = new Date();
    imageEntity.file_name = filename;
    imageEntity.expires_at = expiresAt;
    imageEntity.listed = false;
    if (withDeleteKey) imageEntity.delete_key = generateRandomString(32);

    // The data goes first, as a bucket can take long to accept it. During the
    // transaction below, a few uploads waiting for that would hold every
    // database connection there is, and nothing else would work.
    const rows: EImageFileBackend[] = [];
    for (const file of files) {
      const row = await this.imageFiles.storeFile(imageEntity.id, file);
      if (HasFailed(row)) {
        await this.imageFiles.discardFiles(rows);
        return row;
      }
      rows.push(row);
    }

    let committing = false;
    try {
      return await this.imageRepo.manager.transaction(async (manager) => {
        // Account deletion holds a write lock while collecting image IDs.
        const owner = await manager.findOne(EUserBackend, {
          where: { id: userid },
          select: { id: true },
          lock: { mode: 'pessimistic_read' },
        });
        if (!owner) throw Fail(FT.NotFound, 'Upload owner no longer exists');
        await manager.insert(EImageBackend, imageEntity);
        for (const row of rows) await manager.insert(EImageFileBackend, row);
        if (imageEntity.delete_key === null) delete imageEntity.delete_key;
        committing = true;
        return imageEntity;
      });
    } catch (error) {
      // After a failure during commit the image may exist all the same. Its
      // data then stays, and is left for GC when it does not.
      if (!committing) await this.imageFiles.discardFiles(rows);
      return IsFailure(error) ? error : Fail(FT.Database, error);
    }
  }

  public async findOne(
    id: string,
    userid: string | undefined,
  ): AsyncFailable<EImageBackend> {
    try {
      const found = await this.imageRepo.findOne({
        where: {
          id,
          ...OwnedBy(userid),
          expires_at: Or(IsNull(), MoreThan(new Date())),
        },
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');
      return found;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // Finds an image, the file type it is stored in, and its converted version
  // for this key, which is all that viewing a converted image needs. It is a
  // single query, in plain SQL because TypeORM uses about twice the processor
  // time for it.
  public async findView(id: string, key: string): AsyncFailable<ImageView> {
    let found: ImageViewRow | undefined;
    try {
      [found] = await this.imageRepo.query(
        `SELECT i.id, i.created, m.filetype AS master,
                d.image_id, d.key, d.filetype, d.data,
                d.storage, d.storage_key, d.last_read
           FROM e_image_backend i
           LEFT JOIN e_image_file_backend m
             ON m.image_id = i.id AND m.variant = $3
           LEFT JOIN e_image_derivative_backend d
             ON d.image_id = i.id AND d.key = $2
          WHERE i.id = $1 AND (i.expires_at IS NULL OR i.expires_at > $4)`,
        [id, key, ImageEntryVariant.MASTER, new Date()],
      );
    } catch (e) {
      return Fail(FT.Database, e);
    }
    if (!found) return Fail(FT.NotFound, 'Image not found');

    const { id: imageId, created, master, ...derivative } = found;
    return {
      image: { id: imageId, created },
      master,
      derivative: derivative.key === null ? null : derivative,
    };
  }

  public async findMany(
    count: number,
    page: number,
    userid: string | undefined,
    filters: ImageListFilters = {},
  ): AsyncFailable<FindResult<EImageBackend>> {
    if (count < 1 || page < 0) return Fail(FT.UsrValidation, 'Invalid page');
    if (count > 100) return Fail(FT.UsrValidation, 'Too many results');

    // Every image has one master and is in an album once, so the joins below
    // never repeat an image
    const query = this.imageRepo
      .createQueryBuilder('image')
      .orderBy('image.created', 'DESC')
      // Images uploaded at the same moment stay on their page
      .addOrderBy('image.id', 'DESC')
      .offset(count * page)
      .limit(count);
    if (userid !== undefined) {
      query.andWhere('image.user_id = :userid', { userid });
    }
    if (filters.search !== undefined) {
      // The name has to contain it as it is, % and _ included
      const escaped = filters.search.replace(/[\\%_]/g, '\\$&');
      query.andWhere('image.file_name ILIKE :search', {
        search: `%${escaped}%`,
      });
    }
    if (filters.filetypes !== undefined) {
      query
        .innerJoin(
          EImageFileBackend,
          'master',
          'master.image_id = image.id AND master.variant = :master',
          { master: ImageEntryVariant.MASTER },
        )
        .andWhere('master.filetype IN (:...filetypes)', {
          filetypes: filters.filetypes,
        });
    }
    if (filters.album_id !== undefined) {
      query.innerJoin(
        EAlbumImageBackend,
        'entry',
        'entry.image_id = image.id AND entry.album_id = :album',
        { album: filters.album_id },
      );
    }
    if (filters.uploaded_after !== undefined) {
      query.andWhere('image.created >= :after', {
        after: filters.uploaded_after,
      });
    }
    if (filters.uploaded_before !== undefined) {
      query.andWhere('image.created < :before', {
        before: filters.uploaded_before,
      });
    }

    try {
      const [found, amount] = await query.getManyAndCount();

      if (found === undefined) return Fail(FT.NotFound, 'Images not found');

      return {
        results: found,
        total: amount,
        page,
        pages: Math.ceil(amount / count),
      };
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // The images shown in the public gallery, newest first, with who uploaded
  // them
  public async findGallery(
    count: number,
    page: number,
  ): AsyncFailable<
    FindResult<
      EImageBackend & { user: { id: string; username: string } | null }
    >
  > {
    if (count < 1 || page < 0) return Fail(FT.UsrValidation, 'Invalid page');
    if (count > 100) return Fail(FT.UsrValidation, 'Too many results');

    try {
      const [found, amount] = await this.imageRepo
        .createQueryBuilder('image')
        .where('image.listed = true')
        .andWhere('(image.expires_at IS NULL OR image.expires_at > :now)', {
          now: new Date(),
        })
        .orderBy('image.created', 'DESC')
        .addOrderBy('image.id', 'DESC')
        .skip(count * page)
        .take(count)
        .getManyAndCount();

      const userIds = [...new Set(found.map((image) => image.user_id))];
      const users =
        userIds.length === 0
          ? []
          : await this.imageRepo.manager.getRepository(EUserBackend).find({
              where: { id: In(userIds) },
              select: { id: true, username: true },
            });
      const byId = new Map(
        users.map((user) => [
          user.id,
          { id: user.id, username: user.username },
        ]),
      );

      return {
        results: found.map((image) => ({
          ...image,
          user: byId.get(image.user_id) ?? null,
        })),
        total: amount,
        page,
        pages: Math.ceil(amount / count),
      };
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async update(
    id: string,
    userid: string | undefined,
    options: Partial<
      Pick<EImageBackend, 'file_name' | 'expires_at' | 'listed'>
    >,
  ): AsyncFailable<EImageBackend> {
    try {
      const found = await this.imageRepo.findOne({
        where: { id, ...OwnedBy(userid) },
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');

      if (options.file_name !== undefined) found.file_name = options.file_name;

      if (options.expires_at !== undefined)
        found.expires_at = options.expires_at;

      if (options.listed !== undefined) found.listed = options.listed;

      await this.imageRepo.save(found);

      return found;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async delete(
    ids: string[],
    userid: string | undefined,
  ): AsyncFailable<EImageBackend[]> {
    if (ids.length === 0) return [];
    if (ids.length > 500) return Fail(FT.UsrValidation, 'Too many results');

    let deletable_images: EImageBackend[];
    try {
      deletable_images = await this.imageRepo.find({
        where: { id: In(ids), ...OwnedBy(userid) },
      });
    } catch (e) {
      return Fail(FT.Database, e);
    }

    const available_ids = deletable_images.map((i) => i.id);
    if (available_ids.length === 0)
      return Fail(FT.NotFound, 'Images not found');

    try {
      await this.imageRepo.delete({ id: In(available_ids) });
    } catch (e) {
      return Fail(FT.Database, e);
    }

    await this.imageFiles.deleteStoredData(available_ids);
    return deletable_images;
  }

  public async deleteWithKey(
    id: string,
    key: string,
  ): AsyncFailable<EImageBackend> {
    try {
      const found = await this.imageRepo.findOne({
        where: { id, delete_key: key },
      });

      if (!found) return Fail(FT.NotFound, 'Image not found');

      await this.imageRepo.delete({ id: found.id });

      await this.imageFiles.deleteStoredData([found.id]);
      return found;
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  public async deleteAll(IAmSure: boolean): AsyncFailable<true> {
    if (!IAmSure)
      return Fail(
        FT.SysValidation,
        'You must confirm that you want to delete all images',
      );

    try {
      const deleted = await this.imageRepo
        .createQueryBuilder()
        .delete()
        .returning(['id'])
        .execute();
      const rows: { id: string }[] = deleted.raw;
      await this.imageFiles.deleteStoredData(rows.map((row) => row.id));
    } catch (e) {
      return Fail(FT.Database, e);
    }

    return true;
  }

  // Deletes the rows of every image of a user, as part of the transaction
  // the entity manager belongs to, and returns their ids. Their data in
  // object storage still has to be deleted with deleteStoredData once the
  // transaction is committed. Errors are thrown, to roll the transaction
  // back.
  public async deleteRowsOfUser(
    userid: string,
    manager: EntityManager,
  ): Promise<string[]> {
    const result = await manager
      .createQueryBuilder()
      .delete()
      .from(EImageBackend)
      .where({ user_id: userid })
      .returning(['id'])
      .execute();
    return (result.raw as { id: string }[]).map((image) => image.id);
  }

  // Counts the images of users that no longer exist, per user. Picsur 0.5
  // kept the images of deleted users.
  public async countOrphaned(): AsyncFailable<Map<string, number>> {
    try {
      const rows: { user_id: string; count: string }[] = await this.imageRepo
        .createQueryBuilder('image')
        .select('image.user_id', 'user_id')
        .addSelect('COUNT(*)', 'count')
        .where(this.orphanedCondition('image'))
        .groupBy('image.user_id')
        .getRawMany();
      return new Map(rows.map((row) => [row.user_id, Number(row.count)]));
    } catch (e) {
      return Fail(FT.Database, e);
    }
  }

  // Deletes the images of users that no longer exist
  public async deleteOrphaned(): AsyncFailable<number> {
    let deleted: { id: string }[];
    try {
      const result = await this.imageRepo
        .createQueryBuilder()
        .delete()
        .where(this.orphanedCondition(this.imageRepo.metadata.tableName))
        .returning(['id'])
        .execute();
      deleted = result.raw;
    } catch (e) {
      return Fail(FT.Database, e);
    }

    await this.imageFiles.deleteStoredData(deleted.map((image) => image.id));
    return deleted.length;
  }

  private orphanedCondition(imageAlias: string): string {
    const users = this.imageRepo.manager.dataSource.getMetadata(EUserBackend);
    return `NOT EXISTS (SELECT 1 FROM "${users.tableName}" "owner" WHERE "owner"."id" = "${imageAlias}"."user_id")`;
  }

  public async cleanupExpired(): AsyncFailable<number> {
    let deleted: { id: string }[];
    try {
      const result = await this.imageRepo
        .createQueryBuilder()
        .delete()
        .where({ expires_at: LessThan(new Date()) })
        .returning(['id'])
        .execute();
      deleted = result.raw;
    } catch (e) {
      return Fail(FT.Database, e);
    }

    await this.imageFiles.deleteStoredData(deleted.map((image) => image.id));
    return deleted.length;
  }
}
