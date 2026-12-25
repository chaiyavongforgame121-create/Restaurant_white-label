import { RouteMessages } from '@/i18n/route-messages';

export default function MyMealPlansLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['mealPlans']}>{children}</RouteMessages>;
}
