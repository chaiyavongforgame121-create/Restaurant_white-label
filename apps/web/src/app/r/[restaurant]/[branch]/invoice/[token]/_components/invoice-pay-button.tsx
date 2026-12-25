'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { CreditCard, Printer } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { payCorporateInvoice } from '@favornoms/database/queries';
import { Button } from '@favornoms/ui';

const PAY_ERRORS: Record<string, string> = {
  payment_in_progress: 'invoice.payInProgress',
  rate_limited: 'manageErrors.rate_limited',
};

/** Asks for a pay link for what is still owed, and goes to its page. */
export function InvoicePayButton({ token }: { token: string }) {
  const t = useTranslations('corporate');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Back from the pay page can show this page as it was left, still busy.
  React.useEffect(() => {
    const back = (e: PageTransitionEvent) => e.persisted && setBusy(false);
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, []);

  const pay = async () => {
    setBusy(true);
    setError(null);
    const { data, code } = await payCorporateInvoice(getBrowserClient(), token);
    // Busy until the browser has left: another tap would make another link.
    if (data) return window.location.assign(data.pay_path);
    // Paid or voided since this page was made: show it as it is now.
    if (code === 'nothing_due') return window.location.reload();
    setBusy(false);
    setError(t(PAY_ERRORS[code] ?? 'invoice.payError'));
  };

  return (
    <div className="space-y-2">
      <Button size="lg" leftIcon={<CreditCard className="h-5 w-5" />} loading={busy} onClick={pay}>{t('invoice.payCard')}</Button>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </div>
  );
}

// Paper gets the .print-sheet alone, in black: the storefront's header and tabs have no print rules of their own.
const PRINT_CSS = `@media print {
  body { background: #fff !important; }
  body :not(:has(.print-sheet)):not(.print-sheet):not(.print-sheet *) { display: none !important; }
  .print-sheet, .print-sheet * { color: #000 !important; background: transparent !important; }
}`;

export function PrintButton({ label }: { label: string }) {
  return (
    <>
      <Button variant="soft" size="lg" className="print:hidden" leftIcon={<Printer className="h-5 w-5" />} onClick={() => window.print()}>
        {label}
      </Button>
      <style>{PRINT_CSS}</style>
    </>
  );
}
