'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Plus, UserPlus } from 'lucide-react';
import { formatMoney, type DropTimes } from '@favornoms/shared';
import type {
  CorporateActions,
  CorporateAnswer,
  CorporateDepartment,
  CorporateManagerView,
  CorporateMember,
  CorporateOffice,
  CorporatePortal,
  CorporateRole,
} from '@favornoms/database/queries';
import { Badge, Button, Card, Sheet, cn, copyText, useConfirm, useUiLocale } from '@favornoms/ui';
import { clockLabel, weekdaysLabel } from '../../../meal-plans/_components/meal-plans-model';

export const FIELD = 'focus-ring mt-1 h-11 w-full rounded-xl border border-border bg-card px-3 text-base';

/** Runs one action; its answer replaces everything on the page. */
export type Manage = <A extends keyof CorporateActions>(action: A, args: CorporateActions[A][0]) => Promise<CorporateAnswer<CorporateActions[A][1]>>;

// What corporate_portal_manage takes.
const MAX_INVITES = 50;
const MAX_ALLOWANCE = 1000;
const MAX_BUDGET = 10_000_000;
const ROLES: readonly CorporateRole[] = ['employee', 'organizer', 'account_manager'];

/** Empty is null: the limit does not apply. 'bad' is not an amount from 0 to `max`. */
function optionalAmount(text: string, max: number): number | null | 'bad' {
  const s = text.trim();
  if (s === '') return null;
  return /^\d{1,8}(\.\d{1,2})?$/.test(s) && Number(s) <= max ? Number(s) : 'bad';
}

