'use client';

// System health on /platform: database size against the Free limit, the daily log purge, cron and
// outgoing-call failures, notifications that gave up, and email sent today. Read by one RPC
// (public.platform_health) inside the page's existing Promise.all.

import * as React from 'react';
import { useFormatter } from 'next-intl';
import { ChevronRight } from 'lucide-react';
import { Card } from '@favornoms/ui';
import { usePlatformText } from './platform-text';

export type PlatformHealth = {
  db_bytes: number;
  db_limit_bytes: number;
  largest: { name: string; bytes: number }[];
  /** ISO time of the last purge heartbeat, or null before the first run. */
  purge_last_run: string | null;
  /** `job` is cron.job.jobname, which pg_cron allows to be null. */
  cron_failed: { job: string | null; count: number; last_at: string; last_message: string | null }[];
  cron_inactive: (string | null)[];
  http_failed_24h: number;
  outbox_gave_up_24h: number;
  outbox_top_errors: { error: string; count: number }[];
  email_sent_today: number;
  email_day_limit: number;
};

export type HealthLevel = 'ok' | 'warn' | 'danger';

/** Amber from 60% of the limit, red from 80%. Integer maths so 60% is exactly the edge. */
export function healthLevel(used: number, limit: number): HealthLevel {
  if (used * 100 >= limit * 80) return 'danger';
  if (used * 100 >= limit * 60) return 'warn';
  return 'ok';
}

const PURGE_LATE_MS = 36 * 60 * 60 * 1000;

/** The purge runs daily at 09:17 UTC, so more than 36 h without a heartbeat means it missed a run. */
export function purgeIsLate(lastRun: string | null, now: Date): boolean {
  const ran = lastRun ? Date.parse(lastRun) : NaN;
  return Number.isNaN(ran) || now.getTime() - ran > PURGE_LATE_MS;
}

const MB_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
// Most tables are under 1 MB, which no decimals would show as "0 MB".
const TABLE_MB_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const mb = (bytes: number, f = MB_FORMAT) => `${f.format(bytes / (1024 * 1024))} MB`;

const DOT: Record<HealthLevel, string> = { ok: 'bg-success', warn: 'bg-warning', danger: 'bg-danger' };
const TEXT: Record<HealthLevel, string> = { ok: 'text-success', warn: 'text-warning', danger: 'text-danger' };
const LABEL = { ok: 'statusOk', warn: 'statusWarn', danger: 'statusDanger' } as const;

