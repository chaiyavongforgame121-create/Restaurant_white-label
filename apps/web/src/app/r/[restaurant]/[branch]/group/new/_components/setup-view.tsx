'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import type { CorporateUnusable } from '@favornoms/database/queries';
import { cutoffChoices, formatMoney, isUiLocale, nextOfficeLunch, type MenuCategory, type MenuItem } from '@favornoms/shared';
import { Button, cn, Segmented } from '@favornoms/ui';
import { bookingWindowsFor, slotWindowsFor } from '@/lib/order-timing';
import { bookedTimeLabel, buildScheduleDays, type ClosurePeriod, type OpeningWindow } from '@/lib/schedule-slots';
import { createGroup, groupErrorText, roundMenu, type GroupError, type GroupPayMode, type GroupSetup } from '@/lib/group-api';
import type { ComboRow } from '../../../_components/combo-sheet';
import { companyErrorKey } from '../../../checkout/_components/company-bill-card';
import { Field } from '../../../g/[token]/_components/invite-view';

interface Scheduling {
  enabled: boolean;
  timezone: string;
  openingHours: OpeningWindow[];
  minLeadMinutes: number;
  maxDays: number;
  slotMinutes: number;
  deliveryWindows: OpeningWindow[] | null;
  pickupWindows: OpeningWindow[] | null;
  policy: unknown;
}

/** A company this Organizer may bill the whole group to. */
export interface GroupCompany {
  id: string;
  name: string;
  /** Why it cannot be billed here now. */
  unusable: CorporateUnusable | null;
  /** The Organizer's own. */
  departmentId: string;
  /** An account manager's choice; `limit` is the most a person's budget can be. */
  departments: Array<{ id: string; name: string; limit: number | null }>;
}
type CompanyChoice = { companyId: string; departmentId: string };

interface RoundDraft {
  key: number;
  name: string;
  serviceAt: string;
  /** Minutes before the food time; null = the branch default. */
  cutoffMinutes: number | null;
  menuMode: 'all' | 'some';
  itemIds: string[];
  comboIds: string[];
  categoryIds: string[];
}

const newRound = (key: number): RoundDraft => ({
  key,
  name: '',
  serviceAt: '',
  cutoffMinutes: null,
  menuMode: 'all',
  itemIds: [],
  comboIds: [],
  categoryIds: [],
});

/** Which field a refusal belongs next to; the rest show by the Create button. */
const FIELD_OF: Record<string, string> = {
  too_soon: 'when',
  too_far_ahead: 'when',
  closed_at_service_time: 'when',
  scheduling_off: 'when',
  cutoff_past: 'closes',
  cutoff_too_late: 'closes',
  menu_limit_invalid: 'menu',
  address_not_found: 'address',
  delivery_off: 'address',
  card_pay_unavailable: 'pay',
  card_pay_single_round: 'pay',
  budget_required: 'pay',
};
const INPUT_FIELD: Record<string, string> = {
  title: 'title',
  organizer_name: 'organizer',
  contact_phone: 'phone',
  notes: 'note',
  budget_per_person: 'budget',
  budget_total: 'budget',
  'pickup.name': 'pickup',
  'pickup.email': 'pickup',
  saved_address_id: 'address',
  'pay.mode': 'pay',
  'pay.tip_percent': 'pay',
  'pay.host_covers_shared': 'pay',
  corporate: 'company',
};

/** The group tip choices (money §19.6); create_group_order takes 0-30. */
const TIP_CHOICES = [0, 10, 15, 20] as const;

const inputClass = 'focus-ring h-11 w-full rounded-xl border border-border bg-card px-3 text-base';

