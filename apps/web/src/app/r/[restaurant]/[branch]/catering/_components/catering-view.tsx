'use client';

import * as React from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CalendarClock, Trash2, Users } from 'lucide-react';
import { formatOrderAddress } from '@favornoms/database/queries';
import {
  entryLabel,
  formatMoney,
  formatUnitPrice,
  localInputToUtcIso,
  utcToLocalInput,
  type MenuCategory,
  type MenuItem,
  type ModifierTree,
} from '@favornoms/shared';
import { Badge, Button, cn, EmptyState, IconButton, Segmented, Sheet } from '@favornoms/ui';
import { canOptimizeImage } from '../../_components/combo-sheet';
import { MenuItemSheet } from '../../_components/menu-item-sheet';
import { cateringErrorText, requestCatering } from './catering-client';
import {
  addLine,
  clampQuantity,
  estimateOf,
  lineAmount,
  linesFromQuote,
  MAX_QUANTITY,
  requestLine,
  requestLinesBody,
  sizeServesOf,
  stashDraft,
  suggestedQuantity,
  takeDraft,
  type CateringContext,
  type CateringQuote,
  type RequestLine,
} from './catering-model';
import { TotalRows } from './total-rows';

const inputClass = 'focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base';
const FORM_ID = 'catering-event';

