// The plan page's arithmetic, with no React in it.
//
// The page reads money in two directions at once: what is paid ONCE today (the plan's
// first-time setup, a new branch's setup) and what is paid EVERY MONTH afterwards. The
// owner's one instruction about the page was that the two must never be added together —
// "ทำให้มันเข้าใจง่ายหน่อยเดี๋ยวผู้ใช้จะงง". Keeping the derivation here means the view only
// renders numbers it was handed, and those numbers can be checked against the owner's own
// examples (docs/PACKAGING-2026-10-24.md §1) in a unit test.
//
// Since 2026-10-24 there is one plan with every feature in it. Delivery is no longer bought
// per branch, so nothing here knows which branches deliver: that is a switch in branch
// settings, not a line on the bill (§3).
//
// Every price comes from the catalog (billing_products). Nothing in this file knows that
// the setup is 199 or that a branch is 49, and the server re-prices every purchase anyway
// (private.billing_price_one_time, public.request_package_change) — this module exists so
// the merchant reads the same figure before the server says it.

import {
  NOTHING_PAID,
  PLAN_TRIAL,
  PRODUCT_EXTRA_BRANCH,
  branchMonthly,
  currentSelection,
  monthlyLines,
  oneTimeLines,
  packageMonthlyTotal,
  packageOneTimeTotal,
  type BillingPaidState,
  type BillingProduct,
  type Entitlements,
  type PackageSelection,
  type PriceLine,
} from '@favornoms/shared';

/**
 * One branch of the restaurant, as the bill lists it. get_billing_overview also says whether
 * the branch delivers now; the page does not read it, because a branch that switched delivery
 * off pays what every other branch pays, and that switch is not a billing matter.
 */
export interface PlanBranch {
  id: string;
  name: string;
}

/**
 * A catalog row's two prices. Zero when the product is missing — never a guess — which is
 * why the page asks canQuote() before it shows any of them.
 */
export interface CatalogPrice {
  monthly: number;
  once: number;
}

export function priceOf(catalog: BillingProduct[], code: string): CatalogPrice {
  const product = catalog.find((p) => p.code === code);
  return {
    monthly: Number(product?.monthly_price ?? 0),
    once: Number(product?.one_time_price ?? 0),
  };
}

/**
 * Can this catalog price the selection at all?
 *
 * listBillingProducts answers a failed read with an empty list, and every price derived from an
 * empty list is 0. The page used to render those zeros as a quote — "$0/mo" on every branch,
 * "$0 every month", "Nothing. Everything in this package is already paid for." — with Confirm
 * still enabled, so a merchant could file a request believing it was free. The catalog always
 * holds the plan being bought and the additional branch (every page offers "Add a branch"),
 * so if either is missing the read failed, and the page says that instead of quoting. The
 * landing page makes the same call when its catalog read fails: it leaves the numbers out
 * rather than inventing them.
 *
 * The withdrawn delivery product is NOT required. It is inactive since 2026-10-24 and the page
 * reads active products only, so asking for it would put every merchant — a suspended one too,
 * for whom this page is the only way back — on "Prices unavailable".
 *
 * Nor is the additional branch, when the selection needs none (branchSeats within the plan's
 * included seats). The platform switched it off on 2026-11-27, merchants read active products
 * only, and requiring it put every merchant on "Prices unavailable" — no renewal, no code, no
 * way back for a suspended one — although a one-branch package never prices a seat. The plan
 * row alone still tells a failed read (an empty list) from a real one.
 */
export function canQuote(catalog: BillingProduct[], planCode: string, branchSeats = 1): boolean {
  const plan = catalog.find((p) => p.code === planCode && p.kind === 'plan');
  if (!plan) return false;
  if (seatsOnSale(catalog)) return true;
  return Math.max(1, Math.trunc(branchSeats || 1)) <= Math.max(1, plan.included_seats || 1);
}

/** Whether a branch beyond the plan's own can be bought: the additional-branch product is in the
 *  catalog the merchant reads (active products only). */
export function seatsOnSale(catalog: BillingProduct[]): boolean {
  return catalog.some((p) => p.code === PRODUCT_EXTRA_BRANCH);
}

/** The catalog's name for a product, falling back to its code rather than to nothing. */
export function productName(catalog: BillingProduct[], code: string): string {
  return catalog.find((p) => p.code === code)?.name ?? code;
}

