'use client';

// "Bill to my company" on a pickup or delivery checkout (docs/phase2/wave5-corporate.md §11.1). The checkout keeps
// the choice; this file has what it needs of it: the split, the card, the summary's two lines, and the message of a
// refusal, which the group, catering and meal plan pages use too. place-order judges everything again.

import * as React from 'react';
import { useTranslations } from 'next-intl';
import {
  allowanceLeftOn,
  companyShare,
  deptLeftOn,
  dropSlots,
  formatMoney,
  utcToLocalInput,
  type ShareLimit,
} from '@favornoms/shared';
import type { CorporateCheckoutAccount, CorporateUnusable } from '@favornoms/database/queries';
import { Card, useUiLocale } from '@favornoms/ui';
import { clockLabel, dateLabel } from '../../meal-plans/_components/meal-plans-model';

/** The diner's choice, as place-order's `corporate` field takes it. */
export interface CompanyBill {
  accountId: string;
  /** Null: the address the diner gives. */
  officeId: string | null;
}

export interface CompanySplit {
  companyCents: number;
  /** What the diner's own card pays. */
  employeeCents: number;
  allowanceLeftCents: number;
  /** Why this company pays nothing of this order; null when it does pay. */
  unavailable: CorporateUnusable | NonNullable<ShareLimit> | null;
}

type Office = CorporateCheckoutAccount['offices'][number];

// Signed: a department's month can be below 0 after a credit.
const cents = (dollars: number) => Math.round(dollars * 100);

/** `day` is the order's day at the branch ('YYYY-MM-DD'): a booked order spends that day's allowance. */
export function companySplit(a: CorporateCheckoutAccount, totalCents: number, day: string): CompanySplit {
  const allowanceLeftCents = allowanceLeftOn(
    cents(a.allowance),
    a.spent_by_day.map((s) => ({ day: s.day, amountCents: cents(s.amount) })),
    day,
  );
  const { limitedBy, ...parts } = companyShare({
    totalCents,
    allowanceLeftCents,
    deptLeftCents: deptLeftOn(
      a.dept_monthly_budget === null ? null : cents(a.dept_monthly_budget),
      a.dept_spent_by_month.map((s) => ({ month: s.month, amountCents: cents(s.amount) })),
      day,
    ),
    creditLeftCents: cents(a.credit_left),
  });
  return { ...parts, allowanceLeftCents, unavailable: a.unusable ?? (parts.companyCents === 0 ? limitedBy : null) };
}

export interface BilledCompany {
  account: CorporateCheckoutAccount;
  office: Office | null;
  split: CompanySplit;
}

/**
 * The company that pays, from the diner's choice; null when none was chosen or the chosen one cannot pay for this order.
 * A pickup has no office: one picked before the diner switched from delivery is left out.
 */
export function billedCompany(
  accounts: readonly CorporateCheckoutAccount[],
  value: CompanyBill | null,
  totalCents: number,
  day: string,
  channel: string,
): BilledCompany | null {
  const account = value && accounts.find((a) => a.account_id === value.accountId);
  if (!account) return null;
  const split = companySplit(account, totalCents, day);
  if (split.unavailable) return null;
  const office = channel === 'delivery' ? account.offices.find((o) => o.id === value.officeId) : null;
  return { account, office: office ?? null, split };
}

/** The office takes deliveries at its own times only: they replace the checkout's time picker. */
export const hasDropTimes = (office: Office | null): boolean =>
  !!office && Object.values(office.drop_times).some((times) => times.length > 0);

const UNUSABLE = ['corporate_off', 'account_closed', 'account_paused', 'account_blocked'];
const LIMITS = ['allowance', 'department', 'credit'];
/** corporate_charge's words for the three limits. */
const LIMIT_CODES: Record<string, string> = {
  corporate_allowance: 'allowance',
  corporate_department_budget: 'department',
  corporate_credit_limit: 'credit',
};
const WORDED = [
  'corporate_budget_changed',
  'corporate_overage_card_only',
  'office_time_invalid',
  'corporate_not_member',
  'corporate_role',
  'over_allowance',
];

/**
 * The full message key of a refusal about company billing; null when the code is about something else.
 * `limitedBy` comes with corporate_nothing_left; over_allowance's sentence needs `{limit}`.
 */
