'use client';

import * as React from 'react';
import { getBrowserClient } from '@favornoms/database/client';
import { CLICK_SESSION_KEY, consentFrom, isUuid } from '@/lib/link-click';

/**
 * Confirms a tracked-link click (docs/phase2/wave1-favorites-links-units.md §3.3). The /l/<code>
 * route sends a counted hit here with ?fnc=<click id>; a click counts only once this JavaScript
 * runs, which link previewers and most bots never do. Mounted once in the branch layout; renders
 * nothing and costs no request unless the URL carries fnc.
 */
export function LinkClickCapture() {
  React.useEffect(() => {
    const url = new URL(window.location.href);
    const id = url.searchParams.get('fnc');
    if (!isUuid(id)) return;
    url.searchParams.delete('fnc');
    // Next's App Router syncs native replaceState; other params (?t=) stay.
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    // The route set no cookie for a diner who rejected cookies: keep the click for this visit only.
    if (consentFrom(document.cookie) === 'reject') {
      try {
        sessionStorage.setItem(CLICK_SESSION_KEY, id);
      } catch {
        // Storage blocked: the click is still confirmed, just never attributed.
      }
    }
    // Off the critical path. Errors are ignored: an unconfirmed click just does not count.
    const run = () => {
      void getBrowserClient()
        .rpc('confirm_link_click' as never, { p_click_id: id } as never)
        .then(
          () => undefined,
          () => undefined,
        );
    };
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 4000 });
    else window.setTimeout(run, 1500);
  }, []);

  return null;
}