/**
 * What the page falls back to when `get_billing_overview` cannot be read — an old deployment
 * that predates it, or a refused read — built from the entitlements and the branch list.
 *
 * Losing the overview must not turn into a sales pitch: a restaurant that already pays for its
 * plan and its branches would otherwise be quoted the first-time setup all over again. This
 * mirrors what private.billing_paid_state() derives when the ledger is empty. A trial has
 * bought nothing, so it prices against NOTHING_PAID, exactly as the server will.
 */
export function fallbackOverview(
  entitlements: Entitlements,
  rows: Array<{ id: string; name: string }>,
): { branches: PlanBranch[]; paid: BillingPaidState } {
  const paidPlan = entitlements.planCode !== 'none' && entitlements.planCode !== PLAN_TRIAL;
  const paid: BillingPaidState = paidPlan
    ? { basePaid: true, seatsPaid: Math.max(1, entitlements.branchSeats) }
    : NOTHING_PAID;
  return {
    paid,
    branches: rows.map((b) => ({ id: b.id, name: b.name })),
  };
}

// --- the selection -----------------------------------------------------------

/**
 * The most branches the stepper offers. It sits inside the range request_package_change and
 * validate_billing_discount accept, so nothing the page can send is refused for its size; a
 * restaurant with more branches than this still gets a floor of its own branch count from
 * minimumSeats(), which the clamps below let through.
 */
export const MAX_SEATS = 99;

/**
 * A seat can never be dropped below the branches already open: the database trigger would
 * refuse the write anyway, so refusing it here keeps the quoted total honest. Hidden
 * branches hold no seat, which is why this counts `branchesUsed` and not every row.
 */
export function minimumSeats(entitlements: Entitlements, branches: PlanBranch[]): number {
  return Math.max(1, entitlements.branchesUsed, branches.length);
}

/** Whole seats inside the allowed range. */
export function normalizeSelection(sel: PackageSelection, minSeats: number): PackageSelection {
  return {
    planCode: sel.planCode,
    branchSeats: Math.max(minSeats, Math.min(MAX_SEATS, Math.trunc(sel.branchSeats || 1))),
  };
}

/**
 * The selection the page starts from: the plan the restaurant is on (a trial opens on the
 * plan it would buy), with the branches it pays for.
 *
 * There is no deep link to honour any more. `?add=delivery&branch=<uuid>` used to switch a
 * branch's delivery on here; delivery is in the plan now, and a link still carrying it opens
 * the page as it is.
 */
export function openingSelection(args: {
  entitlements: Entitlements;
  minSeats: number;
}): PackageSelection {
  return normalizeSelection(currentSelection(args.entitlements), args.minSeats);
}

export function withSeats(sel: PackageSelection, seats: number, minSeats: number): PackageSelection {
  return { ...sel, branchSeats: Math.max(minSeats, Math.min(MAX_SEATS, Math.trunc(seats || 1))) };
}

export function sameSelection(a: PackageSelection, b: PackageSelection): boolean {
  return selectionKey(a) === selectionKey(b);
}

/**
 * A stable string for one selection. It is what tells the page that a discount quote was
 * priced against something else: change the branch count and the server's number no longer
 * applies, so it is dropped and the code re-priced rather than shown against the wrong total.
 */
export function selectionKey(sel: PackageSelection): string {
  return `${sel.planCode}|${Math.max(1, Math.trunc(sel.branchSeats || 1))}`;
}

/**
 * The selection a queued or decided request asks for, as the page's own shape.
 *
 * A request filed before 2026-10-24 also names the branches it wanted to deliver from
 * (delivery_branch_ids). That is not read: nothing the page can send carries it any more, so
 * keeping it would make the request look different from the very selection that filed it.
 */
export function selectionFromRequest(req: {
  plan_code: string;
  branch_seats: number;
}): PackageSelection {
  return {
    planCode: req.plan_code,
    branchSeats: Math.max(1, Math.trunc(Number(req.branch_seats) || 1)),
  };
}

/**
 * Does this selection differ from what the restaurant is on right now?
 *
 * Compared against the RAW entitlements, not against currentSelection(): a trialing
 * merchant is on `trial` and every selection they can make is `base`, so their page must
 * offer to confirm a package rather than tell them they already have this one. The plan and
 * the branch count are the whole selection — the delivering branches used to be part of it,
 * and a list the page and the server read differently left "Confirm package" lit with
 * nothing to confirm.
 */
export function isDirty(sel: PackageSelection, entitlements: Entitlements): boolean {
  return !sameSelection(sel, {
    planCode: entitlements.planCode,
    branchSeats: Math.max(1, entitlements.branchSeats),
  });
}

