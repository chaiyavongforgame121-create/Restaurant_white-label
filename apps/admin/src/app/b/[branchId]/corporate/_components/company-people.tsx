'use client';

import * as React from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Plus, UserPlus } from 'lucide-react';
import { formatMoney } from '@favornoms/shared';
import { Badge, Button, Card, Sheet, cn, copyText, useConfirm } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { Done, Problem } from '../../meal-plans/_components/meal-plans-view';
import { useCorporateSave } from './corporate-client';
import { MAX_INVITES, MEMBER_ROLES, parseAmount, parseEmails, type Department, type Member, type MemberRole } from './corporate-model';

/** The same for every section of a company's page. */
export interface CompanyAccess {
  branchId: string;
  accountId: string;
  currency: string;
  symbol: string;
  /** Staff with payments.decide, while the company is not closed. */
  canEdit: boolean;
}

/** An empty field is null: the limit does not apply. `bad` when it holds something else than an amount. */
const optionalAmount = (text: string, max: number): number | null | 'bad' => (text.trim() === '' ? null : parseAmount(text, 0, max) ?? 'bad');

export function Departments({ departments, access }: { departments: Department[]; access: CompanyAccess }) {
  const t = useTranslations('corporate');
  const tCommon = useTranslations('common');
  const [open, setOpen] = React.useState<Department | 'new' | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const money = (n: number) => formatMoney(n, access.currency);

  return (
    <Card className="p-5">
      <h2 className="font-display text-lg font-semibold">{t('dept.title')}</h2>
      <Done text={done} />
      <ul className="mt-2 divide-y divide-border text-sm">
        {departments.map((d) => (
          <li key={d.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3">
            <div className="min-w-0 flex-1 basis-48">
              <p className="break-words font-semibold">
                {d.name} {d.is_default && <Badge variant="neutral">{t('dept.default')}</Badge>}
              </p>
              <p className="tabular-nums">{t('dept.allowance')}: {money(d.daily_allowance ?? 0)}</p>
              <p className="tabular-nums">{t('dept.monthly')}: {d.monthly_budget === null ? t('dept.none') : money(d.monthly_budget)}</p>
              {d.left_this_month !== null && (
                <p className={cn('tabular-nums', d.left_this_month < 0 ? 'text-danger' : 'text-muted-foreground')}>
                  {t('dept.left', { amount: money(d.left_this_month) })}
                </p>
              )}
            </div>
            {access.canEdit && (
              <Button variant="soft" size="sm" className="max-md:min-h-touch" aria-label={`${tCommon('edit')}: ${d.name}`} onClick={() => { setDone(null); setOpen(d); }}>
                {tCommon('edit')}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {access.canEdit && (
        <Button variant="soft" className="mt-3" leftIcon={<Plus className="h-4 w-4" />} onClick={() => { setDone(null); setOpen('new'); }}>{t('dept.add')}</Button>
      )}
      {open && (
        <DepartmentSheet
          department={open === 'new' ? null : open}
          access={access}
          onClose={() => setOpen(null)}
          onDone={() => { setOpen(null); setDone(tCommon('saved')); }}
        />
      )}
    </Card>
  );
}

function DepartmentSheet({ department, access, onClose, onDone }: {
  department: Department | null;
  access: CompanyAccess;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('corporate');
  const confirm = useConfirm();
  const { run, busy, error, setError } = useCorporateSave(access.branchId);
  const [name, setName] = React.useState(department?.name ?? '');
  const [allowance, setAllowance] = React.useState(department?.daily_allowance?.toString() ?? '');
  const [budget, setBudget] = React.useState(department?.monthly_budget?.toString() ?? '');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const daily_allowance = optionalAmount(allowance, 1000);
    const monthly_budget = optionalAmount(budget, 10_000_000);
    if (!name.trim()) return setError(t('errors.name'));
    if (daily_allowance === 'bad') return setError(t('errors.allowance', { max: 1000 }));
    if (monthly_budget === 'bad') return setError(t('errors.amount'));
    const fields = { account_id: access.accountId, name: name.trim(), daily_allowance, monthly_budget };
    if (await run('save_department', department ? { ...fields, id: department.id } : fields)) onDone();
  };
  const archive = async () => {
    if (!department) return;
    const label = t('dept.archive');
    if (!(await confirm({ title: `${label}: ${department.name}`, body: t('confirm.archive'), confirmLabel: label, destructive: true }))) return;
    if (await run('archive_department', { account_id: access.accountId, id: department.id })) onDone();
  };

  const title = department?.name ?? t('dept.add');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <form noValidate onSubmit={save} className="space-y-4 px-5 pb-8 pt-2">
        <Labeled label={t('dept.name')} className="block">
          <input className={INPUT_CLS} maxLength={60} value={name} onChange={(e) => { setError(null); setName(e.target.value); }} />
        </Labeled>
        <div>
          <Labeled label={`${t('dept.allowance')} (${access.symbol})`} className="block">
            <input className={INPUT_CLS} inputMode="decimal" maxLength={8} value={allowance} onChange={(e) => { setError(null); setAllowance(e.target.value); }} />
          </Labeled>
          <p className="mt-1 text-xs text-muted-foreground">{t('dept.allowanceHint')}</p>
        </div>
        <div>
          <Labeled label={`${t('dept.monthly')} (${access.symbol})`} className="block">
            <input className={INPUT_CLS} inputMode="decimal" maxLength={11} value={budget} onChange={(e) => { setError(null); setBudget(e.target.value); }} />
          </Labeled>
          <p className="mt-1 text-xs text-muted-foreground">{t('dept.monthlyHint')}</p>
        </div>
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{t('form.save')}</Button>
        {department && !department.is_default && (
          <Button type="button" variant="ghost" fullWidth className="text-danger" disabled={busy} onClick={archive}>{t('dept.archive')}</Button>
        )}
      </form>
    </Sheet>
  );
}

interface ShownLink {
  email: string;
  url: string;
}

export function People({ members, departments, inviteBase, access }: {
  members: Member[];
  departments: Department[];
  /** The storefront's company page; an invite's token goes behind it. Null: it is not there. */
  inviteBase: string | null;
  access: CompanyAccess;
}) {
  const t = useTranslations('corporate');
  const tCommon = useTranslations('common');
  const [open, setOpen] = React.useState<Member | 'new' | null>(null);
  const [links, setLinks] = React.useState<ShownLink[] | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const start = (what: Member | 'new') => {
    setDone(null);
    setOpen(what);
  };
  const allowance = (m: Member) => m.daily_allowance ?? departments.find((d) => d.id === m.department_id)?.daily_allowance ?? 0;
  const showLinks = (made: { email: string; invite_token: string }[]) => {
    setOpen(null);
    setLinks(made.map((i) => ({ email: i.email, url: `${inviteBase}?invite=${i.invite_token}` })));
  };

  return (
    <Card className="p-5">
      <h2 className="font-display text-lg font-semibold">
        {t('people.title')} <span className="text-sm font-normal tabular-nums text-muted-foreground">({members.length})</span>
      </h2>
      <Done text={done} />
      {members.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">{t('people.empty')}</p>
      ) : (
        <ul className="mt-2 divide-y divide-border text-sm">
          {members.map((m) => (
            <li key={m.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3">
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-words font-semibold">{m.display_name}</p>
                <p className="break-words text-muted-foreground">{m.email}</p>
                <p className="break-words">{t(`people.role.${m.role}`)} · {m.department}</p>
                <p className="tabular-nums">
                  {t('dept.allowance')}: {formatMoney(allowance(m), access.currency)}{' '}
                  <span className="text-muted-foreground">({t(m.daily_allowance === null ? 'people.departmentDefault' : 'people.ownAllowance')})</span>
                </p>
                <Badge variant={m.status === 'active' ? 'success' : m.invite_pending ? 'info' : 'warning'}>
                  {t(m.status === 'active' ? 'people.status.active' : m.invite_pending ? 'people.status.invited' : 'people.expired')}
                </Badge>
              </div>
              {access.canEdit && (
                <Button variant="soft" size="sm" className="max-md:min-h-touch" aria-label={`${tCommon('edit')}: ${m.display_name}`} onClick={() => start(m)}>
                  {tCommon('edit')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {access.canEdit && (inviteBase ? (
        <Button variant="soft" className="mt-3" leftIcon={<UserPlus className="h-4 w-4" />} onClick={() => start('new')}>{t('people.invite')}</Button>
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">{t('people.switchFirst')}</p>
      ))}
      {open === 'new' && <InviteSheet departments={departments} access={access} onClose={() => setOpen(null)} onInvited={showLinks} />}
      {open && open !== 'new' && (
        <MemberSheet
          member={open}
          departments={departments}
          access={access}
          canInvite={inviteBase !== null}
          onClose={() => setOpen(null)}
          onDone={() => { setOpen(null); setDone(tCommon('saved')); }}
          onLink={(invite_token) => showLinks([{ email: open.email, invite_token }])}
        />
      )}
      {links && <LinksSheet links={links} onClose={() => setLinks(null)} />}
    </Card>
  );
}

function RoleAndDepartment({ role, departmentId, departments, onRole, onDepartment }: {
  role: MemberRole;
  departmentId: string;
  departments: Department[];
  onRole: (role: MemberRole) => void;
  onDepartment: (id: string) => void;
}) {
  const t = useTranslations('corporate');
  return (
    <>
      <Labeled label={t('people.department')} className="block">
        <select className={INPUT_CLS} value={departmentId} onChange={(e) => onDepartment(e.target.value)}>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </Labeled>
      <div>
        <Labeled label={t('people.roleLabel')} className="block">
          <select className={INPUT_CLS} value={role} onChange={(e) => onRole(e.target.value as MemberRole)}>
            {MEMBER_ROLES.map((r) => <option key={r} value={r}>{t(`people.role.${r}`)}</option>)}
          </select>
        </Labeled>
        <p className="mt-1 text-xs text-muted-foreground">{t(`people.roleHint.${role}`)}</p>
      </div>
    </>
  );
}

function InviteSheet({ departments, access, onClose, onInvited }: {
  departments: Department[];
  access: CompanyAccess;
  onClose: () => void;
  onInvited: (invited: { email: string; invite_token: string }[]) => void;
}) {
  const t = useTranslations('corporate');
  const { run, busy, error, setError } = useCorporateSave(access.branchId);
  const [text, setText] = React.useState('');
  const [role, setRole] = React.useState<MemberRole>('employee');
  const [departmentId, setDepartmentId] = React.useState(departments.find((d) => d.is_default)?.id ?? departments[0]?.id ?? '');

  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const { emails, bad } = parseEmails(text);
    if (bad !== null) return setError(t('errors.email', { value: bad }));
    if (emails.length === 0 || emails.length > MAX_INVITES) return setError(t('errors.emails', { max: MAX_INVITES }));
    const done = await run('invite', { account_id: access.accountId, emails, department_id: departmentId, role });
    if (!done) return;
    if (done.invited.length === 0) setError(t('people.noneNew'));
    else onInvited(done.invited);
  };

  const title = t('people.invite');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title}>
      <form noValidate onSubmit={invite} className="space-y-4 px-5 pb-8 pt-2">
        <Labeled label={t('people.emails')} className="block">
          <textarea
            className={cn(INPUT_CLS, 'h-auto py-2')}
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
        <Button type="submit" fullWidth loading={busy}>{t('people.invite')}</Button>
      </form>
    </Sheet>
  );
}

function MemberSheet({ member, departments, access, canInvite, onClose, onDone, onLink }: {
  member: Member;
  departments: Department[];
  access: CompanyAccess;
  canInvite: boolean;
  onClose: () => void;
  onDone: () => void;
  onLink: (inviteToken: string) => void;
}) {
  const t = useTranslations('corporate');
  const confirm = useConfirm();
  const { run, busy, error, setError } = useCorporateSave(access.branchId);
  const [name, setName] = React.useState(member.display_name);
  const [role, setRole] = React.useState<MemberRole>(member.role);
  const [departmentId, setDepartmentId] = React.useState(member.department_id);
  const [allowance, setAllowance] = React.useState(member.daily_allowance?.toString() ?? '');
  const ids = { account_id: access.accountId, member_id: member.id };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const daily_allowance = optionalAmount(allowance, 1000);
    if (!name.trim()) return setError(t('errors.name'));
    if (daily_allowance === 'bad') return setError(t('errors.allowance', { max: 1000 }));
    if (await run('update_member', { ...ids, display_name: name.trim(), department_id: departmentId, role, daily_allowance })) onDone();
  };
  const resend = async () => {
    const label = t('people.resend');
    if (!(await confirm({ title: `${label}: ${member.email}`, body: t('confirm.resend'), confirmLabel: label }))) return;
    const made = await run('resend_invite', ids);
    if (made) onLink(made.invite_token);
  };
  const remove = async () => {
    const label = t('people.remove');
    if (!(await confirm({ title: `${label}: ${member.display_name}`, body: t('confirm.removePerson'), confirmLabel: label, destructive: true }))) return;
    if (await run('remove_member', ids)) onDone();
  };

  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={member.display_name} ariaLabel={member.display_name}>
      <form noValidate onSubmit={save} className="space-y-4 px-5 pb-8 pt-2">
        <p className="break-words text-sm text-muted-foreground">{member.email}</p>
        <Labeled label={t('people.name')} className="block">
          <input className={INPUT_CLS} maxLength={60} value={name} onChange={(e) => { setError(null); setName(e.target.value); }} />
        </Labeled>
        <RoleAndDepartment role={role} departmentId={departmentId} departments={departments} onRole={setRole} onDepartment={setDepartmentId} />
        <Labeled label={`${t('people.ownAllowance')} (${access.symbol})`} className="block">
          <input
            className={INPUT_CLS}
            inputMode="decimal"
            maxLength={8}
            placeholder={t('people.departmentDefault')}
            value={allowance}
            onChange={(e) => { setError(null); setAllowance(e.target.value); }}
          />
        </Labeled>
        {error && <Problem>{error}</Problem>}
        <Button type="submit" fullWidth loading={busy}>{t('form.save')}</Button>
        {canInvite && member.status === 'invited' && (
          <Button type="button" variant="soft" fullWidth disabled={busy} onClick={resend}>{t('people.resend')}</Button>
        )}
        <Button type="button" variant="ghost" fullWidth className="text-danger" disabled={busy} onClick={remove}>{t('people.remove')}</Button>
      </form>
    </Sheet>
  );
}

/** The database keeps only a hash of a token, so its link is seen here and in the email, never again. */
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
        <p>{t('people.linksHint')}</p>
        <ul className="space-y-4">
          {links.map((link) => (
            <li key={link.url} className="space-y-2">
              <Labeled label={link.email} className="block break-words">
                <input
                  ref={(el) => {
                    if (el) fields.current.set(link.url, el);
                    else fields.current.delete(link.url);
                  }}
                  readOnly
                  className={INPUT_CLS}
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
        <p role="status" className={copied ? 'sr-only' : ''}>{copied ? t('people.copied') : failed ? t('people.copyFailed') : ''}</p>
      </div>
    </Sheet>
  );
}
