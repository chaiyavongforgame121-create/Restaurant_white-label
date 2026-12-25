import type { BranchAccess } from '@/lib/capabilities';
import type { ReportRange } from './report-range';

// Shapes of the six section RPCs added by 20260908100000_branch_report_sections.sql.
// They live next to the screen that draws them rather than in @favornoms/database/queries
// because nothing else reads them, and they are hand-written rather than generated: the
// RPCs return jsonb, which the type generator can only ever describe as `Json`.

type ReportClient = BranchAccess['supabase'];

/** What went wrong, as a stable code the screen translates under `reports.errors`. */
export type SectionErrorCode =
  | 'forbidden'
  | 'rangeTooWide'
  | 'rangeRequired'
  | 'emptyResponse'
  | 'unknown';

export interface SectionError {
  code: SectionErrorCode;
  /** The database's own error code (42501, P0001, PGRST…), shown so support can match it to
   *  the server log. Never the database's text, which is English and not for merchants. */
  ref: string | null;
}

export interface SectionResult<T> {
  data: T | null;
  /** null when the RPC succeeded — even when the branch simply took no orders. */
  error: SectionError | null;
}

/** The six RPCs raise 42501 for a caller without reports.view and name their P0001s. */
export function sectionErrorCode(error: {
  code?: string | null;
  message?: string | null;
}): SectionErrorCode {
  if (error.code === '42501') return 'forbidden';
  if (error.message === 'range_too_wide') return 'rangeTooWide';
  if (error.message === 'range_required') return 'rangeRequired';
  return 'unknown';
}

interface SectionWindow {
  from: string;
  to: string;
  timezone: string;
}

export interface SalesReport extends SectionWindow {
  totals: {
    orders: number;
    /** sum(orders.subtotal) — menu price after modifiers, before any discount. */
    gross_sales: number;
    discounts: number;
    promo_discounts: number;
    /** Loyalty rewards and till discounts: discount_amount minus promo_discount. */
    other_discounts: number;
    /** From audit_logs, the only place a partial refund is recorded. */
    refunds: number;
    refund_count: number;
    net_sales: number;
    tax: number;
    delivery_fees: number;
    /** Card-only by construction — place-order charges it after the payment gate. */
    service_fees: number;
    /** The restaurant's own charge on catering events. Missing until 20261223150000 is applied. */
    service_charges?: number;
    tips: number;
    /** Paid with a gift card or meal credit, so left out of gross_receipts. Missing until 20261223160000 is applied. */
    gift_cards?: number;
    meal_credits?: number;
    /** sum(orders.total): tax, fees and tips included. What the old KPI called Revenue. */
    gross_receipts: number;
    avg_order_value: number;
  };
  daily: {
    day: string;
    orders: number;
    gross_sales: number;
    discounts: number;
    refunds: number;
    gross_receipts: number;
  }[];
  refund_events: { day: string; amount: number }[];
}

export interface OrdersReport extends SectionWindow {
  totals: {
    orders: number;
    completed: number;
    cancelled: number;
    refunded: number;
    in_progress: number;
    cancel_rate_pct: number;
    completion_rate_pct: number;
    avg_order_value: number;
    avg_fulfil_min: number;
  };
  scheduled: { total: number; upcoming: number; fulfilled: number; cancelled: number };
  by_channel: { channel: string; orders: number; cancelled: number; revenue: number }[];
  by_source: { source: string; orders: number; revenue: number }[];
  by_status: { status: string; orders: number }[];
  by_hour: { hour: number; orders: number; revenue: number }[];
  hour_heatmap: { dow: string; hour: number; orders: number; revenue: number }[];
}

export interface MenuReport extends SectionWindow {
  totals: {
    items_sold: number;
    item_revenue: number;
    modifier_revenue: number;
    combo_revenue: number;
    distinct_items: number;
    promo_orders: number;
    promo_discount: number;
    promo_attributed_revenue: number;
  };
  by_item: {
    name: string;
    menu_item_id: string | null;
    quantity: number;
    revenue: number;
    orders: number;
  }[];
  by_category: {
    category: string;
    /** Set only on the two bands the report names itself ('Combos' / 'Uncategorised'); a
     *  category row with null band is the merchant's own name, whatever it says. */
    band?: 'combos' | 'uncategorised' | null;
    quantity: number;
    revenue: number;
  }[];
  by_combo: {
    combo_id: string | null;
    name: string;
    quantity: number;
    revenue: number;
    orders: number;
  }[];
  by_promo: { code: string; orders: number; gross_subtotal: number; discount: number }[];
}