// --- the branch rows ---------------------------------------------------------

/** One row of "Your branches": the branch and what it adds to the monthly bill. */
export interface BranchRow {
  id: string;
  name: string;
  /** What this branch adds to the monthly bill under the current selection. */
  monthly: number;
}

/** Every branch costs the same a month, so a row is its name and that one price. */
export function branchRows(
  sel: PackageSelection,
  catalog: BillingProduct[],
  branches: PlanBranch[],
): BranchRow[] {
  const monthly = branchMonthly(sel, catalog);
  return branches.map((b) => ({ id: b.id, name: b.name, monthly }));
}

// --- the two totals ----------------------------------------------------------

/** One line of "Then every month": a branch, or the seats bought ahead of their branches. */
export interface MonthlyLine {
  /** Null on the "seats not used yet" line, which belongs to no branch. */
  branchId: string | null;
  name: string | null;
  monthly: number;
}

export interface PlanTotals {
  seats: number;
  /** One branch's monthly price × branches. */
  monthlyTotal: number;
  /** The catalog lines the database actually stores, for the platform console's view of it. */
  monthlyCatalogLines: PriceLine[];
  /** The same money, itemised the way a merchant counts it: one line per branch. */
  perBranch: MonthlyLine[];
  /** Seats paid for but not yet turned into a branch. Zero in the ordinary case. */
  unusedSeats: number;
  /** What one branch costs a month, for the unused-seat line. */
  seatMonthly: number;
  /** Only what is NOT already bought. Empty when nothing one-time is owed. */
  oneTimeLines: PriceLine[];
  oneTimeTotal: number;
}

/**
 * Both totals, kept apart on purpose.
 *
 * The per-branch itemisation and the catalog lines describe the SAME monthly total from two
 * sides; the test pins that they agree, because a page whose arithmetic does not add up is
 * exactly the confusion the owner asked us to remove. They agree because the seat floor
 * (minimumSeats) keeps the seats at or above the branches being listed.
 */
export function planTotals(
  sel: PackageSelection,
  catalog: BillingProduct[],
  branches: PlanBranch[],
  paid: BillingPaidState,
): PlanTotals {
  const seats = Math.max(1, Math.trunc(sel.branchSeats || 1));
  // A seat bought ahead of its branch costs what a branch costs.
  const seatMonthly = branchMonthly(sel, catalog);
  return {
    seats,
    monthlyTotal: packageMonthlyTotal(sel, catalog),
    monthlyCatalogLines: monthlyLines(sel, catalog),
    perBranch: branches.map((b) => ({
      branchId: b.id,
      name: b.name,
      monthly: seatMonthly,
    })),
    unusedSeats: Math.max(0, seats - branches.length),
    seatMonthly,
    oneTimeLines: oneTimeLines(sel, catalog, paid),
    oneTimeTotal: packageOneTimeTotal(sel, catalog, paid),
  };
}

// --- the plain-language summary ----------------------------------------------

export interface SummaryFacts {
  branches: number;
  monthlyTotal: number;
  oneTimeTotal: number;
}

/**
 * "2 branches — $98 every month" in parts, so each language orders the sentence itself.
 * The branch count is the SEATS, not the rows: a merchant who just bought a third branch is
 * paying for three. The same two facts summarise a filed or decided request (filedFacts in
 * plan-copy.ts), so every banner reads the sentence the same way.
 */
export function summaryFacts(
  sel: PackageSelection,
  catalog: BillingProduct[],
  paid: BillingPaidState,
): SummaryFacts {
  return {
    branches: Math.max(1, Math.trunc(sel.branchSeats || 1)),
    monthlyTotal: packageMonthlyTotal(sel, catalog),
    oneTimeTotal: packageOneTimeTotal(sel, catalog, paid),
  };
}

// --- the discount code -------------------------------------------------------

/**
 * A code the SERVER priced, and the selection it was priced against.
 *
 * `netTotal` is the server's number and is what the page shows; the client never subtracts
 * a discount itself. `key` is what makes clearing or changing the selection re-price: a
 * quote for another selection is simply not applied.
 */
export interface AppliedDiscount {
  code: string;
  label: string | null;
  amountOff: number;
  netTotal: number;
  key: string;
  /**
   * The monthly side of the same quote (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md),
   * in the server's figures. Null or absent when the server said nothing about the monthly bill
   * (one from before monthly discounts): the page then keeps its own list price.
   */
  monthly?: AppliedMonthly | null;
}

