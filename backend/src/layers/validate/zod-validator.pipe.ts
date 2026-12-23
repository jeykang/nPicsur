/**
 * This file was originally taken directly from:
 *   https://github.com/anatine/zod-plugins/blob/main/libs/zod-nestjs/src/lib/zod-validation-pipe.ts
 */

import {
  ArgumentMetadata,
  Injectable,
  Optional,
  PipeTransform,
} from '@nestjs/common';
import { Fail, FT } from 'picsur-shared/dist/types/failable';
import { ZodDtoStatic } from 'picsur-shared/dist/util/create-zod-dto';
import { HasNul } from '../../util/has-nul.js';

export interface ZodValidationPipeOptions {
  validateCustom?: boolean;
}

@Injectable()
export class ZodValidationPipe implements PipeTransform {
  private validateCustom: boolean;

  constructor(@Optional() options?: ZodValidationPipeOptions) {
    this.validateCustom = options?.validateCustom ?? false;
  }

  public transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (!this.validateCustom && metadata.type === 'custom') return value;

    const zodSchema = (metadata?.metatype as ZodDtoStatic)?.zodSchema;

    if (zodSchema) {
      const parseResult = zodSchema.safeParse(value);

      if (!parseResult.success) {
        throw Fail(FT.UsrValidation, 'Invalid data', parseResult.error);
      }
      if (HasNul(parseResult.data)) {
        throw Fail(
          FT.UsrValidation,
          'Invalid data',
          'Contains a NUL character',
        );
      }

      return parseResult.data;
    }

    return value;
  }
}
