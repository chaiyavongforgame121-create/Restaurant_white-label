import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import catering from '../../../../../../../messages/en/catering.json';
import common from '../../../../../../../messages/en/common.json';
import menu from '../../../../../../../messages/en/menu.json';
import { CateringView } from './catering-view';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh, replace: mocks.replace }) }));
vi.mock('@favornoms/database/client', () => ({ getBrowserClient: () => ({ functions: { invoke: mocks.invoke } }) }));
vi.mock('../../_components/menu-item-sheet', () => ({ MenuItemSheet: () => null }));

type Props = React.ComponentProps<typeof CateringView>;
const props = (addresses: Props['context']['addresses']): Props => ({
  base: '/r/x/y',
  branchId: 'b',
  canDeliver: true,
  categories: [{ id: 'c', name: 'Trays' }] as never,
  items: [{ id: 'tray', branchId: 'b', categoryId: 'c', name: 'Pad Thai tray', price: 45, imageUrl: null }] as never,
  modifierTree: null,
  from: null,
  context: {
    enabled: true, tax_rate: 0, timezone: 'America/New_York', addresses,
    settings: {
      min_lead_hours: 24, max_days_ahead: 180, deposit_percent: 25, balance_days: 3, refund_tiers: [],
      deduction_percent: 0, service_charge_percent: 0, service_charge_taxed: false,
    },
  },
});

let root: Root;
const mount = () => { root = createRoot(document.body.appendChild(document.createElement('div'))); };
const show = (addresses: Props['context']['addresses'] = []) =>
  act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ catering, common, menu }} onError={(e) => { throw e; }}>
        <CateringView {...props(addresses)} />
      </NextIntlClientProvider>,
    ),
  );
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text)!;
const field = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  mocks.push.mockReset();
  mount();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

describe('CateringView', () => {
  it('keeps what was typed when the diner leaves to add their first address, and picks that address', async () => {
    await show();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field('catering-name'), 'Office lunch');
      field('catering-name').dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button(catering.event.delivery).click());
    await act(async () => button(catering.event.addAddress).click());
    expect(mocks.push.mock.calls).toEqual([['/r/x/y/account/addresses']]);
    // The refresh of the page being left must not use the draft up.
    await show();

    act(() => root.unmount());
    mount();
    await show([{ id: 'office', label: 'Office', address: null }]);
    expect(field('catering-name').value).toBe('Office lunch');
    expect(field<HTMLSelectElement>('catering-address').value).toBe('office');
  });
});
