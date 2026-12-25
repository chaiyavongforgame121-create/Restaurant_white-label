import { RouteMessages } from '@/i18n/route-messages';

export default function SignInLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['auth']}>{children}</RouteMessages>;
}