export function companyErrorKey(code: string, limitedBy?: unknown): string | null {
  const reason = code === 'corporate_nothing_left' && LIMITS.includes(String(limitedBy)) ? String(limitedBy) : (LIMIT_CODES[code] ?? code);
  if (UNUSABLE.includes(reason) || LIMITS.includes(reason)) return `corporate.checkout.unavailable.${reason}`;
  if (WORDED.includes(code)) return `corporate.errors.${code}`;
  return /^(corporate|office|department)_/.test(code) ? 'corporate.errors.generic' : null;
}

interface Props {
  accounts: readonly CorporateCheckoutAccount[];
  value: CompanyBill | null;
  onChange: (value: CompanyBill | null) => void;
  channel: 'pickup' | 'delivery';
  /** The order as a company order: without the card service fee, which those never have. */
  totalCents: number;
  /** The order's day at the branch, 'YYYY-MM-DD'. */
  day: string;
  timezone: string;
  /** The checkout's own clock, so the server and the browser list the same times. */
  now: Date;
  /** Null: the branch takes no scheduled orders. */
  scheduling: { minLeadMinutes: number; maxDays: number } | null;
  /** The booked instant (ISO), '' for none. */
  bookedFor: string;
  onBook: (iso: string) => void;
  /** The diner can pay by card here now. */
  cardReady: boolean;
}

