/* The production page's printed sheets (group spec §10.3): whole HTML documents as strings, every
   merchant and diner text escaped, every word passed in already translated (the printing user's
   admin language). The browser prints them, so Thai and Vietnamese come out right. */

import { lineOptions, type PackGroup, type ProductionLabel, type StationSummary } from './production-model';

export type LabelSize = '3x2' | '4x6' | 'letter';
export const LABEL_SIZES: readonly LabelSize[] = ['3x2', '4x6', 'letter'];

export interface PrintWords {
  final: string;
  notFinal: string;
  dish: string;
  qty: string;
  dropPoint: string;
  noDropPoint: string;
  everyone: string;
  nOfTotal: (n: number, total: number) => string;
  allergens: (list: string) => string;
  packedAt: (time: string) => string;
  order: (number: string) => string;
  station: (key: string) => string;
}

/** What a sheet is for: title, the details under it, and whether its numbers can still change
 *  (null: say nothing). */
export interface PrintHeader {
  title: string;
  details: string[];
  final: boolean | null;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

// As the receipt (html-fallback.ts): Sarabun first, for Thai.
const FONT = `'Sarabun', system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif`;

function page(title: string, css: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8" /><title>${esc(title)}</title><style>
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; color: #000; }
body { font-family: ${FONT}; font-size: 11pt; line-height: 1.3; }
p, h1, h2, h3, ul { margin: 0; }
${css}
</style></head><body>${body}</body></html>`;
}

const SHEET_CSS = `@page { size: letter; margin: 0.5in; }
header { border-bottom: 2px solid #000; padding-bottom: 6px; margin-bottom: 10px; }
h1 { font-size: 18pt; overflow-wrap: anywhere; }
h2 { font-size: 13pt; margin-top: 12px; padding-bottom: 2px; border-bottom: 1px solid #000; overflow-wrap: anywhere; }
h3 { font-size: 11pt; margin-top: 8px; display: flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
section, .person { break-inside: avoid; }
table { width: 100%; border-collapse: collapse; }
th { text-align: left; font-size: 9pt; }
td { padding: 4px 0; border-bottom: 1px solid #ccc; vertical-align: top; overflow-wrap: anywhere; }
.q { text-align: right; white-space: nowrap; width: 6em; font-variant-numeric: tabular-nums; font-weight: 700; }
.opt, .nf { font-size: 9pt; font-weight: 400; }
.notes { font-size: 9pt; padding-left: 1.2em; }
ul.lines { padding-left: 1.6em; }
.box { display: inline-block; width: 12px; height: 12px; border: 1.5px solid #000; flex: none; }`;

function headerHtml(h: PrintHeader, w: PrintWords): string {
  const parts = h.details.map(esc);
  if (h.final !== null) parts.push(`<strong>${esc(h.final ? w.final : w.notFinal)}</strong>`);
  return `<header><h1>${esc(h.title)}</h1>${parts.length ? `<p>${parts.join(' · ')}</p>` : ''}</header>`;
}

/** Per station: each dish and its options, how many, and the notes under it. */
export function prepSheetHtml(stations: readonly StationSummary[], header: PrintHeader, w: PrintWords): string {
  const body = stations
    .map((s) => {
      const rows = s.rows
        .map((r) => {
          const opts = r.options.length ? `<div class="opt">${esc(r.options.join(', '))}</div>` : '';
          const notes = r.notes.length ? `<ul class="notes">${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '';
          const nf = r.notFinal ? `<div class="nf">${esc(w.notFinal)}: ${r.notFinal}</div>` : '';
          return `<tr><td><strong>${esc(r.name)}</strong>${opts}${notes}</td><td class="q">${r.final + r.notFinal}${nf}</td></tr>`;
        })
        .join('');
      return `<section><h2>${esc(w.station(s.station))}</h2><table><thead><tr><th>${esc(w.dish)}</th><th class="q">${esc(w.qty)}</th></tr></thead><tbody>${rows}</tbody></table></section>`;
    })
    .join('');
  return page(header.title, SHEET_CSS, headerHtml(header, w) + body);
}

/** Per drop point, each person with a box to tick and their lines. */
export function packListHtml(groups: readonly PackGroup[], header: PrintHeader, w: PrintWords): string {
  const body = groups
    .map((g) => {
      const people = g.people
        .map((p) => {
          const lines = p.lines
            .map((l) => {
              const opts = lineOptions(l);
              return `<li>${l.quantity}× ${esc(l.item_name)}${opts.length ? ` <span class="opt">(${esc(opts.join(', '))})</span>` : ''}${l.notes ? ` <span class="opt">— ${esc(l.notes)}</span>` : ''}</li>`;
            })
            .join('');
          return `<div class="person"><h3><span class="box"></span>${esc(p.name ?? w.everyone)}</h3><ul class="lines">${lines}</ul></div>`;
        })
        .join('');
      return `<section><h2>${esc(g.dropPoint ? `${w.dropPoint}: ${g.dropPoint}` : w.noDropPoint)}</h2>${people}</section>`;
    })
    .join('');
  return page(header.title, SHEET_CSS, headerHtml(header, w) + body);
}

const LABEL_CSS: Record<LabelSize, string> = {
  '3x2': `@page { size: 3in 2in; margin: 0; }
.label { width: 3in; height: 2in; padding: 0.1in 0.12in; }
.name { font-size: 24pt; } .dish { font-size: 12pt; } .small { font-size: 8pt; }`,
  '4x6': `@page { size: 4in 6in; margin: 0; }
.label { width: 4in; height: 6in; padding: 0.3in; }
.name { font-size: 36pt; } .dish { font-size: 18pt; } .small { font-size: 12pt; margin-top: 4px; }`,
  // Avery 5163: 2 × 5 labels of 4 × 2 in on Letter, 0.188 in between the columns.
  letter: `@page { size: letter; margin: 0.5in 0.156in; }
.sheet { display: grid; grid-template-columns: 4in 4in; grid-auto-rows: 2in; column-gap: 0.188in; break-after: page; page-break-after: always; }
.sheet:last-child { break-after: auto; page-break-after: auto; }
.label { width: 4in; height: 2in; padding: 0.12in 0.2in; break-inside: avoid; }
.name { font-size: 24pt; } .dish { font-size: 12pt; } .small { font-size: 8pt; }`,
};

/** One label per portion: name big, the dish, n of total, allergens, where it goes, packed when. */
export function labelsHtml(
  labels: readonly ProductionLabel[],
  size: LabelSize,
  w: PrintWords,
  meta: { title: string; packedAt: string },
): string {
  const one = (l: ProductionLabel) => {
    const where = [w.nOfTotal(l.n, l.total), l.dropPoint].filter(Boolean).join(' · ');
    const from = [l.event, l.round, l.orderNumber ? w.order(l.orderNumber) : null].filter(Boolean).join(' · ');
    return `<section class="label"><p class="name">${esc(l.name ?? w.everyone)}</p><p class="dish">${esc(l.dish)}</p>${
      l.options.length ? `<p class="small">${esc(l.options.join(', '))}</p>` : ''
    }<p class="small"><strong>${esc(where)}</strong></p>${
      l.allergens.length ? `<p class="small"><strong>${esc(w.allergens(l.allergens.join(', ')))}</strong></p>` : ''
    }${from ? `<p class="small">${esc(from)}</p>` : ''}<p class="small">${esc(w.packedAt(meta.packedAt))}</p></section>`;
  };
  let body: string;
  if (size === 'letter') {
    const sheets: string[] = [];
    for (let i = 0; i < labels.length; i += 10) sheets.push(`<div class="sheet">${labels.slice(i, i + 10).map(one).join('')}</div>`);
    body = sheets.join('');
  } else {
    body = labels.map(one).join('');
  }
  const css = `${LABEL_CSS[size]}
.label { overflow: hidden; display: flex; flex-direction: column; gap: 1px; overflow-wrap: anywhere; }
.name, .dish { font-weight: 700; line-height: 1.1; }
${size === 'letter' ? '' : '.label { break-after: page; page-break-after: always; } .label:last-child { break-after: auto; page-break-after: auto; }'}`;
  return page(meta.title, css, body);
}

/** Opens the sheet in a new window and prints it. False when the browser blocked the window. */
export function printHtml(html: string): boolean {
  const win = window.open('', '_blank');
  if (!win) return false;
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  // As printReceiptViaBrowser: let the fonts and layout settle first.
  setTimeout(() => win.print(), 200);
  return true;
}
