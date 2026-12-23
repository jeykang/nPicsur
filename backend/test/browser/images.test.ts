import { expectSuccess } from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';
import { expect, test } from './fixtures.js';
import {
  card,
  expectListed,
  expectMessage,
  logIn,
  openAccountMenu,
  uploadImages,
} from './helpers.js';

test('lists the images someone uploaded', async ({ page, user, admin }) => {
  await admin.uploadOk(await makePng(), 'of the admin.png');
  await uploadImages(user.client, 3);

  await logIn(page, user.client);
  await page.goto('');
  await openAccountMenu(page);
  await page.getByRole('menuitem', { name: 'My images' }).click();
  await expectListed(page, ['image 1', 'image 2', 'image 3']);
  await expect(page.getByRole('img', { name: 'image 2' })).toBeVisible();

  await card(page, 'image 2').getByRole('button', { name: 'VIEW' }).click();
  await expect(page.getByRole('heading', { name: 'image 2' })).toBeVisible();
});

test('deletes images, one or several at a time', async ({ page, user }) => {
  await uploadImages(user.client, 4);
  const confirm = page
    .getByRole('dialog')
    .getByRole('button', { name: 'DELETE' });

  await logIn(page, user.client);
  await page.goto('images');
  await card(page, 'image 1').getByRole('button', { name: 'DELETE' }).click();
  await confirm.click();
  await expectMessage(page, 'Image deleted');
  await expectListed(page, ['image 2', 'image 3', 'image 4']);

  await page.getByRole('button', { name: 'SELECT' }).click();
  await page.getByRole('checkbox', { name: 'Select image 2' }).check();
  await page.getByRole('checkbox', { name: 'Select image 4' }).check();
  await page
    .locator('.selection')
    .getByRole('button', { name: 'DELETE' })
    .click();
  await confirm.click();
  await expectMessage(page, '2 images deleted');
  await expectListed(page, ['image 3']);
});

test('finds images by name', async ({ page, user }) => {
  // Enough for not every page to have a button
  await uploadImages(user.client, 7 * 24);
  await user.client.uploadOk(await makePng(), 'needle.png');
  const search = page.getByRole('searchbox', { name: 'Search by name' });
  const pages = page
    .locator('paginator')
    .getByRole('button', { name: /^\d+$/ });
  const allPages = ['1', '2', '3', '4', '5', '8'];

  await logIn(page, user.client);
  await page.goto('images');
  await expect(pages).toHaveText(allPages);

  await search.fill('needle');
  await expectListed(page, ['needle']);
  await expect(pages).toHaveText(['1']);

  await search.fill('haystack');
  await expect(
    page.getByRole('heading', { name: 'No images match your filters' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'CLEAR FILTERS' }).click();
  await expect(search).toHaveValue('');
  await expect(pages).toHaveText(allPages);
});

test('lists images until they expire', async ({ page, user }) => {
  const day = 24 * 60 * 60;
  const image = await makePng();
  for (const [name, days] of [
    ['a day', 1],
    ['a week', 7],
    ['a month', 30],
  ] as const) {
    expectSuccess(
      await user.client.upload(
        image,
        `${name}.png`,
        `?expires_after=${days * day}`,
      ),
    );
  }
  await user.client.uploadOk(image, 'forever.png');

  await page.clock.install();
  await logIn(page, user.client);
  await page.goto('images');
  await expectListed(page, ['a day', 'a week', 'a month', 'forever']);
  await page.clock.fastForward(2 * day * 1000);
  await expectListed(page, ['a week', 'a month', 'forever']);
  await page.clock.fastForward(27 * day * 1000);
  await expectListed(page, ['a month', 'forever']);
  await page.clock.fastForward(2 * day * 1000);
  await expectListed(page, ['forever']);
});
