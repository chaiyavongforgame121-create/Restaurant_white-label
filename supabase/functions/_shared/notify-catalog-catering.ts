// Catering notification texts (docs/phase2/wave4-catering-meal-plans.md §8), spread into CATALOG by one
// import line in ./notify-catalog.ts, plus where a catering message opens and its times in words.
//
// Pure data and pure functions, imports nothing: notify-worker imports it as
// '../_shared/notify-catalog-catering.ts' and
// packages/shared/src/i18n/notify-catalog-catering-edge.test.ts loads it in Node.
//
// The database queues {quote_id, event_name, event_at, timezone, guests, customer} (private.catering_vars),
// and total with catering_quote_sent. The worker fills {event_time} (eventTimeVars) and formats {total}.

export const CATERING_CATALOG = {
  catering_request_received: {
    audience: 'staff',
    title: { en: 'New catering request', es: 'Nueva solicitud de catering', vi: 'Yêu cầu tiệc mới', th: 'มีคำขอจัดเลี้ยงใหม่' },
    body: {
      en: '{customer} asked for {guests} guests on {event_time}.',
      es: '{customer} pidió para {guests} invitados el {event_time}.',
      vi: '{customer} đặt cho {guests} khách vào {event_time}.',
      th: '{customer} ขอสำหรับ {guests} คน วันที่ {event_time}',
    },
    cta: 'open',
  },
  catering_quote_sent: {
    audience: 'customer',
    title: {
      en: 'Your catering quote is ready',
      es: 'Tu cotización está lista',
      vi: 'Báo giá tiệc đã sẵn sàng',
      th: 'ใบเสนอราคาจัดเลี้ยงพร้อมแล้ว',
    },
    body: {
      en: '{event_name} on {event_time}: {total}. Review and confirm.',
      es: '{event_name} el {event_time}: {total}. Revísala y confirma.',
      vi: '{event_name} vào {event_time}: {total}. Xem và xác nhận.',
      th: '{event_name} วันที่ {event_time} ยอด {total} ตรวจสอบและยืนยัน',
    },
    cta: 'open',
  },
  catering_quote_expiring: {
    audience: 'customer',
    title: {
      en: 'Your quote expires tomorrow',
      es: 'Tu cotización vence mañana',
      vi: 'Báo giá hết hạn ngày mai',
      th: 'ใบเสนอราคาหมดอายุพรุ่งนี้',
    },
    body: {
      en: 'Confirm {event_name} before the quote expires.',
      es: 'Confirma {event_name} antes de que venza.',
      vi: 'Hãy xác nhận {event_name} trước khi hết hạn.',
      th: 'ยืนยัน {event_name} ก่อนหมดอายุ',
    },
    cta: 'open',
  },
  catering_confirmed: {
    audience: 'customer',
    title: { en: 'Your event is booked', es: 'Tu evento está reservado', vi: 'Đã đặt tiệc', th: 'จองงานเรียบร้อย' },
    body: {
      en: '{event_name} on {event_time} is confirmed.',
      es: '{event_name} el {event_time} está confirmado.',
      vi: '{event_name} vào {event_time} đã được xác nhận.',
      th: '{event_name} วันที่ {event_time} ได้รับการยืนยันแล้ว',
    },
    cta: 'open',
  },
  catering_cancelled: {
    audience: 'customer',
    title: { en: 'Your event was cancelled', es: 'Tu evento fue cancelado', vi: 'Tiệc đã bị hủy', th: 'งานถูกยกเลิก' },
    body: {
      en: '{event_name} on {event_time} was cancelled. Open it to see any refund.',
      es: '{event_name} el {event_time} fue cancelado. Ábrelo para ver el reembolso.',
      vi: '{event_name} vào {event_time} đã bị hủy. Mở để xem hoàn tiền.',
      th: '{event_name} วันที่ {event_time} ถูกยกเลิก เปิดเพื่อดูการคืนเงิน',
    },
    cta: 'open',
  },
  // The restaurant closed a request or a quote nobody had accepted: no booking and no payment to speak of.
  catering_request_cancelled: {
    audience: 'customer',
    title: {
      en: 'Your catering request was cancelled',
      es: 'Tu solicitud de catering fue cancelada',
      vi: 'Yêu cầu tiệc đã bị hủy',
      th: 'คำขอจัดเลี้ยงถูกยกเลิก',
    },
    body: {
      en: 'The restaurant cancelled {event_name}, planned for {event_time}. You were not charged.',
      es: 'El restaurante canceló {event_name}, previsto para el {event_time}. No se te cobró nada.',
      vi: 'Nhà hàng đã hủy {event_name}, dự kiến vào {event_time}. Bạn không bị tính phí.',
      th: 'ร้านยกเลิก {event_name} ที่นัดไว้วันที่ {event_time} แล้ว ไม่มีการเรียกเก็บเงินจากคุณ',
    },
    cta: 'open',
  },
  catering_customer_cancelled: {
    audience: 'staff',
    title: {
      en: 'Catering cancelled by the customer',
      es: 'Catering cancelado por el cliente',
      vi: 'Khách đã hủy tiệc',
      th: 'ลูกค้ายกเลิกงานจัดเลี้ยง',
    },
    body: {
      en: '{event_name} on {event_time}. Check the refund.',
      es: '{event_name} el {event_time}. Revisa el reembolso.',
      vi: '{event_name} vào {event_time}. Kiểm tra hoàn tiền.',
      th: '{event_name} วันที่ {event_time} ตรวจสอบการคืนเงิน',
    },
    cta: 'open',
  },
  catering_deposit_paid: {
    audience: 'staff',
    title: { en: 'Deposit paid', es: 'Depósito pagado', vi: 'Đã đặt cọc', th: 'ชำระมัดจำแล้ว' },
    body: {
      en: '{event_name} on {event_time}.',
      es: '{event_name} el {event_time}.',
      vi: '{event_name} vào {event_time}.',
      th: '{event_name} วันที่ {event_time}',
    },
    cta: 'open',
  },
} as const;

