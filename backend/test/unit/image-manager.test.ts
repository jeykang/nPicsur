import { ImageEntryVariant } from 'picsur-shared/dist/dto/image-entry-variant.enum';
import { ImageFileType } from 'picsur-shared/dist/dto/mimes.dto';
import { ThrowIfFailed } from 'picsur-shared/dist/types/failable';
import { describe, expect, it, vi } from 'vitest';
import type { StoredImage } from '../../src/collections/image-db/image-file-db.service.js';
import { ImageManagerService } from '../../src/managers/image/image-manager.service.js';

describe('images in the format they are stored in', () => {
  const master: StoredImage = {
    filetype: ImageFileType.PNG,
    data: Buffer.from('png'),
    size: 3,
  };

  function manager(getFile: () => Promise<StoredImage>) {
    const files = {
      getFile: vi.fn(getFile),
      getDerivative: vi.fn(async () => null),
      getFileTypes: async () => ({
        [ImageEntryVariant.MASTER]: ImageFileType.PNG,
      }),
    };
    const none = {} as any;
    const images = new ImageManagerService(
      none,
      files as any,
      none,
      none,
      none,
      none,
    );
    const get = () =>
      images.getConverted('image', ImageFileType.PNG, {}, 'client');
    return { files, get };
  }

  it('are served as they are', async () => {
    const { files, get } = manager(async () => master);
    expect(ThrowIfFailed(await get())).toBe(master);
    expect(files.getDerivative).not.toHaveBeenCalled();
  });

  // Everyone used to wait for those who came before them
  it('are loaded for every viewer at once', async () => {
    let finish = () => {};
    const loaded = new Promise<StoredImage>((resolve) => {
      finish = () => resolve(master);
    });
    const { files, get } = manager(() => loaded);

    const viewers = Array.from({ length: 5 }, get);
    await vi.waitFor(() => expect(files.getFile).toHaveBeenCalledTimes(5));
    finish();
    for (const viewer of viewers) {
      expect(ThrowIfFailed(await viewer)).toBe(master);
    }
  });
});
