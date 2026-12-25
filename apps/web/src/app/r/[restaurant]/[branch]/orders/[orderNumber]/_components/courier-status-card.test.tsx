import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NextIntlClientProvider } from 'next-intl';
import { UI_LOCALES } from '@favornoms/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messagesFor } from '@/i18n/messages';
import { CourierStatusCard, type CourierDelivery } from './courier-status-card';

let root: Root;
const show = (delivery: CourierDelivery, locale: (typeof UI_LOCALES)[number] = 'en') => {
  act(() =>
    root.render(
      <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messagesFor(locale)} onError={(e) => { throw e; }}>
        <CourierStatusCard delivery={delivery} />
      </NextIntlClientProvider>,
    ),
  );
  return document.body.textContent!;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

const UBER: CourierDelivery = {
  status: 'assigned', courier_provider: 'uber_direct', courier_name: 'Alex', courier_vehicle: 'Red Toyota Prius',
  courier_tracking_url: 'https://track.example/1', courier_ref: 'A1B2', pod_photo_url: 'https://x.supabase.co/pod.jpg',
};

describe('CourierStatusCard', () => {
  it('is nothing for the store’s own rider, nor for a courier that gave the trip up', () => {
    expect(show({ ...UBER, courier_provider: null })).toBe('');
    expect(show({ ...UBER, status: 'failed' })).toBe('');
    expect(show({ ...UBER, status: 'cancelled' })).toBe('');
  });

  it('says a courier is being found, then who it is, in the same live region', () => {
    show({ status: 'dispatching', courier_provider: 'uber_direct' });
    const status = document.querySelector('[role=status]')!;
    expect(status.textContent).toBe('Finding a courier for your order');
    expect(show(UBER)).toContain('Delivered by Uber');
    expect(document.querySelector('[role=status]')).toBe(status);
    expect(status.textContent).toBe('Alex · Red Toyota Prius');
    show({ ...UBER, courier_vehicle: null });
    expect(status.textContent).toBe('Alex');
  });

  it('links to the courier’s own tracking and shows the support reference while on the way', () => {
    expect(show(UBER)).toContain('Support reference A1B2');
    const link = document.querySelector('a')!;
    expect([link.textContent, link.href, link.target, link.rel]).toEqual([
      'Open live tracking', 'https://track.example/1', '_blank', 'noopener noreferrer',
    ]);
    expect(document.querySelector('img')).toBeNull();
  });

  it('shows the photo and no live tracking once delivered', () => {
    show({ ...UBER, status: 'delivered' });
    expect(document.querySelector('a')).toBeNull();
    expect(document.querySelector('img')!.alt).toBe('Delivery photo');
  });

  it('drops the photo and its caption when the file is gone, also when that was known before React ran', () => {
    show({ ...UBER, status: 'delivered' });
    act(() => void document.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(document.querySelector('figure')).toBeNull();
    expect(document.body.textContent).toContain('Delivered by Uber');

    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    const complete = vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    show({ ...UBER, status: 'delivered' });
    expect(document.querySelector('figure')).toBeNull();
    complete.mockRestore();
  });

  it('names the fleet a partner sent, or just a partner, in every language', () => {
    expect(show({ status: 'picked_up', courier_provider: 'nash', courier_fleet: 'Roadie' })).toBe('Delivered by Roadie');
    expect(UI_LOCALES.map((l) => show({ status: 'picked_up', courier_provider: 'nash' }, l)).sort()).toEqual([
      'Delivered by a delivery partner', 'Entregado por un socio de entrega', 'Giao bởi đối tác giao hàng', 'จัดส่งโดย พาร์ทเนอร์จัดส่ง',
    ]);
  });
});
