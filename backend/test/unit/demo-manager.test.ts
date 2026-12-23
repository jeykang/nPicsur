import { Logger } from '@nestjs/common';
import { Fail, FT } from 'picsur-shared/dist/types/failable';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoManagerService } from '../../src/managers/demo/demo-manager.service.js';

describe('the demo cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs why it failed', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockReturnValue();
    const images = {
      deleteAll: async () => Fail(FT.Database, new Error('connection lost')),
    };
    new DemoManagerService(images as any, {} as any).execute();
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(error.mock.calls[0][0]).toContain('connection lost');
  });
});
