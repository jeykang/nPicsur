import { HasFailed, ThrowIfFailed } from 'picsur-shared/dist/types/failable';
import { describe, expect, it } from 'vitest';
import { CliUsage, ParseCliArguments } from '../../src/cli-arguments.js';

const parse = (line: string) =>
  ParseCliArguments(line.split(' ').filter((arg) => arg !== ''));

function reason(line: string): string {
  const parsed = parse(line);
  if (!HasFailed(parsed)) throw new Error(`Accepted "${line}"`);
  return parsed.getReason();
}

describe('arguments of the command line tool', () => {
  it('reads commands with their options', () => {
    const commands = [
      'storage status',
      'storage migrate',
      'settings list',
    ] as const;
    for (const command of commands) expect(parse(command)).toEqual({ command });

    expect(parse('storage gc')).toEqual({
      command: 'storage gc',
      dryRun: false,
    });
    expect(parse('storage gc --dry-run --min-age 0')).toEqual({
      command: 'storage gc',
      dryRun: true,
      minAgeSeconds: 0,
    });
    expect(parse('storage gc --min-age=7200')).toMatchObject({
      dryRun: false,
      minAgeSeconds: 7200,
    });
    expect(parse('images delete-orphaned')).toMatchObject({ dryRun: false });
    expect(parse('images delete-orphaned --dry-run')).toMatchObject({
      dryRun: true,
    });
    expect(parse('settings reset max_file_size PICSUR_VERBOSE')).toEqual({
      command: 'settings reset',
      names: ['max_file_size', 'PICSUR_VERBOSE'],
    });
  });

  it('explains instead of running when asked for help', () => {
    const lines = ['', 'help', '--help', '-h', 'storage --help'];
    // Every command that is listed has to be known
    const commands = [...CliUsage.matchAll(/^ {2}(\w+ [\w-]+)/gm)].map(
      ([, command]) => command,
    );
    expect(commands).toHaveLength(6);
    for (const command of commands) {
      lines.push(`${command} --help`, `${command} -h`);
    }
    for (const line of lines) {
      expect(ThrowIfFailed(parse(line)), line).toEqual({ command: 'help' });
    }
  });

  // These delete things, or move all images, when they are run by mistake
  it('does not run anything with options it does not know', () => {
    expect(reason('images delete-orphaned --dryrun')).toBe(
      "Unknown option '--dryrun'",
    );
    expect(reason('images delete-orphaned -n')).toBe("Unknown option '-n'");
    expect(reason('storage gc --dry')).toBe("Unknown option '--dry'");
    expect(reason('storage gc dry-run')).toContain("'dry-run'");
    expect(reason('storage migrate --dry-run')).toBe(
      "Unknown option '--dry-run'",
    );
    expect(reason('storage gc --dry-run=true')).toContain('--dry-run');
    expect(reason('settings reset verbose --all')).toContain("'--all'");
  });

  it('needs a whole number of seconds', () => {
    for (const value of ['', 'soon', '-1', '1h', '0.5', 'Infinity']) {
      reason(`storage gc --min-age=${value}`);
    }
    reason('storage gc --min-age');
    reason('storage gc --min-age --dry-run');
  });

  it('refuses unknown and incomplete commands', () => {
    expect(reason('nonsense')).toBe('Unknown command "nonsense"');
    expect(reason('storage')).toBe('Unknown command "storage"');
    expect(reason('storage delete')).toBe('Unknown command "storage delete"');
    expect(reason('constructor name')).toContain('Unknown command');
    expect(reason('settings reset')).toBe(
      'Specify at least one setting to reset',
    );
  });
});