export interface DeliveryReport extends SectionWindow {
  totals: {
    deliveries: number;
    completed: number;
    failed: number;
    cancelled: number;
    in_flight: number;
    avg_ride_min: number;
    avg_total_min: number;
    avg_accept_min: number;
    avg_distance_km: number;
    delivery_fees: number;
    tips_charged: number;
    tips_to_riders: number;
    tips_to_house: number;
    rider_payouts: number;
    rating_count: number;
    avg_stars: number;
  };
  star_distribution: { star: number; count: number }[];
  by_driver: {
    driver_id: string;
    name: string;
    /** False when name is the report's placeholder ('Rider'), not the rider's real name. */
    has_name?: boolean;
    delivered: number;
    avg_ride_min: number;
    tips: number;
    avg_stars: number;
  }[];
}

export interface CustomersReport extends SectionWindow {
  totals: {
    total_customers: number;
    active_customers: number;
    new_customers: number;
    returning_customers: number;
    /** Orders with no customer_id. They can never be attributed, so they are shown
     *  rather than quietly making new + returning fail to add up. */
    guest_orders: number;
    repeat_customers: number;
    avg_orders_per_customer: number;
    avg_spend_per_customer: number;
    points_earned: number;
    points_redeemed: number;
    points_manual: number;
    coupon_uses: number;
    coupon_discount: number;
  };
  top_customers: {
    customer_id: string;
    name: string;
    /** False when name is the report's placeholder ('Guest'), not the customer's real name. */
    has_name?: boolean;
    /** Completed orders in the range at this branch (the Customers page's rule), so never
     *  more than lifetime_orders. */
    orders: number;
    /** Total of those completed orders; never more than lifetime_spent. */
    spend: number;
    last_at: string | null;
    /** Completed orders at THIS branch, all time: the customer row is the branch's own. */
    lifetime_orders: number | null;
    /** Total of those completed orders, the same figure as the Customers page's spend. */
    lifetime_spent: number | null;
    tier: string | null;
  }[];
  by_coupon: { code: string; uses: number; discount: number; customers: number }[];
}

export interface PaymentsReport extends SectionWindow {
  /** Every method x status cell, including the empty ones. Render from these rows, not
   *  from a literal column list — payment_status can gain a label. */
  by_method_status: { method: string; status: string; count: number; amount: number }[];
  by_method: { method: string; count: number; amount: number; settled: number }[];
  totals: {
    payments: number;
    settled: number;
    pending: number;
    failed: number;
    /** Card payments taken online and refunded in full through Stripe; every other payment is
     *  never marked refunded (refund_order records against the order, not the payment). */
    refunded_on_payments: number;
    voided_on_payments: number;
    /** The real refund figure: refund_order's audit rows for cash, transfer and counter card
     *  orders, and the refunds Stripe confirmed for card payments taken online. */
    refunds: number;
    refund_count: number;
    /** Of `refunds`, what went back to cards through Stripe (20260925110000). Optional, like the
     *  three below: a database without that migration does not return them. */
    card_refunds?: number;
    /** Stripe card refunds asked for and not confirmed yet. Not inside `refunds`. */
    card_refunds_pending?: number;
    /** How many Stripe card refunds failed or were canceled: money that did not go back. */
    card_refund_failures?: number;
    service_fee_collected: number;
    unsettled_on_completed_orders: number;
    backfilled_settlements: number;
  };
  refunds_daily: { day: string; amount: number }[];
  /** Disputes Stripe reported on this branch's card payments, by the day they were opened. */
  disputes?: {
    count: number;
    /** Not yet won, lost or closed: the restaurant still has to answer in its Stripe Dashboard. */
    open: number;
    amount: number;
    lost_amount: number;
    won_amount: number;
  };
}

/** Totals of tracked-link activity in the window (get_branch_links_report, 20261218110000). */
export interface LinksFigures {
  clicks: number;
  unique_visitors: number;
  orders: number;
  /** Order subtotals net of discounts, before refunds; cancelled orders left out. */
  sales: number;
  new_customers: number;
}

/** `enabled: false` alone when link_tracking is off for the branch. */
export interface LinksReport extends Partial<SectionWindow> {
  enabled: boolean;
  totals?: LinksFigures & { conversion_pct: number | null };
  by_channel?: (LinksFigures & { channel: string; links: number })[];
  /** Orders desc, clicks desc, label. Archived links only when they had activity. */
  by_link?: (LinksFigures & {
    link_id: string;
    code: string;
    label: string;
    channel: string;
    archived: boolean;
  })[];
}

