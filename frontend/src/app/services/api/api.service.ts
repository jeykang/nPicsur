import { Inject, Injectable } from '@angular/core';
import { WA_WINDOW } from '@ng-web-apis/common';
import axios, {
  AxiosRequestConfig,
  AxiosResponse,
  AxiosResponseHeaders,
} from 'axios';
import {
  ApiErrorResponseSchema,
  ApiResponseSchema,
} from 'picsur-shared/dist/dto/api/api.dto';
import { FileType2Ext } from 'picsur-shared/dist/dto/mimes.dto';
import {
  AsyncFailable,
  FT,
  Fail,
  Failure,
  HasFailed,
  HasSuccess,
} from 'picsur-shared/dist/types/failable';
import { ZodDtoStatic } from 'picsur-shared/dist/util/create-zod-dto';
import { ParseMime2FileType } from 'picsur-shared/dist/util/parse-mime';
import { BehaviorSubject, Observable, Subject } from 'rxjs';
import * as z from 'zod';
import { ApiBuffer } from '../../models/dto/api-buffer.dto';
import { MultiPartRequest } from '../../models/dto/multi-part-request.dto';
import { Logger } from '../logger/logger.service';
import { KeyStorageService } from '../storage/key-storage.service';

/*
  Proud of this, it works so smoooth
*/

interface RunningRequest<R> {
  uploadProgress: Observable<number>;
  downloadProgress: Observable<number>;
  result: AsyncFailable<R>;
  cancel: () => void;
}

function MapRunningRequest<R, T>(
  runningRequest: RunningRequest<R>,
  map: (r: R) => AsyncFailable<T>,
): RunningRequest<T> {
  return {
    ...runningRequest,
    result: runningRequest.result.then(async (result) => {
      if (HasFailed(result)) return result;
      return map(result);
    }),
  };
}

const FailureTypes = new Set<string>(Object.values(FT));

// Turns an error the api answered with into a failure with its message
function ApiFailure(type: string, message: string): Failure {
  return Fail(FailureTypes.has(type) ? (type as FT) : FT.Unknown, message);
}

// For error responses that do not come from the api itself, like those of a
// proxy in front of it
function DescribeStatus(status: number): string {
  if (status === 413) return 'The file is too large';
  if (status >= 502 && status <= 504)
    return 'The server is unavailable. Try again later';
  return `The server returned status ${status}`;
}

function CreateFailedRunningRequest<R>(failure: Failure) {
  const subject = new Subject<number>();
  subject.complete();
  return {
    uploadProgress: subject.asObservable(),
    downloadProgress: subject.asObservable(),
    result: Promise.resolve(failure),
    cancel: () => {},
  } as RunningRequest<R>;
}

@Injectable({
  providedIn: 'root',
})
export class ApiService {
  private readonly logger = new Logger(ApiService.name);

  constructor(
    private readonly keyService: KeyStorageService,
    @Inject(WA_WINDOW) private readonly windowRef: Window,
  ) {}

  public get<T extends z.ZodObject>(
    type: ZodDtoStatic<T>,
    url: string,
  ): RunningRequest<z.infer<T>> {
    return this.fetchSafeJson(type, url, { method: 'GET' });
  }

  public head(url: string): RunningRequest<AxiosResponseHeaders> {
    return this.fetchHead(url, { method: 'HEAD' });
  }

  public getBuffer(url: string): RunningRequest<ApiBuffer> {
    return this.fetchBuffer(url, { method: 'GET' });
  }

  public post<T extends z.ZodObject, W extends z.ZodObject>(
    sendType: ZodDtoStatic<T>,
    receiveType: ZodDtoStatic<W>,
    url: string,
    data: z.infer<T>,
  ): RunningRequest<z.infer<W>> {
    const sendSchema = sendType.zodSchema;

    const validateResult = sendSchema.safeParse(data);
    if (!validateResult.success) {
      return CreateFailedRunningRequest(
        Fail(
          FT.SysValidation,
          'Check the information you entered and try again',
          validateResult.error,
        ),
      );
    }

    return this.fetchSafeJson(receiveType, url, {
      method: 'POST',
      data: validateResult.data,
    });
  }

  public postEmpty<T extends z.ZodObject>(
    type: ZodDtoStatic<T>,
    url: string,
  ): RunningRequest<z.infer<T>> {
    return this.fetchSafeJson(type, url, { method: 'POST' });
  }

  public delete<T extends z.ZodObject>(
    type: ZodDtoStatic<T>,
    url: string,
  ): RunningRequest<z.infer<T>> {
    return this.fetchSafeJson(type, url, { method: 'DELETE' });
  }

  public postForm<T extends z.ZodObject>(
    receiveType: ZodDtoStatic<T>,
    url: string,
    data: MultiPartRequest,
  ): RunningRequest<z.infer<T>> {
    return this.fetchSafeJson(receiveType, url, {
      method: 'POST',
      data: data.createFormData(),
    });
  }

