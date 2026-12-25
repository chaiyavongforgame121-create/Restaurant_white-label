'use client';

import * as React from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { formatMoney } from '@favornoms/shared';
import { Badge, Button, Card, DialogProvider, Segmented, useConfirm } from '@favornoms/ui';
import { bookedTimeLabel } from '@/lib/schedule-slots';
import {
  getGroup,
  groupErrorText,
  joinGroup,
  saveLines,
  type GroupMenu,
  type GroupView,
  type HoldAnswer,
  type RoundStatus,
} from '@/lib/group-api';
import { useVisiblePoll } from '../../../_components/group-menu';
import { GroupPay } from './group-pay';
import { paysOwnShare, payStateOf, toCents } from './group-pay-model';
import { GroupPicker } from './group-picker';
import { isGroupToken, participantTokenKey, tokenFromHash } from './group-lines';

/** An order past these needs no more polling. */
const ORDER_DONE = new Set(['ready', 'out_for_delivery', 'completed', 'cancelled', 'refunded']);

const STATUS_BADGE: Record<RoundStatus, 'success' | 'warning' | 'info' | 'muted'> = {
  open: 'success',
  locked: 'warning',
  submitted: 'info',
  cancelled: 'muted',
};

type Round = NonNullable<GroupView['rounds']>[number];

/** Rounds are finished when each is cancelled, or sent with its order ready or done. */
export function roundsSettled(rounds: ReadonlyArray<{ status: RoundStatus; order_status: string | null }>): boolean {
  return rounds.every((r) => r.status === 'cancelled' || (r.status === 'submitted' && ORDER_DONE.has(r.order_status ?? '')));
}

interface InviteProps {
  token: string;
  base: string;
  branchId: string;
  initialView: GroupView | null;
  loadError: string | null;
  menu: GroupMenu;
  signedIn: boolean;
  defaultName: string;
}

export function InviteView(props: InviteProps) {
  return (
    <DialogProvider>
      <InviteBody {...props} />
    </DialogProvider>
  );
}

