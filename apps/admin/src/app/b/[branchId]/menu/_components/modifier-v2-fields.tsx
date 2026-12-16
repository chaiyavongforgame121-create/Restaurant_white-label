'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, EyeOff, Plus, X } from 'lucide-react';
import { getBrowserClient } from '@favornoms/database/client';
import { Badge, Button, IconButton } from '@favornoms/ui';

// Modifiers v2 (docs/phase2/wave1-modifiers-v2.md §7.1): a size group, free picks, an option's
// "max each" and its rules. Shared by the Modifier groups page and the dish editor, which both sit
// under the back office layout (menuExtras is in BACKOFFICE_NAMESPACES).

/** A modifier_option_rules row (§2.2). */
export interface OptionRuleRow {
  /** Absent on a rule carried by a dish's draft copy, which is not saved yet. */
  id?: string;
  target_group_id: string;
  effect: 'show' | 'limit';
  min_select: number | null;
  max_select: number | null;
}

export type NewOptionRule = Omit<OptionRuleRow, 'id'>;

/** A group a rule can name, as the page lists it. */
export interface RuleGroup {
  id: string;
  name: string;
  is_required: boolean;
  kind?: 'options' | 'size' | null;
  /** The library group this one is the dish's copy of: a rule naming that group reaches this one. */
  source_group_id?: string | null;
}

/** The group fields GroupV2Fields writes. */
export type GroupV2Patch = Partial<{
  kind: 'options' | 'size';
  selection_type: 'single' | 'multiple';
  is_required: boolean;
  min_select: number;
  max_select: number;
  free_quantity: number;
}>;

/** modifier_groups_size_shape_check: a size is one required pick with nothing free, set in one write. */
export const SIZE_PATCH = {
  kind: 'size',
  selection_type: 'single',
  is_required: true,
  min_select: 1,
  max_select: 1,
  free_quantity: 0,
} as const satisfies GroupV2Patch;

/** Not in the generated types until slice Z regenerates them (§2.7). */
export const optionRulesTable = () => getBrowserClient().from('modifier_option_rules' as never);

/** "Max each" means something only in a multiple group that is not a size; elsewhere it reads as 1 (§3.3). */
export function takesQuantity(group: { kind?: string | null; selection_type: string }): boolean {
  return group.selection_type === 'multiple' && group.kind !== 'size';
}

export type RuleErrorKey = 'ruleCycle' | 'ruleDepth' | 'ruleScope';

/** The guard trigger's refusals (tg_modifier_option_rules_guard) with their own sentence; null for anything else. */
export function ruleErrorKey(err: unknown): RuleErrorKey | null {
  const message =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : '';
  if (message.includes('modifier_rule_cycle')) return 'ruleCycle';
  if (message.includes('modifier_rule_depth')) return 'ruleDepth';
  if (/modifier_rule_(scope|branch_mismatch|self)/.test(message)) return 'ruleScope';
  return null;
}

/**
 * A required group no diner can fill: its minimum is above what its active options can make up
 * (max each counts in a multiple group, one each elsewhere) or above its own maximum. Every order
 * of a dish showing it is refused (pre-flight P1).
 */
export function unsatisfiable(
  group: { is_required: boolean; min_select: number; max_select: number | null; selection_type: string; kind?: string | null },
  options: readonly { is_active: boolean; max_quantity?: number | null }[],
): boolean {
  if (!group.is_required) return false;
  const each = takesQuantity(group);
  const units = options.reduce((sum, o) => sum + (o.is_active ? (each ? Math.max(1, o.max_quantity ?? 1) : 1) : 0), 0);
  const cap = group.selection_type === 'single' || group.kind === 'size' ? 1 : (group.max_select ?? 1);
  return group.min_select > Math.min(units, cap);
}

/** The groups an option's rule may name: not its own group, never a size group (the guard refuses both). */
export function ruleTargets(groups: readonly RuleGroup[], ownGroupId: string): RuleGroup[] {
  return groups.filter((g) => g.id !== ownGroupId && g.kind !== 'size');
}

/** The group a rule names on this page: itself, or the dish's copy of it (§3.1). */
export function ruleTarget(groups: readonly RuleGroup[], targetId: string): RuleGroup | undefined {
  return groups.find((g) => g.id === targetId) ?? groups.find((g) => g.source_group_id === targetId);
}

/** The active options whose pick shows `group`: while none is picked the diner does not see it. */
export function revealedBy(
  group: { id: string; source_group_id?: string | null },
  options: readonly { name: string; is_active: boolean; rules?: readonly OptionRuleRow[] | null }[],
): string[] {
  const ids = new Set([group.id, group.source_group_id].filter((id): id is string => !!id));
  return options
    .filter((o) => o.is_active && (o.rules ?? []).some((r) => r.effect === 'show' && ids.has(r.target_group_id)))
    .map((o) => o.name.trim())
    .filter(Boolean);
}

