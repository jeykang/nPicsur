import { defer, Observable, switchMap, timer } from 'rxjs';

// Browsers keep the delay of a timer in 32 bits, about 25 days. Longer ones
// run out right away.
const LongestDelay = 0x7fffffff;

// Emits once at the given moment, however far away that is
export const TimerAt = (date: Date): Observable<0> =>
  defer(() => {
    const delay = Math.max(date.getTime() - Date.now(), 0);
    if (delay <= LongestDelay) return timer(delay);
    return timer(LongestDelay).pipe(switchMap(() => TimerAt(date)));
  });