export function PlatformHealthCard({
  health,
  error,
  nowMs,
}: {
  health: PlatformHealth | null;
  error: string | null;
  /** The server clock, so the relative purge time renders the same on both sides. */
  nowMs: number;
}) {
  const { t, list } = usePlatformText();
  const format = useFormatter();
  const h = (key: string, values?: Record<string, string | number>) => t(`dashboard.health.${key}`, values);

  if (!health) {
    if (!error) return null;
    return (
      <Card className="mb-6 p-4 sm:p-5">
        <h2 className="font-display text-lg font-semibold">{h('title')}</h2>
        <p className="mt-2 rounded-xl bg-warning/10 px-4 py-3 text-sm text-warning">
          {h('loadFailed', { message: error })}
        </p>
      </Card>
    );
  }

  const status = (level: HealthLevel) => (
    <span className={`inline-flex w-24 shrink-0 items-center gap-1.5 text-xs font-medium ${TEXT[level]}`}>
      <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${DOT[level]}`} aria-hidden />
      {h(LABEL[level])}
    </span>
  );

  const dbLevel = healthLevel(health.db_bytes, health.db_limit_bytes);
  // Floor, not round: 79.6% must not read "80%" beside an amber dot.
  const percent = Math.floor((health.db_bytes / health.db_limit_bytes) * 100);
  const database = h('database', { used: mb(health.db_bytes), limit: mb(health.db_limit_bytes), percent });
  const largest = health.largest ?? [];
  const cronFailed = health.cron_failed ?? [];
  const cronCount = cronFailed.reduce((sum, f) => sum + f.count, 0);
  // Intl.ListFormat throws on a null, so an unnamed job reads as a dash.
  const inactive = (health.cron_inactive ?? []).map((name) => name ?? '—');
  const topErrors = health.outbox_top_errors ?? [];
  const purgeText = health.purge_last_run
    ? h('purge', { when: format.relativeTime(Date.parse(health.purge_last_run), nowMs) })
    : h('purgeNever');
  const gaveUp = h('notificationsFailed', { count: health.outbox_gave_up_24h });
  const tables = (
    <ul className="mt-2 space-y-1 font-normal">
      {largest.map((r) => (
        <li key={r.name} className="flex justify-between gap-3">
          <span className="min-w-0 break-all font-mono text-xs">{r.name}</span>
          <span className="shrink-0 tabular-nums">{mb(r.bytes, TABLE_MB_FORMAT)}</span>
        </li>
      ))}
    </ul>
  );

  return (
    <Card className="mb-6 p-4 sm:p-5">
      <h2 className="font-display text-lg font-semibold">{h('title')}</h2>
      <div className="mt-3 grid gap-5 md:grid-cols-2">
        <div className="min-w-0">
          <div className="flex items-start gap-3">
            {status(dbLevel)}
            <p className="min-w-0 flex-1 text-sm font-medium">{database}</p>
          </div>
          {/* Over the limit the bar stays full; the text carries the real percent. */}
          <div
            role="meter"
            aria-label={database}
            aria-valuemin={0}
            aria-valuemax={Math.max(100, percent)}
            aria-valuenow={percent}
            className="mt-2 h-2.5 overflow-hidden rounded-full bg-muted"
          >
            <div className={`h-full rounded-full ${DOT[dbLevel]}`} style={{ width: `${Math.min(percent, 100)}%` }} />
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">{h('databaseHint')}</p>

          {/* Collapsed on phone only; from md up the list is always shown. */}
          {largest.length > 0 && (
            <>
              <Expand summary={h('largest')} className="mt-3 text-sm font-medium md:hidden">
                {tables}
              </Expand>
              <div className="mt-3 hidden text-sm font-medium md:block">
                {h('largest')}
                {tables}
              </div>
            </>
          )}
        </div>

        <ul className="min-w-0 divide-y divide-border/60">
          <Row status={status(purgeIsLate(health.purge_last_run, new Date(nowMs)) ? 'warn' : 'ok')}>{purgeText}</Row>
          <Row status={status(cronCount > 0 ? 'warn' : 'ok')} count={cronCount}>
            {cronCount > 0 ? (
              <Expand summary={h('cronFailures', { count: cronCount })}>
                <ul className="mt-1 space-y-1.5">
                  {cronFailed.map((f) => (
                    <li key={f.job ?? ''}>
                      <span className="font-mono text-xs">{f.job ?? '—'}</span> · <span className="tabular-nums">{f.count}</span>
                      {f.last_message && <p className="break-words text-xs text-muted-foreground">{f.last_message}</p>}
                    </li>
                  ))}
                </ul>
              </Expand>
            ) : (
              h('cronFailures', { count: 0 })
            )}
          </Row>
          {inactive.length > 0 && (
            <Row status={status('warn')} count={inactive.length}>
              {h('inactiveJobs', { names: list(inactive) })}
            </Row>
          )}
          <Row status={status(health.http_failed_24h > 0 ? 'warn' : 'ok')} count={health.http_failed_24h}>
            {h('httpFailures', { count: health.http_failed_24h })}
          </Row>
          <Row status={status(health.outbox_gave_up_24h > 0 ? 'warn' : 'ok')} count={health.outbox_gave_up_24h}>
            {topErrors.length > 0 ? (
              <Expand summary={gaveUp}>
                <ul className="mt-1 space-y-1">
                  {topErrors.map((e) => (
                    <li key={e.error} className="flex justify-between gap-3">
                      <span className="min-w-0 break-all font-mono text-xs">{e.error}</span>
                      <span className="shrink-0 tabular-nums">{e.count}</span>
                    </li>
                  ))}
                </ul>
              </Expand>
            ) : (
              gaveUp
            )}
          </Row>
          <Row
            status={status(healthLevel(health.email_sent_today, health.email_day_limit))}
            count={health.email_sent_today}
          >
            {h('email', { sent: health.email_sent_today, limit: health.email_day_limit })}
          </Row>
        </ul>
      </div>
    </Card>
  );
}

function Row({ status, count, children }: { status: React.ReactNode; count?: number; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
      {status}
      <div className="min-w-0 flex-1 text-sm">{children}</div>
      {count !== undefined && <span className="shrink-0 text-sm font-semibold tabular-nums">{count}</span>}
    </li>
  );
}

function Expand({ summary, className, children }: { summary: string; className?: string; children: React.ReactNode }) {
  return (
    <details className={`group ${className ?? ''}`}>
      <summary className="focus-ring flex cursor-pointer list-none items-start gap-1 rounded-lg [&::-webkit-details-marker]:hidden">
        <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
        <span>{summary}</span>
      </summary>
      {children}
    </details>
  );
}