export function CateringView({
  base,
  branchId,
  context,
  canDeliver,
  categories,
  items,
  modifierTree,
  from,
}: {
  base: string;
  branchId: string;
  context: CateringContext;
  /** The branch delivers at all. */
  canDeliver: boolean;
  categories: MenuCategory[];
  items: MenuItem[];
  modifierTree: ModifierTree | null;
  /** "Ask again": the quote this request starts from. */
  from: CateringQuote | null;
}) {
  const t = useTranslations('catering');
  const tc = useTranslations('common');
  const router = useRouter();
  const tz = context.timezone;
  const { addresses } = context;

  const [event, setEvent] = React.useState(() => {
    const [date = '', time = ''] = from ? utcToLocalInput(from.event_at, tz).split('T') : [];
    return {
      name: from?.event_name ?? '',
      date,
      time,
      guests: from ? String(from.guests) : '',
      channel: canDeliver && from ? from.channel : 'pickup',
      addressId: from?.saved_address_id ?? '',
      contactName: from?.onsite_contact_name ?? '',
      contactPhone: from?.onsite_contact_phone ?? '',
      notes: from?.customer_notes ?? '',
    };
  });
  const change = (patch: Partial<typeof event>) => setEvent((e) => ({ ...e, ...patch }));
  const guests = Number(event.guests) >= 1 ? Math.trunc(Number(event.guests)) : null;
  const addressId = (addresses.find((a) => a.id === event.addressId) ?? addresses[0])?.id ?? '';

  const [prefill] = React.useState(() => linesFromQuote(from?.version?.lines ?? [], items, modifierTree));
  const [lines, setLines] = React.useState<RequestLine[]>(prefill.lines);
  const [dropped, setDropped] = React.useState(prefill.dropped);
  const draftId = from?.id ?? branchId;
  // Back from the address book or from sign-in. After mount: the server has no draft to render. Once only: a
  // refresh of the page being left would take the draft before it is needed.
  React.useEffect(() => {
    const draft = takeDraft(draftId);
    if (!draft) return;
    const kept = linesFromQuote(draft.lines, items, modifierTree);
    setEvent((e) => ({ ...e, ...draft.event }));
    setLines(kept.lines);
    setDropped((d) => d || kept.dropped);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [step, setStep] = React.useState<'event' | 'menu'>('event');
  const [reviewing, setReviewing] = React.useState(false);
  const [open, setOpen] = React.useState<MenuItem | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const formRef = React.useRef<HTMLFormElement>(null);

  // The days that can be booked are read off the clock, so only after mount: both renders then agree.
  const [now, setNow] = React.useState<number | null>(null);
  React.useEffect(() => setNow(Date.now()), []);
  const dayAt = (ms: number) => utcToLocalInput(new Date(ms).toISOString(), tz).slice(0, 10);
  const bounds = now === null ? {} : {
    min: dayAt(now + context.settings.min_lead_hours * 3_600_000),
    max: dayAt(now + context.settings.max_days_ahead * 86_400_000),
  };

  const estimate = estimateOf(lines, context);
  const setQuantity = (key: string, quantity: number) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, quantity } : l)));
  const lineList = (of: RequestLine[], withName: boolean) => (
    <LineList
      lines={of}
      withName={withName}
      onQuantity={setQuantity}
      onRemove={(key) => setLines((ls) => ls.filter((l) => l.key !== key))}
    />
  );

  const goTo = (next: 'event' | 'menu') => {
    setError(null);
    setStep(next);
    window.scrollTo({ top: 0 });
    // The button pressed is gone on a phone: the keyboard and the screen reader go on from the step's heading.
    requestAnimationFrame(() => document.getElementById(`catering-step-${next}`)?.focus({ preventScroll: true }));
  };
  const review = () => {
    const form = formRef.current;
    if (form && !form.checkValidity()) {
      setStep('event');
      // On a phone the form is hidden behind the menu step; the browser points only at a field that shows.
      requestAnimationFrame(() => form.reportValidity());
      return;
    }
    if (lines.length === 0) {
      setStep('menu');
      setError(t('chooseDish'));
      return;
    }
    setError(null);
    setReviewing(true);
  };

  const send = async () => {
    setBusy(true);
    setError(null);
    const res = await requestCatering({
      branch_id: branchId,
      event: {
        name: event.name.trim(),
        event_at: localInputToUtcIso(`${event.date}T${event.time}`, tz),
        guests,
        channel: event.channel,
        ...(event.channel === 'delivery' ? { address_id: addressId } : {}),
        onsite_contact_name: event.contactName.trim(),
        onsite_contact_phone: event.contactPhone.trim(),
        notes: event.notes.trim(),
      },
      lines: requestLinesBody(lines),
    });
    if (res.error) {
      setBusy(false);
      if (res.error.code === 'not_signed_in') {
        stashDraft(draftId, event, lines);
        router.push(`${base}/sign-in?next=${encodeURIComponent(`${base}/catering${from ? `?from=${from.id}` : ''}`)}`);
      } else setError(cateringErrorText(t, res.error, (id) => items.find((i) => i.id === id)?.name));
      return;
    }
    router.replace(`${base}/catering/${res.data.quote_id}`);
  };

  if (items.length === 0) {
    return (
      <div className="container max-w-lg py-10">
        <EmptyState title={t('title')} description={t('noMenu')} />
      </div>
    );
  }

  const steps = [
    { id: 'event', go: () => goTo('event') },
    { id: 'menu', go: () => goTo('menu') },
    { id: 'review', go: review },
  ] as const;

  return (
    <div className="container max-w-6xl space-y-5 py-6">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-display text-2xl font-bold">{t('title')}</h1>
          <Link href={`${base}/account/catering`} className="focus-ring inline-flex min-h-touch items-center rounded-full px-2 text-sm font-semibold text-primary underline">
            {t('myEvents')}
          </Link>
        </div>
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
      </header>

      {dropped && (
        <p className="rounded-xl bg-muted px-4 py-3 text-sm" role="status">
          {t('dropped')}
        </p>
      )}

      <nav aria-label={t('title')} className="md:hidden">
        <ol className="grid grid-cols-3 gap-2">
          {steps.map((s, i) => {
            const current = reviewing ? s.id === 'review' : s.id === step;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={s.go}
                  aria-current={current ? 'step' : undefined}
                  className={cn(
                    'focus-ring min-h-touch w-full rounded-xl border px-2 text-sm',
                    current ? 'border-primary bg-primary/10 font-bold text-primary' : 'border-border font-medium text-muted-foreground',
                  )}
                >
                  {i + 1}. {t(`step.${s.id}`)}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <div className="gap-6 md:grid md:grid-cols-[2fr_3fr] md:items-start">
        <section aria-labelledby="catering-step-event" className={cn('space-y-3', step !== 'event' && 'hidden md:block')}>
          <h2 id="catering-step-event" tabIndex={-1} className="font-display text-lg font-semibold outline-none">
            {t('step.event')}
          </h2>
          <form
            id={FORM_ID}
            ref={formRef}
            onSubmit={(e) => {
              e.preventDefault();
              goTo('menu');
            }}
            className="space-y-4 rounded-2xl border border-border bg-card p-4 md:p-6"
          >
            <Field id="catering-name" label={t('event.name')}>
              <input id="catering-name" required maxLength={80} value={event.name} onChange={(e) => change({ name: e.target.value })} className={inputClass} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field id="catering-date" label={t('event.date')}>
                <input id="catering-date" type="date" required {...bounds} value={event.date} onChange={(e) => change({ date: e.target.value })} className={inputClass} />
              </Field>
              <Field id="catering-time" label={t('event.time')}>
                <input id="catering-time" type="time" required value={event.time} onChange={(e) => change({ time: e.target.value })} className={inputClass} />
              </Field>
            </div>
            <Field id="catering-guests" label={t('event.guests')}>
              <input
                id="catering-guests"
                type="number"
                inputMode="numeric"
                required
                min={1}
                max={5000}
                step={1}
                value={event.guests}
                onChange={(e) => change({ guests: e.target.value })}
                className={inputClass}
              />
            </Field>
            {canDeliver && (
              <Segmented<'pickup' | 'delivery'>
                value={event.channel}
                onChange={(channel) => change({ channel })}
                options={[
                  { value: 'pickup', label: t('event.pickup') },
                  { value: 'delivery', label: t('event.delivery') },
                ]}
              />
            )}
            {event.channel === 'delivery' && (
              <Field id="catering-address" label={t('event.address')}>
                {/* Kept with no address too: `required` is what stops the form then. */}
                <select id="catering-address" required value={addressId} onChange={(e) => change({ addressId: e.target.value })} className={inputClass}>
                  {addresses.length === 0 && <option value="">—</option>}
                  {addresses.map((a) => (
                    <option key={a.id} value={a.id}>
                      {[a.label?.trim(), formatOrderAddress(a.address)].filter(Boolean).join(' · ')}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    stashDraft(draftId, event, lines);
                    router.push(`${base}/account/addresses`);
                    // Back from the address book must not show this page as it was without the new address.
                    router.refresh();
                  }}
                  className="focus-ring inline-flex min-h-touch items-center text-sm text-primary underline"
                >
                  {t('event.addAddress')}
                </button>
              </Field>
            )}
            <Field id="catering-contact" label={t('event.contactName')}>
              <input id="catering-contact" required maxLength={80} autoComplete="name" value={event.contactName} onChange={(e) => change({ contactName: e.target.value })} className={inputClass} />
            </Field>
            <Field id="catering-phone" label={t('event.contactPhone')}>
              <input id="catering-phone" type="tel" required minLength={7} maxLength={30} autoComplete="tel" value={event.contactPhone} onChange={(e) => change({ contactPhone: e.target.value })} className={inputClass} />
            </Field>
            <Field id="catering-notes" label={t('event.notes')}>
              <textarea id="catering-notes" rows={3} maxLength={1000} value={event.notes} onChange={(e) => change({ notes: e.target.value })} className="focus-ring w-full rounded-xl border border-border bg-card px-3 py-2 text-base" />
            </Field>
          </form>
        </section>

        <section aria-labelledby="catering-step-menu" className={cn('space-y-5', step !== 'menu' && 'hidden md:block')}>
          <div className="flex min-h-touch flex-wrap items-center justify-between gap-3">
            <h2 id="catering-step-menu" tabIndex={-1} className="font-display text-lg font-semibold outline-none">
              {t('step.menu')}
            </h2>
            {/* Only the dishes already chosen: a new one starts at its suggested quantity. */}
            {guests !== null && lines.length > 0 && (
              <Button
                variant="outline"
                size="md"
                className="h-auto whitespace-normal py-2 text-sm"
                onClick={() => setLines((ls) => ls.map((l) => ({ ...l, quantity: suggestedQuantity(l.item, l.sizeServes, guests) ?? l.quantity })))}
              >
                {t('suggest', { guests })}
              </Button>
            )}
          </div>
          {categories.map((c) => {
            const dishes = items.filter((i) => i.categoryId === c.id);
            if (dishes.length === 0) return null;
            return (
              <div key={c.id} className="space-y-3">
                <h3 className="font-semibold">{c.name}</h3>
                <ul className="space-y-3">
                  {dishes.map((item) => {
                    const chosen = lines.filter((l) => l.item.id === item.id);
                    return (
                      <li key={item.id} className="space-y-3 rounded-2xl border border-border bg-card p-3">
                        <DishRow item={item} onOpen={() => setOpen(item)} />
                        {chosen.length > 0 && lineList(chosen, false)}
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </section>
      </div>

      {/* Above the storefront's tab bar, as the cart's own bar is. */}
      <div className="sticky inset-x-0 bottom-20 z-10 space-y-2 rounded-2xl border border-border bg-card/95 p-3 shadow-soft backdrop-blur lg:bottom-4">
        {error && !reviewing && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0" aria-live="polite">
            <span className="block text-xs text-muted-foreground">{t('estimate')}</span>
            <span className="font-display text-xl font-bold tabular-nums">{formatMoney(estimate.total)}</span>
          </p>
          {step === 'event' && (
            <Button type="submit" form={FORM_ID} size="lg" className="md:hidden">
              {tc('continue')}
            </Button>
          )}
          <Button size="lg" onClick={review} className={cn(step === 'event' && 'hidden md:inline-flex')}>
            {t('step.review')}
          </Button>
        </div>
      </div>

      {/* The whole screen on a phone, a side sheet from a tablet up. */}
      <Sheet open={reviewing} onClose={() => setReviewing(false)} side="right" title={t('step.review')} ariaLabel={t('step.review')}>
        <div className="space-y-5 px-5 pb-safe">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t('event.name')}</dt>
            <dd className="text-right font-medium">{event.name}</dd>
            <dt className="text-muted-foreground">{t('event.guests')}</dt>
            <dd className="text-right font-medium">{event.guests}</dd>
            <dt className="text-muted-foreground">{t('event.date')}</dt>
            <dd className="text-right font-medium">
              {event.date} {event.time}
            </dd>
          </dl>
          {lineList(lines, true)}
          <TotalRows totals={estimate} totalLabel={t('estimate')} />
          {event.channel === 'delivery' && <p className="text-sm text-muted-foreground">{t('deliveryLater')}</p>}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <Button fullWidth size="lg" loading={busy} disabled={busy || lines.length === 0} onClick={send}>
            {t('send')}
          </Button>
        </div>
      </Sheet>

      <MenuItemSheet
        item={open}
        onClose={() => setOpen(null)}
        items={items}
        onOpenItem={setOpen}
        modifierTree={modifierTree}
        event={{
          max: MAX_QUANTITY,
          startQty: (item, chosen) =>
            (guests === null ? null : suggestedQuantity(item, sizeServesOf(item, chosen, modifierTree), guests)) ?? clampQuantity(item, 0),
          onAdd: (item, quantity, notes, chosen) => {
            setError(null);
            setLines((ls) => addLine(ls, requestLine(item, quantity, notes, chosen, modifierTree)));
          },
        }}
      />
    </div>
  );
}

/** The group pages' field, not imported from there: it would bring their code into this page. */
function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

function DishRow({ item, onOpen }: { item: MenuItem; onOpen: () => void }) {
  const t = useTranslations('catering');
  const tm = useTranslations('menu');
  return (
    <div className="flex items-start gap-3">
      {item.imageUrl && (
        <span className="relative h-16 w-16 shrink-0 overflow-hidden rounded-xl">
          <Image src={item.imageUrl} alt="" fill sizes="64px" unoptimized={!canOptimizeImage(item.imageUrl)} className="object-cover" />
        </span>
      )}
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-semibold leading-tight">{item.name}</p>
        {item.description && <p className="line-clamp-2 text-xs text-muted-foreground">{item.description}</p>}
        <p className="text-sm">
          <span className="font-semibold text-primary">{formatUnitPrice(item.price)}</span>{' '}
          <span className="text-muted-foreground">{t(`unit.${item.sellUnit ?? 'item'}`)}</span>
        </p>
        <div className="flex flex-wrap gap-1.5">
          {item.serves != null && (
            <Badge variant="neutral">
              <Users className="h-3 w-3" aria-hidden />
              {t('badge.serves', { n: item.serves })}
            </Badge>
          )}
          {(item.minQty ?? 1) > 1 && <Badge variant="neutral">{t('badge.min', { n: item.minQty! })}</Badge>}
          {!!item.leadHours && (
            <Badge variant="neutral">
              <CalendarClock className="h-3 w-3" aria-hidden />
              {t('badge.lead', { n: item.leadHours })}
            </Badge>
          )}
        </div>
      </div>
      <Button variant="soft" onClick={onOpen} aria-label={tm('chooseOptions', { name: item.name })} aria-haspopup="dialog" className="shrink-0 px-4 text-sm">
        {tm('quickAdd')}
      </Button>
    </div>
  );
}

function LineList({
  lines,
  withName,
  onQuantity,
  onRemove,
}: {
  lines: RequestLine[];
  withName: boolean;
  onQuantity: (key: string, quantity: number) => void;
  onRemove: (key: string) => void;
}) {
  const t = useTranslations('catering');
  return (
    <ul className="divide-y divide-border/60">
      {lines.map((l) => (
        <li key={l.key} className="flex items-center gap-3 py-2">
          <div className="min-w-0 flex-1 text-sm">
            {withName && <p className="font-medium">{l.item.name}</p>}
            {l.modifiers.length > 0 && <p className="text-muted-foreground">{l.modifiers.map(entryLabel).join(', ')}</p>}
            {l.notes && <p className="break-words italic text-muted-foreground">{l.notes}</p>}
            <p className="font-semibold tabular-nums">{formatMoney(lineAmount(l))}</p>
          </div>
          <input
            type="number"
            inputMode="numeric"
            min={l.item.minQty ?? 1}
            max={MAX_QUANTITY}
            step={1}
            aria-label={t('quantityOf', { name: l.item.name })}
            value={l.quantity || ''}
            // Typed freely, brought inside the limits on leaving the field.
            onChange={(e) => onQuantity(l.key, Math.min(MAX_QUANTITY, Math.max(0, Math.trunc(Number(e.target.value)) || 0)))}
            onBlur={() => onQuantity(l.key, clampQuantity(l.item, l.quantity))}
            className="focus-ring h-11 w-20 shrink-0 rounded-xl border border-border bg-card px-2 text-center text-base tabular-nums"
          />
          <IconButton label={t('removeDish', { name: l.item.name })} onClick={() => onRemove(l.key)}>
            <Trash2 className="h-4 w-4" />
          </IconButton>
        </li>
      ))}
    </ul>
  );
}
