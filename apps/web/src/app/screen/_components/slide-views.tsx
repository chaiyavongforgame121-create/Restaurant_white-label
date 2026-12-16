'use client';

// What a TV shows (docs/phase2/wave2-ai-import-signage.md §4.6). Sizes are in em of a font size
// derived from the content box (--bw × --bh, swapped in portrait), so one layout fits any TV.
import * as React from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Loader2, WifiOff } from 'lucide-react';
import { boardRowsPerColumn, formatMoney, formatUnitPrice, type UiLocale } from '@favornoms/shared';
import { DietaryBadge } from '@favornoms/ui';
import {
  boardColumns,
  boardOptions,
  brandColor,
  fill,
  httpUrl,
  isCachedImage,
  pickText,
  type BoardRow,
  type FeedBranch,
  type FeedItem,
  type Frame,
  type OnFeed,
  type ScreenCopy,
} from './player-model';

type DietaryTag = React.ComponentProps<typeof DietaryBadge>['tag'];
const DIETARY_TAGS: readonly string[] = ['vegan', 'halal', 'spicy', 'gluten-free', 'new', 'chef-pick'];

/** A plain <img>, not next/image: the worker caches it and no Vercel image quota is spent. */
function Img({ src, className, alt = '' }: { src: string; className?: string; alt?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- see above
    <img
      src={src}
      alt={alt}
      className={className}
      crossOrigin={isCachedImage(src) ? 'anonymous' : undefined}
      decoding="async"
      draggable={false}
    />
  );
}

/** The branch logo, else the platform icon. */
export function Logo({ url, className }: { url: string | null | undefined; className?: string }) {
  return <Img src={httpUrl(url) ?? '/icon-192.png'} className={className} />;
}

function Qr({ url, label, className }: { url: string; label: string; className?: string }) {
  return (
    <div className={`flex items-center gap-[0.5em] ${className ?? ''}`}>
      <span className="max-w-[6em] text-right text-[0.8em] font-semibold leading-tight">{label}</span>
      <div className="rounded-[0.25em] bg-white p-[0.25em]">
        <QRCodeSVG value={url} level="M" marginSize={0} title={label} className="block h-[3.4em] w-[3.4em]" />
      </div>
    </div>
  );
}

export interface SlideProps {
  frame: Frame;
  feed: OnFeed;
  copy: ScreenCopy;
  locale: UiLocale;
  /** The storefront link for QR codes. */
  orderUrl: string | null;
  storageBase: string;
}

