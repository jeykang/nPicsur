import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import {
  brokenFile,
  expectMessage,
  hold,
  imageFile,
  logIn,
  paste,
  type TestFile,
} from './helpers.js';

const waysToUpload: Record<
  string,
  (page: Page, files: TestFile[]) => Promise<void>
> = {
  chosen: (page, files) =>
    page.locator('input[type=file]').setInputFiles(files),
  dropped: (page, files) => page.locator('my-dropzone').drop({ files }),
  pasted: paste,
};

for (const [way, upload] of Object.entries(waysToUpload)) {
  test(`shows an image that is ${way}`, async ({ page, user }) => {
    await logIn(page, user.client);
    await page.goto('');
    await expect(page.locator('my-dropzone')).toBeVisible();
    await upload(page, [await imageFile('holiday.png')]);

    await expect(page).toHaveURL(/\/view\/[^/]+$/);
    await expect(page.getByRole('heading', { name: 'holiday' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'holiday' })).toBeVisible();
  });

  test(`uploads several images that are ${way}`, async ({ page, user }) => {
    await logIn(page, user.client);
    await page.goto('upload');
    await expect(page.locator('my-dropzone')).toBeVisible();
    await upload(page, [
      await imageFile('one.png'),
      brokenFile('broken.png'),
      await imageFile('two.png'),
    ]);

    await expect(
      page.getByRole('heading', { name: '2 of 3 images uploaded' }),
    ).toBeVisible();
    await expect(page.locator('.results').getByRole('listitem')).toHaveText([
      'one.png',
      /^\s*broken\.png: ./,
      'two.png',
    ]);
    await page.getByRole('link', { name: 'two.png' }).click();
    await expect(page.getByRole('heading', { name: 'two' })).toBeVisible();
  });
}

test('goes back when an image is refused', async ({ page, user }) => {
  await logIn(page, user.client);
  await page.goto('upload');
  await expect(page.locator('my-dropzone')).toBeVisible();
  await paste(page, [brokenFile('broken.png')]);
  await expectMessage(page, 'Unsupported file type');
  await expect(page).toHaveURL(/\/upload$/);
});

for (const [count, message] of [
  [1, 'Image uploaded'],
  [2, '2 images uploaded'],
] as const) {
  test(`stays on another page when ${count} finished uploading`, async ({
    page,
    user,
  }) => {
    await logIn(page, user.client);
    await page.goto('upload');
    await expect(page.locator('my-dropzone')).toBeVisible();
    const release = await hold(page, '**/api/image/upload');
    const file = await imageFile('slow.png');
    await paste(page, Array(count).fill(file));
    await expect(
      page.getByRole('heading', { name: 'Uploading…' }),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Gallery' }).click();
    await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
    release();
    await expectMessage(page, message);
    await expect(page).toHaveURL(/\/gallery/);
  });
}

test('asks guests to log in', async ({ page }) => {
  await page.goto('');
  await page.getByRole('link', { name: 'Log in to upload' }).click();
  await expect(
    page.getByRole('heading', { name: 'Log in to your account' }),
  ).toBeVisible();
});
