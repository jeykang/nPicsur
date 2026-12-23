import { parseArgs, type ParseArgsConfig } from 'node:util';
import { Fail, Failable, FT } from 'picsur-shared/dist/types/failable';

export const CliUsage = `Usage: node dist/cli.js <command>

Commands:
  storage status          Count image files and cached conversions by location.
  storage migrate         Move image files to the configured destination.
                          Saved settings override PICSUR_STORAGE_DRIVER.
                          Apply pending server changes first. Only one move
                          can run at a time. Rerun to resume a stopped move.
                          Discarded conversions are recreated on demand.
  storage gc [--dry-run] [--min-age <seconds>]
                          Delete unused files in the bucket and directory.
                          Use --dry-run to preview deletions. Files less than
                          an hour old are skipped unless you set --min-age.
  images delete-orphaned [--dry-run]
                          Delete images whose owners no longer exist.
                          Use --dry-run to count them without deleting.
  settings list           Show the source of each setting. Saved values take
                          precedence over environment variables and defaults.
  settings reset <setting>...
                          Clear saved values to restore environment values
                          or defaults. Accepts names such as password_login
                          or PICSUR_PASSWORD_LOGIN. Restart Picsur to apply.

Add --help to display this help without running the command.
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
          return Fail(
            FT.UsrValidation,
            'Enter --min-age as a whole number of seconds, 0 or greater',
          );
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
          return Fail(
            FT.UsrValidation,
            'Specify at least one setting to reset',
          );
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