/** What validate_billing_discount said about the monthly bill for the selection it priced. */
export interface AppliedMonthly {
  /** The monthly bill at catalog prices. */
  list: number;
  /** Off each month: the code's own monthly part, or the restaurant's running discount. */
  off: number;
  /** What will be paid each month — the figure request_package_change compares. */
  net: number;
  /** How many months `off` runs for; null is every month. */
  months: number | null;
  /** 'code': the typed code's monthly part; 'running': the discount already running; null: none. */
  from: 'code' | 'running' | null;
}

/**
 * The monthly side of a quote, or null when the server did not give one. Takes the shape
 * validateBillingDiscount returns, so the page copies nothing by hand.
 */
export function appliedMonthly(quote: {
  monthlyTotal: number | null;
  monthlyOff: number;
  monthlyNet: number | null;
  monthlyMonths: number | null;
  monthlyFrom: 'code' | 'running' | null;
}): AppliedMonthly | null {
  if (quote.monthlyTotal === null || quote.monthlyNet === null) return null;
  return {
    list: quote.monthlyTotal,
    off: Math.max(0, quote.monthlyOff),
    net: Math.max(0, quote.monthlyNet),
    months: quote.monthlyMonths,
    from: quote.monthlyOff > 0 ? quote.monthlyFrom : null,
  };
}

/** The one-time total as the merchant pays it: the server's discounted figure when it fits. */
export function netOneTime(
  sel: PackageSelection,
  oneTimeTotal: number,
  applied: AppliedDiscount | null,
): number {
  if (!applied || applied.key !== selectionKey(sel)) return oneTimeTotal;
  return Math.max(0, applied.netTotal);
}

/** The code to send with the purchase: only one the server already accepted for THIS selection. */
export function submittableCode(
  sel: PackageSelection,
  applied: AppliedDiscount | null,
): string | null {
  return applied && applied.key === selectionKey(sel) ? applied.code : null;
}

// --- the monthly bill, after its discount ------------------------------------
//
// docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md: a code can come off the monthly bill
// as well (every month, or for N months), and once activated that discount rides on the
// subscription — renewals and more branches carry it without the code being typed again. The page
// never works a discount out itself: the figure is the server's quote, the filed request's, or
// the restaurant's own entitlements when the selection is exactly what it has now.

/** The "Then every month" box, as the merchant reads it. */
export interface MonthlyQuote {
  /** The catalog price × branches. */
  list: number;
  /**
   * Off each month. Null when a discount comes off but the page cannot know how much: the
   * restaurant's running discount on a package it does not have yet (entitlements only price it
   * on the package it has, and the code's kind is not on the page). The request, once filed,
   * carries the server's figure.
   */
  off: number | null;
  /** What will be paid each month, or null when `off` is not known. */
  net: number | null;
  /** How many months the discount runs for; null is every month (or none). */
  months: number | null;
  /** When the running discount stops coming off, for "until <date>"; null otherwise. */
  endsAt: string | null;
  /** The code to name beside it; null when there is none to name. */
  code: string | null;
  /**
   * Where it comes from: the typed code ('code'), the discount already running ('running'), the
   * request already filed ('filed'), or nowhere (null — nothing comes off).
   */
  from: 'code' | 'running' | 'filed' | null;
}

type RunningDiscount = Pick<
  Entitlements,
  | 'monthlyTotal'
  | 'monthlyListTotal'
  | 'monthlyDiscount'
  | 'monthlyDiscountCode'
  | 'monthlyDiscountMonths'
  | 'monthlyDiscountEndsAt'
>;

/** Money compared to the cent. */
const toCents = (n: number): number => Math.round((Number.isFinite(n) ? n : 0) * 100);

/**
 * One calendar month after `ms`, the way Postgres adds `interval '1 month'` to a timestamptz in
 * UTC: same day of the month, clamped to the last day of a shorter month (Jan 31 → Feb 28), same
 * time of day. The server's month-long periods (billing_apply_selection) and the discount's end
 * (starts_at + N months) are both made that way, so a comparison with them has to be too.
 */
export function addCalendarMonth(ms: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  // Day 1 first, so setting the month never overflows into the month after it.
  const out = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()),
  );
  const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, lastDay));
  return out.getTime();
}