/** The rule the Add rule row describes, or null while it is not one the table would take (§2.2 checks). */
export function draftRule(
  effect: 'show' | 'limit',
  target: RuleGroup | undefined,
  min: string,
  max: string,
): NewOptionRule | null {
  if (!target) return null;
  if (effect === 'show') return { target_group_id: target.id, effect, min_select: null, max_select: null };
  const hi = Number(max);
  // The rule's minimum only counts on a required group (§3.3), so it is asked only there.
  const lo = target.is_required && min.trim() !== '' ? Number(min) : null;
  if (max.trim() === '' || !Number.isInteger(hi) || hi < 1 || hi > 99) return null;
  if (lo !== null && (!Number.isInteger(lo) || lo < 0 || lo > hi)) return null;
  return { target_group_id: target.id, effect, min_select: lo, max_select: hi };
}

/** A whole number from a number input, kept inside the column's check. */
function clampInt(raw: string, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(Number(raw)) || min));
}

const inputClass = 'focus-ring rounded-lg border border-border bg-background px-2 py-1.5 text-sm tabular-nums';

/**
 * The size switch and free picks, as grid or flex items of the caller's settings row. While Size is
 * on, the caller disables its own type, required, min and max inputs (SIZE_PATCH holds them).
 */
export function GroupV2Fields({
  group,
  onChange,
}: {
  group: { kind?: string | null; selection_type: string; free_quantity?: number | null };
  onChange: (patch: GroupV2Patch) => void;
}) {
  const t = useTranslations('menuExtras.modifiers.v2');
  const hintId = React.useId();
  const size = group.kind === 'size';
  return (
    <>
      <label className="col-span-2 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={size}
          onChange={(e) => onChange(e.target.checked ? { ...SIZE_PATCH } : { kind: 'options' })}
        />
        {t('isSize')}
      </label>
      {group.selection_type === 'multiple' && !size && (
        <label className="col-span-2 block">
          <span className="mb-1 block text-xs font-medium">{t('freeQuantity')}</span>
          <input
            type="number"
            inputMode="numeric"
            min={0}
            max={99}
            value={group.free_quantity ?? 0}
            aria-describedby={hintId}
            onChange={(e) => onChange({ free_quantity: clampInt(e.target.value, 0, 99) })}
            className={`${inputClass} w-20`}
          />
          <span id={hintId} className="mt-1 block text-[11px] text-muted-foreground">
            {t('freeQuantityHint')}
          </span>
        </label>
      )}
    </>
  );
}

/** "Max each" for an option of a multiple, non-size group; nothing elsewhere. */
export function OptionMaxQuantityField({
  option,
  group,
  onChange,
}: {
  option: { max_quantity?: number | null };
  group: { kind?: string | null; selection_type: string };
  onChange: (maxQuantity: number) => void;
}) {
  const t = useTranslations('menuExtras.modifiers.v2');
  const hintId = React.useId();
  if (!takesQuantity(group)) return null;
  return (
    <label className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="font-medium">{t('maxQuantity')}</span>
      <input
        type="number"
        inputMode="numeric"
        min={1}
        max={20}
        value={option.max_quantity ?? 1}
        aria-describedby={hintId}
        onChange={(e) => onChange(clampInt(e.target.value, 1, 20))}
        className={`${inputClass} w-16 py-1`}
      />
      <span id={hintId} className="text-[11px] text-muted-foreground">
        {t('maxQuantityHint')}
      </span>
    </label>
  );
}

/** "Hidden until … is picked" and the can't-be-ordered warning, under a group's header. */
export function GroupRuleNotes({ hiddenUntil, cannotOrder }: { hiddenUntil: readonly string[]; cannotOrder: boolean }) {
  const t = useTranslations('menuExtras.modifiers.v2');
  if (hiddenUntil.length === 0 && !cannotOrder) return null;
  return (
    <div className="space-y-1 text-xs">
      {cannotOrder && (
        <p role="alert" className="flex items-start gap-1.5 rounded-lg bg-warning/10 px-2 py-1.5 text-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {t('unsatisfiable')}
        </p>
      )}
      {hiddenUntil.length > 0 && (
        <p className="flex items-start gap-1.5 text-muted-foreground">
          <EyeOff className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          {/* Option names are the merchant's own words and go in untouched. */}
          {t('hiddenUntil', { options: hiddenUntil.join(', ') })}
        </p>
      )}
    </div>
  );
}

