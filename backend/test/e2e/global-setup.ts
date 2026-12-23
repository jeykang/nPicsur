// Global setup for the end-to-end tests, which all share one server. See
// helpers/server.ts for startup details and configuration options.
//
// More configuration (all optional):
//   E2E_FULL_CODECS
//       Also test HEIC, JPEG XL and JPEG 2000, which need a libvips built
//       with every codec like the one in the Docker image. On by default when
//       testing a Docker image.
//   E2E_S3_ENV
//       An S3 compatible service the tests may use, in the same form as
//       E2E_SERVER_ENV. Used to test setting up object storage on the
//       settings page, when the server is not configured to use it already.
//
// The backend's log output is written to test/e2e/.output/server.log.

import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { backendRoot } from './helpers/backend.js';
import {
  ADMIN_PASSWORD,
  MAX_FILE_SIZE,
  startServer,
} from './helpers/server.js';

declare module 'vitest' {
  export interface ProvidedContext {
    baseUrl: string;
    adminPassword: string;
    maxFileSize: number;
    serverLog: string;
    // The environment the backend runs with, for tests that need to look at
    // the database or bucket directly, or run the command line tool
    serverEnv: Record<string, string>;
    // The Docker image being tested, if any
    dockerImage: string | null;
    // Whether the server can handle HEIC, JPEG XL and JPEG 2000
    fullCodecs: boolean;
    // PICSUR_S3_* settings of a service the tests may use, if any
    s3TestEnv: Record<string, string> | null;
  }
}

export default async function setup(project: TestProject) {
  const serverLog = join(backendRoot, 'test/e2e/.output/server.log');
  const { baseUrl, env, dockerImage, stop } = await startServer(serverLog);
  const fullCodecs =
    process.env['E2E_FULL_CODECS'] !== undefined
      ? process.env['E2E_FULL_CODECS'] === 'true'
      : dockerImage !== null;

  project.provide('baseUrl', baseUrl);
  project.provide('adminPassword', ADMIN_PASSWORD);
  project.provide('maxFileSize', MAX_FILE_SIZE);
  project.provide('serverLog', serverLog);
  project.provide('serverEnv', env);
  project.provide('dockerImage', dockerImage);
  project.provide('fullCodecs', fullCodecs);
  project.provide(
    's3TestEnv',
    process.env['E2E_S3_ENV'] ? JSON.parse(process.env['E2E_S3_ENV']) : null,
  );

  return stop;
}
