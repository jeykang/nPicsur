import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  DestroyRef,
  Component,
  OnDestroy,
  OnInit,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { ImageMetaResponse } from 'picsur-shared/dist/dto/api/image.dto';
import { ImageLinks } from 'picsur-shared/dist/dto/image-links.class';
import {
  AnimFileType,
  ImageFileType,
  SupportedFileTypeCategory,
} from 'picsur-shared/dist/dto/mimes.dto';
import { EImage } from 'picsur-shared/dist/entities/image.entity';
import { EPublicUser } from 'picsur-shared/dist/entities/user.entity';

import { HasFailed } from 'picsur-shared/dist/types/failable';
import { ParseImageId } from 'picsur-shared/dist/util/image-id';
import { ParseFileType } from 'picsur-shared/dist/util/parse-mime';
import { Subscription } from 'rxjs';
import { ImageService } from '../../services/api/image.service';
import { Logger } from '../../services/logger/logger.service';
import { ErrorService } from '../../util/error-manager/error.service';
import { TimerAt } from '../../util/timer-at';
import { UtilService } from '../../util/util.service';
import { PicsurImgComponent } from '../../components/picsur-img/picsur-img.component';
import { CopyFieldComponent } from '../../components/copy-field/copy-field.component';
import { MatFormField, MatLabel } from '@angular/material/form-field';
import { MatSelect, MatOption } from '@angular/material/select';
import { MatDivider } from '@angular/material/divider';
import { ViewSpeeddialComponent } from './view-speeddial/view-speeddial.component';
import { MomentModule } from 'ngx-moment';
import { TruncatePipe } from '../../pipes/truncate.pipe';

// The server makes and keeps another version of an image for every width that
// is asked for, so only ask for a few
const PreviewWidths = [640, 1280, 1920, 2560, 3840, 7680];

@Component({
  templateUrl: './view.component.html',
  styleUrls: ['./view.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    PicsurImgComponent,
    CopyFieldComponent,
    MatFormField,
    MatLabel,
    MatSelect,
    MatOption,
    MatDivider,
    ViewSpeeddialComponent,
    MomentModule,
    TruncatePipe,
  ],
})
export class ViewComponent implements OnInit, OnDestroy {
  private readonly logger = new Logger(ViewComponent.name);

  private expires_timeout: Subscription | null = null;

  constructor(
    private readonly route: ActivatedRoute,
    private readonly router: Router,
    private readonly imageService: ImageService,
    private readonly errorService: ErrorService,
    private readonly utilService: UtilService,
    private readonly changeDetector: ChangeDetectorRef,
    private readonly destroyRef: DestroyRef,
  ) {}

  private id = '';
  public metadata: ImageMetaResponse | null = null;
  public set OnMetadata(metadata: ImageMetaResponse) {
    this.metadata = metadata;
    this.subscribeTimeout(metadata.image.expires_at);

    this.changeDetector.markForCheck();
  }

  public formatOptions: {
    value: string;
    key: string;
  }[] = [];

  public selectedFormat: string = ImageFileType.JPEG;

  public get image(): EImage | null {
    return this.metadata?.image ?? null;
  }

  public get user(): EPublicUser | null {
    return this.metadata?.user ?? null;
  }

  public get hasOriginal(): boolean {
    if (this.metadata === null) return false;
    return this.metadata.fileTypes.original !== undefined;
  }

  private previewWidth = 0;
  public get previewLink(): string {
    if (this.metadata === null) return '';

    // Get width of screen in pixels
    const width = window.innerWidth * window.devicePixelRatio;
    const fitting =
      PreviewWidths.find((step) => step >= width) ?? PreviewWidths.at(-1)!;
    // The one that is already here still fits when the window gets smaller
    this.previewWidth = Math.max(this.previewWidth, fitting);

    return (
      this.imageService.GetImageURL(this.id, this.metadata.fileTypes.master) +
      `?width=${this.previewWidth}&shrinkonly=yes`
    );
  }

  public get imageLinks(): ImageLinks {
    if (!this.id) return new ImageLinks();

    const format = this.selectedFormat;
    return this.imageService.CreateImageLinksFromID(
      this.id,
      format === 'original' ? null : format,
      this.image?.file_name,
    );
  }

  async ngOnInit() {
    // Extract and verify params
    {
      const params = this.route.snapshot.paramMap;

      const id = ParseImageId(params.get('id') ?? '');
      if (id === null) {
        return this.errorService.quitError('Invalid image link', this.logger);
      }
      this.id = id;
    }

    // Get metadata
    {
      const metadata = await this.imageService.GetImageMeta(this.id);
      if (HasFailed(metadata))
        return this.errorService.quitFailure(metadata, this.logger);

      if (metadata.image.expires_at !== null) {
        if (metadata.image.expires_at <= new Date())
          return this.errorService.quitWarn('Image not found', this.logger);

        this.subscribeTimeout(metadata.image.expires_at);
      }

      this.metadata = metadata;
    }

    // Populate default selected format
    {
      let masterFiletype = ParseFileType(this.metadata.fileTypes.master);
      if (HasFailed(masterFiletype)) {
        masterFiletype = {
          identifier: ImageFileType.JPEG,
          category: SupportedFileTypeCategory.Image,
        };
      }

      switch (masterFiletype.category) {
        case SupportedFileTypeCategory.Image:
          this.selectedFormat = ImageFileType.JPEG;
          break;
        case SupportedFileTypeCategory.Animation:
          this.selectedFormat = AnimFileType.GIF;
          break;
        default:
          this.selectedFormat = this.metadata.fileTypes.master;
          break;
      }
    }

    this.updateFormatOptions();
    this.changeDetector.markForCheck();
  }

  ngOnDestroy() {
    if (this.expires_timeout !== null) this.expires_timeout.unsubscribe();
  }

  private updateFormatOptions() {
    let newOptions: {
      value: string;
      key: string;
    }[] = [];

    if (this.hasOriginal) {
      newOptions.push({
        value: 'Original',
        key: 'original',
      });
    }

    newOptions = newOptions.concat(this.utilService.getBaseFormatOptions());

    this.formatOptions = newOptions;
  }

  private subscribeTimeout(expires_at: Date | null) {
    if (this.expires_timeout !== null) this.expires_timeout.unsubscribe();

    if (expires_at === null || this.destroyRef.destroyed) return;

    this.expires_timeout = TimerAt(expires_at).subscribe(() =>
      this.errorService.quitWarn('Image expired', this.logger),
    );
  }
}
