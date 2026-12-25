import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { storefrontBase } from '@favornoms/database/storefront-path';
import { resolveStorefrontStatus, resolveTenant, storefrontNames } from '@/lib/tenant';
import { CompanyView } from './_components/company-view';

export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ restaurant: string; branch: string }>;
  searchParams: Promise<{ invite?: string | string[] }>;
}

export async function generateMetadata(): Promise<Metadata> {
  // The address can hold an invite: never in a search index.
  return { title: (await getTranslations('corporate'))('portal.title'), robots: { index: false } };
}

/** The company portal (docs/phase2/wave5-corporate.md §11.3): members see what their role allows, decided by corporate_portal. */
export default async function CompanyPage({ params, searchParams }: Props) {
  const [{ restaurant, branch }, { invite }] = await Promise.all([params, searchParams]);
  const tenant = await resolveTenant(restaurant, branch);
  // A preview feature: off at every branch but the demo store's.
  const status = await resolveStorefrontStatus(tenant.branch.id);
  if (status.features?.corporate !== true) notFound();
  return (
    <CompanyView
      base={storefrontBase(tenant)}
      branchId={tenant.branch.id}
      store={storefrontNames(tenant).full}
      timezone={status.timezone}
      invite={typeof invite === 'string' && invite ? invite : null}
    />
  );
}
