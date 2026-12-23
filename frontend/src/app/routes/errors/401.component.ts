import { Component, ChangeDetectionStrategy } from '@angular/core';

@Component({
  template: `
    <h1>401 - Permission denied</h1>
    <p>Log in with an account that has access to this page.</p>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
})
export class E401Component {}
