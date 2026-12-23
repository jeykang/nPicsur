import { Component, Inject, ChangeDetectionStrategy } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import {
  EImage,
  MaxFileNameLength,
} from 'picsur-shared/dist/entities/image.entity';
import { HasFailed } from 'picsur-shared/dist/types/failable';
import { ImageService } from '../../../services/api/image.service';
import { Logger } from '../../../services/logger/logger.service';
import { ErrorService } from '../../../util/error-manager/error.service';
import { ExpiryOptions } from '../../../util/expiry-options';
import { ReactiveFormsModule, FormsModule } from '@angular/forms';
import { MatFormField, MatLabel } from '@angular/material/form-field';
import { MatInput } from '@angular/material/input';
import { MatSelect, MatOption } from '@angular/material/select';
import { MatSlideToggle } from '@angular/material/slide-toggle';
import { MatButton } from '@angular/material/button';

export interface EditDialogData {
  image: EImage;
}

@Component({
  selector: 'edit-dialog',
  templateUrl: './edit-dialog.component.html',
  styleUrls: ['./edit-dialog.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    ReactiveFormsModule,
    FormsModule,
    MatFormField,
    MatLabel,
    MatInput,
    MatSelect,
    MatOption,
    MatSlideToggle,
    MatButton,
  ],
})
export class EditDialogComponent {
  private readonly logger = new Logger(EditDialogComponent.name);

  public readonly ExpiryOptions = ExpiryOptions;
  public readonly MaxFileNameLength = MaxFileNameLength;

  public fileName: string;
  public expiresAfter?: number = undefined;
  public listed = false;
  public image: EImage;

  constructor(
    public readonly dialogRef: MatDialogRef<EditDialogComponent>,
    private readonly imageService: ImageService,
    private readonly errorService: ErrorService,
    @Inject(MAT_DIALOG_DATA) data: EditDialogData,
  ) {
    if (!data.image) {
      throw new Error('imageID is required');
    }

    this.image = data.image;
    this.fileName = data.image.file_name;
    this.listed = data.image.listed;
  }

  close() {
    this.dialogRef.close();
  }

  async save() {
    const result = await this.imageService.UpdateImage(this.image.id, {
      // There used to be longer names, those can stay
      file_name:
        this.fileName === this.image.file_name ? undefined : this.fileName,
      expires_at: this.getExpiresDate(),
      listed: this.listed,
    });

    if (HasFailed(result)) {
      this.errorService.showFailure(result, this.logger);
      return this.close();
    }

    this.errorService.success('Image updated');

    this.dialogRef.close(result);
  }

  private getExpiresDate() {
    if (this.expiresAfter === undefined) return undefined;
    if (this.expiresAfter === 0) return null;
    return new Date(Date.now() + this.expiresAfter * 1000);
  }
}
