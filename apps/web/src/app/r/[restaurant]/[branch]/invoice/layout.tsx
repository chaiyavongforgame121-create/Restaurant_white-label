import { RouteMessages } from '@/i18n/route-messages';

export default function InvoiceLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['corporate']}>{children}</RouteMessages>;
}
