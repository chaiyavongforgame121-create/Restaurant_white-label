import { describe, expect, it } from 'vitest';
import { UI_LOCALES } from './index';
import {
  CATALOG,
  COMMON,
  NOTIFY_LOCALES,
  fillTemplate,
  isNotifyLocale,
  notifyLink,
  renderNotification,
  type Text,
} from '../../../../supabase/functions/_shared/notify-catalog';

// notify-worker renders every push, email and SMS from this Deno catalog. A missing translation
// falls back to nothing at all, and a renamed placeholder prints "{eta_minutes}" on a lock screen,
// so the catalog is held to the same rules as the apps' message files (catalog.test.ts).

const placeholders = (text: string) =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(' ');

/** Every Text in the catalog and COMMON, named for the failure message. */
function allTexts(): Array<[string, Text]> {
  const out: Array<[string, Text]> = [];
  for (const [key, entry] of Object.entries(CATALOG)) {
    out.push([`${key}.title`, entry.title], [`${key}.body`, entry.body]);
    for (const [name, text] of Object.entries(entry.variants ?? {})) out.push([`${key}.${name}`, text]);
  }
  for (const [name, text] of Object.entries(COMMON.cta)) out.push([`cta.${name}`, text]);
  for (const [name, text] of Object.entries(COMMON.footer)) out.push([`footer.${name}`, text]);
  for (const [name, text] of Object.entries(COMMON.fallback)) out.push([`fallback.${name}`, text]);
  return out;
}

const STAFF = Object.keys(CATALOG).filter((k) => CATALOG[k]?.audience === 'staff');
const CUSTOMER_ORDER = ['order_confirmed', 'order_ready_pickup', 'order_out_for_delivery', 'order_delivered', 'order_arriving', 'driver_assigned'];
const BRANCH = '11111111-1111-1111-1111-111111111111';

