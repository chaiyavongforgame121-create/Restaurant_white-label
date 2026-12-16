// Group Order notification texts (docs/phase2/wave2-group-ordering.md §8), spread into CATALOG by one
// import line in ./notify-catalog.ts, plus where a group message opens and its times in words.
//
// Pure data and pure functions, imports nothing: notify-worker imports it as
// '../_shared/notify-catalog-group.ts' and packages/shared/src/i18n/notify-catalog-group-edge.test.ts
// loads it in Node. Participants get email only (they have no push subscription); the Organizer's
// rows are customer rows. `service_time` / `cutoff_time` are filled by the worker (groupTimeVars).

export const GROUP_CATALOG = {
  group_order_invite: {
    audience: 'customer',
    title: {
      en: "You're invited to a group order",
      es: 'Te invitaron a un pedido en grupo',
      vi: 'Bạn được mời đặt món theo nhóm',
      th: 'คุณได้รับเชิญให้สั่งอาหารแบบกลุ่ม',
    },
    body: {
      en: '{organizer} invited you to {group_title} at {storefront}. Pick your food by {cutoff_time}.',
      es: '{organizer} te invitó a {group_title} en {storefront}. Elige tu comida antes de {cutoff_time}.',
      vi: '{organizer} mời bạn tham gia {group_title} tại {storefront}. Hãy chọn món trước {cutoff_time}.',
      th: '{organizer} ชวนคุณร่วม {group_title} ที่ {storefront} เลือกอาหารก่อน {cutoff_time}',
    },
    cta: 'open',
  },
  group_order_reminder: {
    audience: 'customer',
    title: { en: 'Picks close soon', es: 'Se cierra pronto', vi: 'Sắp hết giờ chọn món', th: 'ใกล้ปิดรับแล้ว' },
    body: {
      en: 'Picks for {group_title} close at {cutoff_time}. Add yours now.',
      es: 'Las elecciones para {group_title} cierran a las {cutoff_time}. Agrega la tuya ahora.',
      vi: 'Hạn chọn món cho {group_title} là {cutoff_time}. Hãy chọn ngay.',
      th: '{group_title} ปิดรับรายการเวลา {cutoff_time} เลือกของคุณตอนนี้เลย',
    },
    cta: 'open',
  },
  group_order_unpicked: {
    audience: 'customer',
    title: {
      en: "Some people haven't picked",
      es: 'Faltan personas por elegir',
      vi: 'Còn người chưa chọn món',
      th: 'ยังมีคนไม่ได้เลือก',
    },
    body: {
      en: "{unpicked} people haven't picked for {group_title}. Picks close at {cutoff_time}.",
      es: '{unpicked} personas aún no eligen para {group_title}. Se cierra a las {cutoff_time}.',
      vi: '{unpicked} người chưa chọn món cho {group_title}. Hạn chót {cutoff_time}.',
      th: 'ยังมี {unpicked} คนที่ยังไม่เลือกใน {group_title} ปิดรับเวลา {cutoff_time}',
    },
    cta: 'open',
  },
  group_order_locked: {
    audience: 'customer',
    title: { en: 'Picks are closed', es: 'Se cerraron las elecciones', vi: 'Đã chốt món', th: 'ปิดรับรายการแล้ว' },
    body: {
      en: '{group_title} is closed. Your order: {items}.',
      es: '{group_title} está cerrado. Tu pedido: {items}.',
      vi: '{group_title} đã chốt. Món của bạn: {items}.',
      th: '{group_title} ปิดรับแล้ว รายการของคุณ: {items}',
    },
    cta: 'open',
  },
  group_order_placed: {
    audience: 'customer',
    title: { en: 'Group order sent', es: 'Pedido en grupo enviado', vi: 'Đã gửi đơn nhóm', th: 'ส่งออเดอร์กลุ่มแล้ว' },
    body: {
      en: '{group_title} went to {storefront} as order {order_number} for {service_time}.',
      es: '{group_title} se envió a {storefront} como pedido {order_number} para {service_time}.',
      vi: '{group_title} đã gửi tới {storefront}, đơn {order_number} lúc {service_time}.',
      th: '{group_title} ส่งถึง {storefront} แล้ว ออเดอร์ {order_number} เวลา {service_time}',
    },
    cta: 'open',
  },
  group_order_problem: {
    audience: 'customer',
    title: {
      en: 'Your group order needs you',
      es: 'Tu pedido en grupo necesita atención',
      vi: 'Đơn nhóm cần bạn xử lý',
      th: 'ออเดอร์กลุ่มต้องให้คุณจัดการ',
    },
    body: {
      en: "We couldn't send {group_title}. Open it to fix it before {service_time}.",
      es: 'No pudimos enviar {group_title}. Ábrelo para arreglarlo antes de {service_time}.',
      vi: 'Chưa gửi được {group_title}. Mở để sửa trước {service_time}.',
      th: 'ส่ง {group_title} ไม่สำเร็จ เปิดเพื่อแก้ไขก่อน {service_time}',
    },
    cta: 'open',
  },
  group_order_ready: {
    audience: 'customer',
    title: { en: 'Ready for pickup', es: 'Listo para recoger', vi: 'Đã sẵn sàng để lấy', th: 'อาหารพร้อมรับแล้ว' },
    body: {
      en: '{group_title} (order {order_number}) is ready at {storefront}.',
      es: '{group_title} (pedido {order_number}) está listo en {storefront}.',
      vi: '{group_title} (đơn {order_number}) đã sẵn sàng tại {storefront}.',
      th: '{group_title} (ออเดอร์ {order_number}) พร้อมรับที่ {storefront} แล้ว',
    },
    cta: 'open',
  },
  group_order_cancelled: {
    audience: 'customer',
    title: {
      en: 'Group order cancelled',
      es: 'Pedido en grupo cancelado',
      vi: 'Đơn nhóm đã bị hủy',
      th: 'ยกเลิกออเดอร์กลุ่มแล้ว',
    },
    body: {
      en: '{group_title} at {storefront} was cancelled.',
      es: '{group_title} en {storefront} fue cancelado.',
      vi: '{group_title} tại {storefront} đã bị hủy.',
      th: '{group_title} ที่ {storefront} ถูกยกเลิกแล้ว',
    },
    cta: 'open',
  },
  // Money §19.5: the payments worker, when the Host's guarantee would run out before picks close.
  group_order_hold_renew: {
    audience: 'customer',
    title: {
      en: 'Renew your card hold',
      es: 'Renueva la retención de tu tarjeta',
      vi: 'Gia hạn tạm giữ thẻ',
      th: 'กันวงเงินบัตรใหม่',
    },
    body: {
      en: 'Your card hold for {group_title} ran out before picks close. Open the group to renew it.',
      es: 'La retención de tu tarjeta para {group_title} venció antes del cierre. Abre el grupo para renovarla.',
      vi: 'Khoản tạm giữ thẻ cho {group_title} đã hết hạn trước giờ chốt. Mở nhóm để gia hạn.',
      th: 'วงเงินที่กันไว้สำหรับ {group_title} หมดอายุก่อนปิดรับ เปิดกลุ่มเพื่อกันวงเงินใหม่',
    },
    cta: 'open',
  },
} as const;

