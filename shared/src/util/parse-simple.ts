export const ParseBool = <T extends boolean | null = null>(
  value: unknown,
  fallback?: T,
): boolean | T => {
  if (value === true || value === 'true' || value === '1' || value === 'yes')
    return true;
  if (value === false || value === 'false' || value === '0' || value === 'no')
    return false;

  return fallback === undefined ? (null as T) : fallback;
};

export const ParseBoolZ = (value: unknown): boolean | null => {
  return ParseBool(value, null);
};

export const ParseInt = <T extends number | null = null>(
  value: unknown,
  fallback?: T,
): number | T => {
  if (typeof value === 'number') return Math.round(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  // Number() reads blank as 0, but it means nothing was filled in
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (!isNaN(parsed)) return Math.round(parsed);
  }
  return fallback === undefined
    ? (null as T)
    : fallback === null
      ? fallback
      : Math.round(fallback);
};

export const ParseIntZ = (value: unknown): number | null => {
  // Image links with an empty ?rotate= have always worked
  return value === '' ? 0 : ParseInt(value, null);
};

export const ParseString = <T extends string | null = null>(
  value: unknown,
  fallback?: T,
): string | T => {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return value.toString();
  return fallback === undefined ? (null as T) : fallback;
};
