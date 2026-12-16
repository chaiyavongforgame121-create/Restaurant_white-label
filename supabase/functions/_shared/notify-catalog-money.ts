// The money core's notification texts (docs/phase2/wave2-money-core.md §9), spread into CATALOG by
// one import line in ./notify-catalog.ts. Pure data, imports nothing (the catalog test loads it in
// Node). `total` arrives formatted by notify-worker.

export const MONEY_CATALOG = {
  payment_due: {
    audience: 'customer',
    title: {
      en: 'Payment due at {storefront}',
      es: 'Pago pendiente en {storefront}',
      vi: 'Đến hạn thanh toán tại {storefront}',
      th: 'ถึงกำหนดชำระที่ {storefront}',
    },
    body: {
      en: 'Your payment of {total} is ready. Pay with the link.',
      es: 'Tu pago de {total} está listo. Paga con el enlace.',
      vi: 'Khoản thanh toán {total} của bạn đã sẵn sàng. Hãy thanh toán qua liên kết.',
      th: 'ยอดชำระ {total} พร้อมแล้ว ชำระผ่านลิงก์ได้เลย',
    },
    cta: 'pay',
  },
  payment_failed: {
    audience: 'customer',
    title: {
      en: "Payment didn't go through",
      es: 'El pago no se completó',
      vi: 'Thanh toán không thành công',
      th: 'ชำระเงินไม่สำเร็จ',
    },
    body: {
      en: "We couldn't charge {total} to your saved card. Pay with the link to keep your order.",
      es: 'No pudimos cobrar {total} a tu tarjeta guardada. Paga con el enlace para mantener tu pedido.',
      vi: 'Chúng tôi không thể trừ {total} từ thẻ đã lưu của bạn. Hãy thanh toán qua liên kết để giữ đơn hàng.',
      th: 'เราตัดเงิน {total} จากบัตรที่บันทึกไว้ไม่ได้ ชำระผ่านลิงก์เพื่อรักษาออเดอร์ไว้',
    },
    cta: 'pay',
  },
  payment_host_settlement: {
    audience: 'customer',
    title: {
      en: 'Your group order needs payment',
      es: 'Tu pedido en grupo necesita el pago',
      vi: 'Đơn nhóm cần thanh toán',
      th: 'ออเดอร์กลุ่มรอการชำระเงิน',
    },
    body: {
      en: 'Pay {total} within 15 minutes, or the group order is cancelled and every card hold is released.',
      es: 'Paga {total} en los próximos 15 minutos o el pedido en grupo se cancelará y se liberarán todas las retenciones de tarjeta.',
      vi: 'Hãy thanh toán {total} trong 15 phút, nếu không đơn nhóm sẽ bị hủy và mọi khoản tạm giữ trên thẻ sẽ được giải phóng.',
      th: 'ชำระ {total} ภายใน 15 นาที ไม่เช่นนั้นออเดอร์กลุ่มจะถูกยกเลิก และวงเงินที่กันไว้ในบัตรของทุกคนจะถูกปล่อยคืน',
    },
    cta: 'pay',
  },
  payment_receipt: {
    audience: 'customer',
    title: {
      en: 'Receipt from {storefront}',
      es: 'Recibo de {storefront}',
      vi: 'Biên lai từ {storefront}',
      th: 'ใบเสร็จจาก {storefront}',
    },
    body: {
      en: 'You paid {total}. Thank you!',
      es: 'Pagaste {total}. ¡Gracias!',
      vi: 'Bạn đã thanh toán {total}. Cảm ơn bạn!',
      th: 'คุณชำระ {total} แล้ว ขอบคุณ',
    },
    cta: 'view_order',
  },
} as const;

/** A path on the app's own origin ("/x", never "//host" or "/\host"), as notify-catalog's localPath. */
const localPath = (v: unknown): string | null => (typeof v === 'string' && /^\/(?![/\\])/.test(v) ? v : null);

/**
 * Where a money message opens on the web app, or null for any other template (notifyLink's own
 * routing then applies). The three pay messages open the pay page when pay_token is a real token;
 * the receipt opens like order_*.
 */
export function moneyLinkPath(template: string, vars: Record<string, unknown>): string | null {
  const storefront = localPath(vars.storefront_path);
  switch (template) {
    case 'payment_due':
    case 'payment_failed':
    case 'payment_host_settlement':
      return storefront && typeof vars.pay_token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(vars.pay_token)
        ? `${storefront}/pay/${vars.pay_token}`
        : (storefront ?? '/');
    case 'payment_receipt':
      return localPath(vars.order_path) ?? storefront ?? '/';
  }
  return null;
}
