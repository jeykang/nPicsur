import { expectSuccess, uniqueName } from '../e2e/helpers/api-client.js';
import {
  TestClientId,
  TestClientSecret,
  TestOidcProvider,
} from '../e2e/helpers/oidc-provider.js';
import { restart, update } from '../e2e/helpers/settings.js';
import { expect, test } from './fixtures.js';
import { expectMessage, logIn, openAccountMenu } from './helpers.js';

test('logs in at another provider, and links an account to it', async ({
  page,
  user,
  admin,
  server,
}) => {
  const provider = await TestOidcProvider.start(`${server.baseUrl}/user/oidc`);
  try {
    expectSuccess(
      await update(admin, {
        oidc_issuer: provider.issuer,
        oidc_client_id: TestClientId,
        oidc_client_secret: TestClientSecret,
        oidc_name: 'Example',
        oidc_auto_register: 'true',
      }),
    );
    await restart(admin);

    const username = uniqueName();
    provider.next = { sub: 'someone new', preferred_username: username };
    await page.goto('user/login');
    await page.getByRole('button', { name: 'LOG IN WITH EXAMPLE' }).click();
    await expectMessage(page, 'Logged in');
    await expect(page).toHaveURL(/\/upload$/);
    await openAccountMenu(page);
    await expect(page.getByRole('heading', { name: username })).toBeVisible();

    provider.next = { sub: 'someone else' };
    await page.context().clearCookies();
    await logIn(page, user.client);
    await page.goto('settings/account');
    await page
      .getByRole('button', { name: 'LINK YOUR EXAMPLE ACCOUNT' })
      .click();
    await expectMessage(page, 'Your Example account is now linked');
    await expect(page.getByRole('button', { name: 'UNLINK' })).toBeEnabled();
  } finally {
    await update(admin, {
      oidc_issuer: null,
      oidc_client_id: null,
      oidc_client_secret: null,
      oidc_name: null,
      oidc_auto_register: null,
    });
    await restart(admin);
    await provider.stop();
  }
});
