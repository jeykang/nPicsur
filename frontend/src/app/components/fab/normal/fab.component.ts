import { Component, Input, ChangeDetectionStrategy } from '@angular/core';
import { MatFabButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import { MatIcon } from '@angular/material/icon';

@Component({
  selector: 'fab',
  templateUrl: './fab.component.html',
  // The label names the button inside, not this element
  host: { '[attr.aria-label]': 'null' },
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [MatFabButton, MatTooltip, MatIcon],
})
export class FabComponent {
  @Input({ alias: 'aria-label', required: true }) ariaLabel: string;
  @Input() icon = 'add';
  @Input() color = 'primary';
  @Input('tooltip') tooltip: string;
}