/**
 * Whether a running discount ending at `endsAt` (null: never) still covers the whole month that
 * starts at `fromMs` — the rule the server carries it onto a request by (request_package_change
 * and validate_billing_discount pass now() + 1 month to private.billing_running_discount) and
 * renews a free month by (billing_expire_tick). In a discount's last month it is not carried:
 * the next month is priced at the list price, so the page must not promise it for less.
 */
export function discountCoversMonth(endsAt: string | null, fromMs: number): boolean {
  if (endsAt === null) return true;
  const end = Date.parse(endsAt);
  // An end the page cannot read is not promised: the request, once filed, carries the server's figure.
  return Number.isFinite(end) && end >= addCalendarMonth(fromMs);
}

/**
 * The server's price for one selection with NO code: validate_billing_discount asked with a blank
 * code (quoteWithoutDiscountCode), which carries the running discount onto the monthly bill exactly
 * as request_package_change will. The page asks for it when the merchant picks a package the
 * restaurant does not have while a discount runs — the one case the entitlements cannot price (a
 * percent of a bigger bill is a bigger discount) — so the box shows the exact net, the request
 * confirms it as p_expected_monthly, and a package that comes to $0 can say "Activate now".
 */
export interface CarriedQuote {
  /** carriedQuoteKey() of the selection and the running discount it was priced against. */
  key: string;
  monthly: AppliedMonthly;
}

/**
 * What a no-code quote was priced against: the selection AND the running discount on the page. A
 * quote from before a refresh that changed the discount (a new code activated, the old one ended)
 * no longer matches, so it is asked for again rather than shown.
 */
export function carriedQuoteKey(sel: PackageSelection, ent: RunningDiscount): string {
  return [
    selectionKey(sel),
    ent.monthlyDiscountCode ?? '',
    toCents(ent.monthlyDiscount),
    toCents(ent.monthlyListTotal),
    ent.monthlyDiscountEndsAt ?? '',
  ].join('|');
}

/**
 * A no-code quote as the page keeps it, or null when it is no use: refused or unreadable (a failed
 * read), or without monthly figures. The page then says what it said before — the discount comes
 * off this too, and the request shows the exact amount.
 */
export function carriedQuote(
  key: string,
  quote: Parameters<typeof appliedMonthly>[0] & { valid: boolean },
): CarriedQuote | null {
  if (!quote.valid) return null;
  const monthly = appliedMonthly(quote);
  return monthly ? { key, monthly } : null;
}

/**
 * Whether the page should ask the server for the no-code price: the running discount will come off
 * a package the page cannot price (monthlyQuote's `off` is null). Judged on the quote worked out
 * WITHOUT a no-code answer, so the answer arriving never switches the question off and on again.
 */
export function needsCarriedQuote(m: Pick<MonthlyQuote, 'from' | 'off'>): boolean {
  return m.from === 'running' && m.off === null;
}

/**
 * The monthly bill for the selection on screen.
 *
 * In order of authority: the request already filed for it (the server's own figures), the code's
 * quote for exactly this selection, the running discount when the selection costs what the
 * restaurant pays now, the server's no-code quote for this selection (`carried`) when it costs
 * something else, and otherwise the list price — with `off` and `net` null when a running discount
 * will come off a figure the page cannot price (the no-code quote not in yet, or failed). The
 * running discount counts only while it covers the whole month a request sent now would start
 * (discountCoversMonth), as on the server.
 */
