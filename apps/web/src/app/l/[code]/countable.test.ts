import { describe, expect, it } from 'vitest';
import { clientIp, isCountableHit } from './countable';

const ua = (userAgent: string, extra: Record<string, string> = {}) =>
  new Headers({ 'user-agent': userAgent, ...extra });

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1';
const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const INSTAGRAM =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 305.0.0.34.110 (iPhone14,5; iOS 17_0; en_US; en; scale=3.00; 1170x2532; 532536472)';
const FACEBOOK =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/440.0.0.30.106;FBBV/553290430;FBDV/iPhone14,5;FBMD/iPhone;FBSN/iOS;FBSV/17.0;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5]';
const TIKTOK =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 musical_ly_32.5.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US ByteFullLocale/en isDarkMode/0 WKWebView/1 BytedanceWebview/d8a21c6';
const LINE_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/13.23.0';
const LINE_ANDROID =
  'Mozilla/5.0 (Linux; Android 13; SM-S918B Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36 Line/13.21.2/IAB';

describe('isCountableHit', () => {
  it.each([
    ['iPhone Safari', IPHONE_SAFARI],
    ['Chrome Android', CHROME_ANDROID],
    ['Instagram in-app', INSTAGRAM],
    ['Facebook in-app', FACEBOOK],
    ['TikTok in-app', TIKTOK],
    ['LINE in-app (iOS)', LINE_IOS],
    ['LINE in-app (Android)', LINE_ANDROID],
  ])('a GET from %s counts', (_name, agent) => {
    expect(isCountableHit('GET', ua(agent))).toBe(true);
  });

  it('HEAD never counts', () => {
    expect(isCountableHit('HEAD', ua(IPHONE_SAFARI))).toBe(false);
  });

  it.each([
    ['Sec-Purpose', 'prefetch;prerender'],
    ['Purpose', 'prefetch'],
    ['X-Purpose', 'preview'],
    ['X-Moz', 'prefetch'],
  ])('%s: %s does not count', (name, value) => {
    expect(isCountableHit('GET', ua(CHROME_ANDROID, { [name]: value }))).toBe(false);
  });

  it.each([
    'WhatsApp/2.23.20.0',
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    'Twitterbot/1.0',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'TelegramBot (like TwitterBot)',
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'curl/8.4.0',
    'python-requests/2.31.0',
    'facebookexternalhit/1.1;line-poker/1.0',
    'Mozilla/5.0 (compatible; Linespider/1.1; +https://lin.ee/4dwXkTH)',
    '',
    '   ',
  ])('%j does not count', (agent) => {
    expect(isCountableHit('GET', ua(agent))).toBe(false);
  });

  it('no User-Agent header at all does not count', () => {
    expect(isCountableHit('GET', new Headers())).toBe(false);
  });
});

describe('clientIp', () => {
  it('takes the first x-forwarded-for entry', () => {
    expect(clientIp(new Headers({ 'x-forwarded-for': ' 203.0.113.7 , 10.0.0.1', 'x-real-ip': '198.51.100.2' }))).toBe(
      '203.0.113.7',
    );
  });

  it('falls back to x-real-ip, then to an empty string', () => {
    expect(clientIp(new Headers({ 'x-real-ip': '198.51.100.2' }))).toBe('198.51.100.2');
    expect(clientIp(new Headers({ 'x-forwarded-for': '' }))).toBe('');
    expect(clientIp(new Headers())).toBe('');
  });
});