export function FrameView(props: SlideProps) {
  switch (props.frame.kind) {
    case 'menu_board':
      return <MenuBoardSlide {...props} />;
    case 'promo':
      return <PromoSlide {...props} />;
    case 'image':
      return <ImageSlide {...props} />;
    case 'youtube':
      return <YoutubeSlide {...props} />;
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function MenuBoardSlide({ frame, feed, copy, locale, orderUrl }: SlideProps) {
  if (frame.kind !== 'menu_board') return null;
  const c = frame.slide.content;
  const opts = boardOptions(c, feed.screen.orientation);
  const columns = Math.min(3, Math.max(1, Math.trunc(opts.columns) || 1));
  const perColumn = boardRowsPerColumn(opts);
  const tall = opts.showImages || opts.showDescriptions;
  const rowEm = tall ? 2.3 : 1.5;
  const title = str(c.title).trim();
  const qr = c.qr === true && orderUrl ? orderUrl : null;
  const showCalories = c.show_calories !== false;
  const anyCalories = showCalories && frame.page.some((s) => s.items.some((i) => i.calories !== null));
  // Every row has a fixed height, so a page boardPages sized always fits: rows + header + footer.
  const headerEm = qr ? 4.4 : title ? 2.6 : 0;
  const footerEm = anyCalories ? 1.6 : 0;
  const heightEm = perColumn * rowEm + headerEm + footerEm + 2;
  const widthEm = columns * 19 + (columns - 1) * 1.5 + 2;
  const fontSize = `min(calc(var(--bh) / ${heightEm.toFixed(2)}), calc(var(--bw) / ${widthEm.toFixed(2)}))`;
  const accent = brandColor(feed.branch.primary_color);
  const cols = boardColumns(frame.page, perColumn, columns);

  return (
    <div className="absolute inset-0 flex flex-col p-[1em]" style={{ fontSize }}>
      {(title || qr) && (
        <header className="flex items-center justify-between gap-[1em]" style={{ height: `${headerEm}em` }}>
          <h1 className="truncate font-display text-[1.9em] font-bold leading-tight">{title}</h1>
          {qr && <Qr url={qr} label={copy.scanToOrder} />}
        </header>
      )}
      <div
        className="grid min-h-0 flex-1 gap-x-[1.5em]"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {cols.map((rows, i) => (
          <ul key={i} className="min-w-0">
            {rows.map((row) => (
              <BoardRowView
                key={row.type === 'heading' ? `h:${row.category.id}` : row.item.id}
                row={row}
                rowEm={rowEm}
                showImages={!!opts.showImages}
                showDescriptions={!!opts.showDescriptions}
                showCalories={showCalories}
                accent={accent}
                copy={copy}
                locale={locale}
              />
            ))}
          </ul>
        ))}
      </div>
      {anyCalories && (
        <p className="flex items-end text-[0.6em] opacity-70" style={{ height: `${footerEm / 0.6}em` }}>
          {copy.calorieStatement}
        </p>
      )}
    </div>
  );
}

function BoardRowView({
  row,
  rowEm,
  showImages,
  showDescriptions,
  showCalories,
  accent,
  copy,
  locale,
}: {
  row: BoardRow;
  rowEm: number;
  showImages: boolean;
  showDescriptions: boolean;
  showCalories: boolean;
  accent: string;
  copy: ScreenCopy;
  locale: UiLocale;
}) {
  if (row.type === 'heading') {
    return (
      <li className="flex items-end overflow-hidden" style={{ height: `${rowEm}em` }}>
        <h2
          className="w-full truncate border-b-[0.08em] pb-[0.1em] text-[1.1em] font-bold uppercase leading-tight tracking-wide"
          // The brand colour only underlines: a dark one would vanish as text on black.
          style={{ borderColor: accent }}
        >
          {pickText(row.category.name, row.category.name_translations, locale)}
        </h2>
      </li>
    );
  }
  const item = row.item;
  const photo = showImages ? httpUrl(item.image_url) : null;
  const description = showDescriptions && item.description
    ? pickText(item.description, item.description_translations, locale)
    : '';
  const tags = item.dietary_tags.filter((t) => DIETARY_TAGS.includes(t)).slice(0, 3) as DietaryTag[];
  return (
    <li
      className={`flex items-center gap-[0.5em] overflow-hidden ${item.sold_out ? 'opacity-40' : ''}`}
      style={{ height: `${rowEm}em` }}
    >
      {showImages && (
        <div className="h-[1.9em] w-[1.9em] shrink-0 overflow-hidden rounded-[0.2em] bg-white/10">
          {photo && <Img src={photo} className="h-full w-full object-cover" />}
        </div>
      )}
      <div className="min-w-0 flex-1 leading-tight">
        <div className="flex min-w-0 items-center gap-[0.35em]">
          <span className="truncate font-semibold">{pickText(item.name, item.name_translations, locale)}</span>
          {tags.map((tag) => (
            <DietaryBadge
              key={tag}
              tag={tag}
              className="shrink-0 gap-[0.25em] px-[0.45em] py-[0.1em] text-[0.45em] [&_svg]:h-[1em] [&_svg]:w-[1em]"
            />
          ))}
        </div>
        {description && <p className="truncate text-[0.62em] opacity-75">{description}</p>}
      </div>
      <PriceCell item={item} showCalories={showCalories} copy={copy} />
    </li>
  );
}

function PriceCell({ item, showCalories, copy }: { item: FeedItem; showCalories: boolean; copy: ScreenCopy }) {
  const calories = showCalories && item.calories !== null ? fill(copy.calories, { count: Math.round(item.calories) }) : null;
  // One line: a second one would not fit a 1.5em row.
  return (
    <div className="flex shrink-0 items-baseline gap-[0.35em] tabular-nums leading-tight">
      {calories && <span className="text-[0.55em] opacity-70">{calories}</span>}
      {item.sold_out ? (
        <span className="text-[0.8em] font-semibold uppercase">{copy.soldOut}</span>
      ) : item.effective_price !== null ? (
        <>
          {item.sale_label && (
            <span className="rounded-[0.2em] bg-white/15 px-[0.3em] text-[0.5em] font-semibold">{item.sale_label}</span>
          )}
          <s className="text-[0.65em] opacity-60">{formatUnitPrice(item.price)}</s>
          <span className="font-bold">{formatUnitPrice(item.effective_price)}</span>
        </>
      ) : (
        <span className="font-bold">{formatUnitPrice(item.price)}</span>
      )}
    </div>
  );
}

function storageUrl(base: string, path: unknown): string | null {
  return typeof path === 'string' && path ? `${base}/storage/v1/object/public/signage/${path}` : null;
}

function promoOff(promo: unknown, copy: ScreenCopy): string | null {
  if (!promo || typeof promo !== 'object') return null;
  const { kind, value } = promo as { kind?: unknown; value?: unknown };
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (kind === 'percent') return fill(copy.percentOff, { value: String(n) });
  if (kind === 'fixed') return fill(copy.amountOff, { amount: formatMoney(n) });
  return null;
}

export function PromoSlide({ frame, feed, copy, orderUrl, storageBase }: SlideProps) {
  const c = frame.slide.content;
  const image = storageUrl(storageBase, c.image_path);
  const promo = c.promo && typeof c.promo === 'object' ? (c.promo as { code?: unknown }) : null;
  const code = typeof promo?.code === 'string' ? promo.code : null;
  const off = promoOff(promo, copy);
  const accent = brandColor(feed.branch.primary_color);
  const portrait = feed.screen.orientation === 'portrait';
  return (
    <div className={`absolute inset-0 flex ${portrait ? 'flex-col' : 'flex-row'}`}>
      {image && (
        <div className={portrait ? 'h-1/2 w-full' : 'h-full w-1/2'}>
          <Img src={image} className="h-full w-full object-cover" />
        </div>
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col justify-center gap-[0.6em] p-[1.5em]">
        {/* Clamped so an 80-character title and a 200-character body never push the code off screen. */}
        <h1 className="line-clamp-3 break-words font-display text-[2.4em] font-bold leading-tight">{str(c.title)}</h1>
        {str(c.body) && <p className="line-clamp-4 break-words text-[1.2em] leading-snug opacity-90">{str(c.body)}</p>}
        {(off || code) && (
          <div className="flex flex-wrap items-center gap-[0.5em]">
            {off && (
              <span className="rounded-[0.3em] px-[0.5em] py-[0.15em] text-[1.4em] font-bold" style={{ background: accent }}>
                {off}
              </span>
            )}
            {code && (
              <span className="rounded-[0.3em] border-[0.08em] border-dashed border-white/70 px-[0.5em] py-[0.15em] text-[1.2em] font-semibold">
                {fill(copy.promoCode, { code })}
              </span>
            )}
          </div>
        )}
        {c.qr === true && orderUrl && <Qr url={orderUrl} label={copy.scanToOrder} className="absolute bottom-[1em] right-[1em]" />}
      </div>
    </div>
  );
}

export function ImageSlide({ frame, storageBase }: SlideProps) {
  const src = storageUrl(storageBase, frame.slide.content.image_path);
  if (!src) return null;
  const fit = frame.slide.content.fit === 'contain' ? 'object-contain' : 'object-cover';
  return <Img src={src} className={`absolute inset-0 h-full w-full ${fit}`} />;
}

export function YoutubeSlide({ frame }: SlideProps) {
  const id = str(frame.slide.content.video_id);
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return (
    <iframe
      title="YouTube"
      src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&controls=0&loop=1&playlist=${id}&playsinline=1`}
      allow="autoplay; encrypted-media; picture-in-picture"
      referrerPolicy="strict-origin-when-cross-origin"
      className="absolute inset-0 h-full w-full border-0"
    />
  );
}

/** Nothing scheduled now, or no playlist: the logo. */
export function IdleSlide({ branch }: { branch: Pick<FeedBranch, 'name' | 'logo_url'> }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-[0.8em] p-[2em] text-center">
      <Logo url={branch.logo_url} className="max-h-[8em] max-w-[16em] object-contain" />
      {branch.name && <p className="font-display text-[1.6em] font-semibold">{branch.name}</p>}
    </div>
  );
}

export function PausedView({ branch, copy }: { branch: { name: string; logo_url: string | null }; copy: ScreenCopy }) {
  return (
    <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-[0.8em] p-[2em] text-center">
      <Logo url={branch.logo_url} className="max-h-[7em] max-w-[14em] object-contain" />
      {branch.name && <p className="font-display text-[1.4em] font-semibold">{branch.name}</p>}
      <p className="text-[1em] opacity-70">{copy.paused}</p>
    </div>
  );
}

export function PairingView({ code, minutes, copy }: { code: string; minutes: number; copy: ScreenCopy }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-[0.7em] p-[2em] text-center">
      <Logo url={null} className="h-[3em] w-[3em] rounded-[0.6em]" />
      <h1 className="font-display text-[1.8em] font-bold">{copy.pairTitle}</h1>
      <p className="max-w-[28em] text-[1em] opacity-80">{copy.pairStep}</p>
      <p className="font-mono text-[4.5em] font-bold tabular-nums tracking-[0.15em]">
        {code.slice(0, 3)}&thinsp;{code.slice(3)}
      </p>
      <p className="text-[0.8em] opacity-60">{fill(copy.pairExpires, { minutes })}</p>
    </div>
  );
}

export function MessageView({ text, icon }: { text: string; icon: 'offline' | 'busy' }) {
  const Icon = icon === 'offline' ? WifiOff : Loader2;
  return (
    <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-[0.8em] p-[2em] text-center">
      <Icon className={`h-[2.5em] w-[2.5em] opacity-70 ${icon === 'busy' ? 'motion-safe:animate-spin' : ''}`} aria-hidden />
      <p className="max-w-[24em] text-[1.2em]">{text}</p>
    </div>
  );
}

export function BootView() {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-[1em]">
      <Logo url={null} className="h-[3.5em] w-[3.5em] rounded-[0.7em]" />
      <Loader2 className="h-[1.5em] w-[1.5em] opacity-60 motion-safe:animate-spin" aria-hidden />
    </div>
  );
}

export function OfflineDot({ label }: { label: string }) {
  return (
    <div className="absolute bottom-[0.6em] left-[0.6em] z-10 flex items-center gap-[0.3em] rounded-full bg-black/60 px-[0.5em] py-[0.15em] text-[0.5em]">
      <span className="h-[0.6em] w-[0.6em] rounded-full bg-amber-400" aria-hidden />
      {label}
    </div>
  );
}

