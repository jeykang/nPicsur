import { UUIDRegex } from './common-regex.js';

// Sixteen bytes in unpadded Base64URL. Only two bits of the last character
// carry data, so accept just the four canonical endings.
export const ShortImageIdRegex = /^[A-Za-z0-9_-]{21}[AQgw]$/;

// Encode the UUID bytes in network order. Both Node and the browser have
// btoa and atob, so links made by either side use the same encoding.
export function ShortImageId(uuid: string): string {
  if (!UUIDRegex.test(uuid)) throw new TypeError('Invalid image id');
  const bytes = uuid
    .replaceAll('-', '')
    .replace(/../g, (pair) => String.fromCharCode(parseInt(pair, 16)));
  return btoa(bytes).slice(0, 22).replaceAll('+', '-').replaceAll('/', '_');
}

// Convert links to ordinary image IDs before looking up an image or
// passing its ID to the API. Existing links already contain the UUID.
export function ParseImageId(value: string): string | null {
  if (UUIDRegex.test(value)) return value.toLowerCase();
  if (!ShortImageIdRegex.test(value)) return null;

  const bytes = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '==');
  const hex = Array.from(bytes, (c) =>
    c.charCodeAt(0).toString(16).padStart(2, '0'),
  ).join('');
  const uuid = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
  return UUIDRegex.test(uuid) ? uuid : null;
}
