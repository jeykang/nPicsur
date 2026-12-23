// Whether there is a NUL character in any of the text in here. Postgres cannot
// store those, asking it to is an error.
export function HasNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0');
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([key, entry]) => HasNul(key) || HasNul(entry),
  );
}
