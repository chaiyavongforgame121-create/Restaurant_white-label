'use client';

import * as React from 'react';
import { Bike, ExternalLink } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { buttonVariants, cn } from '@favornoms/ui';
import { courierProviderKey } from '@/lib/courier-quote';

/** The deliveries columns the card shows; courier-core's deliveryPatchFor writes them. */
export interface CourierDelivery {
  status: string;
  courier_provider?: string | null;
  /** The company that really comes, when the provider hands the trip on (Nash). */
  courier_fleet?: string | null;
  courier_name?: string | null;
  courier_vehicle?: string | null;
  courier_tracking_url?: string | null;
  courier_ref?: string | null;
  pod_photo_url?: string | null;
}

/** Gone when it does not load: our copy is deleted after about 4 months (courier-worker), its link is not. */
function DeliveryPhoto({ src }: { src: string }) {
  const t = useTranslations('courier');
  const [gone, setGone] = React.useState(false);
  if (gone) return null;
  return (
    <figure className="mt-4">
      <figcaption className="text-xs font-semibold text-muted-foreground">{t('tracking.proof')}</figcaption>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        // The server's HTML can fail to load it before React listens for the error.
        ref={(img) => {
          if (img?.complete && img.naturalWidth === 0) setGone(true);
        }}
        onError={() => setGone(true)}
        src={src}
        alt={t('tracking.proof')}
        className="mt-2 max-h-64 w-full rounded-xl border border-border object-contain"
      />
    </figure>
  );
}

/** An outside courier's delivery on the tracking page. Nothing for the store's own riders. */
export function CourierStatusCard({ delivery: d, className = 'mt-6' }: { delivery: CourierDelivery; className?: string }) {
  const t = useTranslations('courier');
  // Failed: this courier will not deliver it, and the store is sorting it out.
  if (!d.courier_provider || d.status === 'failed' || d.status === 'cancelled') return null;

  const delivered = d.status === 'delivered';
  const line =
    d.status === 'dispatching'
      ? t('tracking.searching')
      : d.courier_name && d.courier_vehicle
        ? t('tracking.courier', { name: d.courier_name, vehicle: d.courier_vehicle })
        : d.courier_name;

  return (
    <div className={cn('rounded-2xl border border-border bg-muted/30 p-4', className)}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground">
          <Bike aria-hidden className="h-6 w-6" />
        </div>
        {/* The basis sends the button to its own line when the card is narrow, as beside the map. */}
        <div className="min-w-0 flex-1 break-words sm:basis-40">
          <p className="font-display text-base font-semibold">
            {t('tracking.deliveredBy', { provider: d.courier_fleet || t(courierProviderKey(d.courier_provider)) })}
          </p>
          <p role="status" className="text-sm text-muted-foreground">
            {line}
          </p>
          {d.courier_ref && (
            <p className="mt-0.5 text-xs text-muted-foreground">{t('tracking.support', { ref: d.courier_ref })}</p>
          )}
        </div>
        {d.courier_tracking_url && !delivered && (
          <a
            href={d.courier_tracking_url}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(buttonVariants({ variant: 'soft' }), 'w-full text-sm sm:w-auto')}
          >
            <ExternalLink aria-hidden className="h-4 w-4" />
            {t('tracking.openLive')}
          </a>
        )}
      </div>
      {delivered && d.pod_photo_url && <DeliveryPhoto src={d.pod_photo_url} />}
    </div>
  );
}
