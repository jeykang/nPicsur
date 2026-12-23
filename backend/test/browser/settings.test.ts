import { readFile } from 'node:fs/promises';
import {
  ApiClient,
  createUser,
  expectSuccess,
  uniqueName,
} from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';
import { restart, update } from '../e2e/helpers/settings.js';
import { expect, test } from './fixtures.js';
import { choose, expectMessage, hold, imageFile, logIn } from './helpers.js';

test('keeps preferences', async ({ page, user }) => {
  const expiry = page.getByRole('combobox', {
    name: 'New images expire after',
  });

  await logIn(page, user.client);
  // Wait for preferences to reload once the user is known, otherwise that
  // reload closes an already-open dropdown
  await page.goto('settings/general', { waitUntil: 'networkidle' });
  await choose(expiry, '1 Week');
  await expectMessage(page, 'Updated New images expire after');
  await page.reload();
  await expect(expiry).toHaveText('1 Week');
  const upload = await user.client.upload(await makePng());
  expect(expectSuccess(upload).expires_at).not.toBeNull();
});

test('creates, renames and deletes an API key', async ({
  page,
  user,
  server,
}) => {
  const dialog = page.getByRole('dialog');
  const name = page.getByRole('textbox', { name: 'Name' });
  const deleteButton = page.getByRole('button', {
    name: 'Delete API key phone',
  });

  await logIn(page, user.client);
  await page.goto('settings/apikeys');
  await page.getByRole('button', { name: 'Create an API key' }).click();
  const key = await dialog
    .getByRole('textbox', { name: 'API key' })
    .inputValue();
  await dialog.getByRole('button', { name: 'DONE' }).click();
  const me = await new ApiClient(server.baseUrl).get('/api/user/me', {
    headers: { Authorization: `Api-Key ${key}` },
  });
  expect(expectSuccess(me).user.username).toBe(user.username);

  await name.fill('phone');
  await name.press('Enter');
  await expectMessage(page, 'API key name updated');
  await expect(deleteButton).toBeVisible();
  await page.reload();
  await expect(name).toHaveValue('phone');

  await deleteButton.click();
  await dialog.getByRole('button', { name: 'DELETE' }).click();
  await expectMessage(page, 'API key deleted');
  await expect(name).toBeHidden();
});

test('only lists the API keys of an admin themselves', async ({
  page,
  user,
  admin,
}) => {
  const other = await createUser(admin, ['admin']);
  for (const [client, name] of [
    [user.client, 'theirs'],
    [other.client, 'mine'],
  ] as const) {
    const { id } = expectSuccess(await client.post('/api/apikeys/create', {}));
    expectSuccess(await client.post('/api/apikeys/update', { id, name }));
  }

  await logIn(page, other.client);
  const release = await hold(page, '**/api/user/me');
  await page.goto('settings/apikeys');
  await expect(page.getByRole('heading', { name: 'API keys' })).toBeVisible();
  release();
  const names = page.getByRole('textbox', { name: 'Name' });
  await expect(names).toHaveCount(1);
  await expect(names).toHaveValue('mine');
});

test('exports a ShareX configuration', async ({ page, user }) => {
  await logIn(page, user.client);
  await page.goto('settings/sharex');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'EXPORT CONFIGURATION' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('Picsur-ShareX-target.sxcu');

  const config = JSON.parse(await readFile(await download.path(), 'utf8'));
  const upload = await page.request.post(config.RequestURL, {
    headers: config.Headers,
    multipart: { [config.FileFormName]: await imageFile('screenshot.png') },
  });
  expect(await upload.json()).toMatchObject({
    success: true,
    data: { user_id: user.id, file_name: 'screenshot' },
  });
});

