import { ImageEntryVariant } from 'picsur-shared/dist/dto/image-entry-variant.enum';
import { ImageFileType } from 'picsur-shared/dist/dto/mimes.dto';
import { ThrowIfFailed } from 'picsur-shared/dist/types/failable';
import { describe, expect, it, vi } from 'vitest';
import type { ImageView } from '../../src/collections/image-db/image-db.service.js';
import type { StoredImage } from '../../src/collections/image-db/image-file-db.service.js';
import { ImageManagerService } from '../../src/managers/image/image-manager.service.js';

// Without anything but the files of images
function managerOf(files: object) {
  const none = {} as any;
  return new ImageManagerService(none, files as any, none, none, none, none);
}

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
    const images = managerOf(files);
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

describe('converted versions that were found along with their image', () => {
  const stored = (filetype: string): StoredImage => ({
    filetype,
    data: Buffer.from(filetype),
    size: filetype.length,
  });
  const found = stored('found');
  const lookedUp = stored('looked up');
  const master = stored('master');

  function setup(isGone = false) {
    const files = {
      loadDerivative: vi.fn(async () => (isGone ? null : found)),
      getDerivative: vi.fn(async () => lookedUp),
      getFile: vi.fn(async () => master),
      getFileTypes: vi.fn(),
    };
    const images = managerOf(files);
    // Of an image that is stored as a PNG
    const view = (key: string): ImageView => ({
      image: { id: 'image', created: new Date() },
      master: ImageFileType.PNG,
      derivative: {
        image_id: 'image',
        key,
        filetype: 'found',
        storage: null,
        storage_key: null,
        last_read: new Date(),
      },
    });
    return { files, images, view };
  }

  it.each([{}, { width: 10 }])(
    'are not looked up again (%j)',
    async (options) => {
      const { files, images, view } = setup();
      const asked = view(images.getConvertKey(ImageFileType.WEBP, options));
      const image = await images.getConverted(
        'image',
        ImageFileType.WEBP,
        options,
        'client',
        asked,
      );
      expect(image).toBe(found);
      expect(files.loadDerivative).toHaveBeenCalledWith(asked.derivative);
      expect(files.getDerivative).not.toHaveBeenCalled();
      expect(files.getFileTypes).not.toHaveBeenCalled();
    },
  );

  it('are looked up again when their data is gone', async () => {
    const { images, view } = setup(true);
    const asked = view(images.getConvertKey(ImageFileType.WEBP, {}));
    const image = await images.getConverted(
      'image',
      ImageFileType.WEBP,
      {},
      'client',
      asked,
    );
    expect(image).toBe(lookedUp);
  });

  // Like when an admin turns editing off in the meantime
  it('are not used when they are not what is asked for', async () => {
    const { files, images, view } = setup();
    const other = view(images.getConvertKey(ImageFileType.WEBP, { width: 10 }));
    const image = await images.getConverted(
      'image',
      ImageFileType.WEBP,
      {},
      'client',
      other,
    );
    expect(image).toBe(lookedUp);
    expect(files.loadDerivative).not.toHaveBeenCalled();
    expect(files.getDerivative).toHaveBeenCalledWith(
      'image',
      images.getConvertKey(ImageFileType.WEBP, {}),
    );
  });

  // Older versions of Picsur made copies of images in their own format
  it('are not used instead of the image as it is stored', async () => {
    const { files, images, view } = setup();
    const copy = view(images.getConvertKey(ImageFileType.PNG, {}));
    const image = await images.getConverted(
      'image',
      ImageFileType.PNG,
      {},
      'client',
      copy,
    );
    expect(image).toBe(master);
    expect(files.loadDerivative).not.toHaveBeenCalled();
  });
});
