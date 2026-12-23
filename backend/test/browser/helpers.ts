import { expect, type Locator, type Page } from '@playwright/test';
import type { ApiClient } from '../e2e/helpers/api-client.js';
import { makePng } from '../e2e/helpers/images.js';

export interface TestFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export async function imageFile(name: string): Promise<TestFile> {
  return { name, mimeType: 'image/png', buffer: await makePng() };
}

// Looks like an image to the browser, but not to the server
export function brokenFile(name: string): TestFile {
  return { name, mimeType: 'image/png', buffer: Buffer.from('no image') };
}

// Uploads images called "image 1", "image 2" and so on
export async function uploadImages(client: ApiClient, count: number) {
  const image = await makePng();
  const uploads: Awaited<ReturnType<ApiClient['uploadOk']>>[] = [];
  // Not all at once, the server refuses uploads when too many are waiting
  while (uploads.length < count) {
    const names = Array.from(
      { length: Math.min(24, count - uploads.length) },
      (_, i) => `image ${uploads.length + i + 1}.png`,
    );
    uploads.push(
      ...(await Promise.all(names.map((name) => client.uploadOk(image, name)))),
    );
  }
  return uploads;
}

// From here on the site is opened as someone who logged in earlier
export async function logIn(page: Page, { baseUrl, jwt }: ApiClient) {
  if (jwt === undefined) throw new Error('This client is not logged in');
  const { origin, pathname } = new URL(baseUrl);
  const path = pathname.replace(/\/+$/, '');
  await page.context().setStorageState({
    cookies: [],
    origins: [
      {
        origin,
        // See deploymentStorageKey in the frontend
        localStorage: [
          { name: `picsur:${encodeURIComponent(path)}:apiKey`, value: jwt },
        ],
      },
    ],
  });
}

// Simulates pasting files that were copied elsewhere, since a page can only
// write a single image to the clipboard itself
export async function paste(page: Page, files: TestFile[]) {
  await page.evaluate(
    (files) => {
      const clipboardData = new DataTransfer();
      for (const { name, mimeType, content } of files) {
        const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
        clipboardData.items.add(new File([bytes], name, { type: mimeType }));
      }
      document.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true }),
      );
    },
    files.map(({ name, mimeType, buffer }) => ({
      name,
      mimeType,
      content: buffer.toString('base64'),
    })),
  );
}

// Keeps requests waiting until the function this returns is called
export async function hold(page: Page, url: string) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    await released;
    await route.continue();
  });
  return release;
}

// Waits for a message in the corner of the page
export async function expectMessage(page: Page, text: string | RegExp) {
  await expect(
    page.locator('mat-snack-bar-container').filter({ hasText: text }),
  ).toBeVisible();
}

// Picks something from a list that opens up
export async function choose(list: Locator, option: string) {
  const page = list.page();
  await list.click();
  await page.getByRole('option', { name: option, exact: true }).click();
  // It cannot be opened again while it is still closing
  await expect(page.getByRole('option')).toHaveCount(0);
}

// An image or album in a list
export function card(page: Page, name: string) {
  return page
    .locator('masonry mat-card')
    .filter({ has: page.getByText(name, { exact: true }) });
}

// The names of the listed images or albums. Sorted, because the masonry layout
// places items in whichever column has the most room.
export async function listedNames(page: Page) {
  const names = await page.locator('masonry mat-card-title').allTextContents();
  return names.map((name) => name.trim()).sort();
}

export async function expectListed(page: Page, names: string[]) {
  await expect.poll(() => listedNames(page)).toEqual(names.sort());
}

export function pageButton(page: Page, number: number) {
  return page
    .locator('paginator')
    .getByRole('button', { name: String(number), exact: true });
}

export async function expectCurrentPage(page: Page, number: number) {
  await expect(pageButton(page, number)).toHaveClass(/mat-flat-button/);
}

export async function openAccountMenu(page: Page) {
  await page.getByRole('button', { name: 'Your account' }).click();
}

// Clicks one of the buttons that open up on the page of an image
export async function clickImageAction(page: Page, action: string) {
  await page.getByRole('button', { name: 'Show image actions' }).hover();
  await page.getByRole('button', { name: action }).click();
}
