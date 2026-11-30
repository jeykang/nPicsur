import { Injectable } from '@angular/core';
import { deploymentStorageKey } from './storage-key';

@Injectable({
  providedIn: 'root',
})
export class KeyStorageService {
  private readonly storageKey = deploymentStorageKey('apiKey');

  public get(): string | null {
    return localStorage.getItem(this.storageKey);
  }

  public set(key: string): void {
    localStorage.setItem(this.storageKey, key);
  }

  public clear(): void {
    localStorage.removeItem(this.storageKey);
  }
}
