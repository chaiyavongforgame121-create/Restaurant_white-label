// What notify-worker says, in the four interface languages, and where each message opens.
//
// Pure data and pure functions. Imports only the pure notify-catalog-<area>.ts files, so
// packages/shared/src/i18n/notify-catalog-edge.test.ts can load it without a Deno runtime. Through
// the Management API / MCP, deploy it with those files as `_shared/*` next to `notify-worker/index.ts`.
//
// The worker formats money and distance before rendering (`earnings`, `subtotal`, `distance`
// arrive as strings), so nothing here formats a number. Merchant text (a promo's title and body, a
// dish name) is passed through untranslated.
//
// Later waves add entries in their own `notify-catalog-<area>.ts`, spread into CATALOG with one
// import line. Reserved names (each wave's contract): group_order_invite, group_order_reminder,
// group_order_locked, group_order_placed, catering_request_received, catering_quote_sent,
// catering_confirmed, meal_plan_upcoming, meal_plan_paused, corporate_invite,
// corporate_invoice_ready, courier_assigned, courier_failed, pos_sync_failed.

// @ts-ignore TS5097: Deno needs the extension; packages/shared's tsc reaches this file through its Vitest pin.
import { MONEY_CATALOG, moneyLinkPath } from './notify-catalog-money.ts';
// @ts-ignore TS5097: as above.
import { GROUP_CATALOG, groupLinkPath } from './notify-catalog-group.ts';
// @ts-ignore TS5097: as above.
import { INSIGHTS_CATALOG } from './notify-catalog-insights.ts';
// @ts-ignore TS5097: as above.
import { CATERING_CATALOG, cateringLink } from './notify-catalog-catering.ts';
// @ts-ignore TS5097: as above.
import { MEAL_PLAN_CATALOG, mealPlanLink } from './notify-catalog-meal-plans.ts';
// @ts-ignore TS5097: as above.
import { CORPORATE_CATALOG, corporateLink } from './notify-catalog-corporate.ts';
// @ts-ignore TS5097: as above.
import { COURIER_CATALOG } from './notify-catalog-couriers.ts';
// @ts-ignore TS5097: as above.
import { POS_CATALOG } from './notify-catalog-pos.ts';

export const NOTIFY_LOCALES = ['en', 'es', 'vi', 'th'] as const;
export type NotifyLocale = (typeof NOTIFY_LOCALES)[number];

export function isNotifyLocale(v: unknown): v is NotifyLocale {
  return typeof v === 'string' && (NOTIFY_LOCALES as readonly string[]).includes(v);
}

export type CtaKey =
  | 'view_order'
  | 'open_driver_app'
  | 'view_offer'
  | 'finish_order'
  | 'open_orders'
  | 'open_account'
  | 'pay'
  | 'open'
  | 'generic';

export type Text = Record<NotifyLocale, string>;

export interface CatalogEntry {
  audience: 'customer' | 'driver' | 'staff' | 'any';
  title: Text;
  body: Text;
  /** Variant texts chosen by renderNotification (e.g. body_eta when eta_minutes is present). */
  variants?: Record<string, Text>;
  cta: CtaKey;
}

export type NotifyLink = { app: 'web' | 'driver' | 'admin'; path: string };

export interface RenderedNotification {
  title: string;
  body: string;
  /** The button label. */
  cta: string;
  link: NotifyLink;
}