/**
 * An option's rules and the row that adds one. The page writes them (`onAdd` resolves true once
 * stored, and says why not itself); targets are `groups` less the option's own and size groups.
 */
export function OptionRulesEditor({
  option,
  groupId,
  groups,
  onAdd,
  onRemove,
}: {
  option: { rules?: readonly OptionRuleRow[] | null };
  /** The option's own group on this page. */
  groupId: string;
  /** Every group on this page; also names the target of a rule already stored. */
  groups: readonly RuleGroup[];
  onAdd: (rule: NewOptionRule) => Promise<boolean>;
  onRemove: (rule: OptionRuleRow) => void;
}) {
  const t = useTranslations('menuExtras.modifiers.v2');
  const tc = useTranslations('common');
  const [open, setOpen] = React.useState(false);
  const [effect, setEffect] = React.useState<'show' | 'limit'>('show');
  const [targetId, setTargetId] = React.useState('');
  const [min, setMin] = React.useState('');
  const [max, setMax] = React.useState('1');
  const [saving, setSaving] = React.useState(false);
  const rules = option.rules ?? [];
  const targets = ruleTargets(groups, groupId);
  if (rules.length === 0 && targets.length === 0) return null;

  // By source too: the picked library group may become the dish's copy while this row is open.
  const target = ruleTarget(targets, targetId) ?? targets[0];
  const draft = draftRule(effect, target, min, max);

  const add = async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      if (await onAdd(draft)) {
        setOpen(false);
        setMin('');
        setMax('1');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-1.5">
      {(rules.length > 0 || open) && (
        <p className="text-xs font-semibold text-muted-foreground">{t('rulesTitle')}</p>
      )}
      {rules.length > 0 && (
        <ul className="space-y-1">
          {rules.map((rule) => {
            // Group names are the merchant's own words; a target not on this page is ignored here (§3.1).
            const name = ruleTarget(groups, rule.target_group_id)?.name.trim() || '—';
            return (
              <li key={`${rule.effect}:${rule.target_group_id}`} className="flex flex-wrap items-center gap-1.5 text-xs">
                <Badge variant={rule.effect === 'show' ? 'info' : 'neutral'}>
                  {rule.effect === 'show' ? t('effectShow') : t('effectLimit')}
                </Badge>
                <span className="font-medium">{name}</span>
                {rule.effect === 'limit' && (
                  <span className="tabular-nums text-muted-foreground">
                    {rule.min_select != null && `${t('min')} ${rule.min_select} · `}
                    {t('max')} {rule.max_select}
                  </span>
                )}
                <IconButton
                  type="button"
                  size="sm"
                  label={t('removeRule')}
                  title={t('removeRule')}
                  onClick={() => onRemove(rule)}
                  className="h-8 w-8 text-muted-foreground hover:bg-danger/10 hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
      {targets.length > 0 &&
        (open ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-2 sm:flex-row sm:flex-wrap sm:items-end">
            <select
              // The Add rule button that had the focus is gone; keyboard users land here.
              autoFocus
              value={effect}
              onChange={(e) => setEffect(e.target.value === 'limit' ? 'limit' : 'show')}
              aria-label={t('rulesTitle')}
              className={inputClass}
            >
              <option value="show">{t('effectShow')}</option>
              <option value="limit">{t('effectLimit')}</option>
            </select>
            <label className="block text-xs">
              <span className="mb-1 block font-medium">{t('target')}</span>
              <select
                value={target?.id ?? ''}
                onChange={(e) => setTargetId(e.target.value)}
                className={`${inputClass} w-full sm:w-auto`}
              >
                {targets.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name.trim() || '—'}
                  </option>
                ))}
              </select>
            </label>
            {effect === 'limit' && target?.is_required && (
              <label className="block text-xs">
                <span className="mb-1 block font-medium">{t('min')}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={99}
                  value={min}
                  onChange={(e) => setMin(e.target.value)}
                  className={`${inputClass} w-20`}
                />
              </label>
            )}
            {effect === 'limit' && (
              <label className="block text-xs">
                <span className="mb-1 block font-medium">{t('max')}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={99}
                  value={max}
                  onChange={(e) => setMax(e.target.value)}
                  className={`${inputClass} w-20`}
                />
              </label>
            )}
            <div className="flex items-center gap-1.5">
              <Button type="button" variant="soft" size="sm" onClick={add} disabled={!draft} loading={saving}>
                {t('addRule')}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
                {tc('cancel')}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setOpen(true)}
            aria-expanded={false}
            leftIcon={<Plus className="h-3.5 w-3.5" />}
          >
            {t('addRule')}
          </Button>
        ))}
    </div>
  );
}
