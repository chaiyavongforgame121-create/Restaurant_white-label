import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LANE_KEYS, LANE_MOVE_TAP_HOLD_MS, defaultLane, followLane, isLaneKey, laneStorageKey, parseStoredLane, tapHeldAfterLaneMove, type LaneCounts } from './kitchen-lanes';
import { laneOf } from './kitchen-model';

const counts = (n: number, c: number, r: number): LaneCounts => ({ new: n, cooking: c, ready: r });

describe('phone lane: where the work is', () => {
  it('opens on New while anything waits there, whatever else is on the board', () => {
    expect(defaultLane(counts(1, 0, 0))).toBe('new');
    expect(defaultLane(counts(2, 5, 3))).toBe('new');
  });

  it('opens on Cooking when New is empty, and on Ready when only Ready holds tickets', () => {
    expect(defaultLane(counts(0, 3, 4))).toBe('cooking');
    expect(defaultLane(counts(0, 0, 2))).toBe('ready');
  });

  it('opens a quiet board on New, where the next ticket lands', () => {
    expect(defaultLane(counts(0, 0, 0))).toBe('new');
  });
});

describe('phone lane: following the work until the cook picks one', () => {
  it('starts where the work is', () => {
    expect(followLane(null, counts(0, 2, 1))).toBe('cooking');
  });

  it('stays on a lane that still holds tickets when a new ticket lands in New', () => {
    // Jumping to New here would put the new ticket under a finger aimed at a Cooking card.
    expect(followLane('cooking', counts(1, 2, 0))).toBe('cooking');
    expect(followLane('ready', counts(3, 0, 1))).toBe('ready');
  });

  it('moves on once its lane runs empty', () => {
    // The last ticket in Cooking went to Ready: nothing new waits, so Ready is next.
    expect(followLane('cooking', counts(0, 0, 1))).toBe('ready');
    // New was emptied by accepting it: the tickets are now in Cooking.
    expect(followLane('new', counts(0, 2, 0))).toBe('cooking');
    // A lane that empties while New has work goes back to New.
    expect(followLane('ready', counts(2, 1, 0))).toBe('new');
  });

  it('settles on New when the whole board is clear', () => {
    expect(followLane('ready', counts(0, 0, 0))).toBe('new');
  });

  it('gives the same answer when asked twice (a render can run twice)', () => {
    const c = counts(0, 1, 4);
    const first = followLane(null, c);
    expect(followLane(first, c)).toBe(first);
  });
});

describe('phone lane: taps held right after the lane moved by itself', () => {
  it('holds a tap that lands under the same finger, and lets the next one through', () => {
    const moved = 10_000;
    expect(tapHeldAfterLaneMove(moved + 50, moved)).toBe(true);
    expect(tapHeldAfterLaneMove(moved + LANE_MOVE_TAP_HOLD_MS - 1, moved)).toBe(true);
    expect(tapHeldAfterLaneMove(moved + LANE_MOVE_TAP_HOLD_MS, moved)).toBe(false);
  });

  it('holds nothing when the lane never moved by itself', () => {
    expect(tapHeldAfterLaneMove(50, 0)).toBe(false);
  });

  it('holds nothing on a clock that went backwards', () => {
    expect(tapHeldAfterLaneMove(9_000, 10_000)).toBe(false);
  });
});

describe('phone lane: the remembered pick', () => {
  it('keeps one key per branch', () => {
    expect(laneStorageKey('b1')).toBe('kitchen:lane:b1');
    expect(laneStorageKey('b1')).not.toBe(laneStorageKey('b2'));
  });

  it('reads back a stored lane and nothing else', () => {
    for (const key of LANE_KEYS) expect(parseStoredLane(key)).toBe(key);
    expect(parseStoredLane(null)).toBeNull();
    expect(parseStoredLane(undefined)).toBeNull();
    expect(parseStoredLane('')).toBeNull();
    expect(parseStoredLane('NEW')).toBeNull();
    expect(parseStoredLane('preparing')).toBeNull();
    expect(isLaneKey(42)).toBe(false);
  });

  it('names the same lanes the board sorts tickets into', () => {
    const fromStatuses = new Set(['pending', 'confirmed', 'preparing', 'ready'].map(laneOf));
    expect([...fromStatuses].sort()).toEqual([...LANE_KEYS].sort());
  });
});

describe('phone lane: strings', () => {
  it('has the switcher label and the phone menu strings in every locale', () => {
    for (const locale of ['en', 'th', 'es', 'vi']) {
      const file = path.resolve(__dirname, `../../../../../messages/${locale}/kitchen.json`);
      const json = JSON.parse(readFileSync(file, 'utf8')) as {
        lanes: Record<string, unknown>;
        header: Record<string, unknown>;
      };
      for (const key of [...LANE_KEYS, 'switcher']) {
        expect(typeof json.lanes[key], `${locale} kitchen.lanes.${key}`).toBe('string');
      }
      for (const key of ['more', 'exitFullscreen']) {
        expect(typeof json.header[key], `${locale} kitchen.header.${key}`).toBe('string');
      }
    }
  });
});