export const CATALOG: Record<string, CatalogEntry> = {
  order_confirmed: {
    audience: 'customer',
    title: { en: 'Order confirmed', es: 'Pedido confirmado', vi: 'Đã xác nhận đơn hàng', th: 'ยืนยันคำสั่งซื้อแล้ว' },
    body: {
      en: 'Order {order_number} confirmed.',
      es: 'Pedido {order_number} confirmado.',
      vi: 'Đơn {order_number} đã được xác nhận.',
      th: 'ยืนยันคำสั่งซื้อ {order_number} แล้ว',
    },
    variants: {
      body_eta: {
        en: 'Order {order_number} confirmed. ETA {eta_minutes} min.',
        es: 'Pedido {order_number} confirmado. Llega en unos {eta_minutes} min.',
        vi: 'Đơn {order_number} đã được xác nhận. Dự kiến {eta_minutes} phút.',
        th: 'ยืนยันคำสั่งซื้อ {order_number} แล้ว คาดว่าประมาณ {eta_minutes} นาที',
      },
    },
    cta: 'view_order',
  },
  order_ready_pickup: {
    audience: 'customer',
    title: {
      en: 'Order ready for pickup',
      es: 'Pedido listo para recoger',
      vi: 'Đơn hàng sẵn sàng để lấy',
      th: 'คำสั่งซื้อพร้อมให้รับแล้ว',
    },
    body: {
      en: 'Order {order_number} is ready for pickup at {storefront}.',
      es: 'El pedido {order_number} está listo para recoger en {storefront}.',
      vi: 'Đơn {order_number} đã sẵn sàng để lấy tại {storefront}.',
      th: 'คำสั่งซื้อ {order_number} พร้อมให้รับที่ {storefront} แล้ว',
    },
    cta: 'view_order',
  },
  order_out_for_delivery: {
    audience: 'customer',
    title: { en: 'On the way', es: 'En camino', vi: 'Đang giao', th: 'กำลังจัดส่ง' },
    body: {
      en: 'Order {order_number} is on the way!',
      es: '¡El pedido {order_number} va en camino!',
      vi: 'Đơn {order_number} đang trên đường giao!',
      th: 'คำสั่งซื้อ {order_number} กำลังเดินทางไปหาคุณ!',
    },
    cta: 'view_order',
  },
  order_delivered: {
    audience: 'customer',
    title: { en: 'Delivered', es: 'Entregado', vi: 'Đã giao', th: 'จัดส่งแล้ว' },
    body: {
      en: 'Order {order_number} delivered. Enjoy!',
      es: 'Pedido {order_number} entregado. ¡Buen provecho!',
      vi: 'Đơn {order_number} đã được giao. Chúc ngon miệng!',
      th: 'จัดส่งคำสั่งซื้อ {order_number} แล้ว ขอให้อร่อย!',
    },
    cta: 'view_order',
  },
  driver_assigned: {
    audience: 'customer',
    title: { en: 'Driver assigned', es: 'Repartidor asignado', vi: 'Đã có tài xế', th: 'มีคนขับรับงานแล้ว' },
    body: {
      en: 'A driver has taken your order {order_number}.',
      es: 'Un repartidor tomó tu pedido {order_number}.',
      vi: 'Đã có tài xế nhận đơn {order_number} của bạn.',
      th: 'มีคนขับรับคำสั่งซื้อ {order_number} ของคุณแล้ว',
    },
    variants: {
      body_eta: {
        en: 'A driver has taken your order {order_number} — about {eta_minutes} min away.',
        es: 'Un repartidor tomó tu pedido {order_number}; está a unos {eta_minutes} min.',
        vi: 'Đã có tài xế nhận đơn {order_number} — còn khoảng {eta_minutes} phút.',
        th: 'มีคนขับรับคำสั่งซื้อ {order_number} แล้ว อีกประมาณ {eta_minutes} นาที',
      },
    },
    cta: 'view_order',
  },
  order_arriving: {
    audience: 'customer',
    title: { en: 'Arriving now', es: 'Llegando', vi: 'Sắp đến', th: 'ใกล้ถึงแล้ว' },
    body: {
      en: 'Your driver is arriving with order {order_number} — time to meet them!',
      es: 'Tu repartidor está llegando con el pedido {order_number}. ¡Sal a recibirlo!',
      vi: 'Tài xế sắp đến với đơn {order_number} — hãy ra nhận nhé!',
      th: 'คนขับกำลังมาถึงพร้อมคำสั่งซื้อ {order_number} ออกไปรับได้เลย!',
    },
    cta: 'view_order',
  },
  new_dispatch: {
    audience: 'driver',
    title: { en: 'New delivery offer', es: 'Nueva oferta de entrega', vi: 'Có đơn giao mới', th: 'มีงานส่งใหม่' },
    body: {
      en: 'New delivery offer: {distance} · {earnings}. Open the Driver app.',
      es: 'Nueva oferta de entrega: {distance} · {earnings}. Abre la app de repartidor.',
      vi: 'Đơn giao mới: {distance} · {earnings}. Mở ứng dụng Tài xế.',
      th: 'งานส่งใหม่: {distance} · {earnings} เปิดแอปคนขับ',
    },
    cta: 'open_driver_app',
  },
  new_message: {
    // `sender` is who wrote: 'driver' → the diner gets it, 'customer' → the driver does.
    audience: 'any',
    title: { en: 'Message from the customer', es: 'Mensaje del cliente', vi: 'Tin nhắn từ khách hàng', th: 'ข้อความจากลูกค้า' },
    body: { en: '{sender}: {preview}', es: '{sender}: {preview}', vi: '{sender}: {preview}', th: '{sender}: {preview}' },
    variants: {
      title_from_driver: {
        en: 'Message from your driver',
        es: 'Mensaje de tu repartidor',
        vi: 'Tin nhắn từ tài xế',
        th: 'ข้อความจากคนขับ',
      },
      sender_driver: { en: 'Driver', es: 'Repartidor', vi: 'Tài xế', th: 'คนขับ' },
      sender_customer: { en: 'Customer', es: 'Cliente', vi: 'Khách hàng', th: 'ลูกค้า' },
      preview_photo: { en: '📷 Photo', es: '📷 Foto', vi: '📷 Ảnh', th: '📷 รูปภาพ' },
      preview_empty: { en: 'New message', es: 'Mensaje nuevo', vi: 'Tin nhắn mới', th: 'ข้อความใหม่' },
    },
    cta: 'view_order',
  },
  delivery_failed_at_door: {
    audience: 'staff',
    title: {
      en: 'Delivery failed at the door',
      es: 'La entrega falló en la puerta',
      vi: 'Giao hàng thất bại tại cửa',
      th: 'ส่งไม่สำเร็จที่หน้าประตู',
    },
    body: {
      en: 'Delivery for order failed: {reason}. Open Orders to resolve.',
      es: 'La entrega del pedido falló: {reason}. Abre Pedidos para resolverlo.',
      vi: 'Giao đơn thất bại: {reason}. Mở Đơn hàng để xử lý.',
      th: 'การส่งคำสั่งซื้อไม่สำเร็จ: {reason} เปิดหน้าคำสั่งซื้อเพื่อจัดการ',
    },
    cta: 'open_orders',
  },
  delivery_returned: {
    audience: 'staff',
    title: {
      en: 'Delivery cancelled after pickup',
      es: 'Entrega cancelada después de recoger',
      vi: 'Tài xế hủy sau khi lấy hàng',
      th: 'ยกเลิกการส่งหลังรับของแล้ว',
    },
    body: {
      en: 'Driver cancelled after pickup: {reason}. The order needs attention.',
      es: 'El repartidor canceló después de recoger: {reason}. El pedido necesita atención.',
      vi: 'Tài xế hủy sau khi lấy hàng: {reason}. Đơn hàng cần được xử lý.',
      th: 'คนขับยกเลิกหลังรับของ: {reason} คำสั่งซื้อนี้ต้องได้รับการดูแล',
    },
    cta: 'open_orders',
  },
  order_released: {
    audience: 'staff',
    title: {
      en: 'Scheduled order due',
      es: 'Pedido programado para ahora',
      vi: 'Đơn đặt trước đến giờ làm',
      th: 'ถึงเวลาทำคำสั่งซื้อล่วงหน้า',
    },
    body: {
      en: 'Scheduled order {order_number} is due — start preparing.',
      es: 'El pedido programado {order_number} ya toca: empieza a prepararlo.',
      vi: 'Đơn đặt trước {order_number} đã đến giờ — bắt đầu chuẩn bị.',
      th: 'คำสั่งซื้อล่วงหน้า {order_number} ถึงเวลาแล้ว เริ่มเตรียมได้เลย',
    },
    cta: 'open_orders',
  },
  dispatch_failed: {
    audience: 'staff',
    title: { en: 'No driver found', es: 'No se encontró repartidor', vi: 'Không tìm được tài xế', th: 'ไม่พบคนขับ' },
    body: {
      en: 'No driver found for a delivery — open Orders to re-dispatch.',
      es: 'No se encontró repartidor para una entrega: abre Pedidos para reasignarla.',
      vi: 'Không tìm được tài xế cho một đơn giao — mở Đơn hàng để điều phối lại.',
      th: 'ไม่พบคนขับสำหรับงานส่ง เปิดหน้าคำสั่งซื้อเพื่อจ่ายงานใหม่',
    },
    cta: 'open_orders',
  },
  low_stock: {
    audience: 'staff',
    title: {
      en: 'Low stock alert',
      es: 'Alerta de existencias bajas',
      vi: 'Cảnh báo sắp hết hàng',
      th: 'แจ้งเตือนสต็อกใกล้หมด',
    },
    body: {
      en: 'Low stock: {name} — {remaining} left (threshold {threshold}).',
      es: 'Existencias bajas: {name}, quedan {remaining} (umbral {threshold}).',
      vi: 'Sắp hết: {name} — còn {remaining} (ngưỡng {threshold}).',
      th: 'สต็อกใกล้หมด: {name} เหลือ {remaining} (เกณฑ์ {threshold})',
    },
    // Opens the inventory page, so not "Open Orders".
    cta: 'generic',
  },
  promo: {
    // `title` and `body` are the merchant's own text; the catalog title is used only without one.
    audience: 'customer',
    title: { en: 'New promotion', es: 'Nueva promoción', vi: 'Khuyến mãi mới', th: 'โปรโมชันใหม่' },
    body: { en: '{body}', es: '{body}', vi: '{body}', th: '{body}' },
    cta: 'view_offer',
  },
  abandoned_cart: {
    audience: 'customer',
    title: {
      en: 'You left something in your cart',
      es: 'Dejaste algo en tu carrito',
      vi: 'Bạn còn món trong giỏ hàng',
      th: 'คุณยังมีของค้างในตะกร้า',
    },
    body: {
      en: 'Your cart at {storefront} is still waiting. Come back and finish your order.',
      es: 'Tu carrito en {storefront} te sigue esperando. Vuelve y termina tu pedido.',
      vi: 'Giỏ hàng của bạn tại {storefront} vẫn đang chờ. Quay lại để hoàn tất đơn nhé.',
      th: 'ตะกร้าของคุณที่ {storefront} ยังรออยู่ กลับมาสั่งให้เสร็จได้เลย',
    },
    variants: {
      body_subtotal: {
        en: 'Your cart at {storefront} is still waiting ({subtotal}). Come back and finish your order.',
        es: 'Tu carrito en {storefront} te sigue esperando ({subtotal}). Vuelve y termina tu pedido.',
        vi: 'Giỏ hàng của bạn tại {storefront} vẫn đang chờ ({subtotal}). Quay lại để hoàn tất đơn nhé.',
        th: 'ตะกร้าของคุณที่ {storefront} ยังรออยู่ ({subtotal}) กลับมาสั่งให้เสร็จได้เลย',
      },
    },
    cta: 'finish_order',
  },
  birthday_reward: {
    audience: 'customer',
    title: { en: 'Happy birthday!', es: '¡Feliz cumpleaños!', vi: 'Chúc mừng sinh nhật!', th: 'สุขสันต์วันเกิด!' },
    body: {
      en: '{storefront} added {points} points to your account. Enjoy your day!',
      es: '{storefront} añadió {points} puntos a tu cuenta. ¡Disfruta tu día!',
      vi: '{storefront} đã tặng {points} điểm vào tài khoản của bạn. Chúc bạn một ngày vui!',
      th: '{storefront} เพิ่ม {points} คะแนนให้บัญชีของคุณแล้ว ขอให้เป็นวันที่ดี!',
    },
    cta: 'open_account',
  },
  ...MONEY_CATALOG,
  ...GROUP_CATALOG,
  ...INSIGHTS_CATALOG,
  ...CATERING_CATALOG,
  ...MEAL_PLAN_CATALOG,
  // A plan cancelled before it was paid, or with no days left, gives no money back.
  meal_plan_cancelled: {
    ...MEAL_PLAN_CATALOG.meal_plan_cancelled,
    variants: {
      body_no_refund: {
        en: '{plan_name} is cancelled.',
        es: '{plan_name} fue cancelado.',
        vi: '{plan_name} đã hủy.',
        th: '{plan_name} ถูกยกเลิก',
      },
    },
  },
  ...CORPORATE_CATALOG,
  ...COURIER_CATALOG,
  ...POS_CATALOG,
};