export function SetupView({
  base,
  branchId,
  setup,
  scheduling,
  canDeliver,
  menu,
  addresses,
  defaultName,
  defaultPhone,
  companies,
}: {
  base: string;
  branchId: string;
  setup: GroupSetup;
  scheduling: Scheduling;
  canDeliver: boolean;
  menu: { categories: MenuCategory[]; items: MenuItem[]; combos: ComboRow[] };
  addresses: Array<{ id: string; label: string }>;
  defaultName: string;
  defaultPhone: string;
  companies: GroupCompany[];
}) {
  const t = useTranslations('group');
  const tAll = useTranslations();
  const locale = useLocale();
  const router = useRouter();
  const tz = scheduling.timezone;

  const [preset, setPreset] = React.useState<'lunch' | 'custom'>('custom');
  const [organizer, setOrganizer] = React.useState(defaultName);
  const [title, setTitle] = React.useState(defaultName ? t('setup.nameDefault', { name: defaultName }) : '');
  const [channel, setChannel] = React.useState<'pickup' | 'delivery'>('pickup');
  const [addressId, setAddressId] = React.useState(addresses[0]?.id ?? '');
  const [rounds, setRounds] = React.useState<RoundDraft[]>(() => [newRound(1)]);
  const [active, setActive] = React.useState(0);
  const [budgetPP, setBudgetPP] = React.useState('');
  const [budgetTotal, setBudgetTotal] = React.useState('');
  const [pickupOther, setPickupOther] = React.useState(false);
  const [pickupName, setPickupName] = React.useState('');
  const [pickupEmail, setPickupEmail] = React.useState('');
  const [phone, setPhone] = React.useState(defaultPhone);
  const [note, setNote] = React.useState('');
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  // Card choices exist only where group_order_setup says card_pay (off on every branch until the
  // payments worker is set up); otherwise the group pays at pickup, as before.
  const [payMode, setPayMode] = React.useState<GroupPayMode>(setup.pay_at_pickup || !setup.card_pay ? 'pay_at_pickup' : 'each_pays');
  const [tipPercent, setTipPercent] = React.useState<number>(0);
  const [hostShared, setHostShared] = React.useState(false);
  const [bill, setBill] = React.useState<CompanyChoice | null>(null);

  // Slots are read off the clock, so only after mount: the server render and the first client
  // render show none and agree. Refreshed each minute so a past slot leaves the list.
  const [clock, setClock] = React.useState<Date | null>(null);
  React.useEffect(() => {
    setClock(new Date());
    const id = setInterval(() => setClock(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  const todayLabel = tAll('checkout.schedule.today');
  const tomorrowLabel = tAll('checkout.schedule.tomorrow');
  const days = React.useMemo(() => {
    if (!clock || !scheduling.enabled) return [];
    const d = (scheduling.policy ?? {}) as Record<string, unknown>;
    const windows = d.schedule_hours_enabled === true && Array.isArray(d.schedule_windows) ? (d.schedule_windows as OpeningWindow[]) : null;
    return buildScheduleDays({
      timezone: tz,
      openingHours: scheduling.openingHours,
      scheduleWindows: bookingWindowsFor(channel, windows),
      closures: Array.isArray(d.closures) ? (d.closures as ClosurePeriod[]) : [],
      deliveryWindows: slotWindowsFor(channel, scheduling.deliveryWindows, scheduling.pickupWindows),
      // Picks need time to close before the kitchen's floor: create_group_order's too_soon.
      minLeadMinutes: Math.max(scheduling.minLeadMinutes, setup.floor_min + 10),
      maxDays: Math.min(scheduling.maxDays, setup.max_days),
      slotMinutes: scheduling.slotMinutes,
      now: clock,
      locale: isUiLocale(locale) ? locale : undefined,
      dayLabels: { today: todayLabel, tomorrow: tomorrowLabel },
    });
  }, [clock, scheduling, channel, tz, setup.floor_min, setup.max_days, locale, todayLabel, tomorrowLabel]);

  const round = rounds[active] ?? rounds[0] ?? newRound(1);
  const update = (patch: Partial<RoundDraft>, index = active) =>
    setRounds((rs) => rs.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const choicesFor = (r: RoundDraft) => (clock && r.serviceAt ? cutoffChoices(r.serviceAt, setup, clock) : []);
  const cutoffOf = (r: RoundDraft) => {
    const choices = choicesFor(r);
    return (choices.find((c) => c.minutes === r.cutoffMinutes) ?? choices.find((c) => c.isDefault))?.at ?? null;
  };

  // Office lunch: a pickup at the next 12:00 the slot list offers, cutoff at the default.
  const applyLunch = () => {
    setPreset('lunch');
    if (channel !== 'pickup') {
      setChannel('pickup');
      setRounds((rs) => rs.map((r) => ({ ...r, serviceAt: '', cutoffMinutes: null })));
      return;
    }
    const at = clock ? nextOfficeLunch(days, clock, tz) : null;
    if (at) update({ serviceAt: at, cutoffMinutes: null }, 0);
  };
  // Switching to pickup rebuilds the list, so the 12:00 slot is looked up again once it has.
  React.useEffect(() => {
    if (preset !== 'lunch' || !clock || channel !== 'pickup' || rounds[0]?.serviceAt) return;
    const at = nextOfficeLunch(days, clock, tz);
    if (at) setRounds((rs) => rs.map((r, i) => (i === 0 ? { ...r, serviceAt: at, cutoffMinutes: null } : r)));
  }, [preset, clock, channel, days, tz, rounds]);

  const company = companies.find((c) => c.id === bill?.companyId && !c.unusable) ?? null;
  const department = company?.departments.find((d) => d.id === bill?.departmentId) ?? null;
  const overAllowance = (limit: unknown) => tAll('corporate.errors.over_allowance', { limit: formatMoney(Number(limit ?? 0)) });

  const showError = (error: GroupError) => {
    const companyKey = companyErrorKey(error.code);
    if (companyKey) {
      setErrors(error.code === 'over_allowance' ? { budget: overAllowance(error.detail.limit) } : { company: tAll(companyKey) });
      return;
    }
    const field = typeof error.detail.field === 'string' ? error.detail.field : '';
    const roundIndex = /^rounds\[(\d+)\]/.exec(field);
    if (roundIndex) setActive(Number(roundIndex[1]));
    const slot =
      FIELD_OF[error.code] ??
      (roundIndex ? (field.includes('allowed') ? 'menu' : 'when') : INPUT_FIELD[field]) ??
      'form';
    setErrors({ [slot]: groupErrorText(tAll, error, { minimum: setup.min_order }) });
  };

  // Card pay is for one-round groups (group_orders_card_pay_single_round): a party pays at pickup.
  // A company pays the whole bill on its invoice, so nobody is asked how they will.
  const cardChoices = setup.card_pay && rounds.length === 1 && !company;
  const mode: GroupPayMode = cardChoices ? payMode : 'pay_at_pickup';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});
    const missing = rounds.findIndex((r) => !r.serviceAt || !cutoffOf(r));
    if (missing >= 0) {
      setActive(missing);
      setErrors({ when: groupErrorText(tAll, { code: 'too_soon', detail: { minutes: setup.floor_min + 5 } }) });
      return;
    }
    // create_group_order's budget_required, said before the round trip.
    if ((mode === 'host_covers_per_person' && !budgetPP) || (mode === 'host_pays_all' && !budgetPP && !budgetTotal)) {
      setErrors({ pay: groupErrorText(tAll, { code: 'budget_required', detail: {} }) });
      return;
    }
    if (department?.limit != null && Number(budgetPP) > department.limit) {
      setErrors({ budget: overAllowance(department.limit) });
      return;
    }
    setBusy(true);
    const res = await createGroup(branchId, {
      kind: rounds.length > 1 ? 'party' : 'group',
      // An empty name takes the placeholder it shows (setup.nameDefault).
      title: title.trim() || t('setup.nameDefault', { name: organizer.trim() }),
      organizer_name: organizer.trim(),
      contact_phone: phone.trim(),
      language: locale,
      channel,
      ...(channel === 'delivery' ? { saved_address_id: addressId } : {}),
      ...(pickupOther ? { pickup: { name: pickupName.trim(), ...(pickupEmail.trim() ? { email: pickupEmail.trim() } : {}) } } : {}),
      ...(budgetPP ? { budget_per_person: Number(budgetPP) } : {}),
      ...(budgetTotal ? { budget_total: Number(budgetTotal) } : {}),
      ...(note.trim() ? { notes: note.trim() } : {}),
      ...(company ? { corporate: { account_id: company.id, department_id: department?.id ?? null } } : {}),
      pay:
        mode === 'pay_at_pickup'
          ? { mode }
          : { mode, tip_percent: tipPercent, host_covers_shared: mode !== 'host_pays_all' && hostShared },
      rounds: rounds.map((r) => ({
        ...(r.name.trim() ? { name: r.name.trim() } : {}),
        service_at: r.serviceAt,
        cutoff_at: cutoffOf(r),
        ...(r.menuMode === 'some'
          ? { allowed_item_ids: r.itemIds, allowed_combo_ids: r.comboIds, allowed_category_ids: r.categoryIds }
          : {}),
      })),
    });
    if (res.error) {
      setBusy(false);
      showError(res.error);
      return;
    }
    router.replace(`${base}/group/${res.data.group_id}?new=1`);
  };

  const err = (slot: string) =>
    errors[slot] ? (
      <p className="text-sm text-destructive" role="alert">
        {errors[slot]}
      </p>
    ) : null;
  const choices = choicesFor(round);
  const chosenCutoff = choices.find((c) => c.minutes === round.cutoffMinutes) ?? choices.find((c) => c.isDefault);
  const payBlocked = !company && mode === 'pay_at_pickup' && !setup.pay_at_pickup;
  const budgetInput = (id: string, required = false) => (
    <input
      id={id}
      type="number"
      inputMode="decimal"
      min="0.01"
      step="0.01"
      required={required}
      value={budgetPP}
      onChange={(e) => setBudgetPP(e.target.value)}
      className={inputClass}
    />
  );

  return (
    <form onSubmit={submit} className="container max-w-[42rem] space-y-6 py-6 pb-32 md:pb-10">
      <h1 className="font-display text-2xl font-bold">{t('setup.title')}</h1>

      <Segmented<'lunch' | 'custom'>
        value={preset}
        onChange={(v) => (v === 'lunch' ? applyLunch() : setPreset('custom'))}
        options={[
          { value: 'lunch', label: t('setup.officeLunch') },
          { value: 'custom', label: t('setup.custom') },
        ]}
      />

      <div className="space-y-4 rounded-2xl border border-border bg-card p-4 md:p-6">
        {!defaultName && (
          <Field id="setup-organizer" label={t('join.name')}>
            <input id="setup-organizer" required maxLength={60} value={organizer} onChange={(e) => setOrganizer(e.target.value)} className={inputClass} />
            {err('organizer')}
          </Field>
        )}
        <Field id="setup-title" label={t('setup.name')}>
          <input
            id="setup-title"
            maxLength={80}
            value={title}
            placeholder={organizer.trim() ? t('setup.nameDefault', { name: organizer.trim() }) : undefined}
            onChange={(e) => setTitle(e.target.value)}
            className={inputClass}
          />
          {err('title')}
        </Field>

        {canDeliver && (
          <Segmented<'pickup' | 'delivery'>
            value={channel}
            onChange={(c) => {
              setChannel(c);
              if (c === 'delivery') setPreset('custom');
              setRounds((rs) => rs.map((r) => ({ ...r, serviceAt: '', cutoffMinutes: null })));
            }}
            options={[
              { value: 'pickup', label: t('setup.pickup') },
              { value: 'delivery', label: t('setup.delivery') },
            ]}
          />
        )}
        {channel === 'delivery' && (
          <Field id="setup-address" label={t('setup.address')}>
            {addresses.length > 0 ? (
              <select id="setup-address" required value={addressId} onChange={(e) => setAddressId(e.target.value)} className={inputClass}>
                {addresses.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-sm">
                <Link href={`${base}/account/addresses`} className="text-primary underline">
                  {t('setup.addressNone')}
                </Link>
              </p>
            )}
            {err('address')}
          </Field>
        )}
      </div>

      <div className="space-y-4 rounded-2xl border border-border bg-card p-4 md:p-6">
        {rounds.length > 1 && (
          <Segmented<string>
            value={String(round.key)}
            onChange={(k) => setActive(Math.max(0, rounds.findIndex((r) => String(r.key) === k)))}
            options={rounds.map((r, i) => ({ value: String(r.key), label: r.name.trim() || t('setup.roundN', { n: i + 1 }) }))}
          />
        )}
        {rounds.length > 1 && (
          <Field id={`setup-round-name-${round.key}`} label={t('setup.roundName')}>
            <input
              id={`setup-round-name-${round.key}`}
              maxLength={60}
              value={round.name}
              onChange={(e) => update({ name: e.target.value })}
              className={inputClass}
            />
          </Field>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <Field id={`setup-when-${round.key}`} label={t('setup.when')}>
            <select
              id={`setup-when-${round.key}`}
              required
              value={round.serviceAt}
              onChange={(e) => update({ serviceAt: e.target.value, cutoffMinutes: null })}
              className={inputClass}
            >
              <option value="" disabled>
                —
              </option>
              {days.map((d) => (
                <optgroup key={d.date} label={d.label}>
                  {d.slots.map((s) => (
                    <option key={s.iso} value={s.iso}>
                      {d.label} · {s.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {clock && days.length === 0 && (
              <p className="text-sm text-muted-foreground">{scheduling.enabled ? t('setup.noTimes') : t('errors.scheduling_off')}</p>
            )}
            {err('when')}
          </Field>
          <Field id={`setup-closes-${round.key}`} label={t('setup.closes')}>
            <select
              id={`setup-closes-${round.key}`}
              required
              disabled={choices.length === 0}
              value={chosenCutoff ? String(chosenCutoff.minutes) : ''}
              onChange={(e) => update({ cutoffMinutes: Number(e.target.value) })}
              className={inputClass}
            >
              {choices.length === 0 && <option value="">—</option>}
              {choices.map((c) => (
                <option key={c.minutes} value={c.minutes}>
                  {t('setup.closesBefore', { minutes: c.minutes, time: bookedTimeLabel(c.at, tz, locale) })}
                </option>
              ))}
            </select>
            {err('closes')}
          </Field>
        </div>

        <MenuLimit
          menu={roundMenu(menu, chosenCutoff ? { service_at: round.serviceAt, cutoff_at: chosenCutoff.at } : null)}
          round={round}
          onChange={(patch) => update(patch)}
        />
        {err('menu')}

        {setup.party_enabled && (
          <div className="flex flex-wrap gap-2">
            {rounds.length < 10 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  const key = Math.max(...rounds.map((r) => r.key)) + 1;
                  setRounds((rs) => [...rs, newRound(key)]);
                  setActive(rounds.length);
                }}
              >
                {t('setup.addRound')}
              </Button>
            )}
            {rounds.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setRounds((rs) => rs.filter((_, i) => i !== active));
                  setActive(0);
                }}
              >
                {t('host.remove')}
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="space-y-4 rounded-2xl border border-border bg-card p-4 md:p-6">
        {companies.length > 0 && <CompanyPays companies={companies} company={company} department={department} onChange={setBill} />}
        {err('company')}
        <div className="grid gap-4 md:grid-cols-2">
          {/* The cap mode asks for the per-person budget beside its choice instead. */}
          {mode !== 'host_covers_per_person' && (
            <Field id="setup-budget-pp" label={company ? t('setup.budgetPerPerson') : `${t('setup.budgetPerPerson')} (${t('setup.optional')})`}>
              {budgetInput('setup-budget-pp', !!company)}
            </Field>
          )}
          <Field id="setup-budget-total" label={`${t('setup.budgetTotal')} (${t('setup.optional')})`}>
            <input id="setup-budget-total" type="number" inputMode="decimal" min="0.01" step="0.01" value={budgetTotal} onChange={(e) => setBudgetTotal(e.target.value)} className={inputClass} />
          </Field>
        </div>
        {err('budget') ?? (department?.limit != null && <p className="text-sm text-muted-foreground">{overAllowance(department.limit)}</p>)}

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">{t('setup.pickupPerson')}</legend>
          <Segmented<'me' | 'other'>
            value={pickupOther ? 'other' : 'me'}
            onChange={(v) => setPickupOther(v === 'other')}
            options={[
              { value: 'me', label: t('setup.pickupMe') },
              { value: 'other', label: t('setup.pickupOther') },
            ]}
          />
          {pickupOther && (
            <div className="grid gap-4 md:grid-cols-2">
              <Field id="setup-pickup-name" label={t('setup.pickupName')}>
                <input id="setup-pickup-name" required maxLength={60} value={pickupName} onChange={(e) => setPickupName(e.target.value)} className={inputClass} />
              </Field>
              <Field id="setup-pickup-email" label={t('setup.pickupEmail')}>
                <input id="setup-pickup-email" type="email" maxLength={254} value={pickupEmail} onChange={(e) => setPickupEmail(e.target.value)} className={inputClass} />
              </Field>
            </div>
          )}
          {err('pickup')}
        </fieldset>

        <Field id="setup-phone" label={t('setup.phone')}>
          <input id="setup-phone" type="tel" required minLength={7} maxLength={20} autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} className={inputClass} />
          {err('phone')}
        </Field>
        <Field id="setup-note" label={`${t('setup.note')} (${t('setup.optional')})`}>
          <textarea id="setup-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className="focus-ring w-full rounded-xl border border-border bg-card px-3 py-2 text-base" />
          {err('note')}
        </Field>
        {cardChoices ? (
          <PayChoices
            mode={payMode}
            onMode={setPayMode}
            atPickupLabel={channel === 'delivery' ? t('setup.payOnDelivery') : t('pay.modeAtPickup')}
            atPickup={setup.pay_at_pickup}
            capLabel={t('pay.modeHostCap', { amount: budgetPP ? formatMoney(Number(budgetPP)) : '…' })}
            capField={
              <Field id="setup-pay-cap" label={t('setup.budgetPerPerson')}>
                {budgetInput('setup-pay-cap', true)}
              </Field>
            }
            tipPercent={tipPercent}
            onTip={setTipPercent}
            hostShared={hostShared}
            onHostShared={setHostShared}
          />
        ) : (
          !company && <p className="text-sm font-medium">{channel === 'delivery' ? t('setup.payOnDelivery') : t('setup.payAtPickup')}</p>
        )}
        {payBlocked && (
          <p className="text-sm text-destructive" role="alert">
            {t('errors.pay_at_pickup_off')}
          </p>
        )}
        {err('pay')}
      </div>

      {err('form')}
      <div className="sticky bottom-0 z-10 -mx-4 border-t border-border bg-card/95 px-4 py-3 backdrop-blur md:static md:mx-0 md:border-0 md:bg-transparent md:p-0">
        <Button
          type="submit"
          fullWidth
          size="lg"
          loading={busy}
          disabled={busy || payBlocked || (channel === 'delivery' && !addressId)}
        >
          {t('setup.create')}
        </Button>
      </div>
    </form>
  );
}

/** "Bill to my company", as at checkout: which one, and for an account manager which department. */
function CompanyPays({
  companies,
  company,
  department,
  onChange,
}: {
  companies: GroupCompany[];
  company: GroupCompany | null;
  department: GroupCompany['departments'][number] | null;
  onChange: (choice: CompanyChoice | null) => void;
}) {
  const t = useTranslations('corporate.checkout');
  const usable = companies.filter((c) => !c.unusable);
  const choose = (c: GroupCompany | undefined) => onChange(c ? { companyId: c.id, departmentId: c.departmentId } : null);
  return (
    <div className="space-y-3">
      <label className={cn('flex min-h-touch items-center gap-3 text-sm font-medium', usable.length > 0 ? 'cursor-pointer' : 'text-muted-foreground')}>
        <input
          type="checkbox"
          role="switch"
          checked={!!company}
          disabled={usable.length === 0}
          aria-describedby={usable.length === 0 ? 'setup-company-why' : undefined}
          onChange={(e) => choose(e.target.checked ? usable[0] : undefined)}
          className="focus-ring h-5 w-5 shrink-0 accent-primary"
        />
        {t('billTo')}
      </label>
      {usable.length === 0 && (
        <ul id="setup-company-why" className="space-y-1 text-sm text-muted-foreground">
          {companies.map((c) => (
            <li key={c.id}>
              {companies.length > 1 && `${c.name}: `}
              {t(`unavailable.${c.unusable!}`)}
            </li>
          ))}
        </ul>
      )}
      {company && department && (
        <div className="grid gap-4 text-sm md:grid-cols-2">
          {companies.length > 1 ? (
            <Field id="setup-company" label={t('company')}>
              <select id="setup-company" value={company.id} onChange={(e) => choose(companies.find((c) => c.id === e.target.value))} className={inputClass}>
                {companies.map((c) => (
                  <option key={c.id} value={c.id} disabled={!!c.unusable}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <p className="break-words font-semibold">{company.name}</p>
          )}
          {company.departments.length > 1 ? (
            <Field id="setup-department" label={t('department', { name: department.name })}>
              <select
                id="setup-department"
                value={department.id}
                onChange={(e) => onChange({ companyId: company.id, departmentId: e.target.value })}
                className={inputClass}
              >
                {company.departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <p className="break-words">{t('department', { name: department.name })}</p>
          )}
        </div>
      )}
    </div>
  );
}

/** "How will people pay?" (money §19.6): the four ways, the group tip, who pays the shared costs. */
function PayChoices({
  mode,
  onMode,
  atPickupLabel,
  atPickup,
  capLabel,
  capField,
  tipPercent,
  onTip,
  hostShared,
  onHostShared,
}: {
  mode: GroupPayMode;
  onMode: (mode: GroupPayMode) => void;
  atPickupLabel: string;
  /** The branch takes pay at pickup for booked orders. */
  atPickup: boolean;
  capLabel: string;
  capField: React.ReactNode;
  tipPercent: number;
  onTip: (percent: number) => void;
  hostShared: boolean;
  onHostShared: (on: boolean) => void;
}) {
  const t = useTranslations('group');
  const modes: Array<{ value: GroupPayMode; label: string }> = [
    ...(atPickup ? [{ value: 'pay_at_pickup' as const, label: atPickupLabel }] : []),
    { value: 'each_pays', label: t('pay.modeEach') },
    { value: 'host_pays_all', label: t('pay.modeHostAll') },
    { value: 'host_covers_per_person', label: capLabel },
  ];
  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">{t('pay.modeTitle')}</legend>
        {modes.map((m) => (
          <label key={m.value} className="flex min-h-touch cursor-pointer items-center gap-3 rounded-xl border border-border px-3 py-2 text-sm has-[:checked]:border-primary">
            <input
              type="radio"
              name="group-pay-mode"
              value={m.value}
              checked={mode === m.value}
              onChange={() => onMode(m.value)}
              className="h-4 w-4 shrink-0 accent-primary"
            />
            {m.label}
          </label>
        ))}
      </fieldset>
      {mode === 'host_covers_per_person' && capField}
      {mode !== 'pay_at_pickup' && (
        <>
          <fieldset>
            <legend className="mb-2 text-sm font-medium">{t('pay.tipTitle')}</legend>
            <div className="flex flex-wrap gap-2">
              {TIP_CHOICES.map((p) => (
                <label key={p} className="cursor-pointer">
                  <input
                    type="radio"
                    name="group-pay-tip"
                    value={p}
                    checked={tipPercent === p}
                    onChange={() => onTip(p)}
                    className="peer sr-only"
                  />
                  <span className="inline-flex min-h-touch items-center gap-1.5 rounded-full border border-border px-4 text-sm font-medium peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                    {/* The chosen chip carries a tick, not only a colour. */}
                    {tipPercent === p && <Check className="h-4 w-4" aria-hidden />}
                    {p === 0 ? t('pay.tipNone') : t('pay.tipPercent', { percent: p })}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {mode !== 'host_pays_all' && (
            <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm">
              <input
                type="checkbox"
                role="switch"
                checked={hostShared}
                onChange={(e) => onHostShared(e.target.checked)}
                className="h-5 w-5 shrink-0 accent-primary"
              />
              {t('pay.hostShared')}
            </label>
          )}
          <p className="text-sm text-muted-foreground">{t('pay.splitNote')}</p>
        </>
      )}
    </div>
  );
}

/** "Whole menu / Only these": categories, then combos, then dishes, searchable. */
function MenuLimit({
  menu,
  round,
  onChange,
}: {
  menu: { categories: MenuCategory[]; items: MenuItem[]; combos: ComboRow[] };
  round: RoundDraft;
  onChange: (patch: Partial<RoundDraft>) => void;
}) {
  const t = useTranslations('group');
  const tAll = useTranslations();
  const [search, setSearch] = React.useState('');
  const q = search.trim().toLowerCase();
  const match = (name: string) => !q || name.toLowerCase().includes(q);
  const toggle = (list: 'itemIds' | 'comboIds' | 'categoryIds', id: string) =>
    onChange({ [list]: round[list].includes(id) ? round[list].filter((x) => x !== id) : [...round[list], id] });
  const groups: Array<{ list: 'categoryIds' | 'comboIds' | 'itemIds'; heading: string; rows: Array<{ id: string; name: string }> }> = [
    { list: 'categoryIds', heading: tAll('menu.categories'), rows: menu.categories.filter((c) => match(c.name)) },
    { list: 'comboIds', heading: tAll('storefront.combos.title'), rows: menu.combos.filter((c) => match(c.name)) },
    { list: 'itemIds', heading: tAll('menu.title'), rows: menu.items.filter((i) => match(i.name)) },
  ];
  return (
    <div className="space-y-3">
      <Segmented<'all' | 'some'>
        value={round.menuMode}
        onChange={(menuMode) => onChange({ menuMode })}
        options={[
          { value: 'all', label: t('setup.menuAll') },
          { value: 'some', label: t('setup.menuSome') },
        ]}
      />
      {round.menuMode === 'some' && (
        <div className="space-y-3">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('setup.search')}
            aria-label={t('setup.search')}
            className={inputClass}
          />
          <div className="max-h-80 space-y-4 overflow-y-auto rounded-xl border border-border p-3">
            {groups
              .filter((g) => g.rows.length > 0)
              .map((g) => (
                <fieldset key={g.list} className="space-y-1">
                  <legend className="text-sm font-semibold">{g.heading}</legend>
                  {g.rows.map((row) => (
                    <label key={row.id} className={cn('flex min-h-touch items-center gap-3 rounded-lg px-2 text-sm hover:bg-muted')}>
                      <input
                        type="checkbox"
                        checked={round[g.list].includes(row.id)}
                        onChange={() => toggle(g.list, row.id)}
                        className="h-4 w-4 accent-primary"
                      />
                      {row.name}
                    </label>
                  ))}
                </fieldset>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