describe('notify catalog', () => {
  it('speaks the same four languages as the apps', () => {
    expect([...NOTIFY_LOCALES]).toEqual([...UI_LOCALES]);
    expect(isNotifyLocale('th')).toBe(true);
    expect(isNotifyLocale('fr')).toBe(false);
    expect(isNotifyLocale(null)).toBe(false);
  });

  it('has the 16 wave 0 templates', () => {
    // Contains, not equals: later waves spread their own entries into CATALOG.
    expect(Object.keys(CATALOG)).toEqual(
      expect.arrayContaining([
        'abandoned_cart', 'birthday_reward', 'delivery_failed_at_door', 'delivery_returned', 'dispatch_failed',
        'driver_assigned', 'low_stock', 'new_dispatch', 'new_message', 'order_arriving', 'order_confirmed',
        'order_delivered', 'order_out_for_delivery', 'order_ready_pickup', 'order_released', 'promo',
      ]),
    );
  });

  it('carries the wave 2 money and group entries, each with a button that exists', () => {
    expect(Object.keys(CATALOG)).toEqual(
      expect.arrayContaining([
        'payment_due', 'payment_failed', 'payment_host_settlement', 'payment_receipt',
        'group_order_invite', 'group_order_reminder', 'group_order_unpicked', 'group_order_locked',
        'group_order_placed', 'group_order_problem', 'group_order_ready', 'group_order_cancelled',
      ]),
    );
    for (const [key, entry] of Object.entries(CATALOG)) expect(COMMON.cta[entry.cta], key).toBeDefined();
    expect(renderNotification('payment_due', { total: '$12.00' }, 'th').cta).toBe('ชำระเงินเลย');
    expect(renderNotification('payment_failed', {}, 'es').cta).toBe('Pagar ahora');
    expect(renderNotification('payment_receipt', {}, 'en').cta).toBe('View order');
    expect(renderNotification('group_order_invite', {}, 'vi').cta).toBe('Mở');
    expect(renderNotification('payment_due', { storefront: 'Grill', total: '$12.00' }, 'en')).toMatchObject({
      title: 'Payment due at Grill',
      body: 'Your payment of $12.00 is ready. Pay with the link.',
    });
  });

  it.each(allTexts())('%s is filled in every language with the same placeholders as English', (_, text) => {
    for (const locale of NOTIFY_LOCALES) {
      expect(text[locale].trim(), locale).not.toBe('');
      expect(placeholders(text[locale]), locale).toBe(placeholders(text.en));
    }
  });

  it('never renders "undefined" or a left-over placeholder, even with no variables', () => {
    for (const template of Object.keys(CATALOG)) {
      for (const locale of NOTIFY_LOCALES) {
        for (const vars of [{}, { sender: 'driver' }, { eta_minutes: null, reason: undefined, storefront: '  ' }]) {
          const m = renderNotification(template, vars, locale);
          for (const part of [m.title, m.body, m.cta]) {
            expect(part, `${template} ${locale}`).not.toMatch(/undefined|null|NaN|\{\w+\}/);
          }
          expect(m.title.trim(), `${template} ${locale}`).not.toBe('');
          expect(m.cta.trim(), `${template} ${locale}`).not.toBe('');
        }
      }
    }
  });

  it('fills the fallback text for a missing reason or storefront', () => {
    expect(renderNotification('delivery_returned', {}, 'es').body).toContain('motivo desconocido');
    expect(renderNotification('order_ready_pickup', { order_number: 'A1' }, 'th').body).toBe(
      'คำสั่งซื้อ A1 พร้อมให้รับที่ ร้าน แล้ว',
    );
    expect(renderNotification('abandoned_cart', { storefront: 'Coastal Grill' }, 'en').body).toBe(
      'Your cart at Coastal Grill is still waiting. Come back and finish your order.',
    );
  });

  it('picks the variant that has its variable', () => {
    expect(renderNotification('driver_assigned', { order_number: 'A1' }, 'en').body).toBe(
      'A driver has taken your order A1.',
    );
    expect(renderNotification('driver_assigned', { order_number: 'A1', eta_minutes: 12 }, 'vi').body).toBe(
      'Đã có tài xế nhận đơn A1 — còn khoảng 12 phút.',
    );
    expect(renderNotification('order_confirmed', { order_number: 'A1', eta_minutes: 0 }, 'en').body).toBe(
      'Order A1 confirmed.',
    );
    expect(
      renderNotification('abandoned_cart', { storefront: 'Grill', subtotal: '$12.50' }, 'en').body,
    ).toBe('Your cart at Grill is still waiting ($12.50). Come back and finish your order.');
  });

  it('new_message: title, sender, preview and button follow who wrote', () => {
    const toDiner = renderNotification('new_message', { sender: 'driver', preview: ' At the gate ' }, 'th');
    expect(toDiner).toMatchObject({ title: 'ข้อความจากคนขับ', body: 'คนขับ: At the gate', cta: 'ดูคำสั่งซื้อ' });
    const toDriver = renderNotification('new_message', { sender: 'customer', has_attachment: true }, 'es');
    expect(toDriver).toMatchObject({ title: 'Mensaje del cliente', body: 'Cliente: 📷 Foto', cta: 'Abrir app de repartidor' });
    expect(renderNotification('new_message', { sender: 'customer', preview: '' }, 'en').body).toBe('Customer: New message');
  });

  it('new_dispatch shows the distance and pay the worker formatted', () => {
    expect(renderNotification('new_dispatch', { distance: '2.3 mi', earnings: '$7.25' }, 'en').body).toBe(
      'New delivery offer: 2.3 mi · $7.25. Open the Driver app.',
    );
  });

  it('promo: the merchant headline as typed, else the catalog title', () => {
    expect(renderNotification('promo', { title: 'Taco {Tuesday}', body: 'Half off' }, 'vi')).toMatchObject({
      title: 'Taco {Tuesday}',
      body: 'Half off',
    });
    expect(renderNotification('promo', { body: 'x' }, 'th').title).toBe('โปรโมชันใหม่');
  });

  it('fills a value once: text inside a value is never read as a placeholder', () => {
    expect(fillTemplate('{a} {b}', { a: '{b}', b: 'x$&y' }, 'en')).toBe('{b} x$&y');
  });

  it('an unknown template stays English with its key as the title', () => {
    const m = renderNotification('mystery', { a: 1 }, 'th');
    expect(m).toMatchObject({ title: 'mystery', body: 'mystery: {"a":1}', cta: 'Open FavorNoms' });
    for (const inherited of ['constructor', '__proto__', 'toString']) {
      expect(renderNotification(inherited, {}, 'vi').title).toBe(inherited);
    }
  });
});

