import {
  Component,
  HostListener,
  Input,
  Output,
  ChangeDetectionStrategy,
} from '@angular/core';
import { Subject } from 'rxjs';
import { OpenManager } from './open-manager';
import { SpeedDialAnimation } from './speed-dial.animation';
import { MatFabButton } from '@angular/material/button';
import { MatTooltip } from '@angular/material/tooltip';
import { MatIcon } from '@angular/material/icon';

@Component({
  selector: 'speed-dial',
  templateUrl: './speed-dial.component.html',
  animations: [SpeedDialAnimation],
  // The label names the button inside, not this element
  host: { '[attr.aria-label]': 'null' },
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [MatFabButton, MatTooltip, MatIcon],
})
export class SpeedDialComponent {
  // The main button first opens the options. Once they are open it does what
  // the tooltip says, and is named after that.
  @Input({ alias: 'aria-label', required: true }) ariaLabel: string;

  @Input('icon') icon = 'add';
  @Input('icon-hover') iconHover = 'close';
  @Input('color') color = 'primary';
  @Input('open-on-hover') openOnHover = false;
  @Input({ required: true }) tooltip: string;

  @Output('main-click') clickEmitter = new Subject<void>();

  public openManager = new OpenManager();

  private touchUntil = 0;

  @HostListener('document:touchstart', ['$event'])
  @HostListener('document:touchend', ['$event'])
  touchEvent(e: TouchEvent) {
    if (e.type === 'touchstart') {
      this.touchUntil = Infinity;
    } else {
      this.touchUntil = e.timeStamp + 2000;
    }
  }

  @HostListener('document:click')
  @HostListener('document:keydown.escape')
  anyClick() {
    if (!this.openManager.isOpen || this.openManager.isAnimating) return;

    this.openManager.close();
  }

  click() {
    if (!this.openManager.isOpen) {
      this.openManager.open();
    } else {
      this.clickEmitter.next();
    }
  }

  enter(e: MouseEvent) {
    if (e.timeStamp <= this.touchUntil) return;

    if (this.openOnHover) {
      this.openManager.open();
    }
  }

  leave(e: MouseEvent) {
    if (e.timeStamp <= this.touchUntil) return;

    if (this.openOnHover) {
      this.openManager.close();
    }
  }
}
