import { RouteMessages } from '@/i18n/route-messages';

export default function OrdersLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['orders']}>{children}</RouteMessages>;
}