describe('notifyLink', () => {
  it('staff templates open the branch in admin, on the page of their area', () => {
    expect(STAFF).toEqual(
      expect.arrayContaining(['delivery_failed_at_door', 'delivery_returned', 'dispatch_failed', 'low_stock', 'order_released']),
    );
    const PAGES: Array<[RegExp, string]> = [
      [/^low_stock$/, 'inventory'], [/^insights_/, 'insights'], [/^catering_/, 'catering'], [/^meal_plan_/, 'meal-plans'],
    ];
    // These two bring their own page (admin_path): see the courier and POS case below.
    for (const template of STAFF.filter((k) => k !== 'courier_failed' && k !== 'pos_sync_failed')) {
      const link = notifyLink(template, { order_path: '/r/x/orders/1' }, BRANCH);
      expect(link.app).toBe('admin');
      expect(link.path.split('?')[0], template).toBe(`/b/${BRANCH}/${PAGES.find(([re]) => re.test(template))?.[1] ?? 'orders'}`);
      expect(notifyLink(template, {}, null)).toEqual({ app: 'admin', path: '/' });
    }
  });

  it('customer order templates open the order on the storefront', () => {
    for (const template of CUSTOMER_ORDER) {
      expect(notifyLink(template, { order_path: '/r/grill/orders/A1', storefront_path: '/r/grill' }, BRANCH)).toEqual({
        app: 'web',
        path: '/r/grill/orders/A1',
      });
      expect(notifyLink(template, { storefront_path: '/r/grill' }, null)).toEqual({ app: 'web', path: '/r/grill' });
      expect(notifyLink(template, {}, null)).toEqual({ app: 'web', path: '/' });
    }
  });

  it('keeps the push routes the worker had', () => {
    expect(notifyLink('new_dispatch', {}, BRANCH)).toEqual({ app: 'driver', path: '/app/home' });
    expect(notifyLink('new_message', { sender: 'customer', order_path: '/r/g/orders/1' }, BRANCH)).toEqual({
      app: 'driver',
      path: '/app/active',
    });
    expect(notifyLink('new_message', { sender: 'driver', order_path: '/r/g/orders/1' }, BRANCH)).toEqual({
      app: 'web',
      path: '/r/g/orders/1',
    });
    expect(notifyLink('abandoned_cart', { storefront_path: '/r/g' }, BRANCH)).toEqual({ app: 'web', path: '/r/g' });
    expect(notifyLink('birthday_reward', { storefront_path: '/r/g' }, BRANCH)).toEqual({ app: 'web', path: '/r/g/account' });
    expect(notifyLink('birthday_reward', {}, BRANCH)).toEqual({ app: 'web', path: '/' });
  });

  it('a promo link is a local path or https, never another origin by a back door', () => {
    const at = (url: unknown) => notifyLink('promo', { url, storefront_path: '/r/g' }, null).path;
    expect(at('/r/g/menu')).toBe('/r/g/menu');
    expect(at('https://example.com/deal')).toBe('https://example.com/deal');
    expect(at('//evil.example')).toBe('/r/g');
    expect(at('/\\evil.example')).toBe('/r/g');
    expect(at('javascript:alert(1)')).toBe('/r/g');
    expect(at('http://example.com')).toBe('/r/g');
    expect(at(undefined)).toBe('/r/g');
  });

  it('money: the three pay messages open the pay page for a real token; the receipt opens the order', () => {
    const token = 'A'.repeat(40) + '_-9';
    for (const template of ['payment_due', 'payment_failed', 'payment_host_settlement']) {
      expect(notifyLink(template, { storefront_path: '/r/g', pay_token: token }, BRANCH)).toEqual({
        app: 'web',
        path: `/r/g/pay/${token}`,
      });
      for (const bad of ['short', `${token}x`, `${token.slice(1)}/`, '../../x', 7, undefined]) {
        expect(notifyLink(template, { storefront_path: '/r/g', pay_token: bad }, BRANCH).path, String(bad)).toBe('/r/g');
      }
      expect(notifyLink(template, { pay_token: token }, BRANCH).path).toBe('/');
      expect(notifyLink(template, { storefront_path: '//evil.example', pay_token: token }, BRANCH).path).toBe('/');
    }
    expect(notifyLink('payment_receipt', { order_path: '/r/g/orders/A1', storefront_path: '/r/g' }, BRANCH)).toEqual({
      app: 'web',
      path: '/r/g/orders/A1',
    });
    expect(notifyLink('payment_receipt', { storefront_path: '/r/g' }, null).path).toBe('/r/g');
  });

  it('group: every group_order_* message opens the Organizer or invite page on the storefront', () => {
    const share = `/g/${'ab'.repeat(32)}`;
    const host = '/group/3f0e8a52-7d1c-4a8e-9a8f-0b1c2d3e4f50';
    for (const template of Object.keys(CATALOG).filter((k) => k.startsWith('group_order_'))) {
      expect(notifyLink(template, { storefront_path: '/r/g', group_rel: share }, BRANCH)).toEqual({ app: 'web', path: `/r/g${share}` });
      expect(notifyLink(template, { storefront_path: '/r/g', group_rel: share, host_rel: host }, BRANCH).path).toBe(`/r/g${host}`);
      expect(notifyLink(template, { storefront_path: '/r/g', group_rel: '//evil.example' }, BRANCH).path).toBe('/r/g');
    }
    // A wave 3 group template not in CATALOG yet still opens the group, never '/'.
    expect(notifyLink('group_order_hold_renew', { storefront_path: '/r/g', group_rel: share }, null).path).toBe(`/r/g${share}`);
  });

  it('wave 4: insights, catering and meal plan messages render and open their own page', () => {
    const id = '3f0e8a52-7d1c-4a8e-9a8f-0b1c2d3e4f50';
    const vars = { storefront_path: '/r/g', quote_id: id, subscription_id: id, branch_name: 'X', plan_name: 'Lunch 5' };
    expect(renderNotification('insights_weekly_ready', { branch_name: 'X' }, 'th', 'b1')).toMatchObject({
      title: 'รายงานประจำสัปดาห์พร้อมแล้ว',
      link: { app: 'admin', path: '/b/b1/insights' },
    });
    expect(renderNotification('catering_confirmed', vars, 'es', BRANCH)).toMatchObject({
      title: 'Tu evento está reservado',
      cta: 'Abrir',
      link: { app: 'web', path: `/r/g/catering/${id}` },
    });
    expect(notifyLink('catering_request_received', vars, BRANCH)).toEqual({ app: 'admin', path: `/b/${BRANCH}/catering/${id}` });
    expect(renderNotification('meal_plan_paused', vars, 'vi', BRANCH)).toMatchObject({
      body: 'Lunch 5 đang tạm dừng. Tiếp tục khi bạn sẵn sàng.',
      link: { app: 'web', path: `/r/g/account/meal-plans/${id}` },
    });
    expect(notifyLink('meal_plan_order_failed', vars, BRANCH)).toEqual({ app: 'admin', path: `/b/${BRANCH}/meal-plans?tab=days` });
  });

  it('company account messages render and open the invite or the invoice', () => {
    const token = 'ab'.repeat(32);
    const vars = { storefront_path: '/r/g', storefront: 'Grill', company: 'Acme', number: 'CI-000001', total: '$12.50', due_date: 'Feb 16, 2027' };
    expect(renderNotification('corporate_invite', { ...vars, invite_token: token }, 'th', BRANCH)).toEqual({
      title: 'คุณได้รับเชิญเข้าบัญชีของ Acme',
      body: 'สั่งอาหารที่ Grill และเรียกเก็บค่าอาหารกับ Acme',
      cta: 'เปิด',
      link: { app: 'web', path: `/r/g/account/company?invite=${token}` },
    });
    expect(renderNotification('corporate_invoice_ready', { ...vars, invoice_token: token }, 'en', BRANCH)).toEqual({
      title: 'Invoice CI-000001 from Grill',
      body: '$12.50 is due on Feb 16, 2027. Open it to print or pay.',
      cta: 'Pay now',
      link: { app: 'web', path: `/r/g/invoice/${token}` },
    });
    for (const template of ['corporate_invoice_ready', 'corporate_invoice_reminder', 'corporate_invoice_overdue', 'corporate_invoice_paid']) {
      expect(CATALOG[template], template).toBeDefined();
      expect(notifyLink(template, { ...vars, invoice_token: token }, BRANCH).path, template).toBe(`/r/g/invoice/${token}`);
      expect(notifyLink(template, { ...vars, invoice_token: 'short' }, BRANCH), template).toEqual({ app: 'web', path: '/r/g' });
    }
  });

  it('courier and POS messages render and open the order, the delivery board or the POS page', () => {
    const vars = { order_number: 'A1', courier_name: 'Ana P.', provider: 'Uber Direct', order_path: '/r/g/orders/A1', storefront_path: '/r/g' };
    expect(renderNotification('courier_assigned', vars, 'th', BRANCH)).toEqual({
      title: 'ไรเดอร์กำลังมา',
      body: 'Ana P. จาก Uber Direct กำลังไปรับออเดอร์ A1',
      cta: 'ดูคำสั่งซื้อ',
      link: { app: 'web', path: '/r/g/orders/A1' },
    });
    expect(notifyLink('courier_assigned', { storefront_path: '/r/g' }, BRANCH)).toEqual({ app: 'web', path: '/r/g' });
    // The paths courier-adapters.ts and pos-square.ts queue.
    expect(renderNotification('courier_failed', { ...vars, admin_path: `/b/${BRANCH}/deliveries` }, 'en', BRANCH)).toEqual({
      title: 'Courier problem',
      body: 'Order A1 needs a look on Live deliveries.',
      cta: 'Open Orders',
      link: { app: 'admin', path: `/b/${BRANCH}/deliveries` },
    });
    expect(renderNotification('pos_sync_failed', { provider: 'Square', admin_path: `/b/${BRANCH}/pos` }, 'es', BRANCH)).toEqual({
      title: 'Problema de sincronización del POS',
      body: 'Square necesita revisión en la página POS.',
      cta: 'Abrir FavorNoms',
      link: { app: 'admin', path: `/b/${BRANCH}/pos` },
    });
    for (const template of ['courier_failed', 'pos_sync_failed']) {
      for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', 7, undefined]) {
        expect(notifyLink(template, { ...vars, admin_path: bad }, BRANCH), `${template} ${bad}`).toEqual({ app: 'admin', path: '/' });
      }
    }
    expect(notifyLink('pos_order_cancelled', vars, BRANCH)).toEqual({ app: 'admin', path: `/b/${BRANCH}/orders` });
  });

  it('a meal plan cancelled with no money back does not speak of a refund', () => {
    const body = (vars: Record<string, unknown>, locale: 'en' | 'th') =>
      renderNotification('meal_plan_cancelled', { plan_name: 'Lunch 5', ...vars }, locale).body;
    expect(body({ total: '$20.00', refund_kind: 'credit' }, 'en')).toBe('Lunch 5 is cancelled. Remaining days: $20.00 back as credit.');
    // The worker drops a total that is not above 0.
    expect(body({ total: undefined, refund_kind: 'credit' }, 'en')).toBe('Lunch 5 is cancelled.');
    expect(body({}, 'th')).toBe('Lunch 5 ถูกยกเลิก');
  });

  it('every path is local (starts with "/") outside a promo https link', () => {
    const vars = { order_path: '/r/g/orders/1', storefront_path: '/r/g', sender: 'driver' };
    for (const template of [...Object.keys(CATALOG), 'mystery']) {
      for (const branch of [BRANCH, null]) {
        expect(notifyLink(template, vars, branch).path, template).toMatch(/^\/(?![/\\])/);
      }
    }
  });
});
