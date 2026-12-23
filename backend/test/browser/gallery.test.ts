import { expectSuccess, type ApiClient } from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';
import { expect, test } from './fixtures.js';
import {
  card,
  expectCurrentPage,
  expectListed,
  listedNames,
  pageButton,
  uploadImages,
} from './helpers.js';

// Puts images of a user in the gallery
async function show(client: ApiClient, images: { id: string }[]) {
  for (const { id } of images) {
    expectSuccess(await client.post('/api/image/update', { id, listed: true }));
  }
}

test('shows the images people chose to show', async ({ page, user }) => {
  const image = await makePng();
  await user.client.uploadOk(image, 'hidden.png');
  await show(user.client, [await user.client.uploadOk(image, 'shown.png')]);

  await page.goto('gallery');
  await expect(card(page, 'shown')).toContainText(`By ${user.username}`);
  await expect(card(page, 'hidden')).toBeHidden();
  await card(page, 'shown').getByRole('button', { name: 'VIEW' }).click();
  await expect(page.getByRole('heading', { name: 'shown' })).toBeVisible();
});

test('goes back and forward between pages', async ({ page, user }) => {
  await show(user.client, await uploadImages(user.client, 25));

  await page.goto('gallery');
  await expect(page.locator('masonry mat-card')).toHaveCount(24);
  const firstPage = await listedNames(page);
  await expectCurrentPage(page, 1);

  await pageButton(page, 2).click();
  await expect.poll(() => listedNames(page)).not.toEqual(firstPage);
  await expectCurrentPage(page, 2);
  const secondPage = await listedNames(page);

  await page.goBack();
  await expectListed(page, firstPage);
  await expectCurrentPage(page, 1);
  await page.goForward();
  await expectListed(page, secondPage);
  await expectCurrentPage(page, 2);
});