function InviteBody({ token, base, branchId, initialView, loadError, menu, signedIn, defaultName }: InviteProps) {
  const t = useTranslations('group');
  const tAll = useTranslations();
  const locale = useLocale();
  const confirm = useConfirm();
  const [view, setView] = React.useState<GroupView | null>(initialView);
  const [error, setError] = React.useState<string | null>(loadError);
  const [ptoken, setPtoken] = React.useState<string | null>(null);
  const [ready, setReady] = React.useState(false);
  const [roundId, setRoundId] = React.useState<string | null>(null);
  // A card group's latest hold answer (save_lines' or hold's), until its card is confirmed.
  const [hold, setHold] = React.useState<HoldAnswer | undefined>(undefined);

  // A personal link's #p= token moves to storage and leaves the address bar (never a query string).
  React.useEffect(() => {
    const key = participantTokenKey(token);
    const fromHash = tokenFromHash(window.location.hash);
    let stored: string | null = fromHash;
    try {
      if (fromHash) localStorage.setItem(key, fromHash);
      else stored = localStorage.getItem(key);
    } catch {
      /* storage blocked: this visit still works with the hash token */
    }
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname + window.location.search);
    setPtoken(isGroupToken(stored) ? stored : null);
    setReady(true);
  }, [token]);

  // Only the latest read applies: a poll answering after the post-save read would bring old picks back.
  const seq = React.useRef(0);
  const refresh = React.useCallback(
    async (participantToken = ptoken) => {
      const mine = ++seq.current;
      const res = await getGroup(token, participantToken);
      if (mine !== seq.current) return;
      if (res.data) {
        setView(res.data);
        setError(null);
      } else if (res.error.code === 'group_not_found') {
        setError('group_not_found');
      }
    },
    [token, ptoken],
  );

  React.useEffect(() => {
    if (ready) void refresh();
  }, [ready, refresh]);

  const rounds = view?.rounds ?? [];
  const settled = !!view?.group?.cancelled || (rounds.length > 0 && roundsSettled(rounds));
  useVisiblePoll(refresh, 10_000, ready && !!view?.available && !settled);

  if (error === 'group_not_found' || (!view && error)) {
    return (
      <Shell>
        <p role="alert">{tAll(`group.errors.${error === 'group_not_found' ? 'group_not_found' : 'generic'}`)}</p>
      </Shell>
    );
  }
  if (!view?.available || !view.group) {
    return (
      <Shell>
        <p role="alert">{t('errors.group_ordering_off')}</p>
      </Shell>
    );
  }

  const group = view.group;
  const me = view.me ?? null;
  const tz = group.timezone;
  const time = (iso: string) => bookedTimeLabel(iso, tz, locale);
  const openRound = rounds.find((r) => r.status === 'open') ?? null;
  const round = rounds.find((r) => r.id === roundId) ?? openRound ?? rounds[rounds.length - 1] ?? null;
  const roster = view.roster ?? [];
  const roundLabel = (r: Round) => r.name ?? t('setup.roundN', { n: r.position });

  if (!me) {
    return (
      <Shell>
        <JoinCard
          token={token}
          view={view}
          openRound={openRound}
          time={time}
          ptoken={ptoken}
          defaultName={defaultName}
          onJoined={async (newToken) => {
            setPtoken(newToken);
            await refresh(newToken);
          }}
        />
      </Shell>
    );
  }

  const saveAs = ptoken
    ? { share_token: token, participant_token: ptoken }
    : me.is_organizer
      ? { group_id: group.id, participant_id: me.id }
      : null;

  // Card pay (money §19.6): the hold under "Confirm my picks", or the state line of a closed round.
  const payMode = group.pay_mode ?? 'pay_at_pickup';
  const cardGroup = payMode !== 'pay_at_pickup';
  const payment = me.payment ?? null;
  const owes =
    cardGroup &&
    !me.is_organizer &&
    !!round &&
    paysOwnShare({
      mode: payMode,
      foodCents: me.lines.filter((l) => l.round_id === round.id).reduce((a, l) => a + toCents(l.line_total), 0),
      capCents: group.budget_per_person == null ? null : toCents(group.budget_per_person),
    });
  const pay = (open: boolean) =>
    cardGroup && saveAs && round ? (
      <GroupPay
        role={me.is_organizer ? 'organizer' : 'participant'}
        as={saveAs}
        payment={payment}
        hold={hold}
        onHold={setHold}
        roundOpen={open}
        cutoffAt={round.cutoff_at}
        timezone={tz}
        onChanged={refresh}
        owes={owes}
        onEmail={
          ptoken
            ? async (email) => {
                // join_group_order with the person's own token stores the e-mail on their row.
                const res = await joinGroup(token, {
                  name: me.display_name,
                  email,
                  language: locale,
                  dropPoint: me.drop_point,
                  participantToken: ptoken,
                });
                if (res.error) return groupErrorText(tAll, res.error);
                await refresh();
                return null;
              }
            : undefined
        }
      />
    ) : null;

  return (
    <div className="container max-w-5xl space-y-5 py-6 pb-28 md:pb-10">
      <header className="space-y-2">
        <h1 className="font-display text-2xl font-bold">{group.title}</h1>
        <PaidByCompany group={group} />
        {round && (
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Badge variant={STATUS_BADGE[round.status]}>{t(`status.${round.status}`)}</Badge>
            <span>
              {t('setup.when')} {time(round.service_at)}
            </span>
            {round.status === 'open' && <span>· {t('status.closesAt', { time: time(round.cutoff_at) })}</span>}
          </p>
        )}
        <p className="text-sm">{t('host.picked', { picked: roster.filter((p) => p.picked).length, total: roster.length })}</p>
        {signedIn && !me.user_linked && ptoken && (
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              const res = await joinGroup(token, {
                name: me.display_name,
                email: me.email,
                language: locale,
                dropPoint: me.drop_point,
                participantToken: ptoken,
              });
              if (res.error) setError(res.error.code);
              else await refresh();
            }}
          >
            {t('pick.saveToAccount')}
          </Button>
        )}
      </header>

      {rounds.length > 1 && (
        <Segmented<string>
          value={round?.id ?? ''}
          onChange={setRoundId}
          options={rounds.map((r) => ({ value: r.id, label: roundLabel(r) }))}
        />
      )}

      {round && round.status === 'open' && saveAs ? (
        <GroupPicker
          key={round.id}
          branchId={branchId}
          scope={`group:${token}:${round.id}`}
          menu={menu}
          limits={round}
          savedLines={me.lines.filter((l) => l.round_id === round.id)}
          budgetPerPerson={group.budget_per_person}
          timezone={tz}
          pay={pay(true)}
          onConfirm={async (lines) => {
            // Taking every pick out after an early capture refunds it (holdStep refund): say so first.
            if (lines.length === 0 && payStateOf(payment) === 'captured_early') {
              const ok = await confirm({
                title: t('pay.leaveRefund', { amount: formatMoney(Number(payment?.amount ?? 0)) }),
                confirmLabel: t('pick.confirm'),
              });
              if (!ok) return undefined;
            }
            const res = await saveLines(saveAs, round.id, lines);
            if (res.error) return res.error;
            // A card group's answer always carries `hold`; none means its pay read failed: offer Try again.
            if (cardGroup) setHold(res.data.hold === undefined ? { error: 'hold_failed' } : res.data.hold);
            await refresh();
            return null;
          }}
        />
      ) : (
        round && (
          <Card className="space-y-3 p-5">
            {round.status === 'cancelled' ? (
              <p className="font-semibold">{t('status.cancelled')}</p>
            ) : (
              <>
                <p className="font-semibold">{t('pick.closedYour')}</p>
                <ul className="space-y-1 text-sm">
                  {me.lines
                    .filter((l) => l.round_id === round.id)
                    .map((l) => (
                      <li key={l.id} className="flex justify-between gap-3">
                        <span>
                          {l.quantity}× {l.item_name}
                        </span>
                        <span className="tabular-nums">{formatMoney(Number(l.line_total))}</span>
                      </li>
                    ))}
                </ul>
                {round.status === 'submitted' && round.order_number && (
                  <p className="text-sm">
                    {t('host.sent', { number: round.order_number })}
                    {round.order_status === 'ready' && <> · {t('status.ready')}</>}
                  </p>
                )}
              </>
            )}
            {pay(false)}
          </Card>
        )
      )}

      {error && (
        <p className="text-sm text-destructive" role="alert">
          {groupErrorText(tAll, { code: error, detail: {} })}
        </p>
      )}
      <p className="text-center text-sm">
        <Link href={base} className="underline">
          {tAll('nav.menu')}
        </Link>
      </p>
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="container max-w-lg py-10">
      <Card className="space-y-4 p-6">{children}</Card>
    </div>
  );
}