/** Addresses from a pasted list, once each; `bad` is the first that is not one. */
function parseEmails(text: string): { emails: string[]; bad: string | null } {
  const emails = [...new Set(text.toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  return { emails, bad: emails.find((e) => e.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) ?? null };
}

/** One action at a time: its result, or null with `error` set to why not. */
function useSave(manage: Manage) {
  const t = useTranslations('corporate');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const run = async <A extends keyof CorporateActions>(action: A, args: CorporateActions[A][0]): Promise<CorporateActions[A][1] | null> => {
    setBusy(true);
    setError(null);
    const { data, code } = await manage(action, args);
    setBusy(false);
    if (code === null) return data;
    if (['last_manager', 'department_in_use', 'default_department', 'name_taken', 'rate_limited'].includes(code)) setError(t(`manageErrors.${code}`));
    else if (code === 'account_closed' || code === 'corporate_off') setError(t(`checkout.unavailable.${code}`));
    // Someone else acted first, this person's own role included.
    else if (['not_found', 'department_not_found', 'forbidden'].includes(code)) setError(t('manageErrors.stale'));
    else setError(t('errors.generic'));
    return null;
  };
  return { run, busy, error, setError };
}

const Labeled = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <div>
    <label className="block break-words text-sm font-medium">
      {label}
      {children}
    </label>
    {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
  </div>
);
const Problem = ({ children }: { children: React.ReactNode }) => (
  <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger">{children}</p>
);

interface ShownLink {
  email: string;
  url: string;
}

/** The people, departments and offices of a company, for its account manager (docs/phase2/wave5-corporate.md §11.3). */
export function CompanyPeople({ portal, base, store, manage }: {
  portal: CorporatePortal & CorporateManagerView;
  base: string;
  store: string;
  manage: Manage;
}) {
  const t = useTranslations('corporate');
  const { members, departments, offices } = portal;
  const canEdit = portal.account.status !== 'closed';
  const [member, setMember] = React.useState<CorporateMember | 'new' | null>(null);
  const [department, setDepartment] = React.useState<CorporateDepartment | 'new' | null>(null);
  const [links, setLinks] = React.useState<ShownLink[] | null>(null);
  const [saved, setSaved] = React.useState(false);

  const done = () => {
    setMember(null);
    setDepartment(null);
    setSaved(true);
  };
  const showLinks = (made: { email: string; invite_token: string }[]) => {
    setMember(null);
    setLinks(made.map((i) => ({ email: i.email, url: `${window.location.origin}${base}/account/company?invite=${i.invite_token}` })));
  };
  const allowanceOf = (m: CorporateMember) => m.daily_allowance ?? departments.find((d) => d.id === m.department_id)?.daily_allowance ?? 0;

  return (
    <>
      <p role="status" className={saved ? 'rounded-2xl bg-success/10 px-4 py-3 text-sm text-success' : 'sr-only'}>{saved && t('people.saved')}</p>

      <Card className="p-5">
        <h3 className="font-display text-lg font-semibold">
          {t('portal.tabs.people')} <span className="text-sm font-normal tabular-nums text-muted-foreground">({members.length})</span>
        </h3>
        <ul className="mt-2 divide-y divide-border text-sm md:grid md:grid-cols-2 md:gap-x-6">
          {members.map((m) => (
            <li key={m.id} className="flex items-start justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="break-words font-semibold">{m.display_name}</p>
                <p className="break-words text-muted-foreground">{m.email}</p>
                <p className="break-words">{t(`people.role.${m.role}`)} · {m.department}</p>
                <p className="tabular-nums">
                  {t('people.allowance')}: {formatMoney(allowanceOf(m))}
                  {m.daily_allowance === null && <span className="text-muted-foreground"> ({t('people.departmentDefault')})</span>}
                </p>
                <Badge variant={m.status === 'active' ? 'success' : m.invite_pending ? 'info' : 'warning'}>
                  {t(m.status === 'active' ? 'people.status.active' : m.invite_pending ? 'people.status.invited' : 'people.expired')}
                </Badge>
              </div>
              {canEdit && <EditButton name={m.display_name} onClick={() => { setSaved(false); setMember(m); }} />}
            </li>
          ))}
        </ul>
        {canEdit && (
          <Button variant="soft" className="mt-3" leftIcon={<UserPlus className="h-4 w-4" />} onClick={() => { setSaved(false); setMember('new'); }}>
            {t('people.invite')}
          </Button>
        )}
      </Card>

      <Card className="p-5">
        <h3 className="font-display text-lg font-semibold">{t('departments.title')}</h3>
        <ul className="mt-2 divide-y divide-border text-sm md:grid md:grid-cols-2 md:gap-x-6">
          {departments.map((d) => (
            <li key={d.id} className="flex items-start justify-between gap-3 py-3">
              <div className="min-w-0 tabular-nums">
                <p className="break-words font-semibold">
                  {d.name} {d.is_default && <Badge variant="neutral">{t('departments.default')}</Badge>}
                </p>
                <p>{d.daily_allowance === null ? t('portal.noAllowance') : `${t('departments.allowance')}: ${formatMoney(d.daily_allowance)}`}</p>
                <p>{t('departments.monthlyBudget')}: {d.monthly_budget === null ? t('departments.noLimit') : formatMoney(d.monthly_budget)}</p>
                {d.left_this_month !== null && <p className="text-muted-foreground">{t('departments.left', { amount: formatMoney(d.left_this_month) })}</p>}
              </div>
              {canEdit && <EditButton name={d.name} onClick={() => { setSaved(false); setDepartment(d); }} />}
            </li>
          ))}
        </ul>
        {canEdit && (
          <Button variant="soft" className="mt-3" leftIcon={<Plus className="h-4 w-4" />} onClick={() => { setSaved(false); setDepartment('new'); }}>
            {t('departments.add')}
          </Button>
        )}
      </Card>

      <Card className="p-5">
        <h3 className="font-display text-lg font-semibold">{t('offices.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('offices.hint', { store })}</p>
        {offices.length === 0 ? (
          <p className="mt-2 text-sm">{t('offices.none')}</p>
        ) : (
          <ul className="mt-2 divide-y divide-border text-sm md:grid md:grid-cols-2 md:gap-x-6">
            {offices.map((o) => <OfficeRow key={o.id} office={o} />)}
          </ul>
        )}
      </Card>

      {member === 'new' && <InviteSheet departments={departments} manage={manage} onClose={() => setMember(null)} onInvited={showLinks} />}
      {member && member !== 'new' && (
        <MemberSheet
          member={member}
          departments={departments}
          manage={manage}
          onClose={() => setMember(null)}
          onDone={done}
          onLink={(invite_token) => showLinks([{ email: member.email, invite_token }])}
        />
      )}
      {department && (
        <DepartmentSheet department={department === 'new' ? null : department} manage={manage} onClose={() => setDepartment(null)} onDone={done} />
      )}
      {links && <LinksSheet links={links} onClose={() => setLinks(null)} />}
    </>
  );
}

function EditButton({ name, onClick }: { name: string; onClick: () => void }) {
  const t = useTranslations('corporate');
  return (
    <Button variant="soft" className="shrink-0" aria-label={`${t('people.edit')}: ${name}`} onClick={onClick}>
      {t('people.edit')}
    </Button>
  );
}

function OfficeRow({ office: o }: { office: CorporateOffice }) {
  const t = useTranslations('corporate');
  const locale = useUiLocale();
  const { line1, line2, city, state, postal_code } = o.address;
  const days = (['1', '2', '3', '4', '5', '6', '7'] as const satisfies readonly (keyof DropTimes)[]).filter((d) => o.drop_times[d]?.length);
  return (
    <li className="space-y-0.5 break-words py-3">
      <p className="font-semibold">
        {o.name} {!o.is_active && <Badge variant="muted">{t('offices.inactive')}</Badge>}
      </p>
      <p className="text-muted-foreground">{[line1, line2, city, [state, postal_code].filter(Boolean).join(' ')].filter(Boolean).join(', ')}</p>
      <p className="text-muted-foreground">{o.branch_name}</p>
      {o.drop_point && <p>{t('checkout.dropPoint', { place: o.drop_point })}</p>}
      {days.length === 0 ? (
        <p>{t('offices.noTimes')}</p>
      ) : (
        days.map((d) => (
          // ISO weekdays: 7 is Sunday, which weekdaysLabel calls 0.
          <p key={d}>{weekdaysLabel([Number(d) % 7], locale)}: {o.drop_times[d]!.map((time) => clockLabel(time, locale)).join(', ')}</p>
        ))
      )}
    </li>
  );
}

function RoleAndDepartment({ role, departmentId, departments, onRole, onDepartment }: {
  role: CorporateRole;
  departmentId: string;
  departments: CorporateDepartment[];
  onRole: (role: CorporateRole) => void;
  onDepartment: (id: string) => void;
}) {
  const t = useTranslations('corporate');
  return (
    <>
      <Labeled label={t('portal.col.department')}>
        <select className={FIELD} value={departmentId} onChange={(e) => onDepartment(e.target.value)}>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </Labeled>
      <Labeled label={t('people.roleLabel')} hint={t(`people.roleHint.${role}`)}>
        <select className={FIELD} value={role} onChange={(e) => onRole(e.target.value as CorporateRole)}>
          {ROLES.map((r) => <option key={r} value={r}>{t(`people.role.${r}`)}</option>)}
        </select>
      </Labeled>
    </>
  );
}

function InviteSheet({ departments, manage, onClose, onInvited }: {
  departments: CorporateDepartment[];
  manage: Manage;
  onClose: () => void;
  onInvited: (invited: { email: string; invite_token: string }[]) => void;
}) {
  const t = useTranslations('corporate');
  const { run, busy, error, setError } = useSave(manage);
  const [text, setText] = React.useState('');
  const [role, setRole] = React.useState<CorporateRole>('employee');
  const [departmentId, setDepartmentId] = React.useState(departments.find((d) => d.is_default)?.id ?? departments[0]?.id ?? '');

  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const { emails, bad } = parseEmails(text);
    if (bad !== null) return setError(t('manageErrors.email', { value: bad }));
    if (emails.length === 0 || emails.length > MAX_INVITES) return setError(t('manageErrors.emails', { max: MAX_INVITES }));
    const made = await run('invite', { emails, department_id: departmentId, role });
    if (!made) return;
    if (made.invited.length === 0) setError(t('people.noneNew'));
    else onInvited(made.invited);
  };

  const title = t('people.invite');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <form noValidate onSubmit={invite} className="space-y-4 px-5 pb-8 pt-2">
        <Labeled label={t('people.emails')}>
          <textarea
            className={cn(FIELD, 'h-auto py-2')}
            rows={5}
            inputMode="email"
            autoCapitalize="none"
            spellCheck={false}
            value={text}
            onChange={(e) => { setError(null); setText(e.target.value); }}
          />
        </Labeled>
        <RoleAndDepartment role={role} departmentId={departmentId} departments={departments} onRole={setRole} onDepartment={setDepartmentId} />
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{t('people.send')}</Button>
      </form>
    </Sheet>
  );
}

function MemberSheet({ member, departments, manage, onClose, onDone, onLink }: {
  member: CorporateMember;
  departments: CorporateDepartment[];
  manage: Manage;
  onClose: () => void;
  onDone: () => void;
  onLink: (inviteToken: string) => void;
}) {
  const t = useTranslations('corporate');
  const confirm = useConfirm();
  const { run, busy, error, setError } = useSave(manage);
  const [name, setName] = React.useState(member.display_name);
  const [role, setRole] = React.useState<CorporateRole>(member.role);
  const [departmentId, setDepartmentId] = React.useState(member.department_id);
  const [allowance, setAllowance] = React.useState(member.daily_allowance?.toString() ?? '');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const daily_allowance = optionalAmount(allowance, MAX_ALLOWANCE);
    if (!name.trim()) return setError(t('manageErrors.name'));
    if (daily_allowance === 'bad') return setError(t('manageErrors.allowance', { max: MAX_ALLOWANCE }));
    if (await run('update_member', { member_id: member.id, display_name: name.trim(), department_id: departmentId, role, daily_allowance })) onDone();
  };
  const resend = async () => {
    const label = t('people.resend');
    if (!(await confirm({ title: `${label}: ${member.email}`, body: t('people.confirmResend'), confirmLabel: label, cancelLabel: t('cancel') }))) return;
    const made = await run('resend_invite', { member_id: member.id });
    if (made) onLink(made.invite_token);
  };
  const remove = async () => {
    const label = t('people.remove');
    const ok = await confirm({
      title: `${label}: ${member.display_name}`,
      body: t('people.confirmRemove'),
      confirmLabel: label,
      cancelLabel: t('cancel'),
      destructive: true,
    });
    if (ok && (await run('remove_member', { member_id: member.id }))) onDone();
  };

  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={member.display_name} ariaLabel={member.display_name}>
      <form noValidate onSubmit={save} className="space-y-4 px-5 pb-8 pt-2">
        <p className="break-words text-sm text-muted-foreground">{member.email}</p>
        <Labeled label={t('departments.name')}>
          <input className={FIELD} maxLength={60} value={name} onChange={(e) => { setError(null); setName(e.target.value); }} />
        </Labeled>
        <RoleAndDepartment role={role} departmentId={departmentId} departments={departments} onRole={setRole} onDepartment={setDepartmentId} />
        <Labeled label={`${t('people.allowance')} ($)`}>
          <input
            className={FIELD}
            inputMode="decimal"
            maxLength={8}
            placeholder={t('people.departmentDefault')}
            value={allowance}
            onChange={(e) => { setError(null); setAllowance(e.target.value); }}
          />
        </Labeled>
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{t('save')}</Button>
        {member.status === 'invited' && (
          <Button variant="soft" type="button" fullWidth disabled={busy} onClick={resend}>{t('people.resend')}</Button>
        )}
        <Button variant="ghost" type="button" fullWidth className="text-danger" disabled={busy} onClick={remove}>{t('people.remove')}</Button>
      </form>
    </Sheet>
  );
}

