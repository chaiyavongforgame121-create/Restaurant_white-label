import { RouteMessages } from '@/i18n/route-messages';

export default function GroupInviteLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['corporate.checkout', 'corporate.errors', 'corporate.order']}>{children}</RouteMessages>;
}
