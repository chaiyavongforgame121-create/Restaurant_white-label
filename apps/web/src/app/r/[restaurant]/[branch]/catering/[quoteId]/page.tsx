import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getCorporateCheckoutContext } from '@favornoms/database/queries';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import type { CateringQuote } from '../_components/catering-model';
import { CateringQuoteView } from '../_components/catering-quote-view';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Props {
  params: Promise<{ restaurant: string; branch: string; quoteId: string }>;
  /** `?v=<n>`: an older version the restaurant sent. */
  searchParams: Promise<{ v?: string | string[] }>;
}

/** One event: its quote, accepting it, and paying for it (wave4-catering-meal-plans.md §9.2). */
export default async function CateringQuotePage({ params, searchParams }: Props) {
  const { restaurant, branch, quoteId } = await params;
  const { v } = await searchParams;
  if (!UUID.test(quoteId)) notFound();
  const tenant = await resolveTenant(restaurant, branch);
  const base = storefrontBase(tenant);
  const signIn = `${base}/sign-in?next=${encodeURIComponent(`${base}/catering/${quoteId}`)}`;
  const supabase = await getServerClient();
  // The session is a cookie read; get_my_catering_quote is what checks whose quote it is.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) {
    // Signed in, the RPC answers feature_off. Signed out nobody has asked yet, and there may be nothing to sign in for.
    if ((await resolveStorefrontStatus(tenant.branch.id)).features?.catering !== true) notFound();
    redirect(signIn);
  }
  const [{ data, error }, company] = await Promise.all([
    supabase.rpc('get_my_catering_quote', {
      p_quote_id: quoteId,
      p_version: typeof v === 'string' && /^\d{1,2}$/.test(v) ? Number(v) : undefined,
    }),
    resolveStorefrontStatus(tenant.branch.id).then(({ features }) =>
      features?.corporate === true ? getCorporateCheckoutContext(supabase, tenant.branch.id) : null,
    ),
  ]);
  if (error) {
    if (error.message === 'auth_required') redirect(signIn);
    if (error.message === 'not_found' || error.message === 'feature_off') notFound();
    throw error;
  }
  const quote = data as unknown as CateringQuote;
  if (quote.branch_id !== tenant.branch.id) notFound();

  return (
    <CateringQuoteView
      base={base}
      quote={quote}
      restaurant={{ name: storefrontNames(tenant).full, address: tenant.branch.address, logoUrl: tenant.logoUrl ?? null }}
      // An employee bills only their own orders; a failed read offers no company.
      companies={(company?.data?.accounts ?? []).filter((a) => a.role !== 'employee')}
    />
  );
}
