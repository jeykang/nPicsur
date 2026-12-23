import { inject } from 'vitest';
import { ApiClient, randomClientIp } from './api-client.js';

export * from './api-client.js';

// A client of the server that all end-to-end tests share
export class Client extends ApiClient {
  constructor() {
    super(inject('baseUrl'));
  }

  static guest() {
    return new Client();
  }

  // A client that always uses the same address, for testing rate limits
  static pinned() {
    const client = new Client();
    client.pinnedIp = randomClientIp();
    return client;
  }

  static async admin() {
    const client = new Client();
    await client.login('admin', inject('adminPassword'));
    return client;
  }

  static async user(username: string, password: string) {
    const client = new Client();
    await client.login(username, password);
    return client;
  }

  static withApiKey(apiKey: string) {
    const client = new Client();
    client.apiKey = apiKey;
    return client;
  }
}