/** A path on the app's own origin ("/x", never "//host" or "/\host"), as notify-catalog's localPath. */
const localPath = (v: unknown): string | null => (typeof v === 'string' && /^\/(?![/\\])/.test(v) ? v : null);
const SHARE_REL = /^\/g\/[0-9a-f]{64}$/;
const HOST_REL = /^\/group\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Where a group message opens: the storefront plus the Organizer page (host_rel) when the row carries
 * one, else the invite page (group_rel). notify-worker keeps host_rel on the Organizer's rows only.
 * Only `/g/<64 hex>` and `/group/<uuid>` are taken; anything else opens the storefront.
 */
export function groupLinkPath(vars: Record<string, unknown>): string {
  const storefront = localPath(vars.storefront_path);
  const host = typeof vars.host_rel === 'string' && HOST_REL.test(vars.host_rel) ? vars.host_rel : null;
  const share = typeof vars.group_rel === 'string' && SHARE_REL.test(vars.group_rel) ? vars.group_rel : null;
  const rel = host ?? share;
  return storefront && rel ? `${storefront}${rel}` : (storefront ?? '/');
}

/** "Fri 6:30 PM" in the branch's zone, or undefined for a time that does not parse. */
function timeInZone(iso: unknown, locale: string, zone: string): string | undefined {
  if (typeof iso !== 'string') return undefined;
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return undefined;
  const opts = { weekday: 'short', hour: 'numeric', minute: '2-digit' } as const;
  try {
    return new Intl.DateTimeFormat(locale, { ...opts, timeZone: zone }).format(at);
  } catch {
    // A zone Intl does not know: UTC rather than no time at all.
    return new Intl.DateTimeFormat(locale, { ...opts, timeZone: 'UTC' }).format(at);
  }
}

/**
 * service_at / cutoff_at (ISO, from private.group_vars) as words in the recipient's language and the
 * branch's zone (vars.timezone). Both keys are always returned, undefined when the time is missing,
 * so a queued `service_time` is never shown in place of the real one. Never throws.
 */
export function groupTimeVars(
  vars: Record<string, unknown>,
  locale: 'en' | 'es' | 'vi' | 'th',
): { service_time?: string; cutoff_time?: string } {
  const zone = typeof vars.timezone === 'string' && vars.timezone.trim() ? vars.timezone.trim() : 'UTC';
  return { service_time: timeInZone(vars.service_at, locale, zone), cutoff_time: timeInZone(vars.cutoff_at, locale, zone) };
}