/** A path on the app's own origin ("/x", never "//host" or "/\host"), as notify-catalog's localPath. */
const localPath = (v: unknown): string | null => (typeof v === 'string' && /^\/(?![/\\])/.test(v) ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a catering message opens: the quote, on the staff board or on the storefront; without a real quote id, the board or the storefront itself. */
export function cateringLink(
  template: string,
  vars: Record<string, unknown>,
  branchId: string | null,
): { app: 'web' | 'admin'; path: string } {
  const quote = typeof vars.quote_id === 'string' && UUID.test(vars.quote_id) ? `/${vars.quote_id}` : '';
  if (CATERING_CATALOG[template as keyof typeof CATERING_CATALOG]?.audience === 'staff') {
    return { app: 'admin', path: branchId ? `/b/${encodeURIComponent(branchId)}/catering${quote}` : '/' };
  }
  const storefront = localPath(vars.storefront_path);
  return { app: 'web', path: storefront && quote ? `${storefront}/catering${quote}` : (storefront ?? '/') };
}

/** An ISO time in words in `zone`, or undefined for one that does not parse. */
function inZone(iso: unknown, locale: string, zone: string, opts: Intl.DateTimeFormatOptions): string | undefined {
  if (typeof iso !== 'string') return undefined;
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale, { ...opts, timeZone: zone }).format(at);
  } catch {
    // A zone Intl does not know: UTC rather than no time at all.
    return new Intl.DateTimeFormat(locale, { ...opts, timeZone: 'UTC' }).format(at);
  }
}

/**
 * event_at / charge_at (ISO) as words in the recipient's language and the branch's zone (vars.timezone), for
 * the catering_ and meal_plan_ templates. Both keys are always returned, undefined when the time is missing,
 * so a queued `event_time` is never shown in place of the real one. Never throws.
 */
export function eventTimeVars(
  vars: Record<string, unknown>,
  locale: 'en' | 'es' | 'vi' | 'th',
): { event_time?: string; charge_date?: string } {
  const zone = typeof vars.timezone === 'string' && vars.timezone.trim() ? vars.timezone.trim() : 'UTC';
  const day = { weekday: 'short', month: 'short', day: 'numeric' } as const;
  return {
    event_time: inZone(vars.event_at, locale, zone, { ...day, hour: 'numeric', minute: '2-digit' }),
    charge_date: inZone(vars.charge_at, locale, zone, day),
  };
}
