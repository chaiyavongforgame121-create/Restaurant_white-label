/* The kitchen's and the driver's paper for one catering event (docs/phase2/wave4-catering-meal-plans.md §10.2):
   a whole HTML document as a string, every merchant and customer text escaped, every word passed in already
   in the language of the person who prints it. No prices: it travels to the event. */

import type { QuoteLine, SellUnit } from '@favornoms/shared';
import { formatReceiptAddress } from '../../orders/_components/receipt-input';
import { esc } from '../../production/_components/print-html';
import { savedOptions, type QuoteEvent } from './quote-model';

export interface SheetQuote extends QuoteEvent {
  onsite_contact_name: string | null;
  onsite_contact_phone: string | null;
  customer_notes: string | null;
  staff_notes: string | null;
  equipment: readonly string[];
  customer: { name: string | null; phone: string | null } | null;
  lines: readonly QuoteLine[];
}

export interface SheetWords {
  order: (number: string) => string;
  event: string;
  ready: string;
  guests: (count: number) => string;
  pickup: string;
  delivery: string;
  customer: string;
  contact: string;
  item: string;
  quantity: string;
  unit: (unit: SellUnit) => string;
  serves: (count: number) => string;
  equipment: string;
  customerNotes: string;
  staffNotes: string;
  /** An instant on the branch's clock. */
  when: (iso: string) => string;
}

// As the production sheets (print-html.ts): Sarabun first, for Thai.
const CSS = `@page { size: letter; margin: 0.5in; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; color: #000; }
body { font-family: 'Sarabun', system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; font-size: 11pt; line-height: 1.35; }
h1, h2, p, ul, dl, dd { margin: 0; }
h1 { font-size: 20pt; border-bottom: 2px solid #000; padding-bottom: 6px; margin-bottom: 8px; overflow-wrap: anywhere; }
h2 { font-size: 13pt; margin-top: 14px; border-bottom: 1px solid #000; }
section { break-inside: avoid; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; }
dt { font-weight: 700; }
dd, td, li, p { overflow-wrap: anywhere; }
.notes { white-space: pre-wrap; }
table { width: 100%; border-collapse: collapse; margin-top: 12px; }
th { text-align: left; font-size: 9pt; }
td { padding: 5px 0; border-bottom: 1px solid #ccc; vertical-align: top; }
tr { break-inside: avoid; }
.q { text-align: right; white-space: nowrap; width: 9em; font-weight: 700; font-variant-numeric: tabular-nums; }
.small { font-size: 9pt; font-weight: 400; }
ul { list-style: none; padding: 4px 0 0; }
li { display: flex; align-items: center; gap: 8px; padding: 3px 0; }
.box { display: inline-block; width: 13px; height: 13px; border: 1.5px solid #000; flex: none; }`;

export function eventSheetHtml(q: SheetQuote, order: { order_number: string } | null, w: SheetWords): string {
  const joined = (...parts: (string | null | undefined)[]) => parts.map((p) => p?.trim()).filter(Boolean).join(' · ');
  const address = q.channel === 'delivery' ? formatReceiptAddress(q.event_address) : null;
  const deliveryNotes = q.channel === 'delivery' && typeof q.event_address?.notes === 'string' ? q.event_address.notes : null;
  const details = [
    [w.event, w.when(q.event_at)],
    [w.ready, w.when(q.ready_at)],
    [q.channel === 'delivery' ? w.delivery : w.pickup, joined(address, deliveryNotes)],
    [w.contact, joined(q.onsite_contact_name, q.onsite_contact_phone)],
    [w.customer, joined(q.customer?.name, q.customer?.phone)],
  ].filter(([, value], i) => value || i === 2);

  const rows = q.lines
    .map((l) => {
      const options = savedOptions(l);
      const under = [
        options.join(', '),
        l.serves ? w.serves(l.serves * l.quantity) : '',
        l.notes ?? '',
      ].filter(Boolean);
      const unit = l.sell_unit && l.sell_unit !== 'item' ? ` ${esc(w.unit(l.sell_unit))}` : '';
      return `<tr><td><strong>${esc(l.name)}</strong>${under.map((u) => `<div class="small">${esc(u)}</div>`).join('')}</td><td class="q">${l.quantity}<span class="small">${unit}</span></td></tr>`;
    })
    .join('');
  const notes = (title: string, text: string | null) =>
    text?.trim() ? `<section><h2>${esc(title)}</h2><p class="notes">${esc(text.trim())}</p></section>` : '';

  return `<!doctype html><html><head><meta charset="utf-8" /><title>${esc(q.event_name)}</title><style>
${CSS}
</style></head><body><h1>${esc(q.event_name)}</h1>
<p><strong>${esc(joined(w.guests(q.guests), order ? w.order(order.order_number) : null))}</strong></p>
<dl>${details.map(([label, value]) => `<dt>${esc(label!)}</dt><dd>${esc(value!)}</dd>`).join('')}</dl>
<table><thead><tr><th>${esc(w.item)}</th><th class="q">${esc(w.quantity)}</th></tr></thead><tbody>${rows}</tbody></table>${
    q.equipment.length
      ? `<section><h2>${esc(w.equipment)}</h2><ul>${q.equipment.map((e) => `<li><span class="box"></span>${esc(e)}</li>`).join('')}</ul></section>`
      : ''
  }${notes(w.customerNotes, q.customer_notes)}${notes(w.staffNotes, q.staff_notes)}</body></html>`;
}
