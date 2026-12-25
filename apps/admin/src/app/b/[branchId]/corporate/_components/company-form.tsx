'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { UI_LOCALES, UI_LOCALE_NAMES, type Cadence, type UiLocale } from '@favornoms/shared';
import { Button, Sheet, cn } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { parseWhole } from '../../catering/_components/quote-model';
import { Problem } from '../../meal-plans/_components/meal-plans-view';
import { useCorporateSave } from './corporate-client';
import { isEmail, parseAmount, type Account } from './corporate-model';

const TERMS = { net: 90, grace: 60, credit: 100_000 };

/** A company's name, contact and terms. Without `account`, a new company with its first department. */
export function CompanyForm({ branchId, account, symbol, onClose, onSaved }: {
  branchId: string;
  account: Account | null;
  symbol: string;
  onClose: () => void;
  onSaved: (accountId: string) => void;
}) {
  const t = useTranslations('corporate');
  const { run, busy, error, setError } = useCorporateSave(branchId);
  const [form, setForm] = React.useState(() => ({
    name: account?.name ?? '',
    legalName: account?.legal_name ?? '',
    billingEmail: account?.billing_email ?? '',
    billingAddress: account?.billing_address ?? '',
    taxId: account?.tax_id ?? '',
    language: account?.language ?? ('en' as UiLocale),
    creditLimit: account ? String(account.credit_limit) : '',
    netTerms: String(account?.net_terms_days ?? 15),
    graceDays: String(account?.grace_days ?? 0),
    cadence: account?.cadence ?? ('monthly' as Cadence),
    notes: account?.notes ?? '',
    firstDepartment: '',
  }));
  const set = (patch: Partial<typeof form>) => {
    setError(null);
    setForm((f) => ({ ...f, ...patch }));
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const email = form.billingEmail.trim();
    const credit_limit = parseAmount(form.creditLimit, 0, TERMS.credit);
    const net_terms_days = parseWhole(form.netTerms, 0, TERMS.net);
    const grace_days = parseWhole(form.graceDays, 0, TERMS.grace);
    if (!form.name.trim()) return setError(t('errors.name'));
    if (!isEmail(email)) return setError(t('errors.email', { value: email || '—' }));
    if (credit_limit === null) return setError(t('errors.creditLimit', { max: TERMS.credit }));
    if (net_terms_days === null || grace_days === null) return setError(t('errors.days', { net: TERMS.net, grace: TERMS.grace }));
    const fields = {
      name: form.name.trim(), legal_name: form.legalName, billing_email: email, billing_address: form.billingAddress, tax_id: form.taxId,
      language: form.language, credit_limit, net_terms_days, grace_days, cadence: form.cadence, notes: form.notes,
    };
    if (account) {
      if (await run('update_account', { account_id: account.id, ...fields })) onSaved(account.id);
    } else {
      const made = await run('create_account', { ...fields, first_department: form.firstDepartment });
      if (made) onSaved(made.account_id);
    }
  };

  const text = (key: 'name' | 'legalName' | 'taxId' | 'firstDepartment', maxLength: number, placeholder?: string) => (
    <Labeled label={t(`form.${key}`)}>
      <input className={INPUT_CLS} maxLength={maxLength} placeholder={placeholder} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </Labeled>
  );
  const area = (key: 'billingAddress' | 'notes', maxLength: number) => (
    <Labeled label={t(`form.${key}`)} className="block sm:col-span-2">
      <textarea className={cn(INPUT_CLS, 'h-auto py-2')} rows={2} maxLength={maxLength} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </Labeled>
  );
  const days = (key: 'netTerms' | 'graceDays', max: number) => (
    <Labeled label={t(`form.${key}`)}>
      <input className={INPUT_CLS} type="number" inputMode="numeric" min={0} max={max} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </Labeled>
  );

  const title = t(account ? 'form.editTitle' : 'list.add');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title} className="md:max-w-2xl">
      <form noValidate onSubmit={save} className="space-y-5 px-5 pt-2">
        <div className="grid items-end gap-4 sm:grid-cols-2">
          {text('name', 80)}
          {text('legalName', 120)}
          <Labeled label={t('form.billingEmail')}>
            <input className={INPUT_CLS} type="email" autoComplete="off" maxLength={254} value={form.billingEmail} onChange={(e) => set({ billingEmail: e.target.value })} />
          </Labeled>
          {text('taxId', 40)}
          {area('billingAddress', 300)}
          <Labeled label={t('form.language')}>
            <select className={INPUT_CLS} value={form.language} onChange={(e) => set({ language: e.target.value as UiLocale })}>
              {UI_LOCALES.map((l) => <option key={l} value={l}>{UI_LOCALE_NAMES[l]}</option>)}
            </select>
          </Labeled>
          <Labeled label={t('form.cadence')}>
            <select className={INPUT_CLS} value={form.cadence} onChange={(e) => set({ cadence: e.target.value as Cadence })}>
              <option value="monthly">{t('form.monthly')}</option>
              <option value="weekly">{t('form.weekly')}</option>
            </select>
          </Labeled>
          <Labeled label={`${t('form.creditLimit')} (${symbol})`}>
            <input className={INPUT_CLS} inputMode="decimal" maxLength={9} value={form.creditLimit} onChange={(e) => set({ creditLimit: e.target.value })} />
          </Labeled>
          {!account && text('firstDepartment', 60, t('form.firstDepartmentHint'))}
          {days('netTerms', TERMS.net)}
          {days('graceDays', TERMS.grace)}
          {area('notes', 1000)}
        </div>
        <div className="sticky bottom-0 -mx-5 space-y-3 border-t border-border bg-card px-5 pb-safe pt-4">
          {error && <Problem>{error}</Problem>}
          <div className="grid grid-cols-2 gap-3 pb-4">
            <Button variant="ghost" type="button" disabled={busy} onClick={onClose}>{t('form.cancel')}</Button>
            <Button type="submit" loading={busy}>{t('form.save')}</Button>
          </div>
        </div>
      </form>
    </Sheet>
  );
}
