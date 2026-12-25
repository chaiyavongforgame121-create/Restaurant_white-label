import { RouteMessages } from '@/i18n/route-messages';

/** Every diner opens this page, so it gets only the groups it reads, not whole feature namespaces. */
export default function CheckoutLayout({ children }: { children: React.ReactNode }) {
  return (
    <RouteMessages
      namespaces={['catering.err', 'corporate.checkout', 'corporate.errors', 'courier', 'mealPlans.creditLine']}
    >
      {children}
    </RouteMessages>
  );
}
