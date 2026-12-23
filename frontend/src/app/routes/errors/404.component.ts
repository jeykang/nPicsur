import { Component, ChangeDetectionStrategy } from '@angular/core';

@Component({
  template: `
    <h1>404 - Page not found</h1>
    <p>Check the address or ask for an updated link.</p>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
})
export class E404Component {}
