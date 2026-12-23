import { ApiClient, uniqueName } from '../e2e/helpers/api-client.js';
import { expect, test } from './fixtures.js';
import { expectMessage, logIn, openAccountMenu } from './helpers.js';

test('registers, logs out and logs in again', async ({ page, changeRole }) => {
  await changeRole('guest', (permissions) => [...permissions, 'user-register']);
  const username = uniqueName();
  const form = page.locator('form');

  await page.goto('user/login');
  await form.getByRole('button', { name: 'REGISTER' }).click();
  await expect(
    page.getByRole('heading', { name: 'Create an account' }),
  ).toBeVisible();
  await form.getByRole('textbox', { name: 'Username' }).fill(username);
  await form
    .getByRole('textbox', { name: 'Password', exact: true })
    .fill('correct-horse');
  await form
    .getByRole('textbox', { name: 'Confirm password' })
    .fill('correct-horse');
  await form.getByRole('button', { name: 'REGISTER' }).click();
  await expectMessage(page, 'Account created. You’re logged in');

  await openAccountMenu(page);
  await expect(page.getByRole('heading', { name: username })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await expectMessage(page, 'Logged out');

  await page
    .locator('mat-toolbar')
    .getByRole('button', { name: 'LOG IN' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Log in to your account' }),
  ).toBeVisible();
  await form.getByRole('textbox', { name: 'Username' }).fill(username);
  await form.getByRole('textbox', { name: 'Password' }).fill('correct-horse');
  await form.getByRole('button', { name: 'LOG IN' }).click();
  await expectMessage(page, 'Logged in');

  // Also after closing the page
  await page.reload();
  await openAccountMenu(page);
  await expect(page.getByRole('heading', { name: username })).toBeVisible();
});

test('refuses a wrong password', async ({ page, user }) => {
  const form = page.locator('form');
  await page.goto('user/login');
  await form.getByRole('textbox', { name: 'Username' }).fill(user.username);
  await form.getByRole('textbox', { name: 'Password' }).fill('wrong-horse');
  await form.getByRole('button', { name: 'LOG IN' }).click();
  await expectMessage(page, 'Wrong username or password');
  await expect(page).toHaveURL(/\/user\/login$/);
});

test('changes a password', async ({ page, user, server }) => {
  // Longer passwords are cut off at 72 bytes, and these take three bytes each
  const longest = '한'.repeat(24);
  const newPassword = page.getByRole('textbox', {
    name: 'New password',
    exact: true,
  });
  const confirmation = page.getByRole('textbox', {
    name: 'Confirm new password',
  });
  const submit = page.getByRole('button', { name: 'CHANGE PASSWORD' });

  await logIn(page, user.client);
  await page.goto('settings/account');
  await page
    .getByRole('textbox', { name: 'Current password' })
    .fill(user.password);
  await newPassword.fill(longest + '한');
  await confirmation.fill(longest + '한');
  await submit.click();
  await expect(page.getByText('at most 72 bytes').first()).toBeVisible();

  await newPassword.fill(longest);
  await confirmation.fill(longest);
  await submit.click();
  await expectMessage(page, 'Password changed');
  await new ApiClient(server.baseUrl).login(user.username, longest);
});

test('still opens for someone who was deleted', async ({
  page,
  user,
  admin,
}) => {
  await logIn(page, user.client);
  await admin.post('/api/user/delete', { id: user.id });

  await page.goto('gallery');
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'LOG IN' })).toBeVisible();
});

test('only links to the pages someone may open', async ({
  page,
  user,
  changeRole,
}) => {
  await changeRole('user', (permissions) =>
    permissions.filter((permission) => permission !== 'image-manage'),
  );
  await logIn(page, user.client);

  await page.goto('upload');
  await openAccountMenu(page);
  await expect(page.getByRole('menuitem')).toHaveText([/Settings/, /Log out/]);

  await page.goto('images');
  await expect(page).toHaveURL(/\/error\/401$/);
});