function JoinCard({
  token,
  view,
  openRound,
  time,
  ptoken,
  defaultName,
  onJoined,
}: {
  token: string;
  view: GroupView;
  openRound: Round | null;
  time: (iso: string) => string;
  ptoken: string | null;
  defaultName: string;
  onJoined: (participantToken: string) => Promise<void>;
}) {
  const t = useTranslations('group');
  const tAll = useTranslations();
  const locale = useLocale();
  const group = view.group!;
  const [name, setName] = React.useState(defaultName);
  const [email, setEmail] = React.useState('');
  const [drop, setDrop] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // The named pickup person is told when the food is ready, so their email is asked for plainly.
  const isPickup =
    !!name.trim() &&
    name.trim().toLowerCase() === group.pickup_person_name.trim().toLowerCase() &&
    group.pickup_person_name !== group.organizer_name;
  // Q13: whoever pays their own share by card gives an e-mail (receipt and refund notes).
  const payer = group.pay_mode === 'each_pays' || group.pay_mode === 'host_covers_per_person';

  if (group.cancelled || !openRound) {
    return <p role="alert">{t('errors.group_closed')}</p>;
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await joinGroup(token, {
      name: name.trim(),
      email: email.trim() || null,
      language: locale,
      dropPoint: drop.trim() || null,
      participantToken: ptoken,
    });
    if (res.error) {
      setBusy(false);
      setError(groupErrorText(tAll, res.error));
      return;
    }
    try {
      localStorage.setItem(participantTokenKey(token), res.data.participant_token);
    } catch {
      /* storage blocked: this visit keeps the token in memory */
    }
    await onJoined(res.data.participant_token);
    setBusy(false);
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t('join.invited', { organizer: group.organizer_name })}</p>
      <h1 className="font-display text-2xl font-bold">{group.title}</h1>
      <p className="text-sm">
        {t('setup.when')} {time(openRound.service_at)}
        <br />
        {t('status.closesAt', { time: time(openRound.cutoff_at) })}
      </p>
      <PaidByCompany group={group} />
      <Field id="join-name" label={t('join.name')}>
        <input
          id="join-name"
          required
          maxLength={60}
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base"
        />
      </Field>
      <Field id="join-email" label={isPickup ? t('join.emailPickup') : payer ? t('pay.emailLabel') : t('join.email')}>
        <input
          id="join-email"
          type="email"
          required={isPickup || payer}
          maxLength={254}
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base"
        />
      </Field>
      {group.channel === 'delivery' && (
        <Field id="join-drop" label={t('join.dropPoint')}>
          <input
            id="join-drop"
            maxLength={40}
            value={drop}
            onChange={(e) => setDrop(e.target.value)}
            className="focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base"
          />
        </Field>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" fullWidth loading={busy} disabled={busy}>
        {t('join.button')}
      </Button>
    </form>
  );
}

/** Who pays for a company's group; nothing for any other group. */
export function PaidByCompany({ group: { company_name: name } }: { group: { company_name?: string | null } }) {
  const t = useTranslations('corporate.checkout');
  if (!name) return null;
  return (
    <p className="break-words rounded-xl border border-primary/30 bg-primary/5 px-3 py-2 text-sm font-medium">
      {t('companyPays')}: {name}
    </p>
  );
}

export function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}