export function CompanyBillCard({ accounts, value, onChange, channel, totalCents, day, timezone, now, scheduling, bookedFor, onBook, cardReady }: Props) {
  const t = useTranslations('corporate.checkout');
  const locale = useUiLocale();
  const id = React.useId();
  const billed = billedCompany(accounts, value, totalCents, day, channel);
  const splits = accounts.map((account) => ({ account, split: companySplit(account, totalCents, day) }));
  const usable = splits.filter((s) => !s.split.unavailable);
  // Off: why the chosen company cannot pay, or why none can.
  const refused = billed ? [] : splits.filter((s) => s.split.unavailable && (usable.length === 0 || s.account.account_id === value?.accountId));

  return (
    <Card className="space-y-4 p-5">
      <label className={`flex min-h-touch items-center gap-3 text-sm font-medium ${usable.length > 0 ? 'cursor-pointer' : 'text-muted-foreground'}`}>
        <input
          type="checkbox"
          role="switch"
          checked={!!billed}
          disabled={usable.length === 0}
          aria-describedby={refused.length > 0 ? `${id}-why` : undefined}
          onChange={(e) => onChange(e.target.checked ? { accountId: usable[0]!.account.account_id, officeId: null } : null)}
          className="focus-ring h-5 w-5 shrink-0 accent-primary"
        />
        {t('billTo')}
      </label>

      {refused.length > 0 && (
        <ul id={`${id}-why`} className="space-y-1 text-sm text-muted-foreground">
          {refused.map(({ account, split }) => (
            <li key={account.account_id}>
              {accounts.length > 1 && `${account.account_name}: `}
              {t(`unavailable.${split.unavailable}`)}
            </li>
          ))}
        </ul>
      )}

      {billed && (
        <>
          {accounts.length > 1 && (
            <label className="block text-sm font-medium">
              {t('company')}
              <select
                value={billed.account.account_id}
                onChange={(e) => onChange({ accountId: e.target.value, officeId: null })}
                className="focus-ring mt-1 h-11 w-full rounded-xl border border-border bg-card px-3 text-base"
              >
                {splits.map(({ account, split }) => (
                  <option key={account.account_id} value={account.account_id} disabled={!!split.unavailable}>
                    {account.account_name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="space-y-1 text-sm">
            {accounts.length === 1 && <p className="break-words font-semibold">{billed.account.account_name}</p>}
            <p className="break-words">{t('department', { name: billed.account.department.name })}</p>
            <p className="tabular-nums">
              {t('allowanceLeft', { date: dateLabel(day, locale), amount: formatMoney(billed.split.allowanceLeftCents / 100) })}
            </p>
            {billed.split.employeeCents > 0 && (
              <p role="status" className={cardReady ? '' : 'font-medium text-warning'}>
                {cardReady ? t('restByCard') : t('restNoCard', { amount: formatMoney(billed.split.companyCents / 100) })}
              </p>
            )}
          </div>

          {channel === 'delivery' && billed.account.offices.length > 0 && (
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-semibold">{t('office')}</legend>
              {[...billed.account.offices, null].map((office) => {
                const selected = billed.office?.id === office?.id;
                return (
                  <label
                    key={office?.id ?? ''}
                    className={`flex min-h-touch cursor-pointer items-start gap-2 rounded-xl border p-3 text-sm transition ${
                      selected ? 'border-primary bg-primary/5' : 'border-border bg-card'
                    }`}
                  >
                    <input
                      type="radio"
                      name={`${id}-office`}
                      checked={selected}
                      onChange={() => onChange({ accountId: billed.account.account_id, officeId: office?.id ?? null })}
                      className="focus-ring mt-0.5 h-4 w-4 shrink-0 accent-primary"
                    />
                    <span className="min-w-0 break-words">
                      <span className="block font-semibold">{office ? office.name : t('otherAddress')}</span>
                      {office && (
                        <span className="block text-muted-foreground">
                          {[office.address.line1, office.address.line2, office.address.city].filter(Boolean).join(', ')}
                        </span>
                      )}
                      {office?.drop_point && <span className="block text-muted-foreground">{t('dropPoint', { place: office.drop_point })}</span>}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          )}

          {billed.office && hasDropTimes(billed.office) && (
            <DropTimeChips
              name={`${id}-drop`}
              // The branch takes no booking further ahead than its own limit.
              slots={
                scheduling
                  ? dropSlots(billed.office.drop_times, now.getTime(), timezone, scheduling.minLeadMinutes, Math.min(7, scheduling.maxDays))
                  : []
              }
              timezone={timezone}
              bookedFor={bookedFor}
              onBook={onBook}
            />
          )}
        </>
      )}
    </Card>
  );
}

function DropTimeChips({ name, slots, timezone, bookedFor, onBook }: {
  name: string;
  slots: readonly number[];
  timezone: string;
  bookedFor: string;
  onBook: (iso: string) => void;
}) {
  const t = useTranslations('corporate.checkout');
  const locale = useUiLocale();
  const days = new Map<string, { iso: string; time: string }[]>();
  for (const ms of slots) {
    const iso = new Date(ms).toISOString();
    const [date, time] = utcToLocalInput(iso, timezone).split('T') as [string, string];
    days.set(date, [...(days.get(date) ?? []), { iso, time }]);
  }
  return (
    <fieldset className="space-y-3">
      <legend className="mb-2 text-sm font-semibold">{t('dropTime')}</legend>
      {days.size === 0 && <p className="text-sm text-muted-foreground">{t('noDropTimes')}</p>}
      {[...days].map(([date, times]) => (
        <div key={date} role="group" aria-label={dateLabel(date, locale)}>
          <p aria-hidden className="mb-1 text-sm text-muted-foreground">{dateLabel(date, locale)}</p>
          <div className="flex flex-wrap gap-2">
            {times.map(({ iso, time }) => (
              <label key={iso} className="cursor-pointer">
                <input type="radio" name={name} checked={bookedFor === iso} onChange={() => onBook(iso)} className="peer sr-only" />
                <span className="inline-flex min-h-touch items-center rounded-full border border-border bg-card px-4 text-sm font-medium tabular-nums transition peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2">
                  {clockLabel(time, locale)}
                </span>
              </label>
            ))}
          </div>
        </div>
      ))}
    </fieldset>
  );
}

/** For the summary's list, under its total. */
export function CompanySplitLines({ split }: { split: CompanySplit }) {
  const t = useTranslations('corporate.checkout');
  return (
    <>
      <div className="flex items-center justify-between">
        <dt>{t('companyPays')}</dt>
        <dd className="tabular-nums">-{formatMoney(split.companyCents / 100)}</dd>
      </div>
      <div className="flex items-center justify-between font-semibold">
        <dt>{t('youPay')}</dt>
        <dd className="tabular-nums">{formatMoney(split.employeeCents / 100)}</dd>
      </div>
    </>
  );
}
