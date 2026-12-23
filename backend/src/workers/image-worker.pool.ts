import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { existsSync } from 'fs';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { Conversion, ImageWorker, WorkerPath } from './image-worker.js';

// Starting a worker takes about as long as converting a small image, so workers
// are used for more than one conversion. Not too many though, and not when they
// hold on to a lot of memory afterwards, which large images can cause.
const MaxConversions = 50;
// As a part of the memory limit
const MaxMemoryGrowth = 0.25;
// Workers are stopped when nothing needs them for this long
const IdleTimeout = 30 * 1000;

export interface ConversionLimits {
  // In milliseconds
  time: number;
  // In megabytes
  memory: number;
}

// Images are converted in separate processes, so a crafted or huge image can
// not take the server down with it. Each one converts one image at a time,
// with limited memory, and is stopped when a conversion fails or takes too
// long.
@Injectable()
export class ImageWorkerPool implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(ImageWorkerPool.name);

  // With the timers that stop them, in the order they were used
  private readonly idle = new Map<ImageWorker, NodeJS.Timeout>();
  private nextId = 1;
  private closed = false;

  // Can only happen without the Docker image, and is better known before the
  // first upload fails
  public onModuleInit() {
    if (existsSync(WorkerPath)) return;
    this.logger.error(
      'Image worker missing. Run `pnpm build:worker` from the repository root to enable conversions.',
    );
  }

  public async convert(
    image: Buffer,
    conversion: Conversion,
    limits: ConversionLimits,
  ): AsyncFailable<Buffer> {
    const worker = await this.acquire(limits.memory, limits.time);
    if (HasFailed(worker)) return worker;

    const result = await worker.convert(image, conversion, limits.time);
    if (HasFailed(result)) {
      this.stop(worker);
      return result;
    }

    this.logger.verbose(
      `Worker ${worker.id} finished in ${result.processingTime}ms`,
    );
    this.release(worker, result.memoryGrowth);
    return result.image;
  }

  // A worker for one conversion, give it back with release or stop it
  public async acquire(
    memoryLimit: number,
    timeout: number,
  ): AsyncFailable<ImageWorker> {
    if (this.closed) return Fail(FT.Internal, 'Picsur is stopping');

    // The one used last, so the others can time out when there is not enough
    // to do for all of them
    const worker = [...this.idle.keys()]
      .reverse()
      .find((worker) => worker.memoryLimit === memoryLimit);
    if (worker === undefined) return this.start(memoryLimit, timeout);

    this.forget(worker);
    worker.keepPicsurRunning(true);
    return worker;
  }

  // Takes back a worker that finished its conversion
  public release(worker: ImageWorker, memoryGrowth: number | null) {
    const maxGrowth = worker.memoryLimit * 1000 * 1000 * MaxMemoryGrowth;
    if (
      this.closed ||
      !worker.isRunning ||
      worker.conversions >= MaxConversions ||
      (memoryGrowth !== null && memoryGrowth > maxGrowth)
    ) {
      this.stop(worker);
      return;
    }

    worker.keepPicsurRunning(false);
    const timer = setTimeout(() => this.stop(worker), IdleTimeout);
    timer.unref();
    this.idle.set(worker, timer);
  }

  public stop(worker: ImageWorker) {
    this.forget(worker);
    worker.stop();
  }

  public onApplicationShutdown() {
    this.closed = true;
    for (const worker of [...this.idle.keys()]) this.stop(worker);
  }

  private async start(
    memoryLimit: number,
    timeout: number,
  ): AsyncFailable<ImageWorker> {
    let worker: ImageWorker;
    try {
      worker = new ImageWorker(this.nextId++, memoryLimit, this.logger);
    } catch (error) {
      return Fail(FT.Internal, null, error);
    }
    worker.process.once('exit', () => this.forget(worker));

    const ready = await worker.ready(timeout);
    if (HasFailed(ready)) {
      this.stop(worker);
      return ready;
    }

    this.logger.verbose(
      `Worker ${worker.id} started with a configured memory limit of ${memoryLimit} MB per conversion`,
    );
    return worker;
  }

  private forget(worker: ImageWorker) {
    clearTimeout(this.idle.get(worker));
    this.idle.delete(worker);
  }
}
