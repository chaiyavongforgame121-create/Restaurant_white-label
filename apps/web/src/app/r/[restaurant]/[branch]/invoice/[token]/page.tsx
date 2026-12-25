import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { createTranslator, NextIntlClientProvider, type AbstractIntlMessages } from 'next-intl';
import { getCorporateInvoice } from '@favornoms/database/queries';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { DEFAULT_UI_LOCALE, isUiLocale } from '@favornoms/shared';
import { messagesFor } from '@/i18n/messages';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { InvoiceDocument } from './_components/invoice-document';
import { InvoicePayButton, PrintButton } from './_components/invoice-pay-button';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string; token: string }>;
  searchParams: Promise<{ lang?: string | string[] }>;
}

const readInvoice = cache(async (token: string) => {
  if (!/^[0-9a-f]{64}$/.test(token)) notFound();
  const { data, code } = await getCorporateInvoice(await getServerClient(), token);
  if (code !== null) throw new Error(`corporate_invoice_view: ${code}`);
  return data ?? notFound();
});

/** The invoice in its company's language; `?lang=` picks another. */
async function load({ params, searchParams }: Props) {
  const { restaurant, branch, token } = await params;
  const invoice = await readInvoice(token);
  const [tenant, { lang }] = await Promise.all([resolveTenant(restaurant, branch), searchParams]);
  // Another branch's invoice is not this storefront's to show.
  if (invoice.branch.storefront_path !== storefrontBase(tenant)) notFound();
  const locale = [lang, invoice.language].find(isUiLocale) ?? DEFAULT_UI_LOCALE;
  const corporate = messagesFor(locale).corporate as AbstractIntlMessages;
  const t = createTranslator({ locale, messages: { corporate }, namespace: 'corporate' }) as unknown as React.ComponentProps<typeof InvoiceDocument>['t'];
  return { token, invoice, tenant, locale, corporate, t };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { invoice, t } = await load(props);
  // The link is the key: never in a search index. The title names the PDF.
  return { title: t('invoice.title', { number: invoice.number }), robots: { index: false } };
}

/**
 * /invoice/{token} (docs/phase2/wave5-corporate.md §11.4). Public: a company's bookkeeper has no account here. Not behind
 * the feature switch: an invoice stays payable after a restaurant stops billing companies.
 */
export default async function InvoicePage(props: Props) {
  const { token, invoice, tenant, locale, corporate, t } = await load(props);
  const { timezone } = await resolveStorefrontStatus(tenant.branch.id);
  return (
    <div lang={locale} className="container max-w-4xl space-y-4 py-6 print:max-w-none print:p-0">
      <NextIntlClientProvider locale={locale} messages={{ corporate }}>
        <div className="flex flex-wrap items-start gap-3 print:hidden">
          {invoice.can_pay && <InvoicePayButton token={token} />}
          <PrintButton label={t('invoice.print')} />
        </div>
      </NextIntlClientProvider>
      <InvoiceDocument invoice={invoice} t={t} locale={locale} timeZone={timezone} store={storefrontNames(tenant).full} />
    </div>
  );
}