function DepartmentSheet({ department, manage, onClose, onDone }: {
  department: CorporateDepartment | null;
  manage: Manage;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('corporate');
  const confirm = useConfirm();
  const { run, busy, error, setError } = useSave(manage);
  const [name, setName] = React.useState(department?.name ?? '');
  const [allowance, setAllowance] = React.useState(department?.daily_allowance?.toString() ?? '');
  const [budget, setBudget] = React.useState(department?.monthly_budget?.toString() ?? '');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const daily_allowance = optionalAmount(allowance, MAX_ALLOWANCE);
    const monthly_budget = optionalAmount(budget, MAX_BUDGET);
    if (!name.trim()) return setError(t('manageErrors.name'));
    if (daily_allowance === 'bad') return setError(t('manageErrors.allowance', { max: MAX_ALLOWANCE }));
    if (monthly_budget === 'bad') return setError(t('manageErrors.amount'));
    if (await run('save_department', { ...(department && { id: department.id }), name: name.trim(), daily_allowance, monthly_budget })) onDone();
  };
  const archive = async () => {
    const label = t('departments.archive');
    const ok = await confirm({
      title: `${label}: ${department!.name}`,
      body: t('departments.confirmArchive'),
      confirmLabel: label,
      cancelLabel: t('cancel'),
      destructive: true,
    });
    if (ok && (await run('archive_department', { id: department!.id }))) onDone();
  };

  const title = department?.name ?? t('departments.add');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <form noValidate onSubmit={save} className="space-y-4 px-5 pb-8 pt-2">
        <Labeled label={t('departments.name')}>
          <input className={FIELD} maxLength={60} value={name} onChange={(e) => { setError(null); setName(e.target.value); }} />
        </Labeled>
        <Labeled label={`${t('departments.allowance')} ($)`} hint={t('departments.allowanceHint')}>
          <input className={FIELD} inputMode="decimal" maxLength={8} value={allowance} onChange={(e) => { setError(null); setAllowance(e.target.value); }} />
        </Labeled>
        <Labeled label={`${t('departments.monthlyBudget')} ($)`} hint={t('departments.monthlyHint')}>
          <input className={FIELD} inputMode="decimal" maxLength={11} value={budget} onChange={(e) => { setError(null); setBudget(e.target.value); }} />
        </Labeled>
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{t('save')}</Button>
        {department && !department.is_default && (
          <Button variant="ghost" type="button" fullWidth className="text-danger" disabled={busy} onClick={archive}>{t('departments.archive')}</Button>
        )}
      </form>
    </Sheet>
  );
}

