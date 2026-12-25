'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check, Minus } from 'lucide-react';
import {
  budgetState,
  cutoffChoices,
  formatMoney,
  itemsSummary,
  localInputToUtcIso,
  rosterCsv,
  submitErrorKey,
  sumMoney,
  utcToLocalInput,
  type MenuItem,
} from '@favornoms/shared';
import { Badge, Button, buttonVariants, cn, copyText, DialogProvider, Segmented, Sheet, useConfirm } from '@favornoms/ui';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import {
  assignMany,
  getGroupSetup,
  getRoster,
  groupErrorText,
  manageGroup,
  reopenCutoff,
  roundMenu,
  saveLines,
  sendNow,
  type GroupError,
  type GroupMenu,
  type GroupRoster,
  type HoldAnswer,
  type RoundStatus,
} from '@/lib/group-api';
import { CartProvider, useCart } from '@/store/cart';
import { GroupMenuList, useVisiblePoll } from '../../../_components/group-menu';
import { companyErrorKey } from '../../../checkout/_components/company-bill-card';
import { GroupPicker } from '../../../g/[token]/_components/group-picker';
import { saveLinesFromCart } from '../../../g/[token]/_components/group-lines';
import { Field, PaidByCompany, roundsSettled } from '../../../g/[token]/_components/invite-view';
import { GroupPay } from '../../../g/[token]/_components/group-pay';
import {
  latestPayment,
  owedEstimates,
  payStateOf,
  rosterPay,
  shareVisible,
  toCents,
} from '../../../g/[token]/_components/group-pay-model';
import { SharePanel } from './share-panel';

type Participant = GroupRoster['participants'][number];
type Round = GroupRoster['rounds'][number];

const STATUS_BADGE: Record<RoundStatus, 'success' | 'warning' | 'info' | 'muted'> = {
  open: 'success',
  locked: 'warning',
  submitted: 'info',
  cancelled: 'muted',
};

/** The Organizer's page (§9.3). */
export function OrganizerView(props: {
  base: string;
  branchId: string;
  initialRoster: GroupRoster;
  menu: GroupMenu;
  isNew: boolean;
  /** branches.sales_tax_rate and the card fee percent: the roster's "About" quotes of a card group. */
  taxRate: number;
  serviceFeePercent: number;
}) {
  return (
    <DialogProvider>
      <OrganizerBody {...props} />
    </DialogProvider>
  );
}

