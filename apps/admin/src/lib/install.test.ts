import { describe, expect, it } from 'vitest';
import { detectInstallPlatform, type InstallPlatform } from '@favornoms/shared';
import en from '../../messages/en/shell.json';
import {
  INSTALL_DISMISS_DAYS,
  allInstallStepKeys,
  bannerOffersSteps,
  installStepKeys,
  isInstallDismissed,
  isIosDevice,
  isIpad,
  shouldOfferInstallBanner,
} from './install';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 9, 0, 0);

const UA = {
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  ipadSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  iphoneLine:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.20.0',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};

describe('the install banner: where it may appear by itself', () => {
  it('offers on a branch dashboard and in the platform console', () => {
    for (const p of [
      '/b/0b8f6c1e-1111-4a2b-9c3d-123456789abc/dashboard',
      '/b/x/dashboard/',
      '/platform',
      '/platform/',
      '/platform/subscriptions',
      '/platform/subscriptions/requests',
    ]) {
      expect(shouldOfferInstallBanner(p), p).toBe(true);
    }
  });

  it('stays quiet on sign-in, set-up, the till, the kitchen and every other back-office page', () => {
    for (const p of [
      '/',
      '/login',
      '/signup',
      '/auth/callback',
      '/invite/abc',
      '/onboarding',
      '/forgot-password',
      '/no-access',
      '/suspended',
      '/counter/x',
      '/counter/x/tables',
      '/kitchen/x',
      '/b/x/orders',
      '/b/x/dashboard/extra',
      '/b/x/settings/plan',
      '/platformish',
      null,
      undefined,
      '',
    ]) {
      expect(shouldOfferInstallBanner(p), String(p)).toBe(false);
    }
  });

  it('offers steps unprompted only where the browser never offers an install itself', () => {
    expect(bannerOffersSteps('ios-safari')).toBe(true);
    expect(bannerOffersSteps('ios-other-browser')).toBe(true);
    expect(bannerOffersSteps('in-app-browser')).toBe(true);
    for (const p of ['android', 'desktop-chromium', 'desktop-safari', 'desktop-firefox', 'unknown'] as const) {
      expect(bannerOffersSteps(p), p).toBe(false);
    }
  });
});

describe('the install banner: "Not now" lasts 30 days', () => {
  it('holds for 30 days and then lapses', () => {
    expect(INSTALL_DISMISS_DAYS).toBe(30);
    expect(isInstallDismissed(String(NOW - 1 * DAY), NOW)).toBe(true);
    expect(isInstallDismissed(String(NOW - 29 * DAY), NOW)).toBe(true);
    expect(isInstallDismissed(String(NOW - 30 * DAY), NOW)).toBe(false);
    expect(isInstallDismissed(String(NOW - 90 * DAY), NOW)).toBe(false);
  });

  it('treats nothing, junk and a future date as not dismissed', () => {
    for (const v of [null, undefined, '', 'yes', '1', 'NaN', '-5', String(NOW + DAY)]) {
      expect(isInstallDismissed(v, NOW), String(v)).toBe(false);
    }
  });
});

describe('which device it is', () => {
  it('tells an iPad (which reports a Mac) from a Mac by touch points', () => {
    expect(isIpad(UA.ipadSafari, 5)).toBe(true);
    expect(isIosDevice(UA.ipadSafari, 5)).toBe(true);
    expect(isIpad(UA.macSafari, 0)).toBe(false);
    expect(isIosDevice(UA.macSafari, 0)).toBe(false);
    expect(isIpad(UA.iphoneSafari, 5)).toBe(false);
    expect(isIosDevice(UA.iphoneSafari, 5)).toBe(true);
    expect(isIosDevice(UA.iphoneLine, 5)).toBe(true);
    expect(isIosDevice(UA.androidChrome, 5)).toBe(false);
  });
});

describe('the steps', () => {
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en.install.steps);

  it('has every step in the English catalogue (the catalogue test holds the other languages to it)', () => {
    for (const key of allInstallStepKeys()) {
      expect(typeof lookup(key), key).toBe('string');
    }
  });

  it('has no step in the catalogue that no platform shows', () => {
    const shown = new Set(allInstallStepKeys());
    const inCatalogue = Object.entries(en.install.steps).flatMap(([platform, steps]) =>
      Object.keys(steps).map((s) => `${platform}.${s}`),
    );
    expect(inCatalogue.filter((k) => !shown.has(k))).toEqual([]);
  });

  it('gives every platform at least two steps', () => {
    const platforms: InstallPlatform[] = [
      'ios-safari',
      'ios-other-browser',
      'in-app-browser',
      'android',
      'desktop-chromium',
      'desktop-safari',
      'desktop-firefox',
      'unknown',
    ];
    for (const p of platforms) expect(installStepKeys(p).length, p).toBeGreaterThanOrEqual(2);
  });

  it('shows the iPad its own Share position, and LINE the way out to a real browser', () => {
    expect(installStepKeys(detectInstallPlatform(UA.ipadSafari, 5), isIpad(UA.ipadSafari, 5))[0]).toBe('ipadSafari.share');
    expect(installStepKeys(detectInstallPlatform(UA.iphoneSafari, 5), isIpad(UA.iphoneSafari, 5))[0]).toBe('iosSafari.share');
    expect(installStepKeys(detectInstallPlatform(UA.iphoneLine, 5))).toContain('inAppBrowser.open');
    expect(installStepKeys(detectInstallPlatform(UA.androidChrome, 5))[0]).toBe('android.menu');
    // The iPad flag only changes Safari's steps.
    expect(installStepKeys('android', true)[0]).toBe('android.menu');
  });
});
