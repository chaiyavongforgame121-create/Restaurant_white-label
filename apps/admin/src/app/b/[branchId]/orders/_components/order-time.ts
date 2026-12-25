/** An order's time on the branch's clock. Without the zone the server prints its own (UTC on Vercel) and the
 *  browser another, which React rejects, and an owner abroad reads every order at the wrong hour. */
export const formatOrderTime = (iso: string, intlLocale: string, timeZone: string, options?: Intl.DateTimeFormatOptions) =>
  new Date(iso).toLocaleString(intlLocale, { ...options, timeZone });