export function monthlyQuote(args: {
  sel: PackageSelection;
  /** planTotals().monthlyTotal: the catalog price × branches. */
  listTotal: number;
  applied: AppliedDiscount | null;
  entitlements: RunningDiscount;
  /** The filed request, only when it IS what the screen shows (showsFiledRequest). */
  filed: { monthlyTotal: number; monthlyDiscount: number; monthlyDiscountMonths: number | null } | null;
  /** The page's clock: a request sent now starts a month from now. */
  nowMs: number;
  /** The server's no-code quote (see CarriedQuote); used only when it is for this selection. */
  carried?: CarriedQuote | null;
}): MonthlyQuote {
  const { sel, listTotal, applied, entitlements: ent, filed, nowMs, carried = null } = args;
  if (filed) {
    const off = Math.max(0, filed.monthlyDiscount);
    return {
      list: toCents(filed.monthlyTotal + off) / 100,
      off,
      net: filed.monthlyTotal,
      months: off > 0 ? filed.monthlyDiscountMonths : null,
      endsAt: null,
      // The row does not say whether the code or the running discount produced it, so it is
      // named by neither rather than by the wrong one.
      code: null,
      from: off > 0 ? 'filed' : null,
    };
  }
  const active = applied && applied.key === selectionKey(sel) ? applied : null;
  const quoted = active?.monthly ?? null;
  if (active && quoted) {
    const running = quoted.from === 'running';
    return {
      list: quoted.list,
      off: quoted.off,
      net: quoted.net,
      months: quoted.off > 0 ? quoted.months : null,
      endsAt: running ? ent.monthlyDiscountEndsAt : null,
      code: quoted.from === 'code' ? active.code : running ? ent.monthlyDiscountCode : null,
      from: quoted.off > 0 ? quoted.from : null,
    };
  }
  // A discount that ends before the month this request would start is not carried onto it: the
  // server prices that request at the list price (and it waits for the team), so the page does too.
  if (ent.monthlyDiscount > 0 && discountCoversMonth(ent.monthlyDiscountEndsAt, nowMs)) {
    // The running discount is priced on the package the restaurant has. The same price is the
    // same discount; another price may be another discount (a percent of a bigger bill).
    const same = toCents(listTotal) === toCents(ent.monthlyListTotal);
    // Another price: the server's own no-code quote for exactly this selection, when it is in.
    // Only one that starts from the list price on screen — a catalog that moved under the page
    // would otherwise show lines that do not add up to the total (the request then answers
    // quote_changed, as for any price that moved).
    const server =
      !same &&
      carried !== null &&
      carried.key === carriedQuoteKey(sel, ent) &&
      toCents(carried.monthly.list) === toCents(listTotal)
        ? carried.monthly
        : null;
    if (server && server.from === 'running') {
      return {
        list: listTotal,
        off: server.off,
        net: server.net,
        months: server.months,
        endsAt: ent.monthlyDiscountEndsAt,
        code: ent.monthlyDiscountCode,
        from: 'running',
      };
    }
    if (server && server.from === null) {
      // The server carries nothing onto this request (by its clock the discount ends inside the
      // month the request would start): it is priced, and filed, at the list price.
      return { list: listTotal, off: 0, net: server.net, months: null, endsAt: null, code: null, from: null };
    }
    return {
      list: listTotal,
      off: same ? ent.monthlyDiscount : null,
      // The list less the discount, worked out as the server does it for the request
      // (greatest(list - off, 0)), rather than the stored net, which is only as fresh as the
      // last recompute.
      net: same ? Math.max(0, toCents(listTotal) - toCents(ent.monthlyDiscount)) / 100 : null,
      months: ent.monthlyDiscountMonths,
      endsAt: ent.monthlyDiscountEndsAt,
      code: ent.monthlyDiscountCode,
      from: 'running',
    };
  }
  return { list: listTotal, off: 0, net: listTotal, months: null, endsAt: null, code: null, from: null };
}

/**
 * Whether the request being sent carries a monthly discount. Such a request is never paid by
 * card (paysByCard): Stripe would bill the full monthly price, and billing_checkout_context
 * refuses it. A running discount the page cannot price still rides on the request.
 */
export function carriesMonthlyDiscount(monthly: Pick<MonthlyQuote, 'off' | 'from'>): boolean {
  return monthly.off === null ? monthly.from !== null : monthly.off > 0;
}

/**
 * "Activate now": the request on screen comes to $0 today and $0 a month, and a discount made it
 * so — the same test request_package_change applies before it activates a request itself
 * (docs/MONTHLY-DISCOUNTS-AND-FREE-ACTIVATION-2026-12-12.md §5). Never on the card rail, where the
 * server does not activate anything itself, and never when the monthly figure is unknown.
 */
export function activatesFree(args: {
  quotable: boolean;
  onStripeRail: boolean;
  /** The one-time total the merchant is asked for, net of any code (netOneTime). */
  dueNow: number;
  monthly: Pick<MonthlyQuote, 'off' | 'net'>;
  /** The code applied to THIS selection, if any. */
  activeDiscount: Pick<AppliedDiscount, 'amountOff'> | null;
}): boolean {
  const { quotable, onStripeRail, dueNow, monthly, activeDiscount } = args;
  if (!quotable || onStripeRail || monthly.net === null) return false;
  if (toCents(dueNow) !== 0 || toCents(monthly.net) !== 0) return false;
  // A catalog priced at 0 is not a discount: the server leaves such a request for the team.
  return (activeDiscount?.amountOff ?? 0) > 0 || (monthly.off ?? 0) > 0;
}

/** The catalog code of the seat product, so the view never spells it out. */
export const SEAT_CODE = PRODUCT_EXTRA_BRANCH;