export const COMMON: {
  cta: Record<CtaKey, Text>;
  footer: { account: Text; privacy: Text; why: Text };
  /** What a missing variable of this name renders as. Any other missing variable renders ''. */
  fallback: Record<string, Text>;
} = {
  cta: {
    view_order: { en: 'View order', es: 'Ver pedido', vi: 'Xem đơn hàng', th: 'ดูคำสั่งซื้อ' },
    open_driver_app: { en: 'Open driver app', es: 'Abrir app de repartidor', vi: 'Mở ứng dụng tài xế', th: 'เปิดแอปคนขับ' },
    view_offer: { en: 'View offer', es: 'Ver oferta', vi: 'Xem ưu đãi', th: 'ดูข้อเสนอ' },
    finish_order: { en: 'Finish your order', es: 'Terminar mi pedido', vi: 'Hoàn tất đơn hàng', th: 'สั่งให้เสร็จ' },
    open_orders: { en: 'Open Orders', es: 'Abrir Pedidos', vi: 'Mở Đơn hàng', th: 'เปิดหน้าคำสั่งซื้อ' },
    open_account: { en: 'Open your account', es: 'Abrir tu cuenta', vi: 'Mở tài khoản', th: 'เปิดบัญชีของคุณ' },
    pay: { en: 'Pay now', es: 'Pagar ahora', vi: 'Thanh toán ngay', th: 'ชำระเงินเลย' },
    open: { en: 'Open', es: 'Abrir', vi: 'Mở', th: 'เปิด' },
    generic: { en: 'Open FavorNoms', es: 'Abrir FavorNoms', vi: 'Mở FavorNoms', th: 'เปิด FavorNoms' },
  },
  footer: {
    account: { en: 'Your account', es: 'Tu cuenta', vi: 'Tài khoản của bạn', th: 'บัญชีของคุณ' },
    privacy: {
      en: 'Privacy policy',
      es: 'Política de privacidad',
      vi: 'Chính sách quyền riêng tư',
      th: 'นโยบายความเป็นส่วนตัว',
    },
    why: {
      en: 'You get this email because you ordered from {storefront}.',
      es: 'Recibes este correo porque pediste en {storefront}.',
      vi: 'Bạn nhận email này vì đã đặt món tại {storefront}.',
      th: 'คุณได้รับอีเมลนี้เพราะเคยสั่งอาหารจาก {storefront}',
    },
  },
  fallback: {
    reason: { en: 'unknown reason', es: 'motivo desconocido', vi: 'không rõ lý do', th: 'ไม่ทราบสาเหตุ' },
    storefront: { en: 'the restaurant', es: 'el restaurante', vi: 'nhà hàng', th: 'ร้าน' },
  },
};

