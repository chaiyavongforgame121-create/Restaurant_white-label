'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { ArrowLeft, Copy, Factory, Plus, Printer, Save, Send, Trash2, XCircle } from 'lucide-react';
import {
  DEFAULT_UI_LOCALE,
  currencySymbol,
  formatCurrency,
  intlLocaleFor,
  isUiLocale,
  localInputToUtcIso,
  quoteTotals,
} from '@favornoms/shared';
import { Badge, Button, Card, IconButton, Sheet, buttonVariants, useConfirm, usePrompt } from '@favornoms/ui';
import { formatReceiptAddress } from '../../orders/_components/receipt-input';
import { printHtml } from '../../production/_components/print-html';
import { StatusBadge } from './catering-board';
import { eventSheetHtml, type SheetWords } from './event-sheet';
import { saveQuote, staffRpc, useCateringError, type CateringError } from './quote-client';
import { INPUT_CLS, Labeled, QuoteLines, QuoteTotalsList, SavedLines, useLineProblem } from './quote-lines';
import {
  cardDeclined,
  draftOf,
  eventFields,
  eventPatch,
  eventProblem,
  moveEvent,
  parseMoney,
  parseWhole,
  pricedLine,
  saveLineOf,
  STORED_CANCEL_REASONS,
  versionInForce,
  type CateringQuote,
  type Dish,
  type EventFields,
  type Installment,
  type OptionServes,
  type QuoteEvent,
  type QuoteVersion,
} from './quote-model';
import { RefundPanel } from './refund-panel';

interface Props {
  branchId: string;
  quote: CateringQuote;
  /** The catering menu of a quote this person may still edit; null otherwise, or when it could not be read. */
  menu: { dishes: Dish[]; optionServes: OptionServes } | null;
  taxRate: number;
  /** Every instant of the quote on the branch's clock, written by the server (hydration-safe). */
  labels: Record<string, string>;
  /** The day the food is ready, on the branch's calendar: the order is made for that time (scheduled_for). Null when
   *  the production page would not open for this person. */
  productionDay: string | null;
  /** The customer could not accept this quote: the branch takes no payment for it (noWayToPay). */
  unpayable: boolean;
  timeZone: string;
  currency: string;
  rights: { decide: boolean; cancel: boolean; refund: boolean };
}

const AREA_CLS =
  'w-full rounded-xl border border-border bg-background px-3 py-2 text-sm outline-none transition-colors focus-visible:border-primary disabled:opacity-60';
const NOTE_MAX = 2000;
const EQUIPMENT_MAX = 40;
/** record_installment_payment takes these; 'processing' is the customer's card being charged right now. */
const OPEN_INSTALLMENT: readonly Installment['status'][] = ['scheduled', 'link_sent', 'retry', 'failed'];

