'use client';

// An outside courier on a Live deliveries card (docs/phase2/wave5-couriers-pos.md §3.2): how far the job is, who has
// it, and what staff can do about it. Everything is read from the delivery row; the actions go to courier-action.

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Bike, ExternalLink } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import type { LiveDelivery } from '@favornoms/database/queries';
import { DEFAULT_UI_LOCALE, intlLocaleFor, isUiLocale } from '@favornoms/shared';
import { Badge, Button, Sheet, useConfirm } from '@favornoms/ui';
import {
  callCourierAction,
  useCourierError,
  type CourierMode,
} from '../../branch/_components/courier-settings-model';
import { courierActions, courierProvider, moneyLeftToCollect, type CourierAction, type OrderPayment } from './live-ops-model';

/** How far the courier is, in the place of a rider's search or offer line. */
export function CourierState({ d, nowMs }: { d: LiveDelivery; nowMs: number }) {
  const t = useTranslations('couriers');
  const locale = useLocale();
  if (d.status === 'failed') {
    return <span className="text-danger">{t(d.picked_up_at ? 'board.failedAfterPickup' : 'board.failed')}</span>;
  }
  const provider = courierProvider(d.courier_provider);
  const parts: string[] = [];
  if (d.status === 'dispatching') {
    parts.push(provider ? t('board.searching', { provider: t(`provider.${provider}`) }) : t('kitchen.searching'));
  }
  if (d.courier_pickup_eta && (d.status === 'dispatching' || d.status === 'assigned')) {
    const at = new Date(d.courier_pickup_eta);
    const today = at.toDateString() === new Date(nowMs).toDateString();
    const time = at.toLocaleString(intlLocaleFor(isUiLocale(locale) ? locale : DEFAULT_UI_LOCALE), {
      hour: 'numeric',
      minute: '2-digit',
      ...(today ? {} : { month: 'short', day: 'numeric' }),
    });
    parts.push(t('board.pickupEta', { time }));
  }
  return <>{parts.join(' · ')}</>;
}

/** The company and the courier, in the place of the rider's name. */
export function CourierWho({ d }: { d: LiveDelivery }) {
  const t = useTranslations('couriers');
  const provider = courierProvider(d.courier_provider);
  return (
    <>
      <Badge variant="info">
        {provider ? t(`provider.${provider}`) : t('card.title')}
        {d.courier_fleet ? ` · ${d.courier_fleet}` : ''}
      </Badge>
      {d.courier_name &&
        ` ${d.courier_vehicle ? t('board.courier', { name: d.courier_name, vehicle: d.courier_vehicle }) : d.courier_name}`}
      {d.courier_tracking_url && (
        <>
          {' · '}
          <a
            href={d.courier_tracking_url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="focus-ring inline-flex items-center gap-0.5 text-primary hover:underline"
          >
            {t('board.track')} <ExternalLink aria-hidden className="h-3 w-3" />
          </a>
        </>
      )}
      {d.courier_ref && ` · ${t('board.ref', { ref: d.courier_ref })}`}
    </>
  );
}

async function notPaidByCard(orderId: string): Promise<boolean> {
  const { data } = await getBrowserClient()
    .from('payments')
    .select('method, status, amount, orders(total)')
    .eq('order_id', orderId);
  return moneyLeftToCollect((data ?? []) as unknown as OrderPayment[]);
}

const LABEL = { book: 'board.book', rebook: 'board.rebook', cancel: 'board.cancel', use_own: 'board.useOwn' } as const;

/** The courier buttons of one card: inline from tablet up, in a sheet on a phone. */
export function CourierButtons({
  d,
  mode,
  onDone,
}: {
  d: LiveDelivery;
  mode: CourierMode;
  onDone: () => void | Promise<void>;
}) {
  const t = useTranslations('couriers');
  const tCommon = useTranslations('common');
  const confirm = useConfirm();
  const errorText = useCourierError();
  const [busy, setBusy] = React.useState<CourierAction | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState(false);
  // The job whose cancel its company has not confirmed yet: the row does not say so, only the answer did.
  const [waiting, setWaiting] = React.useState<{ job: string; status: string } | null>(null);

  const { actions, mayCostFee } = courierActions(d, mode);
  const errorLine = error && (
    <p role="alert" className="basis-full text-xs text-danger">
      {error}
    </p>
  );
  // A refusal often means the delivery moved on, which takes the buttons away: the reason must outlive them.
  if (actions.length === 0) return errorLine;

  const known = courierProvider(d.courier_provider);
  const provider = known ? t(`provider.${known}`) : t('card.title');

  const run = async (action: CourierAction) => {
    const books = action === 'book' || action === 'rebook';
    setOpen(false);
    setBusy(action);
    setError(null);
    try {
      if (books || mayCostFee) {
        const body = !books
          ? t('board.cancelConfirm', { provider })
          : d.order && (await notPaidByCard(d.order.id))
            ? t('board.notCardPaid')
            : undefined;
        const label = t(LABEL[action]);
        const title = d.order ? `${label} · ${d.order.order_number}` : label;
        // "Cancel" beside "Cancel courier" would read as the same answer twice.
        const cancelLabel = books ? undefined : tCommon('back');
        if (!(await confirm({ title, body, confirmLabel: label, cancelLabel, destructive: !books }))) return;
      }
      const answer = await callCourierAction<{ status?: string | null }>({ action, delivery_id: d.id });
      if (answer.error !== null) setError(errorText(answer.error, provider));
      else if (answer.data.status === 'cancel_requested' && d.courier_job_id) {
        setWaiting({ job: d.courier_job_id, status: d.status });
      }
      // After a refusal too: most of them mean the card is behind the delivery.
      await onDone();
    } finally {
      setBusy(null);
    }
  };

  const buttons = (inSheet: boolean) =>
    actions.map((action) => (
      <Button
        key={action}
        variant={action === 'book' || action === 'rebook' ? 'soft' : 'outline'}
        size={inSheet ? 'lg' : 'sm'}
        fullWidth={inSheet}
        loading={busy === action}
        disabled={busy !== null}
        onClick={() => void run(action)}
      >
        {t(LABEL[action])}
      </Button>
    ));

  return (
    <>
      <div className="hidden sm:contents">{buttons(false)}</div>
      <Button
        className="sm:hidden"
        variant="soft"
        size="sm"
        loading={busy !== null}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        leftIcon={<Bike className="h-3.5 w-3.5" />}
      >
        {t('card.title')}
      </Button>
      <Sheet open={open} onClose={() => setOpen(false)} title={t('card.title')} ariaLabel={t('card.title')}>
        <div className="space-y-2 p-4">{buttons(true)}</div>
      </Sheet>
      {waiting && waiting.job === d.courier_job_id && waiting.status === d.status && (
        <p role="status" className="basis-full text-xs text-muted-foreground">
          {t('board.cancelRequested', { provider })}
        </p>
      )}
      {errorLine}
    </>
  );
}