/** get_branch_courier_report (20261224110000): outside couriers, by the day they were booked. Dollars. */
export interface CourierReport {
  totals: {
    /** Each delivery once; the counts below are of courier jobs. */
    deliveries: number;
    delivered: number;
    failed: number;
    cancelled: number;
    customer_paid: number;
    /** Cancel fees included. */
    courier_cost: number;
    cancel_fees: number;
    tips: number;
    /** customer_paid less courier_cost. */
    store_net: number;
  };
  /** Most delivered first. */
  by_provider: { provider: string; delivered: number; courier_cost: number; avg_minutes: number }[];
}

/** get_item_favorite_counts (20261218100000): customers who have the dish saved now. */
export interface FavoriteCount {
  menu_item_id: string;
  name: string;
  favorites: number;
}

export interface ReportSections {
  sales: SectionResult<SalesReport>;
  orders: SectionResult<OrdersReport>;
  menu: SectionResult<MenuReport>;
  delivery: SectionResult<DeliveryReport>;
  customers: SectionResult<CustomersReport>;
  payments: SectionResult<PaymentsReport>;
  links: SectionResult<LinksReport>;
  favorites: SectionResult<FavoriteCount[]>;
  /** Null when the branch has no outside couriers: not asked, and no section. */
  couriers: SectionResult<CourierReport> | null;
}

/**
 * A failure is never collapsed into `null` here. A merchant staring at "No data" cannot
 * tell a broken session from a quiet week, so the caller gets a coded error plus the
 * database's code, and the database's own words go to the server log.
 */
async function callSection<T>(
  supabase: ReportClient,
  fn: string,
  branchId: string,
  // null for an RPC that takes the branch alone (get_item_favorite_counts: not date-bound).
  range: ReportRange | null,
): Promise<SectionResult<T>> {
  // The generated types have not been regenerated since these RPCs landed, so the name and
  // args are cast — the established pattern in this repo rather than a hand-edited types.ts.
  const args = range
    ? { p_branch_id: branchId, p_from: range.from, p_to: range.to }
    : { p_branch_id: branchId };
  const { data, error } = await supabase.rpc(fn as never, args as never);
  if (error) {
    const parts = [error.message, error.hint, error.details].filter(Boolean);
    console.error(`[reports] ${fn}: ${parts.join(' — ')}${error.code ? ` (${error.code})` : ''}`);
    return { data: null, error: { code: sectionErrorCode(error), ref: error.code || null } };
  }
  if (!data) {
    console.error(`[reports] ${fn}: empty response`);
    return { data: null, error: { code: 'emptyResponse', ref: null } };
  }
  return { data: data as unknown as T, error: null };
}

/**
 * All of them at once. Safe as a Promise.all only because getBranchAccess() has already called
 * auth.getUser() and settled any token refresh: two RPCs racing the same refresh leave the
 * loser authenticated as `anon`, which holds no EXECUTE and reads as "no data".
 */
export async function getReportSections(
  supabase: ReportClient,
  branchId: string,
  range: ReportRange,
  // Delivery is answered per branch (docs/PACKAGING-2026-10-24.md §3) and
  // get_branch_delivery_report has no entitlement check of its own, so a branch that does
  // not deliver is not asked at all. `{ data: null, error: null }` is the shape a quiet
  // section already has, so nothing downstream reads it as a failure.
  includeDelivery = true,
  includeCouriers = false,
): Promise<ReportSections> {
  const [sales, orders, menu, delivery, customers, payments, links, favorites, couriers] = await Promise.all([
    callSection<SalesReport>(supabase, 'get_branch_sales_report', branchId, range),
    callSection<OrdersReport>(supabase, 'get_branch_orders_report', branchId, range),
    callSection<MenuReport>(supabase, 'get_branch_menu_report', branchId, range),
    includeDelivery
      ? callSection<DeliveryReport>(supabase, 'get_branch_delivery_report', branchId, range)
      : Promise.resolve<SectionResult<DeliveryReport>>({ data: null, error: null }),
    callSection<CustomersReport>(supabase, 'get_branch_customers_report', branchId, range),
    callSection<PaymentsReport>(supabase, 'get_branch_payments_report', branchId, range),
    callSection<LinksReport>(supabase, 'get_branch_links_report', branchId, range),
    callSection<FavoriteCount[]>(supabase, 'get_item_favorite_counts', branchId, null),
    includeCouriers ? callSection<CourierReport>(supabase, 'get_branch_courier_report', branchId, range) : null,
  ]);
  return { sales, orders, menu, delivery, customers, payments, links, favorites, couriers };
}
