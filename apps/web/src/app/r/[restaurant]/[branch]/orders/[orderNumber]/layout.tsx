import { RouteMessages } from '@/i18n/route-messages';

export default function OrderLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['corporate.order', 'courier', 'tracking']}>{children}</RouteMessages>;
}