  private fetchSafeJson<T extends z.ZodObject>(
    type: ZodDtoStatic<T>,
    url: string,
    options: AxiosRequestConfig,
  ): RunningRequest<z.infer<T>> {
    // Zod can not tell what an object with a generic schema in it holds, so
    // the answer is checked as any object, and its data is what type says
    const resultSchema = ApiResponseSchema(type.zodSchema as z.ZodObject);
    type resultType = z.infer<typeof resultSchema>;

    const result = this.fetchJsonAs<resultType>(url, options);

    return MapRunningRequest(result, async (r) => {
      const validateResult = resultSchema.safeParse(r);
      if (!validateResult.success) {
        return Fail(
          FT.SysValidation,
          'The server returned an unexpected response',
          validateResult.error,
        );
      }

      if (validateResult.data.success === false)
        return ApiFailure(
          validateResult.data.data.type,
          validateResult.data.data.message,
        );

      return validateResult.data.data as z.infer<T>;
    });
  }

  private fetchJsonAs<T>(
    url: string,
    options: AxiosRequestConfig,
  ): RunningRequest<T> {
    const response = this.fetch(url, {
      ...options,
      responseType: 'json',
    });

    return MapRunningRequest(response, async (r) => r.data);
  }

  private fetchBuffer(
    url: string,
    options: AxiosRequestConfig,
  ): RunningRequest<ApiBuffer> {
    const response = this.fetch(url, {
      ...options,
      responseType: 'arraybuffer',
    });

    return MapRunningRequest(response, async (r) => {
      const headers = r.headers as AxiosResponseHeaders;
      const mimeType = String(
        headers.get('content-type') || 'application/octet-stream',
      )
        .split(';')[0]
        .trim();
      const disposition = String(headers.get('content-disposition') || '');
      const pathname = new URL(url, this.windowRef.document.baseURI).pathname;
      let name =
        downloadFilename(disposition) || pathname.split('/').pop() || 'unnamed';

      const filetype = ParseMime2FileType(mimeType);
      if (HasSuccess(filetype)) {
        const ext = FileType2Ext(filetype.identifier);
        if (HasSuccess(ext)) {
          if (!name.toLowerCase().endsWith('.' + ext.toLowerCase())) {
            name += '.' + ext;
          }
        }
      }

      return {
        buffer: r.data,
        mimeType,
        name,
      };
    });
  }

  private fetchHead(
    url: string,
    options: AxiosRequestConfig,
  ): RunningRequest<AxiosResponseHeaders> {
    const response = this.fetch(url, options);

    return MapRunningRequest(response, async (r) => {
      return r.headers as AxiosResponseHeaders;
    });
  }

  // Paths like /api/info are within Picsur, which can be served under a path
  // of its own. The page's base is where it is served.
  private resolve(url: string): string {
    if (!url.startsWith('/') || url.startsWith('//')) return url;
    return new URL('.' + url, this.windowRef.document.baseURI).href;
  }

  private fetch(
    url: string,
    options: AxiosRequestConfig,
  ): RunningRequest<AxiosResponse> {
    const key = this.keyService.get();
    const isJSON = typeof options.data === 'string';

    const headers: any = options.headers || {};
    if (key !== null)
      headers['Authorization'] = `Bearer ${this.keyService.get()}`;
    if (isJSON) headers['Content-Type'] = 'application/json';
    options.headers = headers;

    const uploadProgress = new BehaviorSubject<number>(0);
    const downloadProgress = new BehaviorSubject<number>(0);
    const abortController = new AbortController();

    const resultPromise: AsyncFailable<AxiosResponse> = (async () => {
      try {
        const result = await axios.request({
          url: this.resolve(url),
          onDownloadProgress: (e) => {
            downloadProgress.next((e.loaded / (e.total ?? 1000000)) * 100);
          },
          onUploadProgress: (e) => {
            uploadProgress.next((e.loaded / (e.total ?? 1000000)) * 100);
          },
          signal: abortController.signal,
          // Error responses are handled below
          validateStatus: () => true,
          ...options,
        });

        uploadProgress.complete();
        downloadProgress.complete();

        if (result.status < 200 || result.status >= 300) {
          const apiError = ApiErrorResponseSchema.safeParse(result.data);
          if (apiError.success) {
            return ApiFailure(
              apiError.data.data.type,
              apiError.data.data.message,
            );
          }
          return Fail(
            FT.Network,
            DescribeStatus(result.status),
            `${url}: ${result.status} ${result.statusText}`,
          );
        }
        return result;
      } catch (e) {
        return Fail(FT.Network, e);
      }
    })();

    return {
      result: resultPromise,
      uploadProgress,
      downloadProgress,
      cancel: () => {
        abortController.abort();
        uploadProgress.complete();
        downloadProgress.complete();
      },
    };
  }
}

function downloadFilename(disposition: string): string | undefined {
  let filename: string | undefined;
  const parameters = /;\s*([\w*-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/g;
  for (const match of disposition.matchAll(parameters)) {
    const value = match[2]?.replace(/\\(.)/g, '$1') ?? match[3].trim();
    const key = match[1].toLowerCase();
    if (key === 'filename') filename = value;
    if (key === 'filename*') {
      const encoded = /^utf-8'[^']*'(.+)$/i.exec(value);
      if (encoded) {
        try {
          filename = decodeURIComponent(encoded[1]);
          break;
        } catch {
          // Use the ordinary filename if the extended parameter is malformed.
        }
      }
    }
  }
  return filename?.split(/[\\/]/).pop();
}
