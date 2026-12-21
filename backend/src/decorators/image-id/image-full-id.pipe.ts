import { Injectable, PipeTransform } from '@nestjs/common';
import { Ext2FileType } from 'picsur-shared/dist/dto/mimes.dto';
import { FT, Fail, HasFailed } from 'picsur-shared/dist/types/failable';
import { ParseImageId } from 'picsur-shared/dist/util/image-id';
import { ImageFullId } from '../../models/constants/image-full-id.const.js';

@Injectable()
export class ImageFullIdPipe implements PipeTransform<string, ImageFullId> {
  transform(value: string): ImageFullId {
    const [token, ext, extra] = value.split('.');
    const id = ParseImageId(token);
    if (id === null || extra !== undefined)
      throw Fail(FT.UsrValidation, 'Invalid image identifier');

    if (ext === undefined)
      return { variant: 'original', id, ext: null, filetype: null };

    const filetype = Ext2FileType(ext);
    if (HasFailed(filetype))
      throw Fail(FT.UsrValidation, 'Invalid image identifier');

    return { variant: 'normal', id, ext, filetype };
  }
}