function OrganizerBody({
  base,
  branchId,
  initialRoster,
  menu,
  isNew,
  taxRate,
  serviceFeePercent,
}: {
  base: string;
  branchId: string;
  initialRoster: GroupRoster;
  menu: GroupMenu;
  isNew: boolean;
  taxRate: number;
  serviceFeePercent: number;
}) {
  const t = useTranslations('group');
  const tAll = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const confirm = useConfirm();
  const [roster, setRoster] = React.useState(initialRoster);
  const [roundId, setRoundId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [pickFor, setPickFor] = React.useState<Participant | null>(null);
  const [sameDish, setSameDish] = React.useState(false);
  // The guarantee's latest hold answer (hold, or the Organizer's own save_lines).
  const [hold, setHold] = React.useState<HoldAnswer | undefined>(undefined);
  const [origin, setOrigin] = React.useState('');
  React.useEffect(() => setOrigin(window.location.origin), []);

  const group = roster.group;
  const groupId = group.id;
  const tz = group.timezone;
  const time = (iso: string) => bookedTimeLabel(iso, tz, locale);
  const itemName = (id: string) => menu.items.find((i) => i.id === id)?.name ?? menu.combos.find((c) => c.id === id)?.name;
  const errText = (e: GroupError) => {
    const companyKey = companyErrorKey(e.code);
    return companyKey
      ? tAll(companyKey, { limit: formatMoney(Number(e.detail.limit ?? 0)) })
      : groupErrorText(tAll, e, { itemName, budget: group.budget_per_person, minimum: group.min_order });
  };
  // A stored submit code is `code` or `code:<dish or combo id>` (group-orders submitRound).
  const problemText = (code: string) => {
    const [name = '', target] = code.split(':');
    return t('host.problem', { reason: errText({ code: companyErrorKey(name) ? name : submitErrorKey(code), detail: target ? { item_id: target } : {} }) });
  };

  // A read that started before the latest write (or read) answered is stale: dropped, so a toggle never flips back.
  const seq = React.useRef(0);
  const refresh = React.useCallback(async () => {
    const mine = ++seq.current;
    const res = await getRoster(groupId);
    if (res.data && mine === seq.current) setRoster(res.data);
  }, [groupId]);
  const settled = group.status === 'cancelled' || roundsSettled(roster.rounds);
  useVisiblePoll(refresh, 5_000, !settled);

  /** manage_group_order, which answers with the fresh roster. */
  const act = async (action: string, args: Record<string, string | number | boolean | string[]> = {}) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await manageGroup(groupId, action, args);
    setBusy(false);
    if (res.error) {
      setError(errText(res.error));
      return null;
    }
    seq.current += 1;
    setRoster(res.data);
    return res.data.result ?? {};
  };

  const rounds = roster.rounds;
  const round: Round | undefined =
    rounds.find((r) => r.id === roundId) ??
    rounds.find((r) => r.status === 'open') ??
    rounds.find((r) => r.status === 'locked') ??
    rounds[rounds.length - 1];
  const people = roster.participants.filter((p) => p.status !== 'removed');
  const roundLines = round ? roster.lines.filter((l) => l.round_id === round.id) : [];
  const shareLink = origin ? `${origin}${base}/g/${group.share_token}` : '';
  const editable = !!round && (round.status === 'open' || round.status === 'locked');

  const send = async () => {
    if (!round) return;
    setBusy(true);
    setError(null);
    const res = await sendNow(groupId, round.id);
    setBusy(false);
    if (res.error) {
      const reason = typeof res.error.detail.reason === 'string' ? res.error.detail.reason : res.error.code;
      setError(res.error.code === 'submit_failed' ? problemText(reason) : errText(res.error));
    } else if (res.data.state === 'waiting') {
      setNotice(t('host.sending'));
    }
    await refresh();
  };

  const reopen = async () => {
    if (!round) return;
    const setup = await getGroupSetup(branchId);
    const choice = setup.data ? cutoffChoices(round.service_at, setup.data, new Date()).find((c) => c.isDefault) : undefined;
    if (!choice) {
      setError(errText({ code: 'cutoff_past', detail: {} }));
      return;
    }
    // The saved pick that has to be ordered furthest ahead.
    const slowest = roundLines
      .flatMap((l) => menu.items.find((i) => i.id === l.menu_item_id) ?? [])
      .reduce<MenuItem | null>((a, i) => ((i.leadHours ?? 0) > (a?.leadHours ?? 0) ? i : a), null);
    const cutoff = reopenCutoff(choice.at, round.service_at, slowest?.leadHours ?? 0, new Date());
    if ((await act('reopen', { round_id: round.id, cutoff_at: cutoff.at })) && slowest && !cutoff.fits) {
      setError(errText({ code: 'not_on_group_menu', detail: { item_id: slowest.id } }));
    }
  };

  const download = () => {
    const csv = rosterCsv(roster, {
      name: t('csv.name'),
      dropPoint: t('csv.dropPoint'),
      round: t('csv.round'),
      items: t('csv.items'),
      total: t('csv.total'),
      paid: t('csv.paid'),
    });
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `group-${group.title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'order'}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const cancel = async () => {
    if (!(await confirm({ title: t('host.cancelConfirm'), confirmLabel: t('host.cancel'), destructive: true }))) return;
    await act('cancel');
  };

  // Card pay (money §19.6): the guarantee, the share gate and each person's quote.
  const cardGroup = group.pay_mode !== 'pay_at_pickup';
  const payments = roster.payments ?? [];
  const host = roster.participants.find((p) => p.is_organizer) ?? null;
  const hostId = host?.id ?? null;
  const guaranteeAs = React.useMemo(() => (hostId ? { group_id: groupId, participant_id: hostId } : null), [groupId, hostId]);
  const roundOpen = round?.status === 'open';
  const showShare = shareVisible({
    cardGroup,
    roundOpen,
    guarantees: hostId ? payments.filter((r) => r.participant_id === hostId) : [],
  });
  const foodOf = (id: string) => roundLines.filter((l) => l.participant_id === id).reduce((a, l) => a + toCents(l.line_total), 0);
  const owed =
    group.pay_mode !== 'pay_at_pickup' && hostId
      ? owedEstimates({
          people: people.map((p) => ({ id: p.id, foodCents: foodOf(p.id) })),
          hostId,
          mode: group.pay_mode,
          tipPercent: Number(group.tip_percent ?? 0),
          hostCoversShared: group.host_covers_shared === true,
          capCents: group.budget_per_person == null ? null : toCents(group.budget_per_person),
          taxRate,
          serviceFeePercent,
        })
      : null;
  const payLineOf = (p: Participant): string | null => {
    if (!owed || group.pay_mode === 'pay_at_pickup') return null;
    const row = latestPayment(payments, p.id);
    const owedCents = owed.get(p.id) ?? 0;
    const line = rosterPay({ isOrganizer: p.is_organizer, state: payStateOf(row), owedCents, foodCents: foodOf(p.id), mode: group.pay_mode });
    // Quotes while picks can change; after the order the state line says what was paid.
    const quoting = round?.status === 'open' || round?.status === 'locked';
    // The roster does not carry the delivery fee, so the quote says it comes on top, to whoever pays it.
    const plusDelivery = group.channel === 'delivery' && (p.is_organizer || group.host_covers_shared !== true);
    const parts = [
      line.state ? t(`pay.state.${line.state}`, { amount: formatMoney(Number(row?.amount ?? 0)) }) : null,
      quoting && line.quote === 'owes' ? t(plusDelivery ? 'pay.owesAboutDelivery' : 'pay.owesAbout', { amount: formatMoney(owedCents / 100) }) : null,
      quoting && line.quote === 'covered' ? t('pay.coveredBy', { name: group.organizer_name }) : null,
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : null;
  };
  const settlement = roster.host_settlement ?? null;

  const groupTotal = round ? Number(round.round_total) : 0;
  const totalState = budgetState(groupTotal, group.budget_total);
  // Only a locked round can be sent again; a cancel keeps the old submit_error on the row.
  const problem = round?.status === 'locked' && round.submit_error ? problemText(round.submit_error) : null;

  const actions = (
    <ActionBar
      round={round}
      busy={busy}
      onSend={send}
      onLock={() => round && act('lock', { round_id: round.id })}
      onReopen={reopen}
      onCancel={cancel}
      onDownload={download}
      onRepeat={async (serviceAt) => {
        const result = await act('clone', { service_at: serviceAt });
        if (result && typeof result.group_id === 'string') router.push(`${base}/group/${result.group_id}?new=1`);
      }}
      timezone={tz}
      cancelled={group.status === 'cancelled'}
    />
  );

  return (
    <div className="container max-w-6xl space-y-5 py-6 pb-40 md:pb-10">
      <header className="space-y-2">
        <h1 className="font-display text-2xl font-bold">{group.title}</h1>
        <PaidByCompany group={group} />
        {round && (
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Badge variant={STATUS_BADGE[group.status === 'cancelled' ? 'cancelled' : round.status]}>
              {t(`status.${group.status === 'cancelled' ? 'cancelled' : round.status}`)}
            </Badge>
            {round.order_status === 'ready' && <Badge variant="success">{t('status.ready')}</Badge>}
            <span>
              {t('setup.when')} {time(round.service_at)}
            </span>
            {round.status === 'open' && <span>· {t('status.closesAt', { time: time(round.cutoff_at) })}</span>}
          </p>
        )}
        {round?.status === 'submitted' && round.order_number && (
          <p>
            <Link href={`${base}/orders/${round.order_number}`} className="font-semibold text-primary underline">
              {t('host.sent', { number: round.order_number })}
            </Link>
          </p>
        )}
        {settlement && (
          <div className="space-y-2 rounded-2xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm" role="alert">
            <p>{t('pay.hostDue', { amount: formatMoney(Number(settlement.amount)), time: time(settlement.expires_at) })}</p>
            {settlement.pay_path && (
              <div className="flex flex-wrap gap-2">
                <Link href={settlement.pay_path} className={buttonVariants({ size: 'sm' })}>
                  {t('pay.hostDueButton', { amount: formatMoney(Number(settlement.amount)) })}
                </Link>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!origin}
                  onClick={async () => {
                    const link = `${origin}${settlement.pay_path}`;
                    // Q14: with e-mail and push off, the Organizer sends it by hand; a refused clipboard shows it.
                    setNotice((await copyText(link)) ? t('host.copied') : link);
                  }}
                >
                  {t('pay.copyPayLink')}
                </Button>
              </div>
            )}
          </div>
        )}
        {problem && (
          <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-danger/40 bg-danger/10 px-4 py-3 text-sm" role="alert">
            <span>{problem}</span>
            <Button size="sm" onClick={send} disabled={busy}>
              {t('host.tryAgain')}
            </Button>
          </div>
        )}
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="break-words text-sm" role="status">
            {notice}
          </p>
        )}
        {/* The guarantee first (the share link waits for it), and its renewal, at the top on every width. */}
        {cardGroup && guaranteeAs && round && group.status !== 'cancelled' && (
          <div className="md:max-w-xl">
            <GroupPay
              role="organizer"
              as={guaranteeAs}
              payment={latestPayment(payments, guaranteeAs.participant_id, true)}
              hold={hold}
              onHold={setHold}
              roundOpen={roundOpen}
              cutoffAt={round.cutoff_at}
              timezone={tz}
              onChanged={refresh}
            />
          </div>
        )}
      </header>

      {rounds.length > 1 && (
        <Segmented<string>
          value={round?.id ?? ''}
          onChange={setRoundId}
          options={rounds.map((r) => ({ value: r.id, label: r.name ?? t('setup.roundN', { n: r.position }) }))}
        />
      )}

      <div className="md:grid md:grid-cols-[3fr_2fr] md:gap-6">
        <section className="space-y-4">
          <p className="text-sm font-medium">
            {t('host.picked', {
              picked: new Set(roundLines.map((l) => l.participant_id)).size,
              total: people.length,
            })}
          </p>
          <ul className="space-y-3">
            {people.map((p) => (
              <RosterCard
                key={p.id}
                person={p}
                lines={roundLines.filter((l) => l.participant_id === p.id)}
                budget={group.budget_per_person}
                payLine={payLineOf(p)}
                editable={editable}
                busy={busy}
                // Nobody of a company's group owes the Organizer anything.
                onPaid={group.company_name ? undefined : () => act('set_paid', { participant_id: p.id, paid: !p.paid_at })}
                onPickFor={() => setPickFor(p)}
                onLink={async () => {
                  const result = await act('personal_link', { participant_id: p.id });
                  const token = result && typeof result.participant_token === 'string' ? result.participant_token : null;
                  if (!token || !shareLink) return;
                  const link = `${shareLink}#p=${token}`;
                  // The old link is dead now; a clipboard refused after the await still leaves this one to copy by hand.
                  setNotice((await copyText(link)) ? t('host.copied') : link);
                }}
                onRemove={async () => {
                  if (await confirm({ title: `${t('host.remove')}: ${p.display_name}`, confirmLabel: t('host.remove'), destructive: true })) {
                    await act('remove_participant', { participant_id: p.id });
                  }
                }}
              />
            ))}
          </ul>
          {editable && (
            <div className="flex flex-wrap gap-2">
              <AddPerson delivery={group.channel === 'delivery'} busy={busy} onAdd={(args) => act('add_participant', args)} />
              <Button variant="outline" onClick={() => setSameDish(true)} aria-haspopup="dialog">
                {t('host.sameDish')}
              </Button>
            </div>
          )}
        </section>

        <aside className="mt-6 space-y-4 md:sticky md:top-4 md:mt-0 md:self-start">
          {group.status !== 'cancelled' && showShare && (
            <SharePanel
              link={shareLink}
              title={group.title}
              cutoffLabel={round?.status === 'open' ? time(round.cutoff_at) : null}
              initiallyOpen={isNew}
              canRemind={round?.status === 'open'}
              onInvite={async (emails) => {
                const result = await act('invite', { emails });
                return result ? Number(result.invited ?? 0) : null;
              }}
              onRemind={async () => {
                if (!round) return null;
                const result = await act('remind', { round_id: round.id });
                return result ? Number(result.reminded ?? 0) : null;
              }}
            />
          )}
          <div className="rounded-2xl border border-border bg-card p-4">
            <p className={cn('font-semibold tabular-nums', totalState === 'over' && 'text-danger')}>
              {t('host.groupTotal', { total: formatMoney(groupTotal) })}
              {totalState !== 'none' && <> · {t('pick.budget', { spent: formatMoney(groupTotal), budget: formatMoney(Number(group.budget_total)) })}</>}
              {totalState === 'over' && <> · {t('host.overBudget')}</>}
            </p>
            {totalState !== 'none' && (
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                <div
                  className={cn('h-full rounded-full', totalState === 'over' ? 'bg-danger' : 'bg-primary')}
                  style={{ width: `${Math.min(100, (groupTotal / Number(group.budget_total)) * 100)}%` }}
                />
              </div>
            )}
          </div>
          <div className="hidden md:block">{actions}</div>
        </aside>
      </div>

      <div className="sticky bottom-0 z-10 -mx-4 border-t border-border bg-card/95 px-4 py-3 backdrop-blur md:hidden">{actions}</div>

      <Sheet
        open={!!pickFor && !!round}
        onClose={() => setPickFor(null)}
        title={pickFor ? t('host.pickFor', { name: pickFor.display_name }) : ''}
        ariaLabel={pickFor ? t('host.pickFor', { name: pickFor.display_name }) : undefined}
        className="max-h-[94dvh]"
      >
        {pickFor && round && (
          <div className="px-4 pb-4">
            <GroupPicker
              key={`${pickFor.id}:${round.id}`}
              branchId={branchId}
              scope={`group:${groupId}:${pickFor.id}`}
              menu={menu}
              limits={round}
              savedLines={roundLines.filter((l) => l.participant_id === pickFor.id)}
              budgetPerPerson={group.budget_per_person}
              timezone={tz}
              onConfirm={async (lines) => {
                const res = await saveLines({ group_id: groupId, participant_id: pickFor.id }, round.id, lines);
                if (res.error) return res.error;
                // The Organizer's own picks can resize the guarantee: its new hold shows beside the roster.
                if (pickFor.is_organizer && cardGroup) setHold(res.data.hold === undefined ? { error: 'hold_failed' } : res.data.hold);
                await refresh();
                return null;
              }}
            />
          </div>
        )}
      </Sheet>

      {sameDish && round && (
        <CartProvider branchId={branchId} scope={`group:${groupId}:same`}>
          <SameDish
            groupId={groupId}
            round={round}
            people={people}
            menu={menu}
            branchId={branchId}
            errText={errText}
            onClose={() => setSameDish(false)}
            onDone={refresh}
          />
        </CartProvider>
      )}
    </div>
  );
}

