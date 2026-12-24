'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { budgetState, cartLinesFromGroupLines, entryLabel, formatMoney, sumMoney } from '@favornoms/shared';
import { Button, cn, QuantityStepper, Sheet } from '@favornoms/ui';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import {
  groupErrorText,
  roundMenu,
  type GroupError,
  type GroupLine,
  type GroupMenu,
  type RoundTimes,
  type SaveLine,
} from '@/lib/group-api';
import { CartProvider, cartLineTotal, useCart, useCartHydrated, useCartStoreApi } from '@/store/cart';
import { GroupMenuList, type RoundLimits } from '../../../_components/group-menu';
import { followsSaved, picksKey, saveLinesFromCart } from './group-lines';

export interface GroupPickerProps {
  branchId: string;
  /** The picker's own cart (`group:<share>:<round>`, or `group:<groupId>:<participantId>` for the Organizer). */
  scope: string;
  menu: GroupMenu;
  limits: RoundLimits & RoundTimes;
  /** This person's saved lines in this round: they seed an empty cart. */
  savedLines: GroupLine[];
  budgetPerPerson: number | string | null;
  timezone: string;
  /** null: saved; a refusal; undefined: not sent (the person stepped back). */
  onConfirm: (lines: SaveLine[]) => Promise<GroupError | null | undefined>;
  /** A card group's pay area, under "Confirm my picks" (one copy: the sheet on a phone, the panel on a tablet). */
  pay?: React.ReactNode;
}

/** The restricted menu and "My picks" (§9.4), in a cart apart from the diner's own. */
export function GroupPicker(props: GroupPickerProps) {
  return (
    <CartProvider branchId={props.branchId} scope={props.scope}>
      <PickerBody {...props} />
    </CartProvider>
  );
}

function PickerBody({ branchId, menu, limits, savedLines, budgetPerPerson, timezone, onConfirm, pay }: GroupPickerProps) {
  const t = useTranslations('group');
  const store = useCartStoreApi();
  const hydrated = useCartHydrated();
  const lines = useCart((s) => s.lines);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const wide = useWide();

  // After storage is read: an empty cart starts from the saved picks, and a cart still equal to the
  // last saved picks follows them when someone else (the Organizer) changes them, so a later Confirm
  // cannot send stale picks back over theirs. A cart with edits of its own is left alone.
  const followed = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!hydrated) return;
    const seed = cartLinesFromGroupLines(savedLines, branchId);
    const key = picksKey(seed);
    const local = picksKey(store.getState().lines);
    const prev = followed.current;
    followed.current = key;
    if (followsSaved(prev, local, key)) store.setState({ lines: seed });
  }, [hydrated, store, savedLines, branchId]);

  const spent = sumMoney(lines.map(cartLineTotal));
  const count = lines.reduce((n, l) => n + l.quantity, 0);
  // The panel keeps the whole menu: it names a dish of an older pick that the round no longer offers.
  const offered = React.useMemo(() => roundMenu(menu, limits), [menu, limits]);
  const panel = (
    <PicksPanel
      menu={menu}
      savedLines={savedLines}
      branchId={branchId}
      budgetPerPerson={budgetPerPerson}
      timezone={timezone}
      onConfirm={onConfirm}
      hydrated={hydrated}
    />
  );

  return (
    <div>
      <div className="md:grid md:grid-cols-[minmax(0,1fr)_20rem] md:gap-6">
        <GroupMenuList menu={offered} limits={limits} branchId={branchId} />
        <aside className="hidden md:block">
          <div className="sticky top-4 space-y-4">
            <div className="rounded-2xl border border-border bg-card p-4">{panel}</div>
            {wide === true && pay}
          </div>
        </aside>
      </div>
      <div className="sticky bottom-0 z-10 -mx-4 mt-4 flex items-center justify-between gap-3 border-t border-border bg-card/95 px-4 py-3 backdrop-blur md:hidden">
        <BudgetLine spent={spent} budget={budgetPerPerson} />
        <Button onClick={() => setSheetOpen(true)} aria-haspopup="dialog">
          {t('pick.myPicks')} ({count})
        </Button>
      </div>
      <Sheet open={sheetOpen} onClose={() => setSheetOpen(false)} title={t('pick.myPicks')} ariaLabel={t('pick.myPicks')}>
        <div className="space-y-4 px-5 pb-6">
          {panel}
          {wide === false && pay}
        </div>
      </Sheet>
    </div>
  );
}

