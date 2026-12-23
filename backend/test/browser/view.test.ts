import sharp from 'sharp';
import { expectSuccess } from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';
import { expect, test } from './fixtures.js';
import { choose, clickImageAction, expectMessage, logIn } from './helpers.js';

test('has links to the image in every format', async ({ page, user }) => {
  const { id } = await user.client.uploadOk(await makePng(), 'holiday.png');
  const address = page.getByRole('textbox', { name: 'Image URL' });

  await page.goto(`view/${id}`);
  await expect(page.getByRole('heading', { name: 'holiday' })).toBeVisible();
  await expect(address).toHaveValue(/\.jpg$/);
  const jpeg = await page.request.get(await address.inputValue());
  expect(jpeg.headers()['content-type']).toBe('image/jpeg');

  await choose(page.getByRole('combobox', { name: 'Image format' }), 'WEBP');
  await expect(address).toHaveValue(/\.webp$/);
  const webp = await page.request.get(await address.inputValue());
  expect(webp.headers()['content-type']).toBe('image/webp');

  await page.getByRole('button', { name: 'Copy' }).first().click();
  await expectMessage(page, 'Copied Image URL!');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    await address.inputValue(),
  );
});

test('makes HTML that shows any name as it is', async ({ page, user }) => {
  const name = 'a"><script src=//evil.example/x.js></script> & more';
  const { id } = await user.client.uploadOk(await makePng(), 'image.png');
  expectSuccess(
    await user.client.post('/api/image/update', { id, file_name: name }),
  );
  const link = page.getByRole('textbox', { name: 'HTML' });

  await page.goto(`view/${id}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('evil');
  for (const format of ['PNG', 'JPG']) {
    await choose(page.getByRole('combobox', { name: 'Image format' }), format);
    await expect(link).toHaveValue(new RegExp(`\\.${format}"`, 'i'));
    const elements = await page.evaluate(
      (html) => {
        const { body } = new DOMParser().parseFromString(html, 'text/html');
        return Array.from(body.querySelectorAll('*'), (element) => ({
          tag: element.tagName,
          alt: element.getAttribute('alt'),
        }));
      },
      await link.inputValue(),
    );
    expect(elements).toEqual([{ tag: 'IMG', alt: name }]);
  }
});

test('only loads a larger image for a larger window', async ({
  page,
  user,
}) => {
  const { id } = await user.client.uploadOk(await makePng(), 'holiday.png');
  const widths = new Set<number>();
  page.on('request', (request) => {
    const width = new URL(request.url()).searchParams.get('width');
    if (width !== null) widths.add(Number(width));
  });
  // The page looks at the size of the window when something happens in it
  const resizeTo = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole('button', { name: 'Copy' }).first().click();
  };

  await page.setViewportSize({ width: 1300, height: 900 });
  await page.goto(`view/${id}`);
  await expect(page.getByRole('img', { name: 'holiday' })).toBeVisible();
  for (const width of [1290, 1200, 1100, 1000, 900, 2000]) {
    await resizeTo(width);
  }
  await expect.poll(() => [...widths]).toEqual([1920, 2560]);
});

test('leaves when the image expires', async ({ page, user }) => {
  const day = 24 * 60 * 60;
  const upload = await user.client.upload(
    await makePng(),
    'holiday.png',
    `?expires_after=${30 * day}`,
  );
  const { id } = expectSuccess(upload);

  await page.clock.install();
  await page.goto(`view/${id}`);
  await expect(page.getByRole('heading', { name: 'holiday' })).toBeVisible();
  await page.clock.fastForward(29 * day * 1000);
  await expect(page).toHaveURL(/\/view\//);
  await page.clock.fastForward(2 * day * 1000);
  await expectMessage(page, 'Image expired');
  await expect(page).toHaveURL(/\/upload$/);
});

test('changes an image', async ({ page, user }) => {
  const { id } = await user.client.uploadOk(await makePng(), 'holiday.png');
  const title = page.getByRole('textbox', { name: 'Image name' });

  await logIn(page, user.client);
  await page.goto(`view/${id}`);
  await clickImageAction(page, 'Edit image');
  await expect(title).toHaveValue('holiday');
  // As much as the server takes
  await expect(title).toHaveAttribute('maxlength', '255');
  await title.fill('last holiday');
  await page
    .getByRole('switch', { name: 'Show in the public gallery' })
    .click();
  await page.getByRole('button', { name: 'SAVE' }).click();
  await expectMessage(page, 'Image updated');
  await expect(
    page.getByRole('heading', { name: 'last holiday' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Gallery' }).click();
  await expect(page.getByText('last holiday', { exact: true })).toBeVisible();
});

test('deletes an image', async ({ page, user }) => {
  const { id } = await user.client.uploadOk(await makePng(), 'holiday.png');
  const dialog = page.getByRole('dialog');

  await logIn(page, user.client);
  await page.goto(`view/${id}`);
  await clickImageAction(page, 'Delete image');
  await dialog.getByRole('button', { name: 'CANCEL' }).click();
  await expect(dialog).toBeHidden();
  await clickImageAction(page, 'Delete image');
  await dialog.getByRole('button', { name: 'DELETE' }).click();
  await expectMessage(page, 'Image deleted');

  await page.goto(`view/${id}`);
  await expectMessage(page, 'not found');
  await expect(page).toHaveURL(/\/upload$/);
});

test('makes customized links', async ({ page, user }) => {
  const { id } = await user.client.uploadOk(await makePng(), 'holiday.png');
  const dialog = page.getByRole('dialog');

  await page.goto(`view/${id}`);
  await clickImageAction(page, 'Customize image');
  await dialog.getByRole('spinbutton', { name: 'Width' }).fill('32');
  await dialog.getByRole('switch', { name: 'Greyscale' }).click();
  const link = dialog.getByRole('textbox', { name: 'Customized image URL' });
  await expect(link).toHaveValue(/greyscale=/);

  const image = await page.request.get(await link.inputValue());
  expect(image.status()).toBe(200);
  expect(await sharp(await image.body()).metadata()).toMatchObject({
    format: 'jpeg',
    width: 32,
    height: 24,
  });
});

test('only lets others look at an image', async ({ page, user }) => {
  const { id } = await user.client.uploadOk(await makePng(), 'holiday.png');

  await page.goto(`view/${id}`);
  await page.getByRole('button', { name: 'Show image actions' }).hover();
  // Now that they are open, the same button downloads the image
  for (const action of ['Download the image', 'Share image']) {
    await expect(page.getByRole('button', { name: action })).toBeVisible();
  }
  for (const action of ['Add to an album', 'Edit image', 'Delete image']) {
    await expect(page.getByRole('button', { name: action })).toBeHidden();
  }
});

test('asks before a deletion link deletes the image', async ({
  page,
  user,
}) => {
  const image = await user.client.uploadOk(await makePng(), 'holiday.png');
  const link = `delete/${image.id}/${image.delete_key}`;

  await page.goto(link);
  await page.getByRole('button', { name: 'Keep image' }).click();
  await expect(page.getByRole('heading', { name: 'holiday' })).toBeVisible();

  await page.goto(link);
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/\/error\/delete-success$/);
  await page.goto(`view/${image.id}`);
  await expectMessage(page, 'not found');
});
