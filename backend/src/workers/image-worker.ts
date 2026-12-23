import { Logger } from '@nestjs/common';
import { ChildProcess, spawn } from 'child_process';
import { Socket } from 'net';
import { ImageRequestParams } from 'picsur-shared/dist/dto/api/image.dto';
import {
  AsyncFailable,
  Fail,
  Failable,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { fileURLToPath } from 'url';
import { Message, MessageReader, SendMessage } from './message.js';

// Built from the worker folder of the repository, by `pnpm build:worker`
export const WorkerPath = fileURLToPath(
  new URL('../../../worker/target/release/picsur-worker', import.meta.url),
);

interface InternalConvertOptions {
  lossless?: boolean;
  effort?: number;
}

export type ConvertOptions = ImageRequestParams & InternalConvertOptions;

export interface Conversion {
  // Identifiers of file types
  from: string;
  to: string;
  options: ConvertOptions;
}

export interface ConversionResult {
  image: Buffer;
  // In milliseconds
  processingTime: number;
  // How much more memory the worker holds than when it started, in bytes, when
  // it can tell
  memoryGrowth: number | null;
}

type Response =
  | { type: 'ready' }
  | { type: 'result'; processingTime: number; memoryGrowth: number | null };

// A process that converts images, one at a time
export class ImageWorker {
  public readonly process: ChildProcess;
  // How many it is done with
  public conversions = 0;

  private readonly reader: MessageReader;
  // Takes the next message, or the reason that there is none
  private receive: ((message: Failable<Message>) => void) | null = null;

  // Throws when the system cannot start another process
  constructor(
    public readonly id: number,
    // In megabytes
    public readonly memoryLimit: number,
    logger: Logger,
  ) {
    // An image has to fit in the memory of the worker first
    this.reader = new MessageReader(memoryLimit * 1000 * 1000);

    const child = spawn(WorkerPath, {
      env: {
        // The worker handles untrusted data, so it does not get the
        // environment (and with it the secrets) of the server, apart from
        // settings meant for libvips
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            key.startsWith('VIPS_'),
          ),
        ),
        MEMORY_LIMIT_MB: memoryLimit.toString(),
      },
    });
    this.process = child;

    // Node has no streams for a process it has no file descriptors left for
    child.stdout?.on('data', (data: Buffer) => this.read(data));
    child.stderr?.on('data', (data: Buffer) => {
      logger.warn(`Worker ${id} error: ${data.toString().trimEnd()}`);
    });
    // Sending an image fails when the worker stops in the meantime, which is
    // reported below
    child.stdin?.on('error', () => undefined);
    child.on('error', (error) => {
      logger.error(`Worker ${id} error: ${error}`);
      this.receive?.(WorkerFailure(error));
    });
    child.once('exit', (code, signal) => {
      const reason = `exited with code ${code} and signal ${signal}`;
      logger.verbose(`Worker ${id} ${reason}`);
      this.receive?.(WorkerFailure(`Worker ${reason}`));
    });
  }

  public get isRunning(): boolean {
    return this.process.exitCode === null && this.process.signalCode === null;
  }

  // Waits until it can convert images
  public async ready(timeout: number): AsyncFailable<true> {
    const message = await this.next(timeout, 'Worker took too long to start');
    if (HasFailed(message)) return message;
    const { type } = message.header as Response;
    if (type !== 'ready') return UnexpectedMessage(type);
    return true;
  }

  // The worker is of no use anymore after a conversion that failed
  public async convert(
    image: Buffer,
    conversion: Conversion,
    timeout: number,
  ): AsyncFailable<ConversionResult> {
    const { stdin } = this.process;
    if (stdin === null) return WorkerFailure('Worker is not running');
    const message = this.next(
      timeout,
      `Stopped the conversion because it took longer than ${timeout} ms`,
    );
    try {
      SendMessage(stdin, conversion, image);
    } catch (error) {
      this.receive?.(WorkerFailure(error));
    }

    const result = await message;
    if (HasFailed(result)) return result;
    const response = result.header as Response;
    if (response.type !== 'result') return UnexpectedMessage(response.type);
    this.conversions++;
    return {
      image: result.file,
      processingTime: response.processingTime,
      memoryGrowth: response.memoryGrowth,
    };
  }

  // Workers waiting for a conversion should not keep Picsur from exiting
  public keepPicsurRunning(keep: boolean) {
    const { stdin, stdout, stderr } = this.process;
    const handles = [this.process, stdin, stdout, stderr] as (
      Pick<Socket, 'ref' | 'unref'> | null | undefined
    )[];
    for (const handle of handles) {
      if (keep) handle?.ref();
      else handle?.unref();
    }
  }

  public stop() {
    this.process.kill('SIGKILL');
  }

  private next(timeout: number, tooLate: string): AsyncFailable<Message> {
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.receive?.(WorkerFailure(tooLate)),
        timeout,
      );
      this.receive = (message) => {
        clearTimeout(timer);
        this.receive = null;
        resolve(message);
      };
    });
  }

  private read(data: Buffer) {
    try {
      const message = this.reader.read(data);
      if (message !== null) this.receive?.(message);
    } catch (error) {
      this.receive?.(WorkerFailure(error));
    }
  }
}

// What went wrong is for the log, not for who asked for the image
function WorkerFailure(problem: unknown) {
  return Fail(FT.Internal, null, problem);
}

function UnexpectedMessage(type: string) {
  return WorkerFailure(`Unexpected message from worker: ${type}`);
}
