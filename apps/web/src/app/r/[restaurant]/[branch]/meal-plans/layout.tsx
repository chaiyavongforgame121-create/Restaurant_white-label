import { RouteMessages } from '@/i18n/route-messages';

export default function MealPlansLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['corporate.checkout', 'corporate.errors', 'mealPlans', 'orders.receipt']}>{children}</RouteMessages>;
}
