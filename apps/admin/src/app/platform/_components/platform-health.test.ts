import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../../messages/en/platform.json';
import { PlatformHealthCard, healthLevel, purgeIsLate, type PlatformHealth } from './platform-health';

describe('healthLevel', () => {
  it.each([
    [59.9, 'ok'],
    [60, 'warn'],
    [79.9, 'warn'],
    [80, 'danger'],
    [128, 'danger'],
  ] as const)('%s%% is %s', (percent, level) => {
    expect(healthLevel(percent * 10, 1000)).toBe(level);
  });
});

describe('purgeIsLate', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

  it('is late when the purge never ran', () => expect(purgeIsLate(null, now)).toBe(true));
  it('is on time at 35 h', () => expect(purgeIsLate(hoursAgo(35), now)).toBe(false));
  it('is late at 37 h', () => expect(purgeIsLate(hoursAgo(37), now)).toBe(true));
});

describe('PlatformHealthCard', () => {
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const render = (health: PlatformHealth | null, error: string | null) =>
    renderToStaticMarkup(
      createElement(NextIntlClientProvider, {
        locale: 'en',
        messages: { platform: en },
        timeZone: 'UTC',
        children: createElement(PlatformHealthCard, { health, error, nowMs }),
      }),
    );

  const health: PlatformHealth = {
    db_bytes: 642 * 1024 * 1024,
    db_limit_bytes: 524288000,
    largest: [
      { name: 'public.notifications_outbox', bytes: 3 * 1024 * 1024 },
      { name: 'auth.refresh_tokens', bytes: 499712 },
    ],
    purge_last_run: '2026-12-17T09:17:00.000Z',
    cron_failed: [{ job: 'notify-worker-tick', count: 3, last_at: '2026-12-17T10:00:00Z', last_message: 'boom' }],
    cron_inactive: [],
    http_failed_24h: 0,
    outbox_gave_up_24h: 1,
    outbox_top_errors: [{ error: 'no_subscriptions', count: 12 }],
    email_sent_today: 0,
    email_day_limit: 300,
  };

  it('shows the database over the limit in words and on the meter', () => {
    const html = render(health, null);
    expect(html).toContain('Database 642 MB of 500 MB (128%)');
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuenow="128"');
    expect(html).toContain('Act now');
    expect(html).toContain('Log purge last ran 3 hours ago');
    expect(html).toContain('3 failed cron runs since the last purge');
    expect(html).toContain('1 notification gave up in 24 h');
    expect(html).toContain('Email sent today: 0 of 300');
    expect(html).not.toContain('Paused jobs');
    expect(html).toContain('0.5 MB');
  });

  it('never shows a rounded-up percent beside a lower level', () => {
    const html = render({ ...health, db_bytes: Math.round(524288000 * 0.796) }, null);
    expect(html).toContain('(79%)');
    expect(html).toContain('Watch');
    expect(html).not.toContain('Act now');
  });

  it('shows its own error and nothing else', () => {
    const html = render(null, 'forbidden');
    expect(html).toContain('System health could not be read: forbidden');
    expect(html).not.toContain('role="meter"');
  });
});
