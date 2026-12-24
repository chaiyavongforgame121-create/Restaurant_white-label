'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  Check, Clock, Copy, Hourglass, Link2, Star, Tag, TicketPercent, Truck, UserPlus, type LucideIcon,
} from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { Badge, Button, Card, copyText } from '@favornoms/ui';
import { DRAFTABLE, formatMetric, type LangText, type MetricFormat } from '../_lib/insight-text';

/** How a figure moved after an action was done, as SQL judged it. */
export interface Outcome {
  before: number | null;
  after: number | null;
  verdict: 'improved' | 'flat' | 'worse' | 'unknown';
}

export interface InsightAction {
  id: string;
  kind: string;
  metric: string;
  text: { title?: LangText; why?: LangText };
  status: 'suggested' | 'drafted' | 'done' | 'dismissed' | 'expired';
  draft_ref: { table: 'promos' | 'happy_hours' | 'marketing_links'; code?: string } | null;
  /** The day it was done, written by the server; null until then. */
  doneOn: string | null;
  outcome: Outcome | null;
}

const ICONS: Record<string, LucideIcon> = {
  promo_percent: TicketPercent,
  free_delivery: Truck,
  happy_hour: Clock,
  tracked_link_post: Link2,
  feature_item: Star,
  price_review: Tag,
  slow_hours_review: Hourglass,
  reengage_customers: UserPlus,
};

const VERDICT_VARIANT = { improved: 'success', worse: 'danger', flat: 'muted', unknown: 'muted' } as const;

export function OutcomeLine({ metric, outcome, fmt }: { metric: string; outcome: Outcome; fmt: MetricFormat }) {
  const t = useTranslations('insights');
  return (
    <p className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-muted-foreground">
        {t('outcomeLine', {
          metric: metric.startsWith('dp_') ? t(`daypart.${metric.slice(3)}`) : t(`metric.${metric}`),
          before: formatMetric(metric, outcome.before, fmt),
          after: formatMetric(metric, outcome.after, fmt),
        })}
      </span>
      <Badge variant={VERDICT_VARIANT[outcome.verdict]}>{t(`verdict.${outcome.verdict}`)}</Badge>
    </p>
  );
}

type Press = 'draft' | 'done' | 'dismissed' | 'suggested';

interface Props {
  action: InsightAction;
  /** The suggestion's words, placeholders filled. */
  title: string;
  why: string;
  fmt: MetricFormat;
  branchId: string;
  /** promos.manage: makes drafts, and opens Promos. */
  canDraft: boolean;
  /** menu.manage: opens Happy hours. */
  canEditMenu: boolean;
  /** The storefront's `/l/` address, which every tracked link starts with. */
  linkBase: string;
}

export function ActionCard({ action, title, why, fmt, branchId, canDraft, canEditMenu, linkBase }: Props) {
  const t = useTranslations('insights');
  const router = useRouter();
  const card = React.useRef<HTMLDivElement>(null);
  const titleId = React.useId();
  const [pressed, setPressed] = React.useState<Press | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [refreshing, startRefresh] = React.useTransition();
  const [failed, setFailed] = React.useState(false);
  const busy = saving || refreshing;

  const press = async (what: Press) => {
    setPressed(what);
    setSaving(true);
    setFailed(false);
    const supabase = getBrowserClient();
    const { error } =
      what === 'draft'
        ? await supabase.rpc('draft_insight_action', { p_action_id: action.id })
        : await supabase.rpc('set_insight_action_status', { p_action_id: action.id, p_status: what });
    if (error) console.error('[insights] suggestion not updated', error);
    else card.current?.focus(); // The pressed button is about to go; the keyboard stays on this card.
    setFailed(!!error);
    setSaving(false);
    // After a refusal too: someone else may have changed it first.
    startRefresh(() => router.refresh());
  };

  const button = (what: Press, label: string, variant: 'primary' | 'soft' | 'ghost') => (
    <Button variant={variant} disabled={busy} loading={busy && pressed === what} onClick={() => void press(what)}>
      {label}
    </Button>
  );

  const { status, draft_ref: draft } = action;
  const open = status === 'suggested' || status === 'drafted';
  const draftable = status === 'suggested' && DRAFTABLE.includes(action.kind);
  const Icon = ICONS[action.kind] ?? Star;

  return (
    <Card ref={card} tabIndex={-1} role="group" aria-labelledby={titleId} className="focus-ring p-5">
      <div className="flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <h3 id={titleId} className="font-display text-base font-semibold">{title || t(`action.kind.${action.kind}`)}</h3>
          {why && <p className="mt-1 text-sm text-muted-foreground">{why}</p>}
        </div>
      </div>

      <div role="status" className="space-y-2 text-sm [&:not(:empty)]:mt-3">
        {status === 'drafted' && draft && (
          <Draft
            draft={draft}
            branchId={branchId}
            canOpen={draft.table === 'happy_hours' ? canEditMenu : canDraft}
            linkBase={linkBase}
          />
        )}
        {status === 'done' &&
          (action.outcome ? (
            <OutcomeLine metric={action.metric} outcome={action.outcome} fmt={fmt} />
          ) : (
            <p>{t('action.doneOn', { date: action.doneOn ?? '' })}</p>
          ))}
        {status === 'dismissed' && <p className="text-muted-foreground">{t('action.dismissed')}</p>}
        {status === 'expired' && <p className="text-muted-foreground">{t('action.expired')}</p>}
      </div>

      {draftable && !canDraft && <p className="mt-3 text-sm text-muted-foreground">{t('action.noDraftRight')}</p>}
      <div className="flex flex-wrap gap-2 [&:not(:empty)]:mt-4">
        {draftable && canDraft && button('draft', t('action.createDraft'), 'primary')}
        {open && button('done', t('action.markDone'), 'soft')}
        {open && button('dismissed', t('action.dismiss'), 'ghost')}
        {(status === 'dismissed' || (status === 'done' && !action.outcome)) &&
          button('suggested', t('action.undo'), 'ghost')}
      </div>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {t('errors.generic')}
        </p>
      )}
    </Card>
  );
}

function Draft({
  draft,
  branchId,
  canOpen,
  linkBase,
}: {
  draft: NonNullable<InsightAction['draft_ref']>;
  branchId: string;
  canOpen: boolean;
  linkBase: string;
}) {
  const t = useTranslations('insights');
  const [copied, setCopied] = React.useState(false);

  if (draft.table === 'marketing_links') {
    const url = `${linkBase}${draft.code ?? ''}`;
    const copy = async () => {
      // On failure the address stays on screen to copy by hand.
      if (!(await copyText(url))) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    };
    return (
      <>
        <p>{t('action.drafted.link')}</p>
        <p className="break-all font-mono text-xs">{url}</p>
        <Button
          variant="soft"
          onClick={() => void copy()}
          leftIcon={copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        >
          {copied ? t('action.copied') : t('action.copyLink')}
        </Button>
      </>
    );
  }

  const promo = draft.table === 'promos';
  return (
    <>
      <p>{promo ? t('action.drafted.promo', { code: draft.code ?? '' }) : t('action.drafted.happyHour')}</p>
      {canOpen && (
        <Link
          href={`/b/${branchId}/${promo ? 'promos' : 'menu/happy-hours'}`}
          className="focus-ring inline-flex min-h-touch items-center rounded-lg font-semibold text-primary hover:underline"
        >
          {promo ? t('action.openPromos') : t('action.openHappyHours')}
        </Link>
      )}
    </>
  );
}
