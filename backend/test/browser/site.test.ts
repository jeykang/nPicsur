import type { Page } from '@playwright/test';
import { expectSuccess, type ApiClient } from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';
import { expect, test } from './fixtures.js';
import { logIn } from './helpers.js';

// Visits each path, and expects its heading, no errors in the console, and a
// name for every button
async function openPages(page: Page, pages: Record<string, string>) {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  // Screen readers only say "button" for these: a tooltip is a description, not
  // a name. A failure lists their text, which is the name of their icon.
  const nameless = page.getByRole('button', { name: /^\s*$/ });
  for (const [path, heading] of Object.entries(pages)) {
    await test.step(`open /${path}`, async () => {
      await page.goto(path);
      await expect(
        page.getByRole('heading', { name: heading, level: 1, exact: true }),
      ).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(errors).toEqual([]);
      await expect(nameless).toHaveText([]);
    });
  }
}

// An image and an album with it, to have something to open
async function imagePages(client: ApiClient) {
  const image = await client.uploadOk(await makePng(), 'holiday.png');
  const album = expectSuccess(
    await client.post('/api/album/create', { name: 'Trips' }),
  );
  expectSuccess(
    await client.post('/api/album/images/add', {
      id: album.id,
      image_ids: [image.id],
    }),
  );
  return {
    gallery: 'Gallery',
    [`view/${image.id}`]: 'holiday',
    [`album/${album.id}`]: 'Trips',
    [`delete/${image.id}/${image.delete_key}`]: 'Delete this image?',
  };
}

test('opens every page for a guest', async ({ page, user, changeRole }) => {
  await changeRole('guest', (permissions) => [...permissions, 'user-register']);
  await openPages(page, {
    '': 'Log in to upload',
    'user/login': 'Log in to your account',
    'user/register': 'Create an account',
    'no/such/page': '404 - Page not found',
    ...(await imagePages(user.client)),
  });
});

test('opens every page for a user', async ({ page, user }) => {
  // So that the table of API keys has a row, with a button in it
  expectSuccess(await user.client.post('/api/apikeys/create', {}));
  await logIn(page, user.client);
  await openPages(page, {
    '': 'Upload images',
    ...(await imagePages(user.client)),
    images: 'Your images',
    albums: 'Your albums',
    'settings/general': 'Preferences',
    'settings/account': 'Account',
    'settings/apikeys': 'API keys',
    'settings/sharex': 'ShareX configuration',
  });
});

test('opens every page for an admin', async ({ page, admin, user }) => {
  await logIn(page, admin);
  await openPages(page, {
    'settings/users': 'Users',
    'settings/users/add': 'Add user',
    [`settings/users/edit/${user.id}`]: `Edit user "${user.username}"`,
    'settings/roles': 'Roles',
    'settings/roles/add': 'Add role',
    'settings/roles/edit/user': 'Edit role "user"',
    'settings/server': 'Server',
  });
});

test('asks again for what it could not load', async ({ page }) => {
  let failures = 2;
  await page.route('**/api/info', (route) =>
    failures-- > 0 ? route.fulfill({ status: 502 }) : route.continue(),
  );
  await page.goto('gallery');
  // What it shows until it knows
  await expect(page.locator('app-footer')).toContainText('V0.0.0');
  await expect(page.locator('app-footer')).not.toContainText('V0.0.0');
});

test('recovers when the server was away', async ({ page }) => {
  await page.route('**/api/**', (route) => route.abort());
  await page.goto('gallery');
  await expect(
    page.getByRole('heading', { name: 'Picsur could not be loaded' }),
  ).toBeVisible();
  await page.unrouteAll();
  await page.getByRole('button', { name: 'TRY AGAIN' }).click();
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
});

test('remembers the theme', async ({ page }) => {
  await page.goto('gallery');
  await expect(page.locator('html')).not.toHaveClass(/theme-light/);
  await page.getByRole('button', { name: 'Choose a theme' }).click();
  await page.getByRole('menuitem', { name: 'Light' }).click();
  await expect(page.locator('html')).toHaveClass(/theme-light/);
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/theme-light/);
});
