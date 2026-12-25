// A group billed to a company (docs/phase2/wave5-corporate.md §9): who is offered it, what the setup form asks and
// sends, and that the invite and Organizer pages name the company and ask nobody to pay.

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupRoster, GroupSetup, GroupView } from '@/lib/group-api';
import { messagesFor } from '@/i18n/messages';
import { InviteView } from '../../../g/[token]/_components/invite-view';
import { OrganizerView } from '../../[groupId]/_components/organizer-view';
import GroupSetupPage from '../page';
import { SetupView, type GroupCompany } from './setup-view';

const mocks = vi.hoisted(() => ({
  createGroup: vi.fn(),
  rpc: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
  features: {} as Record<string, boolean>,
}));
vi.mock('next/navigation', () => ({ useRouter: () => mocks.router, redirect: vi.fn() }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/group-api', async (original) => ({ ...(await original<object>()), createGroup: mocks.createGroup }));
vi.mock('@/lib/tenant', () => ({
  resolveTenant: async () => ({ restaurant: { slug: 'x' }, branch: { id: 'b', slug: 'y' } }),
  resolveStorefrontStatus: async () => ({ features: mocks.features }),
}));
vi.mock('@/lib/schedule-delivery', () => ({ resolveScheduleDelivery: async () => ({}) }));
vi.mock('@favornoms/database/queries', async (original) => ({
  ...(await original<object>()),
  listCategories: async () => [],
  listMenuItems: async () => [],
  listActiveCombos: async () => [],
}));
vi.mock('@favornoms/database/server', () => ({
  getServerClient: async () => {
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: null }) };
    const user = { id: 'u' };
    return {
      auth: { getSession: async () => ({ data: { session: { user } } }), getUser: async () => ({ data: { user } }) },
      from: () => q,
      rpc: mocks.rpc,
    };
  },
}));

const setup: GroupSetup = {
  enabled: true, cutoff_default_min: 60, floor_min: 30, max_days: 7, max_people: 100, min_order: null, pay_at_pickup: false, card_pay: false, delivery: false,
};
const acme: GroupCompany = { id: 'acme', name: 'Acme', unusable: null, departmentId: 'sales', departments: [{ id: 'sales', name: 'Sales', limit: 15 }] };
const intl = (children: React.ReactNode) => (
  // A missing or malformed message throws instead of printing its key.
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={messagesFor('en')} onError={(e) => { throw e; }}>
    {children}
  </NextIntlClientProvider>
);

let root: Root;
const show = (companies: GroupCompany[], over: Partial<GroupSetup> = {}) =>
  act(async () =>
    root.render(
      intl(
        <SetupView
          base="/r/x/y" branchId="b" setup={{ ...setup, ...over }} canDeliver={false} menu={{ categories: [], items: [], combos: [] }}
          addresses={[]} defaultName="Ann" defaultPhone="5552345678" companies={companies}
          scheduling={{
            enabled: true, timezone: 'UTC', openingHours: [], minLeadMinutes: 30, maxDays: 7, slotMinutes: 30, deliveryWindows: null, pickupWindows: null, policy: null,
          }}
        />,
      ),
    ),
  );
const text = () => document.body.textContent!;
const billSwitch = () => [...document.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find((i) => i.parentElement!.textContent === 'Bill to my company');
const submit = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const field = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const press = (el: HTMLElement) => act(async () => el.click());
const set = (id: string, value: string) =>
  act(async () => {
    const el = field<HTMLInputElement | HTMLSelectElement>(id);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
/** Every field but the budget, then Create. */
const create = async (budget: string) => {
  const when = document.querySelector<HTMLSelectElement>('select[id^="setup-when"]')!;
  await set(when.id, [...when.options].find((o) => o.value)!.value);
  await set('setup-budget-pp', budget);
  await press(submit());
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T10:00:00Z') });
  mocks.createGroup.mockResolvedValue({ data: { group_id: 'g', share_token: 's' }, error: null });
  mocks.features = { group_ordering: true, corporate: true };
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the setup page', () => {
  const companies = async () => {
    const page = (await GroupSetupPage({ params: Promise.resolve({ restaurant: 'x', branch: 'y' }) })) as React.ReactElement<{ companies: GroupCompany[] }>;
    return page.props.companies;
  };
  const account = (over: object) => ({ account_id: 'acme', account_name: 'Acme', unusable: null, role: 'organizer', department: { id: 'sales', name: 'Sales' }, allowance: 15, ...over });

  it('offers a company to its organizers and account managers only, the latter with every department', async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'group_order_setup') return { data: setup, error: null };
      if (name === 'corporate_portal') return { data: { departments: [{ id: 'sales', name: 'Sales', daily_allowance: 15 }, { id: 'lab', name: 'Lab', daily_allowance: null }] }, error: null };
      return { data: { accounts: [account({}), account({ account_id: 'e', role: 'employee' }), account({ account_id: 'boss', role: 'account_manager' })] }, error: null };
    });
    expect((await companies()).map((c) => [c.id, c.departments.map((d) => `${d.name} ${d.limit}`)])).toEqual([
      // 15 is the person's own daily allowance, not what a group is held to.
      ['acme', ['Sales null']],
      ['boss', ['Sales 15', 'Lab null']],
    ]);
  });

  it('reads no company where company accounts are off, and none when the read fails', async () => {
    mocks.rpc.mockImplementation(async (name: string) => (name === 'group_order_setup' ? { data: setup, error: null } : { data: null, error: { message: 'x' } }));
    expect(await companies()).toEqual([]);
    mocks.rpc.mockClear();
    mocks.features = { group_ordering: true };
    expect(await companies()).toEqual([]);
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual(['group_order_setup']);
  });
});

