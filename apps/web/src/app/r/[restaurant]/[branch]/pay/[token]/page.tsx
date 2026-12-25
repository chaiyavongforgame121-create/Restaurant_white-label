import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { FUNCTION_REGION_QUERY, getSupabaseEnv } from '@favornoms/database/env';
import { getServerClient } from '@favornoms/database/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant } from '@/lib/tenant';
import { PayView } from './_components/pay-view';
import { isPayLinkToken, parsePayLinkView, type PayLinkView } from './_components/pay-model';

export const dynamic = 'force-dynamic';

// A pay link is a bearer URL: never in a search index.
export const metadata: Metadata = { robots: { index: false } };

interface Props {
  params: Promise<{ restaurant: string; branch: string; token: string }>;
}

/** pay-link's `view` (no write, no rate-limit row). A 404 is an unknown link; anything else failed. */
async function loadView(token: string, accessToken: string | null): Promise<{ view: PayLinkView | null; failed: boolean }> {
  const { url, publishableKey } = getSupabaseEnv();
  try {
    const res = await fetch(`${url}/functions/v1/pay-link?${FUNCTION_REGION_QUERY}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        apikey: publishableKey,
        // The diner's session only matters to a link that must save the card (requires_sign_in).
        Authorization: `Bearer ${accessToken ?? publishableKey}`,
      },
      body: JSON.stringify({ action: 'view', token }),
    });
    if (res.status === 404) return { view: null, failed: false };
    if (!res.ok) {
      console.error('[pay] view failed', res.status);
      return { view: null, failed: true };
    }
    return { view: parsePayLinkView(await res.json()), failed: false };
  } catch (err) {
    console.error('[pay] view failed', (err as Error)?.message);
    return { view: null, failed: true };
  }
}

/** /pay/{token} (money core §10.1). Public: no sign-in gate; the link itself is the key. */
export default async function PayPage({ params }: Props) {
  const { restaurant, branch, token } = await params;
  if (!isPayLinkToken(token)) notFound();
  const tenant = await resolveTenant(restaurant, branch);
  const supabase = await getServerClient();
  // No network: the cookie's token is forwarded, and pay-link checks it.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const [loaded, status] = await Promise.all([
    loadView(token, session?.access_token ?? null),
    // Cached for the render; gives the branch's time zone for a due date.
    resolveStorefrontStatus(tenant.branch.id),
  ]);
  return (
    <PayView
      token={token}
      base={storefrontBase(tenant)}
      view={loaded.view}
      loadFailed={loaded.failed}
      signedIn={!!session}
      timeZone={status.known ? status.timezone : null}
      features={status.features ?? {}}
      renderedAt={Date.now()}
    />
  );
}
