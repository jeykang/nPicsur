import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
} from '@angular/core';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { Router, RouterLink } from '@angular/router';
import {
  AsyncFailable,
  Fail,
  FT,
  HasFailed,
} from 'picsur-shared/dist/types/failable';
import { ProcessingViewMeta } from '../../models/dto/processing-view-meta.dto';
import { ImageService } from '../../services/api/image.service';
import { Logger } from '../../services/logger/logger.service';
import { ErrorService } from '../../util/error-manager/error.service';

// How long to wait before trying again when the server had enough uploads
const RateLimitWaitSeconds = 15;

// What became of a file: where its image can be seen, or why there is none
interface UploadResult {
  name: string;
  route?: string[];
  error?: string;
}

@Component({
  templateUrl: './processing.component.html',
  styleUrls: ['./processing.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [MatProgressSpinner, RouterLink],
})
export class ProcessingComponent implements OnInit {
  private readonly logger = new Logger(ProcessingComponent.name);

  total = 1;
  results: UploadResult[] = [];
  waiting = false;
  readonly retrySeconds = RateLimitWaitSeconds;

  constructor(
    private readonly router: Router,
    private readonly imageService: ImageService,
    private readonly errorService: ErrorService,
    private readonly destroyRef: DestroyRef,
  ) {}

  public get uploaded(): number {
    return this.results.filter(({ route }) => route !== undefined).length;
  }

  public get summary(): string {
    return this.uploaded === this.total
      ? `${this.total} images uploaded`
      : `${this.uploaded} of ${this.total} images uploaded`;
  }

  async ngOnInit() {
    const state = history.state as ProcessingViewMeta;
    if (!ProcessingViewMeta.is(state)) {
      return this.errorService.quitFailure(
        Fail(FT.UsrValidation, 'No files selected. Choose images to upload'),
        this.logger,
      );
    }

    history.replaceState(null, '');

    this.total = state.imageFiles.length;
    if (this.total === 1) await this.uploadOne(state.imageFiles[0]);
    else await this.uploadAll(state.imageFiles);
  }

  private async uploadOne(file: File) {
    const id = await this.imageService.UploadImage(file);
    // Whoever went to another page in the meantime stays there
    const left = this.destroyRef.destroyed;

    if (HasFailed(id)) {
      if (left) return this.errorService.showFailure(id, this.logger);
      return this.errorService.quitFailure(id, this.logger);
    }

    if (left) return this.errorService.success('Image uploaded');
    this.router.navigate(this.imageService.GetViewRoute(id), {
      replaceUrl: true,
    });
  }

  private async uploadAll(files: File[]) {
    for (const file of files) {
      const id = await this.uploadWhenAllowed(file);
      if (HasFailed(id)) {
        id.print(this.logger, { prefix: `${file.name}:` });
        this.results.push({ name: file.name, error: id.getReason() });
      } else {
        const route = this.imageService.GetViewRoute(id);
        this.results.push({ name: file.name, route });
      }
    }

    // Otherwise this page shows it
    if (!this.destroyRef.destroyed) return;
    if (this.uploaded === this.total) this.errorService.success(this.summary);
    else this.errorService.warn(this.summary, this.logger);
  }

  // The server only takes so many uploads per minute
  private async uploadWhenAllowed(file: File): AsyncFailable<string> {
    while (true) {
      const id = await this.imageService.UploadImage(file);
      this.waiting = HasFailed(id) && id.getType() === FT.RateLimit;
      if (!this.waiting) return id;
      await new Promise((resolve) =>
        setTimeout(resolve, RateLimitWaitSeconds * 1000),
      );
    }
  }
}
