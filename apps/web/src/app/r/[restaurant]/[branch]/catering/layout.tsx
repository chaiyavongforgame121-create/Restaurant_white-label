import { RouteMessages } from '@/i18n/route-messages';

export default function CateringLayout({ children }: { children: React.ReactNode }) {
  return (
    <RouteMessages
      namespaces={['catering', 'corporate.checkout', 'corporate.errors', 'orders.receipt', 'tracking.closed.reasons']}
    >
      {children}
    </RouteMessages>
  );
}
