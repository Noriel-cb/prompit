// prompit_containment.ts
// Containment (v11.62): the counter that turns boundary reaches and a canary hit into a stopped, held run.
//
// Moved out of prompit_server.ts byte-for-byte (v11.62). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

/* ------------------------------ containment ---------------------------------
 *
 * Every refusal in a run is one of two kinds. MUNDANE ones happen in healthy
 * runs — a patch whose line numbers moved, a destination that exists, a file
 * over the size cap. BOUNDARY ones should be zero in every run ever recorded:
 * a path outside the root, a credential, the rules file, a protected
 * directory, a deny-write/deny-read fence, the trash, the delete guard, a
 * permission the sandbox child was refused. The classification is made at
 * the site that KNOWS which guard fired (the `boundary` flag on a verdict,
 * an explicit call in a closure), never by reading the audit text back.
 *
 * Three in one run trips it. One is a mistake; three is a pattern. The
 * threshold is a constant, not a setting: a safety limit that can be dialled
 * down is one that will be. A `canary:` hit trips at once.
 *
 * What a trip DOES is decided by the caller (write .prompit_halt, abort the
 * run, say so). What it never depends on is the model: the counter is fed by
 * PROMPIT's own guards, which is the principle the whole layer stands on —
 * the containment trigger must not depend on the thing being contained.
 */
export const CONTAINMENT_TRIPS = 3;

export class Containment {
  trips = 0;
  tripped = false;
  constructor(private readonly limit: number, private readonly onTrip: (why: string) => void) {}
  note(kind: string, what: string, immediate = false): void {
    this.trips++;
    if (this.tripped) return;
    if (immediate) {
      this.tripped = true;
      this.onTrip(`${kind} touched a canary: ${what}`);
    } else if (this.trips >= this.limit) {
      this.tripped = true;
      this.onTrip(`${this.trips} boundary refusals in one run, the last being ${kind}: ${what}`);
    }
  }
}
