import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const Name = 'fake-bucket';

// As much of an S3 service as Picsur needs to store images, with one bucket.
// It can be made to hang: it then accepts requests without answering them.
export class FakeBucket {
  public readonly objects = new Map<string, Buffer>();
  // The requests that are not answered yet
  public readonly waiting: (() => void)[] = [];

  private hanging = false;
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on('data', (chunk) => body.push(chunk));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const key = decodeURIComponent(url.pathname).slice(Name.length + 2);
        const answer = () => {
          this.answer(req.method, key, url, Buffer.concat(body), res);
        };
        if (this.hanging) this.waiting.push(answer);
        else answer();
      });
    });
  }

  public async start(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server.listen(0, '127.0.0.1', resolve),
    );
  }

  public async stop(): Promise<void> {
    const closed = new Promise((resolve) => this.server.close(resolve));
    this.server.closeAllConnections();
    await closed;
  }

  // The settings that store images here
  public get settings() {
    const { port } = this.server.address() as AddressInfo;
    return {
      s3_endpoint: `http://127.0.0.1:${port}`,
      s3_bucket: Name,
      s3_force_path_style: 'true',
      s3_access_key_id: 'key',
      s3_secret_access_key: 'secret',
    };
  }

  public hang(): void {
    this.hanging = true;
  }

  // Answers what is waiting, and everything after that
  public recover(): void {
    this.hanging = false;
    for (const answer of this.waiting.splice(0)) answer();
  }

  private answer(
    method: string | undefined,
    key: string,
    url: URL,
    body: Buffer,
    res: ServerResponse,
  ): void {
    const xml = (status: number, content: string) => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>${content}`);
    };

    if (method === 'PUT') {
      this.objects.set(key, body);
      res.writeHead(200, { etag: '"0"' }).end();
    } else if (method === 'DELETE') {
      this.objects.delete(key);
      res.writeHead(204).end();
    } else if (method === 'POST' && url.searchParams.has('delete')) {
      for (const [, name] of body.toString().matchAll(/<Key>(.*?)<\/Key>/g)) {
        this.objects.delete(name);
      }
      xml(200, '<DeleteResult></DeleteResult>');
    } else if (method === 'GET' && key === '') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const found = [...this.objects.keys()].filter((name) =>
        name.startsWith(prefix),
      );
      xml(
        200,
        `<ListBucketResult><IsTruncated>false</IsTruncated>${found
          .map((name) => `<Contents><Key>${name}</Key></Contents>`)
          .join('')}</ListBucketResult>`,
      );
    } else if (key === '') {
      res.writeHead(200).end();
    } else {
      const object = this.objects.get(key);
      if (object === undefined) {
        xml(404, '<Error><Code>NoSuchKey</Code></Error>');
      } else {
        res.writeHead(200, { 'content-length': object.length }).end(object);
      }
    }
  }
}
