import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MessageReader, SendMessage } from '../../src/workers/message.js';

function message(header: object, file: Buffer): Buffer {
  const stream = new PassThrough();
  SendMessage(stream, header, file);
  return stream.read();
}

describe('messages of image workers', () => {
  const header = { type: 'result', text: 'naïve 🌴' };
  const file = Buffer.from(Array.from({ length: 300 }, (_, i) => i & 0xff));

  it('start with the lengths of the header and the file', () => {
    expect(message({ a: 1 }, Buffer.from('file')).toString('latin1')).toBe(
      '\0\0\0\x07\0\0\0\x04{"a":1}file',
    );
  });

  it('are read from pieces of any size, one after another', () => {
    const data = message(header, file);
    for (let size = 1; size <= data.length; size++) {
      const reader = new MessageReader(1000);
      for (let i = 0; i < 2; i++) {
        for (let at = 0; at < data.length; at += size) {
          const result = reader.read(data.subarray(at, at + size));
          if (at + size < data.length) expect(result).toBeNull();
          else expect(result).toEqual({ header, file });
        }
      }
    }
  });

  it('can come without a file', () => {
    const none = Buffer.alloc(0);
    const result = new MessageReader(1000).read(message(header, none));
    expect(result).toEqual({ header, file: none });
  });

  it('are refused when they are too large, too many, or something else', () => {
    const data = message(header, file);
    expect(() => new MessageReader(299).read(data)).toThrow(/300 bytes/);
    expect(() =>
      new MessageReader(1000).read(Buffer.concat([data, data])),
    ).toThrow(/More than one/);
    expect(() =>
      new MessageReader(1000).read(Buffer.from('something else')),
    ).toThrow(/bytes/);
    const notJson = Buffer.from('\0\0\0\x03\0\0\0\0{a}', 'latin1');
    expect(() => new MessageReader(1000).read(notJson)).toThrow(/JSON/);
  });
});
