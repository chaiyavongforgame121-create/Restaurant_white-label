'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { formatMoney } from '@favornoms/shared';
import { Button, Sheet } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { Problem } from '../../meal-plans/_components/meal-plans-view';
import { useCorporateSave } from './corporate-client';
import { PAYMENT_METHODS, balanceOf, parseAmount, type InvoicePaymentMethod, type InvoiceRow } from './corporate-model';

/** A check, transfer, cash or card-reader payment of an invoice, all of it or a part. A payment by the card link records itself. */
export function RecordPaymentDialog({ branchId, invoice, currency, symbol, onClose, onDone }: {
  branchId: string;
  invoice: InvoiceRow;
  currency: string;
  symbol: string;
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const t = useTranslations('corporate');
  const { run, busy, error, setError } = useCorporateSave(branchId);
  const balance = balanceOf(invoice);
  const [amount, setAmount] = React.useState(balance.toFixed(2));
  const [method, setMethod] = React.useState<InvoicePaymentMethod>('check');
  const [reference, setReference] = React.useState('');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const value = parseAmount(amount, 0.01, 99_999_999);
    if (value === null) return setError(t('errors.amount'));
    if (value > balance) return setError(t('errors.over_balance'));
    if (await run('record_payment', { invoice_id: invoice.id, amount: value, method, reference })) {
      onDone(t('done.recorded', { amount: formatMoney(value, currency), number: invoice.number }));
    }
  };

  const title = `${t('actions.recordPayment')}: ${invoice.number}`;
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <form noValidate onSubmit={save} className="space-y-4 px-5 pb-8 pt-2 text-sm">
        <p>
          <span className="block font-semibold">{invoice.account_name}</span>
          {t('invoices.balance')}: <span className="tabular-nums">{formatMoney(balance, currency)}</span>
        </p>
        <Labeled label={`${t('actions.amount')} (${symbol})`} className="block">
          <input className={INPUT_CLS} inputMode="decimal" maxLength={11} value={amount} onChange={(e) => { setError(null); setAmount(e.target.value); }} />
        </Labeled>
        <Labeled label={t('actions.methodLabel')} className="block">
          <select className={INPUT_CLS} value={method} onChange={(e) => setMethod(e.target.value as InvoicePaymentMethod)}>
            {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{t(`actions.method.${m}`)}</option>)}
          </select>
        </Labeled>
        <Labeled label={t('actions.reference')} className="block">
          <input className={INPUT_CLS} maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} />
        </Labeled>
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{t('actions.recordPayment')}</Button>
      </form>
    </Sheet>
  );
}