/** The database keeps only a hash of a token: its link is seen here and in the email, never again. */
function LinksSheet({ links, onClose }: { links: ShownLink[]; onClose: () => void }) {
  const t = useTranslations('corporate');
  const [copied, setCopied] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);
  const fields = React.useRef(new Map<string, HTMLInputElement>());
  const copy = async (link: ShownLink) => {
    const ok = await copyText(link.url, fields.current.get(link.url));
    setCopied(ok ? link.url : null);
    setFailed(!ok);
  };

  const title = t('people.linksTitle');
  return (
    <Sheet open onClose={onClose} side="right" title={title} ariaLabel={title}>
      <div className="space-y-4 px-5 pb-8 pt-2 text-sm">
        <p>{t('people.linkOnce')}</p>
        <ul className="space-y-4">
          {links.map((link) => (
            <li key={link.url} className="space-y-2">
              <Labeled label={link.email}>
                <input
                  ref={(el) => {
                    if (el) fields.current.set(link.url, el);
                    else fields.current.delete(link.url);
                  }}
                  readOnly
                  className={FIELD}
                  value={link.url}
                  onFocus={(e) => e.target.select()}
                />
              </Labeled>
              <Button variant="soft" fullWidth leftIcon={<Copy className="h-4 w-4" />} aria-label={`${t('people.copyLink')}: ${link.email}`} onClick={() => copy(link)}>
                {t(copied === link.url ? 'people.copied' : 'people.copyLink')}
              </Button>
            </li>
          ))}
        </ul>
        <p role="status" className={copied ? 'sr-only' : 'text-danger'}>{copied ? t('people.copied') : failed && t('people.copyFailed')}</p>
      </div>
    </Sheet>
  );
}
