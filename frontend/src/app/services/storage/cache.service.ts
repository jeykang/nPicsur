import { Inject, Injectable } from '@angular/core';
import { WA_SESSION_STORAGE } from '@ng-web-apis/common';
import {
  AsyncFailable,
  Failable,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { deploymentStorageKey } from './storage-key';
import { Logger } from '../logger/logger.service';

interface dataWrapper<T> {
  data: T;
  expires: number;
}

@Injectable({
  providedIn: 'root',
})
export class CacheService {
  private readonly logger = new Logger(CacheService.name);

  private readonly cacheExpiresMS = 1000 * 60 * 60;
  private readonly prefix = deploymentStorageKey('cache:');
  private cacheVersion = '0.0.0';

  constructor(@Inject(WA_SESSION_STORAGE) private readonly storage: Storage) {}

  public setVersion(version: string): void {
    if (this.storage.getItem(this.prefix + 'version') !== version) {
      this.clear();
      this.storage.setItem(this.prefix + 'version', version);
    }

    this.cacheVersion = version;
  }

  public clear(): void {
    for (let index = this.storage.length - 1; index >= 0; index--) {
      const key = this.storage.key(index);
      if (key?.startsWith(this.prefix)) this.storage.removeItem(key);
    }
  }

  public set<T>(key: string, value: T): void {
    const safeKey = this.transformKey(key);

    const data: dataWrapper<T> = {
      data: value,
      expires: Date.now() + this.cacheExpiresMS,
    };

    this.storage.setItem(safeKey, JSON.stringify(data));
  }

  public get<T>(key: string): T | null {
    const safeKey = this.transformKey(key);

    try {
      const data: dataWrapper<T> = JSON.parse(
        this.storage.getItem(safeKey) ?? '',
      );
      if (data && data.data && data.expires > Date.now()) {
        return data.data;
      }
      return null;
    } catch {
      return null;
    }
  }

  public async getFallback<T>(
    key: string,
    finalFallback: T,
    ...fallbacks: Array<(key: string) => AsyncFailable<T> | Failable<T>>
  ): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    for (const fallback of fallbacks) {
      const result = await fallback(key);
      if (HasFailed(result)) {
        continue;
      }

      this.set(key, result);
      return result;
    }

    return finalFallback;
  }

  private transformKey(key: string): string {
    return `${this.prefix}${this.cacheVersion}-${key}`;
  }
}
