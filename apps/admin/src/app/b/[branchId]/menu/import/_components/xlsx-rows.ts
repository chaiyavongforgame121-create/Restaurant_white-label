// Spreadsheet rows for the AI menu import (§3.11): the first worksheet of an .xlsx read in the
// browser with no dependency (ZIP central directory + DecompressionStream), and CSV/TSV text.
// Nothing is uploaded: the rows go to import-menu as CSV text chunks.

export type SheetErrorCode = 'source_unreadable' | 'file_too_large';

export class SheetReadError extends Error {
  readonly code: SheetErrorCode;

  constructor(code: SheetErrorCode) {
    super(code);
    this.name = 'SheetReadError';
    this.code = code;
  }
}

/** Inflated size cap per entry: a zip bomb stops here, real menus are far below. */
const MAX_ENTRY_BYTES = 30 * 1024 * 1024;

interface ZipEntry {
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  encrypted: boolean;
}

function zipEntries(bytes: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: 22 bytes plus a comment of up to 64 KB, at the very end.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  // Legacy .xls and password-protected .xlsx are OLE files, not zips.
  if (eocd < 0) throw new SheetReadError('source_unreadable');
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const names = new TextDecoder();
  const out = new Map<string, ZipEntry>();
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) throw new SheetReadError('source_unreadable');
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    out.set(names.decode(bytes.subarray(p + 46, p + 46 + nameLen)), {
      encrypted: (view.getUint16(p + 8, true) & 1) === 1,
      method: view.getUint16(p + 10, true),
      compressedSize: view.getUint32(p + 20, true),
      size: view.getUint32(p + 24, true),
      localOffset: view.getUint32(p + 42, true),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function readEntry(bytes: Uint8Array, e: ZipEntry): Promise<string> {
  if (e.encrypted || e.size > MAX_ENTRY_BYTES) throw new SheetReadError(e.encrypted ? 'source_unreadable' : 'file_too_large');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const h = e.localOffset;
  if (h + 30 > bytes.length || view.getUint32(h, true) !== 0x04034b50) throw new SheetReadError('source_unreadable');
  const start = h + 30 + view.getUint16(h + 26, true) + view.getUint16(h + 28, true);
  const data = bytes.subarray(start, start + e.compressedSize);
  let raw: Uint8Array;
  if (e.method === 0) raw = data;
  else if (e.method === 8) {
    try {
      const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      raw = new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      throw new SheetReadError('source_unreadable');
    }
  } else throw new SheetReadError('source_unreadable');
  return new TextDecoder().decode(raw);
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function xmlText(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** The text runs of a shared or inline string, phonetic guides (<rPh>) left out. */
function runsText(xml: string): string {
  const body = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let text = '';
  for (const m of body.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) text += xmlText(m[1] ?? '');
  return text;
}

/** "B12" → 1. */
function columnIndex(ref: string): number | null {
  const letters = /^([A-Z]+)\d*$/i.exec(ref)?.[1]?.toUpperCase();
  if (!letters) return null;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** A stored number as a person typed it: 12.95, not 12.949999999999999. */
function numberText(v: string): string {
  const n = Number(v);
  return v.trim() !== '' && Number.isFinite(n) ? String(parseFloat(n.toPrecision(15))) : v;
}

/** Rows of a worksheet XML; empty rows and trailing empty cells dropped. */
export function sheetXmlRows(sheetXml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (const row of sheetXml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const cells: string[] = [];
    let next = 0;
    for (const c of (row[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1] ?? '';
      const body = c[2] ?? '';
      const ref = /\br="([^"]*)"/.exec(attrs)?.[1];
      const type = /\bt="([^"]*)"/.exec(attrs)?.[1] ?? 'n';
      const col = (ref ? columnIndex(ref) : null) ?? next;
      next = col + 1;
      const v = xmlText(/<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      let text: string;
      if (type === 's') text = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') text = runsText(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '');
      else if (type === 'n') text = numberText(v);
      else text = v; // str (formula text), b, e
      while (cells.length < col) cells.push('');
      cells[col] = text.trim();
    }
    while (cells.length && !cells[cells.length - 1]) cells.pop();
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/**
 * The first worksheet of an .xlsx as rows of cell text. Throws SheetReadError.
 * shortcut: reads xl/worksheets/sheet1.xml (else the lowest-numbered sheet) rather than the
 * workbook's tab order; read workbook.xml and its rels if merchants put the menu on a later tab.
 */
export async function xlsxRows(buf: ArrayBuffer | Uint8Array): Promise<string[][]> {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const entries = zipEntries(bytes);
  const sheets = [...entries.keys()]
    .map((name) => ({ name, n: Number(/^xl\/worksheets\/sheet(\d+)\.xml$/.exec(name)?.[1]) }))
    .filter((s) => Number.isFinite(s.n))
    .sort((a, b) => a.n - b.n);
  const sheet = sheets[0] && entries.get(sheets[0].name);
  if (!sheet) throw new SheetReadError('source_unreadable');
  const sharedEntry = entries.get('xl/sharedStrings.xml');
  const shared = sharedEntry
    ? [...(await readEntry(bytes, sharedEntry)).matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => runsText(m[1] ?? ''))
    : [];
  return sheetXmlRows(await readEntry(bytes, sheet), shared);
}

/**
 * A text sheet's bytes as text: UTF-16 after its byte-order mark (Excel's "Unicode Text" export),
 * else UTF-8. Binary, such as a legacy .xls, is refused. Throws SheetReadError.
 */
export function sheetText(bytes: Uint8Array): string {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const text = new TextDecoder(encoding).decode(bytes);
  if (text.includes('\u0000')) throw new SheetReadError('source_unreadable');
  return text;
}

/** CSV, TSV or semicolon text (the delimiter guessed from the first line) as rows. */
export function textRows(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const first = src.split(/\r?\n/, 1)[0] ?? '';
  const delim = first.includes('\t') ? '\t' : first.includes(';') && !first.includes(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endRow = () => {
    row.push(cell.trim());
    while (row.length && !row[row.length - 1]) row.pop();
    if (row.length) rows.push(row);
    row = [];
    cell = '';
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
    } else if (ch === delim) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      endRow();
    } else cell += ch;
  }
  endRow();
  return rows;
}

/**
 * Rows → CSV text chunks of `size` data rows, the header row repeated on each. Line breaks inside a
 * cell become spaces: import-menu counts a chunk's rows by its lines.
 */
export function rowsToCsvChunks(rows: string[][], size = 150): string[] {
  const [header, ...data] = rows;
  if (!header || data.length === 0) return [];
  const cell = (v: string) => {
    const flat = v.replace(/\r\n|\r|\n/g, ' ');
    return /[",]/.test(flat) ? `"${flat.replace(/"/g, '""')}"` : flat;
  };
  const line = (r: string[]) => r.map(cell).join(',');
  const chunks: string[] = [];
  for (let i = 0; i < data.length; i += size) {
    chunks.push([header, ...data.slice(i, i + size)].map(line).join('\n'));
  }
  return chunks;
}
