import { InfoResponseSchema } from 'picsur-shared/dist/dto/api/info.dto';
import { expect, it } from 'vitest';

it('accepts release versions, prereleases and build metadata in server info', () => {
  const version = InfoResponseSchema.shape.version;
  for (const value of ['0.7.2', '0.8.0-rc.1', '0.8.0-beta+build.03']) {
    expect(version.safeParse(value).success, value).toBe(true);
  }
  for (const value of ['0.8', '0.8.0-01', '0.8.0-rc.', '01.8.0']) {
    expect(version.safeParse(value).success, value).toBe(false);
  }
});
