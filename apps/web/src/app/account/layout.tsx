import { RouteMessages } from '@/i18n/route-messages';

export default function PlatformAccountLayout({ children }: { children: React.ReactNode }) {
  return <RouteMessages namespaces={['help.account']}>{children}</RouteMessages>;
}
