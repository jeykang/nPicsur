import { parseArgs, type ParseArgsConfig } from 'node:util';
import { Fail, Failable, FT } from 'picsur-shared/dist/types/failable';

export const CliUsage = `Usage: node dist/cli.js <command>

Commands:
  storage status          Show image storage locations and usage
  storage migrate         Move images to the configured storage destination.
                          Uses saved settings or PICSUR_STORAGE_DRIVER.
                          Discarded conversions are recreated on demand.
                          Safe to run while Picsur is active.
  storage gc [--dry-run] [--min-age <seconds>]
                          Delete unused files from the bucket and directory.
                          Skips files under an hour old to protect uploads
                          in progress; --min-age changes this cutoff.
  images delete-orphaned [--dry-run]
                          Delete images left by users deleted in Picsur 0.5.
                          Newer versions delete images with their owner.
  settings list           Show settings and their sources, in priority order:
                          saved value, environment variable, default.
  settings reset <setting>...
                          Clear saved values to restore environment values
                          or defaults. Accepts names such as password_login
                          or PICSUR_PASSWORD_LOGIN. Restart Picsur to apply.

Add --help to any of these to show this instead of running it.
`;

export type CliCommand =
  | { command: 'help' }
  | { command: 'storage status' }
  | { command: 'storage migrate' }
  | { command: 'storage gc'; dryRun: boolean; minAgeSeconds?: number }
  | { command: 'images delete-orphaned'; dryRun: boolean }
  | { command: 'settings list' }
  | { command: 'settings reset'; names: string[] };

const Help = { help: { type: 'boolean', short: 'h' } } as const;
const DryRun = { 'dry-run': { type: 'boolean' } } as const;
const HelpWords = ['help', '--help', '-h'];

// What the arguments ask for. Those that are not known are an error: with a
// misspelt --dry-run, going ahead would delete things for real.
export function ParseCliArguments(args: string[]): Failable<CliCommand> {
  const [group, name, ...rest] = args;
  if (group === undefined || HelpWords.includes(group)) {
    return { command: 'help' };
  }
  if (name !== undefined && HelpWords.includes(name)) {
    return { command: 'help' };
  }

  const command = `${group} ${name ?? ''}`.trim();
  // Throws for anything other than these options
  const read = <T extends NonNullable<ParseArgsConfig['options']>>(
    options: T,
    allowPositionals = false,
  ) =>
    parseArgs({
      args: rest,
      options: { ...Help, ...options },
      allowPositionals,
    });

  try {
    switch (command) {
      case 'storage status':
      case 'storage migrate':
      case 'settings list': {
        const { values } = read({});
        return { command: values.help ? 'help' : command };
      }
      case 'storage gc': {
        const { values } = read({ ...DryRun, 'min-age': { type: 'string' } });
        if (values.help) return { command: 'help' };
        const minAge = values['min-age'];
        if (minAge !== undefined && !/^\d+$/.test(minAge)) {
          return Fail(FT.UsrValidation, '--min-age is a number of seconds');
        }
        return {
          command,
          dryRun: values['dry-run'] ?? false,
          ...(minAge !== undefined ? { minAgeSeconds: Number(minAge) } : {}),
        };
      }
      case 'images delete-orphaned': {
        const { values } = read(DryRun);
        if (values.help) return { command: 'help' };
        return { command, dryRun: values['dry-run'] ?? false };
      }
      case 'settings reset': {
        const { values, positionals } = read({}, true);
        if (values.help) return { command: 'help' };
        if (positionals.length === 0) {
          return Fail(FT.UsrValidation, 'Say which settings to reset');
        }
        return { command, names: positionals };
      }
      default:
        return Fail(FT.UsrValidation, `Unknown command "${command}"`);
    }
  } catch (e) {
    return Fail(FT.UsrValidation, e instanceof Error ? e.message : String(e));
  }
}