export function CateringQuoteEditor({ branchId, quote, menu, taxRate, labels, productionDay, unpayable, timeZone, currency, rights }: Props) {
  const t = useTranslations('catering');
  const tCommon = useTranslations('common');
  const tUnit = useTranslations('menuExtras.sellUnit');
  const tProduction = useTranslations('production');
  const localeValue = useLocale();
  const locale = isUiLocale(localeValue) ? localeValue : DEFAULT_UI_LOCALE;
  const router = useRouter();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const errorText = useCateringError();
  const problemOf = useLineProblem();
  const money = (n: number) => formatCurrency(n, currency);
  const symbol = currencySymbol(currency);

  const open = quote.status === 'requested' || quote.status === 'sent';
  const editing = open && rights.decide && menu !== null;
  const newest = quote.versions[quote.versions.length - 1];
  const inForce = versionInForce(quote);
  const sent = quote.versions.filter((v) => v.sent_at).reverse();
  const dishOf = (id: string | null) => menu?.dishes.find((d) => d.id === id);

  // ── The draft ─────────────────────────────────────────────────────────────────────────────
  const keys = React.useRef(newest?.lines.length ?? 0);
  const newKey = () => `l${keys.current++}`;
  const [lines, setLines] = React.useState(() =>
    editing ? (newest?.lines ?? []).map((l, i) => draftOf(l, dishOf(l.menu_item_id ?? null), `l${i}`)) : [],
  );
  const [saved, setSaved] = React.useState<EventFields>(() => eventFields(quote, timeZone));
  const [event, setEvent] = React.useState(saved);
  const [discount, setDiscount] = React.useState(newest?.totals.discount ? String(newest.totals.discount) : '');
  // The customer's own request is priced again; what staff saved is theirs and stays. Blank = the branch's delivery price.
  const [fee, setFee] = React.useState(newest?.created_by && quote.channel === 'delivery' ? String(newest.totals.delivery_fee) : '');
  const [message, setMessage] = React.useState(newest?.message ?? '');
  const [notes, setNotes] = React.useState(quote.staff_notes ?? '');
  const [equipment, setEquipment] = React.useState(quote.equipment);
  const [notesDirty, setNotesDirty] = React.useState(false);

  const [busy, setBusy] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ text: string; error: boolean } | null>(null);
  const [copying, setCopying] = React.useState(false);
  const [copyAt, setCopyAt] = React.useState('');

  const say = (text: string) => setNotice({ text, error: false });
  const fail = (text: string) => setNotice({ text, error: true });
  const refuse = (error: CateringError) =>
    fail(errorText(error, (id) => dishOf(id)?.name ?? newest?.lines.find((l) => l.menu_item_id === id)?.name ?? ''));
  /** Runs one action at a time; the page is read again afterwards. */
  const act = async (name: string, run: () => Promise<boolean>) => {
    setBusy(name);
    setNotice(null);
    if (await run()) router.refresh();
    setBusy(null);
  };

  const guests = parseWhole(event.guests, 1, 5000);
  const delivery = event.channel === 'delivery';
  const estimate = quoteTotals(
    lines.map((l) => pricedLine(l, dishOf(l.itemId), menu?.optionServes ?? {})),
    {
      taxRate,
      discount: parseMoney(discount) ?? 0,
      deliveryFee: delivery ? (parseMoney(fee) ?? 0) : 0,
      serviceChargePercent: quote.settings.service_charge_percent,
      serviceChargeTaxed: quote.settings.service_charge_taxed,
    },
  );
  const equipmentLines = () => equipment.map((e) => e.trim()).filter(Boolean);

  const problem = (): string | null => {
    const wrong = eventProblem(event, timeZone);
    if (wrong) return t(`eventProblem.${wrong}`);
    if (lines.length === 0) return t('editor.noLines');
    for (const line of lines) {
      const text = problemOf(line, dishOf(line.itemId));
      if (text) return `${line.name || t('editor.customLine')}: ${text}`;
    }
    if (discount.trim() && parseMoney(discount) === null) return t('editor.badAmount', { field: t('editor.discount', { symbol }) });
    if (delivery && fee.trim() && parseMoney(fee) === null) return t('editor.badAmount', { field: t('editor.deliveryFee', { symbol }) });
    return null;
  };

  /** Saves the draft and answers its total as the server priced it; null when it was refused. */
  const saveDraft = async (): Promise<number | null> => {
    const wrong = problem();
    if (wrong) {
      fail(wrong);
      return null;
    }
    const res = await saveQuote({
      quote_id: quote.id,
      lines: lines.map((l) => saveLineOf(l, dishOf(l.itemId))),
      discount: parseMoney(discount) ?? 0,
      delivery_fee: delivery ? parseMoney(fee) : null,
      message: message.trim() || null,
      patch: {
        ...eventPatch(saved, event, quote.event_address, timeZone),
        ...(notesDirty ? { staff_notes: notes.trim() || null, equipment: equipmentLines() } : {}),
      },
    });
    if (res.error) {
      refuse(res.error);
      return null;
    }
    setSaved(event);
    setNotesDirty(false);
    if (delivery) setFee((f) => (f.trim() ? f : String(res.data.totals.delivery_fee)));
    return res.data.totals.total;
  };

  const save = () =>
    act('save', async () => {
      if ((await saveDraft()) === null) return false;
      say(t('editor.saved'));
      return true;
    });
  // Always saved first: the customer gets what is on the screen, at the total the server made of it.
  const send = () =>
    act('send', async () => {
      const total = await saveDraft();
      if (total === null) return false;
      const go = await confirm({ title: t('editor.sendTitle', { amount: money(total) }), body: t('editor.sendBody'), confirmLabel: t('editor.send') });
      if (!go) {
        say(t('editor.saved'));
        return true;
      }
      const res = await staffRpc('send_catering_quote', { p_quote_id: quote.id });
      if (res.error) refuse(res.error);
      else say(t('editor.sentDone'));
      return true;
    });
  const saveNotes = () =>
    act('notes', async () => {
      const res = await staffRpc('set_catering_quote_notes', { p_quote_id: quote.id, p_staff_notes: notes.trim(), p_equipment: equipmentLines() });
      if (res.error) {
        refuse(res.error);
        return false;
      }
      setNotesDirty(false);
      say(t('editor.saved'));
      return true;
    });
  const copy = () => {
    const at = localInputToUtcIso(copyAt, timeZone);
    if (!at) return;
    void act('copy', async () => {
      const res = await staffRpc('duplicate_catering_quote', { p_quote_id: quote.id, p_event_at: at });
      setCopying(false);
      if (res.error) refuse(res.error);
      else router.push(`/b/${branchId}/catering/${res.data}`);
      return false;
    });
  };
  const cancel = async () => {
    const reason = await prompt({ title: t('editor.cancelTitle'), body: t('editor.cancelBody'), confirmLabel: t('editor.cancel') });
    if (reason === null) return;
    await act('cancel', async () => {
      const res = await staffRpc('cancel_catering_quote', { p_quote_id: quote.id, p_reason: reason });
      if (res.error) refuse(res.error);
      else say(t('editor.cancelled'));
      return true;
    });
  };
  const recordCash = async (i: Installment) => {
    const ok = await confirm({ title: t('editor.cashTitle', { amount: money(i.amount) }), body: t('editor.cashBody'), confirmLabel: t('editor.recordCash') });
    if (!ok) return;
    await act(i.id, async () => {
      const res = await staffRpc('record_installment_payment', { p_installment_id: i.id, p_method: 'cash' });
      if (res.error) refuse(res.error);
      else say(t('editor.saved'));
      return true;
    });
  };

  // Words and times for the paper, made when it is printed (never during render).
  const print = (version: QuoteVersion | undefined) => {
    const when = new Intl.DateTimeFormat(intlLocaleFor(locale), {
      timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    const words: SheetWords = {
      order: (number) => t('sheet.order', { number }),
      event: t('event.at'),
      ready: t('event.ready'),
      guests: (count) => t('board.guests', { count }),
      pickup: t('event.pickup'),
      delivery: t('event.delivery'),
      customer: t('event.customer'),
      contact: t('event.contact'),
      item: t('sheet.item'),
      quantity: t('editor.quantity'),
      unit: (unit) => tUnit(unit),
      serves: (count) => t('editor.serves', { count }),
      equipment: t('editor.equipment'),
      customerNotes: t('event.customerNotes'),
      staffNotes: t('editor.staffNotes'),
      when: (iso) => when.format(new Date(iso)),
    };
    const html = eventSheetHtml(
      { ...quote, ...version?.event, staff_notes: notes, equipment: equipmentLines(), lines: version?.lines ?? [] },
      quote.order,
      words,
    );
    if (!printHtml(html)) fail(tProduction('popupBlocked'));
  };

  const setField = (key: keyof EventFields, value: string) => {
    setEvent((f) => ({ ...f, [key]: value }));
    // Another place is another delivery price.
    if (['line1', 'line2', 'city', 'state', 'postal_code'].includes(key)) setFee('');
  };
  const text = (key: keyof EventFields, label: string, attrs: React.InputHTMLAttributes<HTMLInputElement> = {}, className?: string) => (
    <Labeled label={label} className={className}>
      <input className={INPUT_CLS} value={event[key]} onChange={(e) => setField(key, e.target.value)} {...attrs} />
    </Labeled>
  );

  const refund = quote.refund_suggestion;
  const storedReason = STORED_CANCEL_REASONS.get(quote.cancel_reason ?? '');
  const customer = [quote.customer?.name, quote.customer?.phone, quote.customer?.email].filter(Boolean).join(' · ');
  const printButton = (version: QuoteVersion | undefined, label: string) => (
    <Button type="button" variant="ghost" size="sm" onClick={() => print(version)} leftIcon={<Printer className="h-4 w-4" />}>{label}</Button>
  );

  return (
    <div className="container max-w-5xl py-8">
      <Link href={`/b/${branchId}/catering`} className="focus-ring inline-flex min-h-touch items-center gap-2 rounded text-sm font-semibold text-primary">
        <ArrowLeft className="h-4 w-4" /> {t('board.title')}
      </Link>
      <header className="mt-2 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="break-words font-display text-3xl font-bold">{quote.event_name}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge status={quote.board_status} />
            {labels[quote.event_at]} · {t('board.guests', { count: quote.guests })}
          </p>
          {customer && <p className="mt-1 break-words text-sm text-muted-foreground">{customer}</p>}
          {quote.order && (
            <p className="mt-1 text-sm">
              <Link
                href={`/b/${branchId}/orders?q=${encodeURIComponent(quote.order.order_number)}`}
                className="focus-ring rounded font-semibold text-primary hover:underline"
              >
                {t('sheet.order', { number: quote.order.order_number })}
              </Link>{' '}
              · {money(quote.order.total)}
            </p>
          )}
          {quote.status === 'sent' && quote.expires_at && (
            <p className="mt-1 text-sm text-muted-foreground">{t('editor.expires', { date: labels[quote.expires_at] ?? '' })}</p>
          )}
          {quote.cancel_reason && (
            <p className="mt-1 break-words text-sm">
              {t('editor.cancelReason', { reason: storedReason ? t(`editor.${storedReason}`) : quote.cancel_reason })}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {printButton(editing ? newest : inForce, t('sheet.print'))}
          {productionDay && (
            <Link href={`/b/${branchId}/production?day=${productionDay}`} className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
              <Factory className="h-4 w-4" /> {t('sheet.production')}
            </Link>
          )}
          {rights.decide && (
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setCopying(true)} leftIcon={<Copy className="h-4 w-4" />}>
              {t('editor.copy')}
            </Button>
          )}
          {rights.cancel && (open || (quote.status === 'accepted' && quote.board_status !== 'completed' && quote.board_status !== 'cancelled')) && (
            <Button variant="ghost" size="sm" loading={busy === 'cancel'} disabled={busy !== null} onClick={cancel} leftIcon={<XCircle className="h-4 w-4" />}>
              {t('editor.cancel')}
            </Button>
          )}
        </div>
      </header>

      {notice && (
        <p
          role={notice.error ? 'alert' : 'status'}
          className={`mt-4 rounded-xl px-4 py-3 text-sm ${notice.error ? 'bg-danger/10 text-danger' : 'bg-success/10 text-success'}`}
        >
          {notice.text}
        </p>
      )}
      {unpayable && <p role="status" className="mt-4 rounded-xl bg-warning/10 px-4 py-3 text-sm">{t('settings.noWayToPay')}</p>}
      {open && rights.decide && !menu && (
        <p role="alert" className="mt-4 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">{t('editor.menuFailed')}</p>
      )}

      <div className="mt-6 space-y-6">
        {refund && quote.refund_open && quote.order && rights.refund && (
          <RefundPanel
            quoteId={quote.id}
            orderId={quote.order.id}
            suggestion={refund}
            cancelledAt={quote.cancelled_at}
            currency={currency}
            onDone={() => {
              say(t('refund.closed'));
              router.refresh();
            }}
          />
        )}

        {quote.installments.length > 0 && (
          <Card className="p-5">
            <h2 className="font-display text-lg font-semibold">{t('editor.payments')}</h2>
            <ul className="mt-2 divide-y divide-border text-sm">
              {quote.installments.map((i) => (
                <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div>
                    <p className="font-semibold">
                      {t(`installment.kind.${i.kind}`)} · <span className="tabular-nums">{money(i.amount)}</span>
                    </p>
                    <p className="text-muted-foreground">
                      {i.paid_at ? labels[i.paid_at] : t('installment.due', { date: labels[i.due_at] ?? '' })}
                    </p>
                    {cardDeclined(i) && <p className="mt-1 max-w-prose font-medium text-danger">{t('editor.balanceFailed')}</p>}
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={i.status === 'paid' ? 'success' : i.status === 'failed' || cardDeclined(i) ? 'danger' : 'neutral'}>
                      {t(`installment.status.${i.status}`)}
                    </Badge>
                    {rights.decide && quote.status === 'accepted' && OPEN_INSTALLMENT.includes(i.status) && (
                      <Button size="sm" variant="soft" loading={busy === i.id} disabled={busy !== null} onClick={() => recordCash(i)}>
                        {t('editor.recordCash')}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </Card>
        )}

        <Card className="p-5">
          <h2 className="font-display text-lg font-semibold">{t('event.title')}</h2>
          {editing ? (
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              {text('event_name', t('event.name'), { maxLength: 80 })}
              {text('guests', t('event.guests'), { type: 'number', inputMode: 'numeric', min: 1, max: 5000 })}
              {text('event_at', t('event.at'), { type: 'datetime-local', onChange: (e) => setEvent((f) => moveEvent(f, e.target.value, timeZone)) })}
              {text('ready_at', t('event.ready'), { type: 'datetime-local', max: event.event_at })}
              <Labeled label={t('event.channel')}>
                <select className={INPUT_CLS} value={event.channel} onChange={(e) => setField('channel', e.target.value)}>
                  <option value="pickup">{t('event.pickup')}</option>
                  <option value="delivery">{t('event.delivery')}</option>
                </select>
              </Labeled>
              {delivery && (
                <>
                  {text('line1', t('event.address'), { autoComplete: 'off' })}
                  {text('line2', t('event.line2'), { autoComplete: 'off' })}
                  {text('city', t('event.city'), { autoComplete: 'off' })}
                  {text('state', t('event.state'), { autoComplete: 'off' })}
                  {text('postal_code', t('event.postalCode'), { autoComplete: 'off' })}
                </>
              )}
              {text('onsite_contact_name', t('event.contactName'), { maxLength: 80, autoComplete: 'off' })}
              {text('onsite_contact_phone', t('event.contactPhone'), { type: 'tel', maxLength: 30, autoComplete: 'off' })}
            </div>
          ) : (
            <EventDetails event={quote} labels={labels} contact={[quote.onsite_contact_name, quote.onsite_contact_phone].filter(Boolean).join(' · ')} />
          )}
          {quote.customer_notes && (
            <div className="mt-4 rounded-xl bg-muted px-4 py-3 text-sm">
              <p className="font-semibold">{t('event.customerNotes')}</p>
              <p className="whitespace-pre-wrap break-words">{quote.customer_notes}</p>
            </div>
          )}
        </Card>

        <Card className="p-5">
          <h2 className="font-display text-lg font-semibold">{t('editor.items')}</h2>
          {editing ? (
            <>
              <div className="mt-3">
                <QuoteLines
                  lines={lines}
                  onChange={setLines}
                  dishes={menu.dishes}
                  optionServes={menu.optionServes}
                  guests={guests}
                  currency={currency}
                  newKey={newKey}
                />
              </div>
              <div className="mt-6 grid gap-6 border-t border-border pt-5 md:grid-cols-2">
                <div className="space-y-4">
                  <Labeled label={t('editor.discount', { symbol })} className="block">
                    <input className={INPUT_CLS} type="number" inputMode="decimal" min={0} step={0.01} value={discount} onChange={(e) => setDiscount(e.target.value)} />
                  </Labeled>
                  {delivery && (
                    <Labeled label={t('editor.deliveryFee', { symbol })} className="block">
                      <input className={INPUT_CLS} type="number" inputMode="decimal" min={0} max={500} step={0.01} value={fee} onChange={(e) => setFee(e.target.value)} />
                      {/* shortcut: an address typed here has no map point, so staff type its fee; a place search when they ask for one. */}
                      <span className="mt-1 block text-xs text-muted-foreground">{t('editor.deliveryFeeHint')}</span>
                    </Labeled>
                  )}
                  <Labeled label={t('editor.message')} className="block">
                    <textarea className={AREA_CLS} rows={3} maxLength={1000} value={message} onChange={(e) => setMessage(e.target.value)} />
                  </Labeled>
                </div>
                <QuoteTotalsList totals={estimate} currency={currency} feeUnknown={delivery && !fee.trim()} />
              </div>
              <div className="mt-5 flex flex-wrap gap-3">
                <Button variant="soft" onClick={save} loading={busy === 'save'} disabled={busy !== null} leftIcon={<Save className="h-4 w-4" />}>
                  {t('editor.saveDraft')}
                </Button>
                <Button onClick={send} loading={busy === 'send'} disabled={busy !== null} leftIcon={<Send className="h-4 w-4" />}>
                  {t('editor.send')}
                </Button>
              </div>
            </>
          ) : (
            inForce && (
              <div className="mt-2 grid gap-6 md:grid-cols-2">
                <SavedLines lines={inForce.lines} currency={currency} />
                <QuoteTotalsList totals={inForce.totals} currency={currency} />
              </div>
            )
          )}
        </Card>

        <Card className="p-5">
          <h2 className="font-display text-lg font-semibold">{t('editor.staffOnly')}</h2>
          <Labeled label={t('editor.staffNotes')} className="mt-3 block">
            <textarea
              className={AREA_CLS}
              rows={3}
              maxLength={NOTE_MAX}
              value={notes}
              onChange={(e) => {
                setNotes(e.target.value);
                setNotesDirty(true);
              }}
            />
          </Labeled>
          <fieldset className="mt-4">
            <legend className="mb-1 text-sm font-medium">{t('editor.equipment')}</legend>
            <ul className="space-y-2">
              {equipment.map((item, i) => (
                <li key={i} className="flex items-center gap-2">
                  <input
                    className={INPUT_CLS}
                    aria-label={`${t('editor.equipment')} ${i + 1}`}
                    placeholder={t('editor.equipmentPlaceholder')}
                    maxLength={80}
                    value={item}
                    onChange={(e) => {
                      setEquipment((all) => all.map((v, n) => (n === i ? e.target.value : v)));
                      setNotesDirty(true);
                    }}
                  />
                  <IconButton
                    label={t('editor.removeLine', { name: item || t('editor.equipment') })}
                    onClick={() => {
                      setEquipment((all) => all.filter((_, n) => n !== i));
                      setNotesDirty(true);
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                  </IconButton>
                </li>
              ))}
            </ul>
            {equipment.length < EQUIPMENT_MAX && (
              <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={() => setEquipment((all) => [...all, ''])} leftIcon={<Plus className="h-4 w-4" />}>
                {t('editor.addEquipment')}
              </Button>
            )}
          </fieldset>
          <Button variant="soft" className="mt-4" onClick={saveNotes} loading={busy === 'notes'} disabled={busy !== null || !notesDirty}>
            {tCommon('save')}
          </Button>
        </Card>

        {sent.length > 0 && (
          <Card className="p-5">
            <h2 className="font-display text-lg font-semibold">{t('editor.versions')}</h2>
            {sent.map((v) => (
              <details key={v.version} className="mt-2 rounded-xl border border-border">
                <summary className="focus-ring min-h-touch cursor-pointer rounded-xl px-4 py-3 text-sm font-semibold">
                  {t('editor.version', { n: v.version, date: labels[v.sent_at!] ?? '' })} · {money(v.totals.total)}
                  {v.version === quote.accepted_version && ` · ${t('editor.accepted')}`}
                </summary>
                <div className="space-y-4 px-4 pb-4">
                  {v.event && <EventDetails event={v.event} labels={labels} />}
                  <SavedLines lines={v.lines} currency={currency} />
                  <QuoteTotalsList totals={v.totals} currency={currency} />
                  {v.message && <p className="whitespace-pre-wrap break-words text-sm">{v.message}</p>}
                  {printButton(v, t('sheet.printVersion', { n: v.version }))}
                </div>
              </details>
            ))}
          </Card>
        )}
      </div>

      <Sheet open={copying} onClose={() => setCopying(false)} title={t('editor.copy')} ariaLabel={t('editor.copy')}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            copy();
          }}
        >
          <p className="text-sm">{t('editor.copyBody')}</p>
          <Labeled label={t('event.at')} className="block">
            <input className={INPUT_CLS} type="datetime-local" required value={copyAt} onChange={(e) => setCopyAt(e.target.value)} />
          </Labeled>
          <Button type="submit" fullWidth loading={busy === 'copy'} disabled={busy !== null || !copyAt}>{t('editor.copy')}</Button>
        </form>
      </Sheet>
    </div>
  );
}

/** The event as it stands, or as a version was sent, for reading. */
function EventDetails({ event, labels, contact }: { event: QuoteEvent; labels: Record<string, string>; contact?: string }) {
  const t = useTranslations('catering');
  const address = event.channel === 'delivery' ? formatReceiptAddress(event.event_address) : null;
  const rows = [
    [t('event.name'), event.event_name],
    [t('event.at'), labels[event.event_at]],
    [t('event.ready'), labels[event.ready_at]],
    [t('event.guests'), String(event.guests)],
    [t('event.channel'), [t(`event.${event.channel}`), address].filter(Boolean).join(' · ')],
    [t('event.contact'), contact],
  ];
  return (
    <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
      {rows.map(([label, value]) =>
        value ? (
          <React.Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-words font-medium">{value}</dd>
          </React.Fragment>
        ) : null,
      )}
    </dl>
  );
}
