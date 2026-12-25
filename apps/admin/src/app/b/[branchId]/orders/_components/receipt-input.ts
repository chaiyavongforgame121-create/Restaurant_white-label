import { sortOrderLines, sumMoney } from '@favornoms/shared';
import type { ReceiptInput } from '@favornoms/ui/printer';
import { lineUnitPrice, parseLineModifiers } from './order-lines';

export interface ReceiptOrderItem {
  id?: string;
  item_name: string;
  quantity: number;
  unit_price: number | string;
  subtotal: number | string;
  notes?: string | null;
  /** order_items.modifiers jsonb — the options the diner picked, priced into subtotal. */
  modifiers?: unknown;
  /** The options' share of subtotal. Read from the modifiers jsonb when absent. */
  modifier_total?: number | string | null;
  /** Where the dish sits on the menu: the receipt lists lines category by category. */
  category_position?: number | null;
  item_position?: number | null;
  created_at?: string | null;
}

/** The order shape a receipt needs — money columns arrive as strings over PostgREST. */
export interface ReceiptOrder {
  order_number: string;
  status: string;
  channel: string;
  created_at: string;
  subtotal: number | string;
  delivery_fee: number | string;
  service_fee: number | string;
  service_charge?: number | string;
  tax_amount: number | string;
  tip_amount: number | string;
  discount_amount: number | string;
  meal_credit_amount?: number | string;
  total: number | string;
  /** What the diner's company pays of the total, by invoice; their card pays the rest. */
  corporate_amount?: number | string;
  customer_name: string | null;
  customer_phone: string | null;
  delivery_address: Record<string, unknown> | null;
  order_items: ReceiptOrderItem[];
}

/** A card refund made through Stripe (payment_refunds), pending or succeeded. */
export interface ReceiptRefund {
  amount: number;
  status: string;
  createdAt: string;
}

export interface ReceiptContext {
  branchName: string;
  branchAddress?: string | null;
  branchPhone?: string | null;
  /** payments.method for the settled payment, when the reader may see payments at all. */
  paymentMethod?: string | null;
  currency?: string;
  /** Card refunds, oldest first. Failed and canceled ones moved no money and are not passed. */
  refunds?: readonly ReceiptRefund[];
}

const num = (v: number | string) => Number(v);

/**
 * orders.delivery_address is the jsonb the storefront writes (line1/line2/city/state/
 * postal_code). A delivery receipt with no address on it is the one a driver cannot use.
 */
export function formatReceiptAddress(address: Record<string, unknown> | null): string | null {
  if (!address) return null;
  const parts = ['line1', 'line2', 'city', 'state', 'postal_code']
    .map((key) => (typeof address[key] === 'string' ? (address[key] as string).trim() : ''))
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * Map an order onto the printer package's ReceiptInput, so the back office puts the same
 * 80mm receipt on paper that the counter already prints after a sale.
 *
 * A zero fee is passed as undefined rather than 0 because buildReceipt tests truthiness —
 * either way the row is omitted, but undefined says "there was no delivery charge" instead
 * of asserting a $0.00 one.
 */
export function toReceiptInput(order: ReceiptOrder, ctx: ReceiptContext): ReceiptInput {
  const tax = num(order.tax_amount);
  const tip = num(order.tip_amount);
  const discount = num(order.discount_amount);
  const mealCredit = num(order.meal_credit_amount ?? 0);
  const total = num(order.total);
  const company = num(order.corporate_amount ?? 0);

  // ReceiptInput carries subtotal/delivery/service and nothing else, so a taxed or tipped
  // order would print a TOTAL its own lines never reach. Until the printer package grows
  // rows of its own, these ride on the one free-text line the format has, which keeps the
  // paper adding up. Kept short: it is one line on a 42-column page (both printers wrap it now).
  //
  // Card refunds ride there too, one total for those Stripe has confirmed and one for those it
  // is still processing, however many there were: a reprint for an order whose card was given
  // back, in part or whole, must not read as fully paid, and the line has no room for a list.
  const refundTotal = (status: string) =>
    sumMoney((ctx.refunds ?? []).filter((r) => r.status === status && r.amount > 0).map((r) => r.amount));
  const refunded = refundTotal('succeeded');
  const refundPending = refundTotal('pending');
  const adjustments = [
    tax > 0 ? `Tax ${tax.toFixed(2)}` : null,
    tip > 0 ? `Tip ${tip.toFixed(2)}` : null,
    discount > 0 ? `Discount -${discount.toFixed(2)}` : null,
    company > 0 && company < total ? `Company invoice ${company.toFixed(2)}` : null,
    refunded > 0 ? `Refunded -${refunded.toFixed(2)}` : null,
    refundPending > 0 ? `Refund pending -${refundPending.toFixed(2)}` : null,
  ].filter((line): line is string => line !== null);

  return {
    branchName: ctx.branchName,
    branchAddress: ctx.branchAddress ?? undefined,
    branchPhone: ctx.branchPhone ?? undefined,
    orderNumber: order.order_number,
    // The stored code: both printers word it (receiptChannelLabel, "Dine-in").
    channel: order.channel,
    createdAt: order.created_at,
    // unit_price is the price of the plain dish; subtotal is what the line actually cost,
    // options included (place-order: lineTotal(price, modDelta, qty), rounded once). The
    // printer prints line_total as it is, so the lines always reach the Subtotal printed two
    // rows below them. The unit carries the options and keeps its four decimals: the charged
    // line split and rounded to the cent turned seven $7.995 happy-hour sets into "7 × $8.00".
    // The option names ride on the notes line, which is the one piece of free text the 80mm
    // format gives a line. Lines go in menu order, category by category, as on the drawer.
    items: sortOrderLines(order.order_items).map((item) => {
      const lineTotal = num(item.subtotal);
      const options = parseLineModifiers(item.modifiers).map((m) => m.name);
      const notes = [options.length > 0 ? options.join(', ') : null, item.notes ?? null]
        .filter(Boolean)
        .join(' · ');
      return {
        name: item.item_name,
        quantity: item.quantity,
        // A line with no readable subtotal still has to print something a cashier can read,
        // so it falls back to the base price (and the printer's own line) rather than to NaN.
        unit_price: lineUnitPrice(item),
        ...(Number.isFinite(lineTotal) ? { line_total: lineTotal } : {}),
        notes: notes || null,
        category_position: item.category_position ?? null,
        item_position: item.item_position ?? null,
      };
    }),
    subtotal: num(order.subtotal),
    deliveryFee: num(order.delivery_fee) || undefined,
    serviceFee: num(order.service_fee) || undefined,
    serviceCharge: num(order.service_charge ?? 0) || undefined,
    mealCredit: mealCredit || undefined,
    total,
    // An order the credit covered in full has no payments row, and is not unpaid.
    paymentMethod: ctx.paymentMethod === 'invoice' ? 'Company invoice' : ctx.paymentMethod ?? (mealCredit > 0 && total === 0 ? 'Meal credit' : 'unpaid'),
    customerName: order.customer_name,
    customerPhone: order.customer_phone,
    customerAddress: formatReceiptAddress(order.delivery_address),
    footerNote: adjustments.length > 0 ? adjustments.join(' · ') : undefined,
    currency: ctx.currency ?? 'USD',
  };
}
