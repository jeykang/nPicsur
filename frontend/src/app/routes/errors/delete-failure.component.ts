import { Component, ChangeDetectionStrategy } from '@angular/core';

@Component({
  template: `
    <h1>The image could not be deleted</h1>
    <p>
      The link may be invalid or the image may have expired or been deleted.
    </p>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
})
export class ImageDeleteFailureComponent {}
