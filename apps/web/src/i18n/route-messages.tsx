import { getMessages } from 'next-intl/server';
import { AddMessages } from './add-messages';
import { pickMessages } from './sections';

/**
 * For a route folder's layout.tsx: the texts its client components read and the root layout does not
 * send. `namespaces` must be a literal list, because sections.test.tsx reads it from the source.
 */
export async function RouteMessages({ namespaces, children }: { namespaces: string[]; children: React.ReactNode }) {
  return <AddMessages messages={pickMessages(await getMessages(), namespaces)}>{children}</AddMessages>;
}