function RosterCard({
  person,
  lines,
  budget,
  payLine,
  editable,
  busy,
  onPaid,
  onPickFor,
  onLink,
  onRemove,
}: {
  person: Participant;
  lines: GroupRoster['lines'];
  budget: number | string | null;
  /** A card group's pay state and quote, in words (never colour alone). */
  payLine: string | null;
  editable: boolean;
  busy: boolean;
  onPaid?: () => void;
  onPickFor: () => void;
  onLink: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations('group');
  const [menuOpen, setMenuOpen] = React.useState(false);
  const total = sumMoney(lines.map((l) => Number(l.line_total)));
  const over = budgetState(total, budget) === 'over';
  const menuId = `group-person-${person.id}`;
  return (
    <li className="rounded-2xl border border-border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-semibold">
            {lines.length > 0 ? <Check className="h-4 w-4 text-success" aria-hidden /> : <Minus className="h-4 w-4 text-muted-foreground" aria-hidden />}
            {person.display_name}
          </p>
          {person.drop_point && <p className="text-xs text-muted-foreground">{person.drop_point}</p>}
          <p className="mt-1 text-sm">{lines.length > 0 ? itemsSummary(lines) : <span className="text-muted-foreground">{t('pick.empty')}</span>}</p>
          {payLine && <p className="mt-1 text-sm font-medium">{payLine}</p>}
        </div>
        <div className="shrink-0 text-right">
          <p className="font-semibold tabular-nums">{formatMoney(total)}</p>
          {over && <Badge variant="danger">{t('host.overBudget')}</Badge>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {person.paid_via === 'card' ? (
          <Badge variant="success">{t('host.paidByCard')}</Badge>
        ) : !onPaid ? (
          <span />
        ) : (
          <label className="inline-flex min-h-touch items-center gap-2 text-sm">
            <input type="checkbox" checked={!!person.paid_at} disabled={busy} onChange={onPaid} className="h-4 w-4 accent-primary" />
            {t('host.paid')}
          </label>
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${t('host.more')}: ${person.display_name}`}
          aria-expanded={menuOpen}
          aria-controls={menuId}
          onClick={() => setMenuOpen((o) => !o)}
        >
          {t('host.more')}
        </Button>
      </div>
      {menuOpen && (
        <div id={menuId} className="mt-2 flex flex-wrap gap-2">
          {editable && (
            <Button size="sm" variant="outline" onClick={onPickFor} aria-haspopup="dialog">
              {t('host.pickFor', { name: person.display_name })}
            </Button>
          )}
          {!person.is_organizer && (
            <Button size="sm" variant="outline" onClick={onLink} disabled={busy}>
              {t('host.personalLink', { name: person.display_name })}
            </Button>
          )}
          {!person.is_organizer && editable && (
            <Button size="sm" variant="danger" onClick={onRemove} disabled={busy}>
              {t('host.remove')}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function AddPerson({
  delivery,
  busy,
  onAdd,
}: {
  delivery: boolean;
  busy: boolean;
  onAdd: (args: Record<string, string>) => Promise<unknown>;
}) {
  const t = useTranslations('group');
  const [open, setOpen] = React.useState(false);
  const [name, setName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [drop, setDrop] = React.useState('');
  if (!open) {
    return (
      <Button variant="outline" onClick={() => setOpen(true)} aria-expanded={false}>
        {t('host.addPerson')}
      </Button>
    );
  }
  return (
    <form
      className="w-full space-y-3 rounded-2xl border border-border bg-card p-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const result = await onAdd({
          display_name: name.trim(),
          ...(email.trim() ? { email: email.trim() } : {}),
          ...(drop.trim() ? { drop_point: drop.trim() } : {}),
        });
        if (result) {
          setName('');
          setEmail('');
          setDrop('');
          setOpen(false);
        }
      }}
    >
      <Field id="add-name" label={t('join.name')}>
        <input id="add-name" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base" />
      </Field>
      <Field id="add-email" label={t('join.email')}>
        <input id="add-email" type="email" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base" />
      </Field>
      {delivery && (
        <Field id="add-drop" label={t('join.dropPoint')}>
          <input id="add-drop" maxLength={40} value={drop} onChange={(e) => setDrop(e.target.value)} className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base" />
        </Field>
      )}
      <Button type="submit" loading={busy} disabled={busy}>
        {t('host.addPerson')}
      </Button>
    </form>
  );
}

/** Same dish for several people: pick it once in a throwaway cart, then tick who gets it (assign_many). */
function SameDish({
  groupId,
  round,
  people,
  menu,
  branchId,
  errText,
  onClose,
  onDone,
}: {
  groupId: string;
  round: Round;
  people: Participant[];
  menu: GroupMenu;
  branchId: string;
  errText: (e: GroupError) => string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const t = useTranslations('group');
  const lines = useCart((s) => s.lines);
  const clear = useCart((s) => s.clear);
  const [who, setWho] = React.useState<Set<string>>(() => new Set());
  const [busy, setBusy] = React.useState(false);
  const [messages, setMessages] = React.useState<string[]>([]);
  const offered = React.useMemo(() => roundMenu(menu, round), [menu, round]);
  const first = lines[0];
  const line = first ? saveLinesFromCart([first])[0] : undefined;
  const close = () => {
    clear();
    onClose();
  };
  const assign = async () => {
    if (!line) return;
    setBusy(true);
    const res = await assignMany(groupId, round.id, [...who], line);
    setBusy(false);
    if (res.error) {
      setMessages([errText(res.error)]);
      return;
    }
    const { added, refused } = res.data;
    await onDone();
    if (!refused) {
      close();
      return;
    }
    // The first `added` got the dish and the refused one cannot: only those not yet tried stay ticked.
    const { participant_id, error, ...detail } = refused;
    setWho(new Set([...who].slice(added + 1)));
    setMessages([`${people.find((p) => p.id === participant_id)?.display_name ?? ''}: ${errText({ code: error, detail })}`]);
  };

  return (
    <Sheet open onClose={close} title={t('host.sameDish')} ariaLabel={t('host.sameDish')} className="max-h-[94dvh]">
      <div className="space-y-4 px-4 pb-6">
        {!line || !first ? (
          <GroupMenuList menu={offered} limits={round} branchId={branchId} />
        ) : (
          <>
            <p className="font-semibold">
              {first.quantity}× {first.name}
            </p>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{t('host.sameDishWho')}</legend>
              {people.map((p) => (
                <label key={p.id} className="flex min-h-touch items-center gap-3 rounded-xl border border-border px-3">
                  <input
                    type="checkbox"
                    checked={who.has(p.id)}
                    onChange={() =>
                      setWho((prev) => {
                        const next = new Set(prev);
                        if (next.has(p.id)) next.delete(p.id);
                        else next.add(p.id);
                        return next;
                      })
                    }
                    className="h-4 w-4 accent-primary"
                  />
                  {p.display_name}
                </label>
              ))}
            </fieldset>
            {messages.map((m) => (
              <p key={m} className="text-sm text-destructive" role="alert">
                {m}
              </p>
            ))}
            <Button fullWidth onClick={assign} loading={busy} disabled={busy || who.size === 0}>
              {t('host.assign')}
            </Button>
          </>
        )}
      </div>
    </Sheet>
  );
}

function ActionBar({
  round,
  busy,
  onSend,
  onLock,
  onReopen,
  onCancel,
  onDownload,
  onRepeat,
  timezone,
  cancelled,
}: {
  round: Round | undefined;
  busy: boolean;
  onSend: () => void;
  onLock: () => void;
  onReopen: () => void;
  onCancel: () => void;
  onDownload: () => void;
  onRepeat: (serviceAt: string) => Promise<void>;
  timezone: string;
  cancelled: boolean;
}) {
  const t = useTranslations('group');
  const [more, setMore] = React.useState(false);
  const [repeat, setRepeat] = React.useState('');
  const canSend = !cancelled && !!round && (round.status === 'open' || round.status === 'locked') && !round.submitting_at;
  const menuId = React.useId();
  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        {canSend && (
          <Button className="flex-1" onClick={onSend} loading={busy} disabled={busy}>
            {t('host.sendNow')}
          </Button>
        )}
        <Button variant="outline" aria-expanded={more} aria-controls={menuId} onClick={() => setMore((m) => !m)} className={cn(!canSend && 'flex-1')}>
          {t('host.more')}
        </Button>
      </div>
      {more && (
        <div id={menuId} className="flex flex-wrap gap-2">
          {!cancelled && round?.status === 'open' && (
            <Button size="sm" variant="outline" onClick={onLock} disabled={busy}>
              {t('host.stopPicks')}
            </Button>
          )}
          {!cancelled && round?.status === 'locked' && !round.submitting_at && (
            <Button size="sm" variant="outline" onClick={onReopen} disabled={busy}>
              {t('host.reopen')}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={onDownload}>
            {t('host.download')}
          </Button>
          {round && (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={!!repeat}
              onClick={() => setRepeat(repeat ? '' : utcToLocalInput(new Date(Date.parse(round.service_at) + 86_400_000).toISOString(), timezone))}
            >
              {t('host.repeat')}
            </Button>
          )}
          {!cancelled && (
            <Button size="sm" variant="danger" onClick={onCancel} disabled={busy}>
              {t('host.cancel')}
            </Button>
          )}
        </div>
      )}
      {more && repeat && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const at = localInputToUtcIso(repeat, timezone);
            if (at) await onRepeat(at);
          }}
        >
          <Field id={`${menuId}-at`} label={t('setup.when')}>
            <input
              id={`${menuId}-at`}
              type="datetime-local"
              required
              value={repeat}
              onChange={(e) => setRepeat(e.target.value)}
              className="focus-ring h-11 rounded-xl border border-border bg-card px-3 text-base"
            />
          </Field>
          <Button type="submit" size="sm" disabled={busy}>
            {t('host.repeat')}
          </Button>
        </form>
      )}
    </div>
  );
}