/** A variable's text, or null when it has nothing to show (missing, blank, not a finite number). */
function shown(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value.trim() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  return null;
}

/**
 * Fills {placeholders} in one pass (a value that itself contains "{x}" is left as typed). A
 * missing variable renders COMMON.fallback's text for its name, else ''; never "undefined".
 */
export function fillTemplate(text: string, vars: Record<string, unknown>, locale: NotifyLocale): string {
  return text.replace(/\{(\w+)\}/g, (_, name: string) => shown(vars[name]) ?? COMMON.fallback[name]?.[locale] ?? '');
}

/** A path on the app's own origin: "/x", never "//host" or "/\host" (both leave the origin). */
function localPath(value: unknown): string | null {
  return typeof value === 'string' && /^\/(?![/\\])/.test(value) ? value : null;
}

/** A promo's own link: a local path or an https URL. */
function promoTarget(value: unknown): string | null {
  const local = localPath(value);
  if (local) return local;
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Where a message opens. Push uses `path` as is (the app's service worker opens it on its own
 * origin); email prefixes the origin of `app` when `path` starts with "/".
 */
export function notifyLink(template: string, vars: Record<string, unknown>, branchId: string | null): NotifyLink {
  if (template.startsWith('corporate_')) return corporateLink(template, vars);
  if (template.startsWith('group_order_')) return { app: 'web', path: groupLinkPath(vars) };
  if (template.startsWith('catering_')) return cateringLink(template, vars, branchId);
  if (template.startsWith('meal_plan_')) return mealPlanLink(template, vars, branchId);
  const money = moneyLinkPath(template, vars);
  if (money) return { app: 'web', path: money };
  if (template === 'courier_failed' || template === 'pos_sync_failed') {
    return { app: 'admin', path: localPath(vars.admin_path) ?? '/' };
  }
  if (CATALOG[template]?.audience === 'staff') {
    const page = template === 'low_stock' ? 'inventory' : template.startsWith('insights_') ? 'insights' : 'orders';
    return { app: 'admin', path: branchId ? `/b/${encodeURIComponent(branchId)}/${page}` : '/' };
  }
  const storefront = localPath(vars.storefront_path);
  const order = localPath(vars.order_path) ?? storefront ?? '/';
  switch (template) {
    case 'new_dispatch':
      return { app: 'driver', path: '/app/home' };
    case 'new_message':
      return vars.sender === 'driver' ? { app: 'web', path: order } : { app: 'driver', path: '/app/active' };
    case 'promo':
      return { app: 'web', path: promoTarget(vars.url) ?? storefront ?? '/' };
    case 'abandoned_cart':
      // The storefront, not the checkout: the cart lives in the browser it was filled in.
      return { app: 'web', path: storefront ?? '/' };
    case 'birthday_reward':
      return { app: 'web', path: storefront ? `${storefront}/account` : '/' };
  }
  if (template.startsWith('order_') || template === 'driver_assigned' || template === 'courier_assigned') {
    return { app: 'web', path: order };
  }
  return { app: 'web', path: '/' };
}

/**
 * The title, body, button label and link of one message in `locale`. A template not in CATALOG
 * stays English: its key as the title and its variables as the body.
 */
export function renderNotification(
  template: string,
  vars: Record<string, unknown>,
  locale: NotifyLocale,
  branchId: string | null = null,
): RenderedNotification {
  const link = notifyLink(template, vars, branchId);
  // Own keys only: "constructor" or "__proto__" would otherwise find Object's and throw.
  const entry = Object.hasOwn(CATALOG, template) ? CATALOG[template] : undefined;
  if (!entry) {
    return {
      title: template,
      body: `${template}: ${JSON.stringify(vars).slice(0, 200)}`,
      cta: COMMON.cta.generic.en,
      link,
    };
  }

  const variant = (name: string): string | null => entry.variants?.[name]?.[locale] ?? null;
  const values: Record<string, unknown> = { ...vars };
  let title = entry.title[locale];
  let body = entry.body[locale];
  let cta = entry.cta;

  switch (template) {
    case 'order_confirmed':
    case 'driver_assigned':
      if (Number(shown(vars.eta_minutes)) > 0) body = variant('body_eta') ?? body;
      break;
    case 'abandoned_cart':
      if (shown(vars.subtotal)) body = variant('body_subtotal') ?? body;
      break;
    case 'meal_plan_cancelled':
      if (!shown(vars.total)) body = variant('body_no_refund') ?? body;
      break;
    case 'new_message': {
      const fromDriver = vars.sender === 'driver';
      if (fromDriver) title = variant('title_from_driver') ?? title;
      cta = fromDriver ? 'view_order' : 'open_driver_app';
      values.sender = variant(fromDriver ? 'sender_driver' : 'sender_customer');
      // A photo sent without a caption already carries a preview; has_attachment is the fallback.
      values.preview =
        shown(vars.preview) ?? variant(vars.has_attachment === true ? 'preview_photo' : 'preview_empty');
      break;
    }
  }

  // A promo's own headline is the merchant's text, shown as typed (never filled).
  const ownTitle = template === 'promo' ? shown(vars.title) : null;
  return {
    title: ownTitle ?? fillTemplate(title, values, locale),
    body: fillTemplate(body, values, locale),
    cta: COMMON.cta[cta][locale],
    link,
  };
}
