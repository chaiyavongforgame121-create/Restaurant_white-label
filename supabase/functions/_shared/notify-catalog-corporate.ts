// Company account emails (docs/phase2/wave5-corporate.md §10), spread into CATALOG by one import line in
// ./notify-catalog.ts, plus where each one opens and its due date in words.
//
// Pure data and pure functions, imports nothing: notify-worker imports it as
// '../_shared/notify-catalog-corporate.ts' and
// packages/shared/src/i18n/notify-catalog-corporate-edge.test.ts loads it in Node.
//
// The database queues {company, invite_token} with corporate_invite and {number, total, due_date,
// invoice_token} with the invoice ones ({company} too with corporate_invoice_ready, no due_date with
// corporate_invoice_paid). {total} is the balance in the two reminders and the payment just received in
// corporate_invoice_paid. The worker fills {storefront} and {due_date} (corporateDateVars) and formats {total}.

export const CORPORATE_CATALOG = {
  corporate_invite: {
    audience: 'customer',
    title: {
      en: 'You’re invited to {company}’s account',
      es: 'Te invitaron a la cuenta de {company}',
      vi: 'Bạn được mời vào tài khoản của {company}',
      th: 'คุณได้รับเชิญเข้าบัญชีของ {company}',
    },
    body: {
      en: 'Order at {storefront} and bill your meals to {company}.',
      es: 'Pide en {storefront} y carga tus comidas a {company}.',
      vi: 'Đặt món tại {storefront} và tính tiền bữa ăn cho {company}.',
      th: 'สั่งอาหารที่ {storefront} และเรียกเก็บค่าอาหารกับ {company}',
    },
    cta: 'open',
  },
  corporate_invoice_ready: {
    audience: 'customer',
    title: {
      en: 'Invoice {number} from {storefront}',
      es: 'Factura {number} de {storefront}',
      vi: 'Hóa đơn {number} từ {storefront}',
      th: 'ใบแจ้งหนี้ {number} จาก {storefront}',
    },
    body: {
      en: '{total} is due on {due_date}. Open it to print or pay.',
      es: '{total} vence el {due_date}. Ábrela para imprimir o pagar.',
      vi: '{total} đến hạn ngày {due_date}. Mở để in hoặc thanh toán.',
      th: 'ยอด {total} ครบกำหนดวันที่ {due_date} เปิดเพื่อพิมพ์หรือชำระเงิน',
    },
    cta: 'pay',
  },
  corporate_invoice_reminder: {
    audience: 'customer',
    title: {
      en: 'Reminder: invoice {number}',
      es: 'Recordatorio: factura {number}',
      vi: 'Nhắc nhở: hóa đơn {number}',
      th: 'แจ้งเตือน: ใบแจ้งหนี้ {number}',
    },
    body: {
      en: '{total} is due on {due_date}.',
      es: '{total} vence el {due_date}.',
      vi: '{total} đến hạn ngày {due_date}.',
      th: 'ยอด {total} ครบกำหนดวันที่ {due_date}',
    },
    cta: 'pay',
  },
  corporate_invoice_overdue: {
    audience: 'customer',
    title: {
      en: 'Invoice {number} is overdue',
      es: 'La factura {number} está vencida',
      vi: 'Hóa đơn {number} đã quá hạn',
      th: 'ใบแจ้งหนี้ {number} เลยกำหนดชำระ',
    },
    body: {
      en: '{total} was due on {due_date}. Ordering on account may be put on hold until it is paid.',
      es: '{total} vencía el {due_date}. Los pedidos a cuenta pueden suspenderse hasta que se pague.',
      vi: '{total} đến hạn ngày {due_date}. Việc đặt món tính vào tài khoản có thể bị tạm dừng cho đến khi thanh toán.',
      th: 'ยอด {total} ครบกำหนดเมื่อ {due_date} การสั่งแบบเรียกเก็บอาจถูกระงับจนกว่าจะชำระ',
    },
    cta: 'pay',
  },
  corporate_invoice_paid: {
    audience: 'customer',
    title: {
      en: 'Payment received for invoice {number}',
      es: 'Pago recibido de la factura {number}',
      vi: 'Đã nhận thanh toán hóa đơn {number}',
      th: 'ได้รับชำระใบแจ้งหนี้ {number} แล้ว',
    },
    body: {
      en: 'Thank you. We received {total}.',
      es: 'Gracias. Recibimos {total}.',
      vi: 'Cảm ơn. Chúng tôi đã nhận {total}.',
      th: 'ขอบคุณ เราได้รับยอด {total} แล้ว',
    },
    cta: 'open',
  },
} as const;

const TOKEN = /^[0-9a-f]{64}$/;

/** Where a company email opens: the invite on the company page, the rest on the invoice page; without a real token, the storefront. */
export function corporateLink(template: string, vars: Record<string, unknown>): { app: 'web'; path: string } {
  const storefront = typeof vars.storefront_path === 'string' && /^\/r\/[a-z0-9-]+(\/[a-z0-9-]+)?$/.test(vars.storefront_path)
    ? vars.storefront_path
    : null;
  const invite = template === 'corporate_invite';
  const token = invite ? vars.invite_token : vars.invoice_token;
  if (!storefront || typeof token !== 'string' || !TOKEN.test(token)) return { app: 'web', path: storefront ?? '/' };
  return { app: 'web', path: `${storefront}${invite ? '/account/company?invite=' : '/invoice/'}${token}` };
}

/**
 * due_date ('YYYY-MM-DD') as words in the reader's language. Always returned, undefined when it is missing or
 * broken, so the queued text is never shown in its place. Never throws.
 */
export function corporateDateVars(vars: Record<string, unknown>, locale: 'en' | 'es' | 'vi' | 'th'): { due_date?: string } {
  const at = typeof vars.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(vars.due_date) ? Date.parse(vars.due_date) : NaN;
  if (!Number.isFinite(at)) return { due_date: undefined };
  // Thai defaults to the Buddhist year; the invoice page shows the Gregorian one.
  const format = new Intl.DateTimeFormat(locale === 'th' ? 'th-u-ca-gregory' : locale, {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  return { due_date: format.format(at) };
}
