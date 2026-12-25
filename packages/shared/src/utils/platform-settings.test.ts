import { describe, expect, it } from 'vitest';
import { PLATFORM_SETTING_DEFAULTS, parsePlatformSettings, serializePlatformSettings } from './platform-settings';

describe('platform feature flags', () => {
  it('keep orders to the POS and the DoorDash demo off until someone turns them on', () => {
    expect(PLATFORM_SETTING_DEFAULTS.features).toMatchObject({ posOrderPush: false, doordashDrive: false });
    // The row as it is before these flags were ever saved.
    const { features } = parsePlatformSettings({ features: { combos: true, gift_cards: false } });
    expect(features).toEqual({ combos: true, giftCards: false, posOrderPush: false, doordashDrive: false });
  });

  it('write the names the edge functions read, and read them back', () => {
    const on = { ...PLATFORM_SETTING_DEFAULTS, features: { combos: false, giftCards: true, posOrderPush: true, doordashDrive: true } };
    const saved = serializePlatformSettings(on);
    expect(saved.features).toEqual({ combos: false, gift_cards: true, pos_order_push: true, doordash_drive: true });
    expect(parsePlatformSettings(saved)).toEqual(on);
  });
});