/**
 * Tablet width (768 px, Tailwind's md), known after mount: null before, so the server render places
 * the pay area nowhere and a card form is never mounted twice (hidden panel and sheet).
 */
function useWide(): boolean | null {
  const [wide, setWide] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    const mq = window.matchMedia('(min-width: 768px)');
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return wide;
}

function BudgetLine({ spent, budget }: { spent: number; budget: number | string | null }) {
  const t = useTranslations('group');
  const state = budgetState(spent, budget);
  if (state === 'none') return <span className="font-semibold tabular-nums">{formatMoney(spent)}</span>;
  const pct = Math.min(100, (spent / Number(budget)) * 100);
  return (
    <div className="min-w-0 flex-1">
      <p className={cn('text-sm font-semibold tabular-nums', state === 'over' && 'text-danger')}>
        {t('pick.budget', { spent: formatMoney(spent), budget: formatMoney(Number(budget)) })}
        {state === 'over' && <> · {t('host.overBudget')}</>}
      </p>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className={cn('h-full rounded-full', state === 'over' ? 'bg-danger' : 'bg-primary')} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function PicksPanel({
  menu,
  savedLines,
  branchId,
  budgetPerPerson,
  timezone,
  onConfirm,
  hydrated,
}: Pick<GroupPickerProps, 'menu' | 'savedLines' | 'branchId' | 'budgetPerPerson' | 'timezone' | 'onConfirm'> & {
  hydrated: boolean;
}) {
  const t = useTranslations('group');
  const tAll = useTranslations();
  const locale = useLocale();
  const lines = useCart((s) => s.lines);
  const setQuantity = useCart((s) => s.setQuantity);
  const setLineNotes = useCart((s) => s.setLineNotes);
  const fold = useCart((s) => s.foldIdenticalLines);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmedAt, setConfirmedAt] = React.useState<string | null>(null);

  const savedKey = React.useMemo(() => picksKey(cartLinesFromGroupLines(savedLines, branchId)), [savedLines, branchId]);
  const unsent = hydrated && picksKey(lines) !== savedKey;
  const spent = sumMoney(lines.map(cartLineTotal));
  const itemName = (id: string) => menu.items.find((i) => i.id === id)?.name ?? menu.combos.find((c) => c.id === id)?.name;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const refusal = await onConfirm(saveLinesFromCart(lines));
    setBusy(false);
    if (refusal === undefined) return;
    if (refusal) {
      setError(groupErrorText(tAll, refusal, { itemName, budget: budgetPerPerson }));
      return;
    }
    setConfirmedAt(bookedTimeLabel(new Date().toISOString(), timezone, locale));
  };

  return (
    <div className="space-y-4">
      <h2 className="font-display text-lg font-bold">{t('pick.myPicks')}</h2>
      {lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('pick.empty')}</p>
      ) : (
        <ul className="space-y-3">
          {lines.map((l) => (
            <li key={l.id} className="space-y-2 rounded-xl border border-border p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold">{l.name}</p>
                  {l.modifiers && l.modifiers.length > 0 && (
                    <p className="text-xs text-muted-foreground">{l.modifiers.map(entryLabel).join(', ')}</p>
                  )}
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums">{formatMoney(cartLineTotal(l))}</span>
              </div>
              <div className="flex items-center gap-2">
                <QuantityStepper value={l.quantity} onChange={(q) => setQuantity(l.id, q)} min={0} max={99} size="sm" />
                {!l.comboId && (
                  <input
                    value={l.notes ?? ''}
                    onChange={(e) => setLineNotes(l.id, e.target.value)}
                    onBlur={fold}
                    maxLength={200}
                    aria-label={tAll('cart.lineNoteLabel', { name: l.name })}
                    placeholder={tAll('cart.notesPlaceholder')}
                    className="focus-ring h-9 min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-base"
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <BudgetLine spent={spent} budget={budgetPerPerson} />
      {unsent && (
        <p className="text-sm font-medium text-warning" role="status">
          {t('pick.unsent')}
        </p>
      )}
      {error && (
        <p className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {confirmedAt && !unsent && !error && (
        <p className="text-sm font-medium text-success" role="status">
          {t('pick.confirmed', { time: confirmedAt })}
        </p>
      )}
      <Button fullWidth onClick={confirm} loading={busy} disabled={busy || !hydrated || !unsent}>
        {t('pick.confirm')}
      </Button>
    </div>
  );
}
