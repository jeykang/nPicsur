import { expectSuccess, type ApiClient } from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';
import { expect, test } from './fixtures.js';
import {
  card,
  clickImageAction,
  expectCurrentPage,
  expectListed,
  expectMessage,
  listedNames,
  logIn,
  openAccountMenu,
  pageButton,
  uploadImages,
} from './helpers.js';

async function createAlbum(
  client: ApiClient,
  name: string,
  images: { id: string }[] = [],
): Promise<string> {
  const { id } = expectSuccess(
    await client.post('/api/album/create', { name }),
  );
  if (images.length > 0) {
    expectSuccess(
      await client.post('/api/album/images/add', {
        id,
        image_ids: images.map((image) => image.id),
      }),
    );
  }
  return id;
}

test('creates, renames and deletes an album', async ({ page, user }) => {
  const dialog = page.getByRole('dialog');

  await logIn(page, user.client);
  await page.goto('');
  await openAccountMenu(page);
  await page.getByRole('menuitem', { name: 'My albums' }).click();
  await expect(
    page.getByText(
      'Create an album to group images and share them with one link.',
    ),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Create an album' }).click();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Trips');
  await dialog.getByRole('button', { name: 'CREATE' }).click();
  await expect(page.getByRole('heading', { name: 'Trips' })).toBeVisible();
  await expect(page.getByText('No images in this album yet.')).toBeVisible();

  await page.getByRole('button', { name: 'RENAME' }).click();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Journeys');
  await dialog.getByRole('button', { name: 'RENAME' }).click();
  await expect(page.getByRole('heading', { name: 'Journeys' })).toBeVisible();

  await page.getByRole('button', { name: 'DELETE' }).click();
  await dialog.getByRole('button', { name: 'DELETE' }).click();
  await expectMessage(page, 'Album deleted');
  await expect(
    page.getByText(
      'Create an album to group images and share them with one link.',
    ),
  ).toBeVisible();
});

test('adds an image to an album, for others to see', async ({ page, user }) => {
  const { id } = await user.client.uploadOk(await makePng(), 'beach.png');
  const albumId = await createAlbum(user.client, 'Trips');
  const dialog = page.getByRole('dialog');

  await logIn(page, user.client);
  await page.goto(`view/${id}`);
  await clickImageAction(page, 'Add to an album');
  await dialog.getByRole('checkbox', { name: 'Trips (0)' }).check();
  await expect(
    dialog.getByRole('checkbox', { name: 'Trips (1)' }),
  ).toBeChecked();
  await dialog.getByRole('textbox', { name: 'New album' }).fill('Best');
  await dialog.getByRole('button', { name: 'CREATE' }).click();
  await expectMessage(page, 'Added to Best');
  await dialog.getByRole('button', { name: 'DONE' }).click();

  await page.goto('albums');
  await expectListed(page, ['Best', 'Trips']);
  await card(page, 'Trips').click();
  await expectListed(page, ['beach']);
  await page.getByRole('button', { name: 'COPY LINK' }).click();
  await expectMessage(page, 'Album link copied');
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toMatch(new RegExp(`/album/${albumId}$`));

  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await page.goto(link);
  await expect(page.getByRole('button', { name: 'LOG IN' })).toBeVisible();
  await expectListed(page, ['beach']);
  await expect(
    page.getByRole('button', { name: 'REMOVE FROM ALBUM' }),
  ).toBeHidden();
});

test('keeps showing images when one is removed', async ({ page, user }) => {
  const images = await uploadImages(user.client, 25);
  const id = await createAlbum(user.client, 'Trips', images);
  const cards = page.locator('masonry mat-card');
  const removeFirst = () =>
    page.getByRole('button', { name: 'REMOVE FROM ALBUM' }).first().click();

  await logIn(page, user.client);
  await page.goto(`album/${id}/2`);
  await expect(cards).toHaveCount(1);
  await removeFirst();
  await expect(cards).toHaveCount(24);
  await expect(page).toHaveURL(/\/1$/);
  await removeFirst();
  await expect(cards).toHaveCount(23);
});

test('says when the last image is removed', async ({ page, user }) => {
  const images = await uploadImages(user.client, 1);
  const id = await createAlbum(user.client, 'Trips', images);

  await logIn(page, user.client);
  await page.goto(`album/${id}`);
  await page.getByRole('button', { name: 'REMOVE FROM ALBUM' }).click();
  await expectMessage(page, 'Image removed from the album');
  await expect(page.getByText('No images in this album yet.')).toBeVisible();
});

test('goes back and forward between pages of an album', async ({
  page,
  user,
}) => {
  const images = await uploadImages(user.client, 25);
  const id = await createAlbum(user.client, 'Trips', images);

  await page.goto(`album/${id}/1`);
  await expect(page.locator('masonry mat-card')).toHaveCount(24);
  const firstPage = await listedNames(page);

  await pageButton(page, 2).click();
  await expect(page.locator('masonry mat-card')).toHaveCount(1);
  await expectCurrentPage(page, 2);
  const secondPage = await listedNames(page);

  await page.goBack();
  await expectListed(page, firstPage);
  await expectCurrentPage(page, 1);
  await page.goForward();
  await expectListed(page, secondPage);
  await expectCurrentPage(page, 2);
});

test('goes back and forward between pages of albums', async ({
  page,
  user,
}) => {
  for (let i = 1; i <= 25; i++) await createAlbum(user.client, `album ${i}`);

  await logIn(page, user.client);
  await page.goto('albums');
  await expect(page.locator('masonry mat-card')).toHaveCount(24);

  await pageButton(page, 2).click();
  await expectListed(page, ['album 1']);
  await expectCurrentPage(page, 2);

  await page.goBack();
  await expect(page.locator('masonry mat-card')).toHaveCount(24);
  await expectCurrentPage(page, 1);
  await page.goForward();
  await expectListed(page, ['album 1']);
  await expectCurrentPage(page, 2);
});
