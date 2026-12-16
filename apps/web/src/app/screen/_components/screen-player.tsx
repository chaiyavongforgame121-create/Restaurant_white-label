'use client';

// The TV player (docs/phase2/wave2-ai-import-signage.md §4.3, §4.6). It talks to PostgREST with the
// publishable key only (no supabase-js, no session, no realtime): signage_pair_start for a code,
// signage_feed every 5 s while pairing and every 60 s after, with an etag so an unchanged answer is
// tiny. The last full feed is kept in localStorage and plays while offline.
import * as React from 'react';
import { UiLocaleProvider } from '@favornoms/ui';
import { DEFAULT_UI_LOCALE, type UiLocale } from '@favornoms/shared';
import { getSupabaseEnv } from '@favornoms/database/env';
import { publicBase } from '@favornoms/database/storefront-path';
import {
  FEED_KEY,
  SECRET_KEY,
  buildFrames,
  deviceLocale,
  isFullFeed,
  isSecret,
  newSecret,
  nextFrame,
  nextPollDelay,
  nextReloadAt,
  parseFeed,
  pickCopy,
  type FeedScreen,
  type Frame,
  type OnFeed,
  type PlayerPhase,
  type ScreenCopies,
} from './player-model';
import {
  BootView,
  FrameView,
  IdleSlide,
  MessageView,
  OfflineDot,
  PairingView,
  PausedView,
} from './slide-views';

/** With nothing scheduled, look at the schedule again this often. */
const IDLE_RECHECK_MS = 30000;
const RPC_TIMEOUT_MS = 15000;

type RpcResult = { ok: true; data: unknown } | { ok: false; message: string | null };

async function rpc(fn: 'signage_feed' | 'signage_pair_start', args: Record<string, unknown>): Promise<RpcResult> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  try {
    const { url, publishableKey } = getSupabaseEnv();
    const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${publishableKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(args),
      cache: 'no-store',
      signal: ctrl.signal,
    });
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) return { ok: true, data: body };
    const message = body && typeof body === 'object' ? (body as { message?: unknown }).message : null;
    return { ok: false, message: typeof message === 'string' ? message : null };
  } catch {
    return { ok: false, message: null };
  } finally {
    window.clearTimeout(timer);
  }
}

function randomSecret(): string {
  return newSecret(crypto.getRandomValues(new Uint8Array(32)));
}

/** The device secret, made once. With storage blocked it lasts this page load only. */
function loadSecret(): string {
  try {
    const saved = localStorage.getItem(SECRET_KEY);
    if (isSecret(saved)) return saved;
    const secret = randomSecret();
    localStorage.setItem(SECRET_KEY, secret);
    return secret;
  } catch {
    return randomSecret();
  }
}

function loadFeed(): OnFeed | null {
  try {
    const answer = parseFeed(JSON.parse(localStorage.getItem(FEED_KEY) ?? 'null'));
    return isFullFeed(answer) ? answer : null;
  } catch {
    return null;
  }
}

function saveFeed(feed: OnFeed | null) {
  try {
    if (feed) localStorage.setItem(FEED_KEY, JSON.stringify(feed));
    else localStorage.removeItem(FEED_KEY);
  } catch {
    // Storage full or blocked: the feed still plays until the next reload.
  }
}

interface Status {
  phase: PlayerPhase;
  feed: OnFeed | null;
  off: { screen: FeedScreen; branch: { name: string; logo_url: string | null } } | null;
  pairing: { code: string; expiresAt: number } | null;
  offline: boolean;
}

const BOOT: Status = { phase: 'boot', feed: null, off: null, pairing: null, offline: false };

const CSS = `
@keyframes fn-screen-in{from{opacity:0}to{opacity:1}}
.fn-screen-frame{animation:fn-screen-in .5s ease-out both}
@media (prefers-reduced-motion:reduce){.fn-screen-frame{animation:none}}
`;