test('creates, changes and deletes a user', async ({ page, admin, server }) => {
  const username = uniqueName();
  const row = page.getByRole('row').filter({ hasText: username });

  await logIn(page, admin);
  await page.goto('settings/users');
  await page.getByRole('button', { name: 'Add a user' }).click();
  await page.getByRole('textbox', { name: 'Username' }).fill(username);
  await page.getByRole('textbox', { name: 'Password' }).fill('correct-horse');
  await choose(page.getByRole('combobox', { name: 'Roles' }), 'admin');
  await page.getByRole('button', { name: 'ADD USER', exact: true }).click();
  await expectMessage(page, 'User created');
  await expect(row).toContainText('admin');
  await new ApiClient(server.baseUrl).login(username, 'correct-horse');

  await page.getByRole('button', { name: `Edit ${username}` }).click();
  await page.getByRole('button', { name: 'Remove admin' }).click();
  await page.getByRole('button', { name: 'SAVE' }).click();
  await expectMessage(page, 'User updated');
  await expect(row).toBeVisible();
  await expect(row).not.toContainText('admin');

  await page.getByRole('button', { name: `Delete ${username}` }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'DELETE' })
    .click();
  await expectMessage(page, 'User deleted');
  await expect(row).toBeHidden();
});

test('creates, changes and deletes a role', async ({ page, admin }) => {
  const name = uniqueName('role');
  const row = page.getByRole('row').filter({ hasText: name });
  const chips = page.locator('mat-chip-row');
  const picker = page.getByRole('combobox', { name: 'Permissions' });

  await logIn(page, admin);
  await page.goto('settings/roles');
  await page.getByRole('button', { name: 'Add a role' }).click();
  await page.getByRole('textbox', { name: 'Role name' }).fill(name);
  for (const permission of ['View images and albums', 'Upload images']) {
    await choose(picker, permission);
  }
  await page.getByRole('button', { name: 'ADD ROLE', exact: true }).click();
  await expectMessage(page, 'Role created');
  await expect(row).toContainText('Upload images');

  await page.getByRole('button', { name: `Edit ${name}` }).click();
  await expect(chips).toHaveText([/View images and albums/, /Upload images/]);
  await page.getByRole('button', { name: 'Remove Upload images' }).click();
  await page.getByRole('button', { name: 'SAVE' }).click();
  await expectMessage(page, 'Role updated');
  await expect(row).toContainText('View images and albums');
  await expect(row).not.toContainText('Upload images');

  await page.getByRole('button', { name: `Delete ${name}` }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'DELETE' })
    .click();
  await expectMessage(page, 'Role deleted');
  await expect(row).toBeHidden();
});

test('does not save a role that could not be loaded', async ({
  page,
  admin,
}) => {
  await logIn(page, admin);
  await page.route('**/api/roles/info', (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.goto('settings/roles/edit/user');
  await expectMessage(page, 'The server cannot be reached');
  await expect(page.getByRole('button', { name: 'SAVE' })).toBeDisabled();
});

test('changes server settings', async ({ page, admin }) => {
  const expiry = page.getByRole('textbox', {
    name: 'Guest uploads expire after',
  });
  const save = page.getByRole('button', { name: 'SAVE' });

  await logIn(page, admin);
  await page.goto('settings/server');
  const original = await expiry.inputValue();
  await expect(save).toBeDisabled();
  await expiry.fill('soon');
  await save.click();
  await expect(page.locator('mat-error')).toBeVisible();

  await expiry.fill('2 days');
  await save.click();
  await expectMessage(page, 'Saved');
  await page.reload();
  await expect(expiry).toHaveValue('2 days');
  await expiry.fill(original);
  await save.click();
  await expectMessage(page, 'Saved');
});

test('restarts the server when a setting needs it', async ({ page, admin }) => {
  const conversions = page.getByRole('textbox', {
    name: 'Maximum concurrent conversions',
  });

  await logIn(page, admin);
  await page.goto('settings/server');
  await conversions.fill('3');
  await page.getByRole('button', { name: 'SAVE' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Restart' })
    .click();
  await expectMessage(page, 'Picsur restarted');
  await expect(page.getByRole('button', { name: 'RESTART NOW' })).toBeHidden();
  await page.reload();
  await expect(conversions).toHaveValue('3');

  expectSuccess(await update(admin, { max_concurrent_conversions: null }));
  await restart(admin);
});

test('has a menu on a phone', async ({ page, user }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await logIn(page, user.client);
  await page.goto('settings/general');
  await expect(page.getByRole('link', { name: 'Account' })).toBeHidden();
  await page.getByRole('button', { name: 'Toggle the menu' }).click();
  await page.getByRole('link', { name: 'Account' }).click();
  await expect(
    page.getByRole('heading', { name: 'Change password' }),
  ).toBeVisible();
});
