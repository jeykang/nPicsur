import { Injectable, PipeTransform } from '@nestjs/common';
import { FT, Fail } from 'picsur-shared/dist/types/failable';
import { ParseImageId } from 'picsur-shared/dist/util/image-id';

@Injectable()
export class ImageIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    const id = ParseImageId(value);
    if (id === null) throw Fail(FT.UsrValidation, 'Invalid image ID');
    return id;
  }
}