describe('the setup form', () => {
  it('without a company nothing is offered, and a store that takes no cash still cannot start a group', async () => {
    await show([]);
    expect(billSwitch()).toBeUndefined();
    expect(text()).toContain('Pay when you pick up');
    expect(submit().disabled).toBe(true);
    await show([], { pay_at_pickup: true });
    await create('');
    expect(mocks.createGroup.mock.calls[0]![1]).not.toHaveProperty('corporate');
  });

  it('billed to a company: no way to pay is asked, the budget is, and the company is sent', async () => {
    await show([acme], { card_pay: true });
    expect(text()).toContain('How will people pay?');
    await press(billSwitch()!);
    expect(text()).not.toContain('How will people pay?');
    expect(text()).toContain('Acme');
    expect(text()).toContain('Department: Sales');
    expect(field<HTMLInputElement>('setup-budget-pp').required).toBe(true);
    await create('15.01');
    expect(mocks.createGroup).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('The per-person budget can be at most $15.00.');
    await create('15');
    expect(mocks.createGroup.mock.calls[0]![1]).toMatchObject({
      budget_per_person: 15, pay: { mode: 'pay_at_pickup' }, corporate: { account_id: 'acme', department_id: 'sales' },
    });
    expect(mocks.router.replace).toHaveBeenCalled();
  });

  it('an account manager picks the department; a refusal is said in words beside the company or the budget', async () => {
    await show([{ ...acme, departments: [...acme.departments, { id: 'lab', name: 'Lab', limit: null }] }]);
    await press(billSwitch()!);
    await set('setup-department', 'lab');
    mocks.createGroup.mockResolvedValueOnce({ data: null, error: { code: 'corporate_role', detail: {} } });
    await create('40');
    expect(mocks.createGroup.mock.calls[0]![1]).toMatchObject({ corporate: { account_id: 'acme', department_id: 'lab' } });
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('Only Organizers and account managers can bill this to the company.');
    mocks.createGroup.mockResolvedValueOnce({ data: null, error: { code: 'over_allowance', detail: { limit: 20 } } });
    await press(submit());
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('The per-person budget can be at most $20.00.');
  });

  it('a company on hold cannot be chosen and says why', async () => {
    await show([{ ...acme, unusable: 'account_blocked' }]);
    expect(billSwitch()!.disabled).toBe(true);
    expect(text()).toContain("Your company's account is on hold.");
  });
});

describe('the invite and Organizer pages', () => {
  const round = {
    id: 'r', position: 1, name: null, service_at: '2027-01-06T12:00:00Z', cutoff_at: '2027-01-06T10:00:00Z', status: 'open' as const, allowed_item_ids: null,
    allowed_combo_ids: null, allowed_category_ids: null, round_total: 0, picked_count: 0, order_number: null, order_status: null,
  };
  const group = {
    id: 'g', kind: 'group' as const, title: 'Lunch', organizer_name: 'Ann', channel: 'pickup' as const, pickup_person_name: 'Ann', budget_per_person: 15,
    budget_total: null, notes: null, branch_id: 'b', timezone: 'UTC', max_people: 100, pay_mode: 'pay_at_pickup' as const,
  };
  const menu = { categories: [], items: [], combos: [], modifiers: {} } as unknown as React.ComponentProps<typeof InviteView>['menu'];
  const invite = (company_name: string | null) =>
    renderToStaticMarkup(
      intl(
        <InviteView
          token="t" base="/r/x/y" branchId="b" loadError={null} menu={menu} signedIn={false} defaultName=""
          initialView={{ available: true, group: { ...group, cancelled: false, company_name }, rounds: [round], me: null, roster: [] } as GroupView}
        />,
      ),
    );
  const organizer = (company_name: string | null, submit_error: string | null = null) =>
    renderToStaticMarkup(
      intl(
        <OrganizerView
          base="/r/x/y" branchId="b" menu={menu} isNew={false} taxRate={0} serviceFeePercent={0}
          initialRoster={{
            group: { ...group, contact_phone: '', share_token: 's', cancelled_at: null, status: 'open', min_order: null, company_name },
            rounds: [{ ...round, status: submit_error ? 'locked' : 'open', submit_error, submitting_at: null, order_id: null }],
            participants: [{ id: 'p', display_name: 'Bo', email: null, drop_point: null, is_organizer: false, status: 'joined', paid_at: null, paid_via: null, has_link: true, total: 0 }],
            lines: [],
          } as GroupRoster}
        />,
      ),
    );

  it('name the company that pays, and no other group does', () => {
    expect(invite('Acme')).toContain('Company pays: Acme');
    expect(invite(null)).not.toContain('Company pays');
    expect(organizer('Acme')).toContain('Company pays: Acme');
    expect(organizer(null)).not.toContain('Company pays');
  });

  it('the Organizer has nobody to tick as paid, and reads why the company refused the order', () => {
    expect(organizer(null)).toContain('type="checkbox"');
    expect(organizer('Acme')).not.toContain('type="checkbox"');
    // renderToStaticMarkup escapes the apostrophe.
    expect(organizer('Acme', 'corporate_credit_limit')).toContain('Your company has reached its credit limit.');
  });
});
