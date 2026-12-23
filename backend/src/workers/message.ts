// The messages between Picsur and its image workers, see worker/src/protocol.rs.
// They start with the lengths of the two parts that follow, as big endian
// numbers of 32 bits: a header, which is JSON, and a file.

import { Writable } from 'stream';

const LengthsSize = 8;
// Much more than any header has, so this is not one
const MaxHeaderSize = 1 << 16;

export function SendMessage(stream: Writable, header: object, file: Buffer) {
  const json = Buffer.from(JSON.stringify(header));
  const lengths = Buffer.alloc(LengthsSize);
  lengths.writeUInt32BE(json.length, 0);
  lengths.writeUInt32BE(file.length, 4);
  stream.write(Buffer.concat([lengths, json]));
  stream.write(file);
}

export interface Message {
  header: unknown;
  file: Buffer;
}

// Puts messages together from the pieces they arrive in
export class MessageReader {
  // The lengths, then also the header, and then the file. All but the last one
  // are complete.
  private parts = [Buffer.alloc(LengthsSize)];
  private filled = 0;

  constructor(private readonly maxFileSize: number) {}

  // The message this piece completes, if it does. Throws when it cannot be a
  // message, or is more than one.
  public read(piece: Buffer): Message | null {
    for (;;) {
      const part = this.parts[this.parts.length - 1];
      const copied = piece.copy(part, this.filled);
      piece = piece.subarray(copied);
      this.filled += copied;
      if (this.filled < part.length) return null;

      this.filled = 0;
      const [lengths, header, file] = this.parts;
      if (header === undefined) {
        this.add(lengths.readUInt32BE(0), MaxHeaderSize);
      } else if (file === undefined) {
        this.add(lengths.readUInt32BE(4), this.maxFileSize);
      } else {
        if (piece.length > 0) throw new Error('More than one message at once');
        this.parts = [Buffer.alloc(LengthsSize)];
        return { header: JSON.parse(header.toString()), file };
      }
    }
  }

  private add(size: number, maxSize: number) {
    if (size > maxSize) {
      throw new Error(`Message of ${size} bytes, at most ${maxSize} expected`);
    }
    this.parts.push(Buffer.allocUnsafeSlow(size));
  }
}
