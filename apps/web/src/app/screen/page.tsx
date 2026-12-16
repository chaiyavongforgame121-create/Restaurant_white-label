import type { Metadata } from 'next';
import en from '../../../messages/en/screen.json';
import es from '../../../messages/es/screen.json';
import vi from '../../../messages/vi/screen.json';
import th from '../../../messages/th/screen.json';
import { ScreenPlayer } from './_components/screen-player';

// The TV player (docs/phase2/wave2-ai-import-signage.md §4.6). Its words are imported here, not
// registered as a namespace: the root layout ships every registered namespace to every page.
export const metadata: Metadata = {
  title: { absolute: 'FavorNoms Screen' },
  robots: { index: false, follow: false },
};

export default function ScreenPage() {
  return <ScreenPlayer copy={{ en, es, vi, th }} />;
}