export function ScreenPlayer({ copy: copies }: { copy: ScreenCopies }) {
  const [status, setStatus] = React.useState<Status>(BOOT);
  const [devLocale, setDevLocale] = React.useState<UiLocale>(DEFAULT_UI_LOCALE);
  const [play, setPlay] = React.useState<{ frame: Frame | null; seq: number }>({ frame: null, seq: 0 });

  // Read by timers, so kept outside render state as well.
  const feedRef = React.useRef<OnFeed | null>(null);
  const offlineRef = React.useRef(false);
  const offsetRef = React.useRef(0);
  const lastPollOkRef = React.useRef(false);
  const playRef = React.useRef(play);

  // The poll loop: one timer at a time, for the life of the page.
  React.useEffect(() => {
    setDevLocale(deviceLocale(navigator.languages));
    let stopped = false;
    let timer: number | undefined;
    const secret = loadSecret();
    let feed = loadFeed();
    let phase: PlayerPhase = feed ? 'playing' : 'boot';
    // The first answer after a load is always whole: it carries server_time for the clock.
    let wantWhole = true;

    const commit = (next: Partial<Status>) => {
      if (stopped) return;
      if ('feed' in next) feedRef.current = next.feed ?? null;
      if ('offline' in next) offlineRef.current = !!next.offline;
      setStatus((s) => ({ ...s, ...next }));
    };
    const schedule = (ms: number) => {
      if (!stopped) timer = window.setTimeout(() => void tick(), ms);
    };
    if (feed) commit({ phase, feed });

    const startPairing = async () => {
      const r = await rpc('signage_pair_start', { p_secret: secret });
      if (stopped) return;
      const answer = r.ok ? parseFeed(r.data) : null;
      if (answer?.state === 'pairing') {
        phase = 'pairing';
        commit({ phase, pairing: { code: answer.code, expiresAt: Date.parse(answer.expires_at) }, offline: false });
      } else if (answer?.state === 'paired') {
        // Claimed between the two calls: the feed answers for it now.
        return schedule(1000);
      } else {
        phase = !r.ok && r.message === 'signage_busy' ? 'busy' : 'no-network';
        commit({ phase, pairing: null, offline: phase === 'no-network' });
      }
      schedule(nextPollDelay(phase));
    };

    const tick = async () => {
      const r = await rpc('signage_feed', { p_secret: secret, p_etag: wantWhole ? null : (feed?.etag ?? null) });
      if (stopped) return;
      const answer = r.ok ? parseFeed(r.data) : null;
      if (!answer) {
        // Keep whatever is on screen; with nothing to show, ask for a network.
        lastPollOkRef.current = false;
        if (phase !== 'playing' && phase !== 'paused') phase = feed ? 'playing' : 'no-network';
        commit({ phase, offline: true });
        return schedule(nextPollDelay(phase));
      }
      lastPollOkRef.current = true;
      switch (answer.state) {
        case 'unknown':
          // Never paired, the code expired, or the screen was removed in the admin.
          feed = null;
          saveFeed(null);
          commit({ feed: null, off: null, offline: false });
          return startPairing();
        case 'pairing':
          feed = null;
          saveFeed(null);
          phase = 'pairing';
          commit({
            phase,
            feed: null,
            off: null,
            pairing: { code: answer.code, expiresAt: Date.parse(answer.expires_at) },
            offline: false,
          });
          break;
        case 'off':
          phase = 'paused';
          commit({ phase, off: { screen: answer.screen, branch: answer.branch }, pairing: null, offline: false });
          break;
        case 'on':
          if (isFullFeed(answer)) {
            feed = answer;
            wantWhole = false;
            saveFeed(answer);
            offsetRef.current = Date.parse(answer.server_time) - Date.now();
          } else if (feed?.etag !== answer.etag) {
            // "Unchanged" against a feed this page does not hold: ask for the whole one.
            wantWhole = true;
            return schedule(0);
          }
          phase = 'playing';
          commit({ phase, feed, off: null, pairing: null, offline: false });
          break;
        default:
          break;
      }
      schedule(nextPollDelay(phase));
    };

    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);

  const playing = status.phase === 'playing' && status.feed !== null;

  const currentFrames = React.useCallback(
    () => (feedRef.current ? buildFrames(feedRef.current, Date.now() + offsetRef.current, offlineRef.current) : []),
    [],
  );
  const advance = React.useCallback(() => {
    const prev = playRef.current;
    playRef.current = { frame: nextFrame(currentFrames(), prev.frame?.key ?? null), seq: prev.seq + 1 };
    setPlay(playRef.current);
  }, [currentFrames]);

  // New data reaches the frame on screen at once (sold out, prices) without restarting its time;
  // a frame that is no longer in the playlist gives way to the next one.
  React.useEffect(() => {
    const current = playRef.current;
    if (!playing) {
      if (current.frame) {
        playRef.current = { frame: null, seq: current.seq + 1 };
        setPlay(playRef.current);
      }
      return;
    }
    const same = current.frame ? currentFrames().find((f) => f.key === current.frame?.key) : undefined;
    if (!same) return advance();
    playRef.current = { frame: same, seq: current.seq };
    setPlay(playRef.current);
  }, [playing, status.feed, status.offline, advance, currentFrames]);

  // Each frame ends after its duration; with nothing scheduled, the schedule is read again.
  React.useEffect(() => {
    if (!playing) return;
    const t = window.setTimeout(advance, playRef.current.frame?.durationMs ?? IDLE_RECHECK_MS);
    return () => window.clearTimeout(t);
  }, [playing, play.seq, advance]);

  // Nightly reload at 04:00 branch time (new deploys, a fresh heap), only when the network is up.
  const timeZone = status.feed?.branch.timezone ?? 'UTC';
  React.useEffect(() => {
    let timer: number | undefined;
    const arm = () => {
      const now = Date.now() + offsetRef.current;
      timer = window.setTimeout(
        () => (lastPollOkRef.current ? window.location.reload() : arm()),
        Math.max(60000, nextReloadAt(now, timeZone) - now),
      );
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [timeZone]);

  // Keep the TV awake; the browser drops the lock whenever the page is hidden.
  React.useEffect(() => {
    if (!('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let stopped = false;
    const acquire = () => {
      if (document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      navigator.wakeLock
        .request('screen')
        .then((l) => {
          if (stopped) void l.release();
          else lock = l;
        })
        .catch(() => undefined);
    };
    acquire();
    document.addEventListener('visibilitychange', acquire);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', acquire);
      lock?.release().catch(() => undefined);
    };
  }, []);

  // Its own worker, scoped to /screen: it outranks the storefront's /sw.js (scope /) here only.
  React.useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/screen-sw.js', { scope: '/screen' }).catch(() => undefined);
  }, []);

  const screen = status.phase === 'paused' ? status.off?.screen : playing ? status.feed?.screen : null;
  const locale = screen?.locale ?? devLocale;
  const portrait = screen?.orientation === 'portrait';
  const copy = React.useMemo(() => pickCopy(copies, locale), [copies, locale]);
  const storageBase = React.useMemo(() => {
    try {
      return getSupabaseEnv().url;
    } catch {
      return '';
    }
  }, []);

  let view: React.ReactNode;
  const feed = status.feed;
  if (playing && feed) {
    const b = feed.branch;
    const orderUrl =
      typeof window !== 'undefined' && b.restaurant_slug && b.branch_slug
        ? `${window.location.origin}${publicBase(b.restaurant_slug, b.branch_slug, b.public_slug)}`
        : null;
    view = play.frame ? (
      <div key={play.frame.key} className="fn-screen-frame absolute inset-0">
        <FrameView
          frame={play.frame}
          feed={feed}
          copy={copy}
          locale={locale}
          orderUrl={orderUrl}
          storageBase={storageBase}
        />
      </div>
    ) : (
      <IdleSlide branch={b} />
    );
  } else if (status.phase === 'paused') {
    view = <PausedView branch={status.off?.branch ?? { name: '', logo_url: null }} copy={copy} />;
  } else if (status.phase === 'pairing' && status.pairing) {
    // The code lives 15 minutes; a wrong TV clock must not show nonsense.
    const minutes = Math.min(15, Math.max(1, Math.ceil((status.pairing.expiresAt - Date.now()) / 60000)));
    view = <PairingView code={status.pairing.code} minutes={minutes} copy={copy} />;
  } else if (status.phase === 'no-network') {
    view = <MessageView text={copy.needsInternet} icon="offline" />;
  } else if (status.phase === 'busy') {
    view = <MessageView text={copy.busy} icon="busy" />;
  } else {
    view = <BootView />;
  }

  // Swapped in portrait: the box is turned 90° inside a landscape TV (Android TV cannot rotate).
  const box: React.CSSProperties & Record<'--bw' | '--bh', string> = {
    '--bw': portrait ? '100vh' : '100vw',
    '--bh': portrait ? '100vw' : '100vh',
    fontSize: 'calc(min(100vw, 100vh) / 27)',
    ...(portrait
      ? { width: '100vh', height: '100vw', top: '50%', left: '50%', transform: 'translate(-50%, -50%) rotate(90deg)' }
      : { top: 0, right: 0, bottom: 0, left: 0 }),
  };

  return (
    // Above the root layout's cookie banner, install prompt and connection banner: nobody can
    // dismiss them on a TV. `dark`: house parts (DietaryBadge) take their dark-surface colours on
    // the black screen; the light ones put dark text on a dark tint there.
    <div lang={locale} className="dark fixed inset-0 z-[2147483000] cursor-none select-none overflow-hidden bg-black text-white">
      <style>{CSS}</style>
      <div className="absolute overflow-hidden" style={box}>
        <UiLocaleProvider locale={locale}>{view}</UiLocaleProvider>
        {status.offline && (playing || status.phase === 'paused') && <OfflineDot label={copy.offline} />}
      </div>
    </div>
  );
}
