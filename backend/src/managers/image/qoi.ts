const HEADER_SIZE = 14;

export function IsQOI(data: Buffer): boolean {
  return data.length >= HEADER_SIZE && data.toString('latin1', 0, 4) === 'qoif';
}
