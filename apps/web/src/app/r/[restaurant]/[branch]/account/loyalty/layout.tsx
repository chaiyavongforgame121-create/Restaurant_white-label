import { RouteMessages } from '@/i18n/route-messages';

export default function LoyaltyLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['loyalty']}>{children}</RouteMessages>;
}
