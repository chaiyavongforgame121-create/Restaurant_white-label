/* Which lane a phone shows. From sm up the board is three lanes side by side (the wall tablets and
   screens it was built for); a phone has room for one, so it shows one at a time under a switcher
   (kitchen-view.tsx). These are the rules for which one, kept pure so they can be tested. */

/** The board's lanes, in board order (laneOf in kitchen-model sorts every ticket into one). */
export const LANE_KEYS = ['new', 'cooking', 'ready'] as const;
export type LaneKey = (typeof LANE_KEYS)[number];
/** Tickets in each lane, as the board shows them (under the station filter). */
export type LaneCounts = Record<LaneKey, number>;

export function isLaneKey(value: unknown): value is LaneKey {
  return typeof value === 'string' && (LANE_KEYS as readonly string[]).includes(value);
}

/** Where the work is, in the order it is done: New while anything waits to be accepted, else
 *  Cooking, else Ready. A quiet board opens on New, where the next ticket will land. */
export function defaultLane(counts: LaneCounts): LaneKey {
  return LANE_KEYS.find((key) => counts[key] > 0) ?? 'new';
}

/**
 * The lane a phone shows while the cook has not picked one. It follows the work, but never leaves
 * a lane that still holds tickets: a ticket landing in New while the cook reads Cooking is
 * announced by the chime and the New count on the switcher, not by the lane changing under a
 * finger, which would turn the cook's next tap into an Accept on a ticket they never read. Once the
 * lane it is on runs empty (the last dish went to Ready), it moves to where the work is now.
 */
export function followLane(current: LaneKey | null, counts: LaneCounts): LaneKey {
  if (current && counts[current] > 0) return current;
  return defaultLane(counts);
}

/** A lane the cook picked is remembered for the session (sessionStorage), per branch: a reload
 *  mid-service keeps the phone on the lane its cook works, and a new session starts from the work. */
export function laneStorageKey(branchId: string): string {
  return `kitchen:lane:${branchId}`;
}

/** The stored pick read back. Nothing stored, or anything that is not a lane (an edited value, a
 *  lane renamed in a later version), is no pick: the phone follows the work. */
export function parseStoredLane(raw: string | null | undefined): LaneKey | null {
  return isLaneKey(raw) ? raw : null;
}

/**
 * How long card taps are held after the lane moved by itself. The usual reason it moves is the
 * cook's own tap (the last New ticket accepted), so the next lane's cards appear under the same
 * finger, and a card advances on a tap: a quick second tap would send a Cooking ticket to Ready
 * that the cook never looked at. A lane the cook picks never holds anything.
 */
export const LANE_MOVE_TAP_HOLD_MS = 700;

/** True while a card tap lands too soon after the lane moved by itself (movedAtMs: when it did,
 *  0 or less for never). */
export function tapHeldAfterLaneMove(nowMs: number, movedAtMs: number): boolean {
  return movedAtMs > 0 && nowMs - movedAtMs >= 0 && nowMs - movedAtMs < LANE_MOVE_TAP_HOLD_MS;
}
