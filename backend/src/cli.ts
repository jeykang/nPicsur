// Command line maintenance tool, run with `node dist/cli.js <command>`.
// Uses the same PICSUR_* environment variables and server settings as the
// server.

import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  SecretServerSettings,
  ServerSetting,
  ServerSettingEnvName,
  ServerSettingList,
} from 'picsur-shared/dist/dto/server-settings.dto';
import { HasFailed } from 'picsur-shared/dist/types/failable';
import { CliUsage, ParseCliArguments } from './cli-arguments.js';
import { ImageDBModule } from './collections/image-db/image-db.module.js';
import { ImageDBService } from './collections/image-db/image-db.service.js';
import {
  formatBytes,
  ImageStorageMaintenanceService,
  LocationCounts,
} from './collections/image-db/image-storage-maintenance.service.js';
import { ExternalStorageService } from './collections/external-storage/external-storage.service.js';
import { EarlyConfigModule } from './config/early/early-config.module.js';
import { StorageConfigService } from './config/early/storage.config.service.js';
import {
  EnvServerSetting,
  LoadStoredServerSettings,
  RemoveStoredServerSettings,
  RunningStoredServerSettings,
  ServerSettingDefault,
  UseStoredServerSettings,
} from './config/server-settings.js';
import { DatabaseModule } from './database/database.module.js';

// Accepts both password_login and PICSUR_PASSWORD_LOGIN
function settingByName(name: string): ServerSetting | null {
  const key = name.toLowerCase().replace(/^picsur_/, '');
  return ServerSettingList.find((setting) => setting === key) ?? null;
}

function countLabel(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function listSettings() {
  const saved = RunningStoredServerSettings();
  const width = Math.max(...ServerSettingList.map((key) => key.length)) + 2;
  for (const key of ServerSettingList) {
    const env = ServerSettingEnvName(key);
    const fromEnv = EnvServerSetting(key);
    const secret = SecretServerSettings.includes(key);
    const show = (value: string) => (secret ? '(secret)' : value);

    let line: string;
    if (saved.has(key)) {
      line = `${show(saved.get(key)!)}, saved on the settings page`;
      if (fromEnv !== undefined) line += `, overrides ${env}`;
    } else if (fromEnv !== undefined) {
      line = `${show(fromEnv)}, from ${env}`;
    } else {
      const fallback = ServerSettingDefault(key);
      line = fallback === null ? 'not set' : `${fallback}, the default`;
    }
    console.log(key.padEnd(width) + line);
  }
}

async function resetSettings(names: string[]): Promise<number> {
  const keys: ServerSetting[] = [];
  for (const name of names) {
    const key = settingByName(name);
    if (key === null) {
      console.error(
        `Unknown setting "${name}". Run "settings list" for available settings`,
      );
      return 1;
    }
    keys.push(key);
  }

  const removed = await RemoveStoredServerSettings(keys);
  for (const key of keys) {
    if (!removed.includes(key)) {
      console.log(`${key}: nothing was saved`);
      continue;
    }
    const fromEnv = EnvServerSetting(key);
    const fallback = ServerSettingDefault(key);
    console.log(
      `${key}: removed, ` +
        (fromEnv !== undefined
          ? `${ServerSettingEnvName(key)} applies`
          : fallback === null
            ? 'it is not set'
            : `the default (${fallback}) applies`),
    );
  }
  if (removed.length > 0) {
    console.log('Restart Picsur for this to take effect');
  }
  return 0;
}

@Module({
  imports: [EarlyConfigModule, DatabaseModule, ImageDBModule],
})
class CliModule {}

async function main(args: string[]): Promise<number> {
  const parsed = ParseCliArguments(args);
  if (HasFailed(parsed)) {
    console.error(`${parsed.getReason()}\n\n${CliUsage}`);
    return 1;
  }
  if (parsed.command === 'help') {
    console.log(CliUsage);
    return 0;
  }

  UseStoredServerSettings(await LoadStoredServerSettings());
  if (parsed.command === 'settings list') {
    listSettings();
    return 0;
  }
  if (parsed.command === 'settings reset') return resetSettings(parsed.names);

  const app = await NestFactory.createApplicationContext(CliModule, {
    logger: ['error', 'warn', 'log'],
  });
  const logger = new Logger(
    parsed.command === 'images delete-orphaned' ? 'Images' : 'Storage',
  );

  try {
    const maintenance = app.get(ImageStorageMaintenanceService);
    const storages = app.get(ExternalStorageService);
    const driver = app.get(StorageConfigService).getDriver();
    const counted = (counts: LocationCounts) =>
      `${counts.database} in the database, ${counts.s3} in S3, ${counts.filesystem} on disk`;

    if (parsed.command === 'storage status') {
      const status = await maintenance.status();
      logger.log(`New images are stored in: ${driver}`);
      logger.log(`Image files: ${counted(status.files)}`);
      logger.log(`Converted versions: ${counted(status.derivatives)}`);
    } else if (parsed.command === 'storage migrate') {
      logger.log(`Moving image files to ${driver}`);
      const result = await maintenance.migrate();
      logger.log(
        `Moved ${countLabel(result.moved, 'file')} (${formatBytes(
          result.movedBytes,
        )}) and discarded ${countLabel(result.droppedDerivatives, 'cached conversion')}`,
      );
      if (result.failed > 0) {
        logger.error(
          `Could not move ${countLabel(result.failed, 'file')}. Check the errors above and rerun the command to retry.`,
        );
        return 1;
      }
      if (storages.writeTarget !== null && result.moved > 0) {
        logger.log(
          'To reclaim disk space after moving files out of Postgres, you can run ' +
            '"VACUUM FULL e_image_file_backend, e_image_derivative_backend;" ' +
            'This locks both tables until the command finishes.',
        );
      }
    } else if (parsed.command === 'storage gc') {
      if (storages.configured.length === 0) {
        logger.error('No bucket or directory configured. Nothing to clean up');
        return 1;
      }
      const { dryRun, minAgeSeconds } = parsed;
      const result = await maintenance.gc(
        dryRun,
        minAgeSeconds === undefined ? undefined : minAgeSeconds * 1000,
      );
      logger.log(
        `${dryRun ? 'Would delete' : 'Deleted'} ${countLabel(result.orphanedObjects, 'unused file')}` +
          (result.orphanedImages > 0
            ? `, including files from ${countLabel(result.orphanedImages, 'deleted image')}`
            : ''),
      );
    } else if (parsed.command === 'images delete-orphaned') {
      const images = app.get(ImageDBService);
      if (parsed.dryRun) {
        const orphaned = await images.countOrphaned();
        if (HasFailed(orphaned)) {
          logger.error(orphaned.getReason(), orphaned.getDebugMessage());
          return 1;
        }
        const total = [...orphaned.values()].reduce((a, b) => a + b, 0);
        logger.log(
          `Would delete ${countLabel(total, 'image')} from ${countLabel(orphaned.size, 'deleted account')}`,
        );
      } else {
        const deleted = await images.deleteOrphaned();
        if (HasFailed(deleted)) {
          logger.error(deleted.getReason(), deleted.getDebugMessage());
          return 1;
        }
        logger.log(
          `Deleted ${countLabel(deleted, 'image')} from deleted accounts`,
        );
      }
    }
    return 0;
  } finally {
    await app.close();
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
