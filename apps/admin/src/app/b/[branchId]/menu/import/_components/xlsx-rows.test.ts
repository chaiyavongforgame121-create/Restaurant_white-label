import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { rowsToCsvChunks, SheetReadError, sheetText, textRows, xlsxRows } from './xlsx-rows';

/** A minimal zip: deflated entries (or stored, with `stored`), central directory, end record. CRCs are not read. */
function zip(files: Record<string, string>, stored: string[] = []): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const raw = Buffer.from(text);
    const method = stored.includes(name) ? 0 : 8;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(nameBytes.length, 28);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, data);
    central.push(dir, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, end]));
}

const SHARED = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
<si><t>Name</t></si><si><t>Price</t></si>
<si><r><t xml:space="preserve">Pad </t></r><r><rPr><b/></rPr><t>Thai</t></r><rPh sb="0" eb="1"><t>パ</t></rPh></si>
<si><t>Tea</t></si></sst>`;

const SHEET = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="20"/></cols><sheetData>
<row r="1" spans="1:4"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Notes</t></is></c></row>
<row r="2" spans="1:4"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><v>12.949999999999999</v></c><c r="D2" t="inlineStr"><is><t xml:space="preserve">Hot &amp; spicy &#x1F336;</t></is></c></row>
<row r="3"/>
<row r="4"><c r="A4" t="s"><v>3</v></c><c r="B4"><v>4</v></c><c r="C4" s="2"/></row>
</sheetData></worksheet>`;

describe('xlsxRows', () => {
  it('reads shared strings, inline strings, numbers and gap columns of the first sheet', async () => {
    const book = zip({
      '[Content_Types].xml': '<Types/>',
      'xl/sharedStrings.xml': SHARED,
      'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Other tab</t></is></c></row></sheetData></worksheet>',
      'xl/worksheets/sheet1.xml': SHEET,
    });
    expect(await xlsxRows(book)).toEqual([
      ['Name', 'Price', '', 'Notes'],
      ['Pad Thai', '12.95', '', 'Hot & spicy 🌶'],
      ['Tea', '4'],
    ]);
  });

  it('reads stored (uncompressed) entries', async () => {
    const book = zip({ 'xl/worksheets/sheet1.xml': SHEET, 'xl/sharedStrings.xml': SHARED }, ['xl/worksheets/sheet1.xml']);
    expect((await xlsxRows(book))[2]).toEqual(['Tea', '4']);
  });

  it('refuses a file that is not a zip (legacy .xls, encrypted .xlsx) and a zip without a sheet', async () => {
    await expect(xlsxRows(new TextEncoder().encode('\xD0\xCF\x11\xE0 not a zip at all, just some bytes'))).rejects.toBeInstanceOf(SheetReadError);
    await expect(xlsxRows(zip({ 'word/document.xml': '<w/>' }))).rejects.toMatchObject({ code: 'source_unreadable' });
  });
});

describe('textRows', () => {
  it('reads CSV with quotes, quoted line breaks and a byte order mark', () => {
    expect(textRows('﻿name,price\r\n"Pad Thai, large",12\n"Say ""hi""\nnow",3\n\n')).toEqual([
      ['name', 'price'],
      ['Pad Thai, large', '12'],
      ['Say "hi"\nnow', '3'],
    ]);
  });

  it('guesses tabs and semicolons from the first line', () => {
    expect(textRows('name\tprice\nTea, hot\t4')).toEqual([['name', 'price'], ['Tea, hot', '4']]);
    expect(textRows('name;price\nTea;4,50')).toEqual([['name', 'price'], ['Tea', '4,50']]);
  });
});

describe('sheetText', () => {
  it("reads UTF-16 after its byte order mark (Excel's Unicode Text) and UTF-8 otherwise", () => {
    const utf16 = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Name\tPrice\nPhở\t12\n', 'utf16le')]));
    expect(textRows(sheetText(utf16))).toEqual([['Name', 'Price'], ['Phở', '12']]);
    expect(sheetText(new Uint8Array(Buffer.from('Name,Price\n')))).toBe('Name,Price\n');
  });

  it('refuses binary, such as a legacy .xls', () => {
    const xls = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    expect(() => sheetText(xls)).toThrow(SheetReadError);
  });
});

describe('rowsToCsvChunks', () => {
  it('quotes commas and quotes, flattens line breaks and repeats the header on each chunk', () => {
    const rows = [['name', 'price'], ['A, b', '1'], ['He said "hi"', '2'], ['two\nlines', '3']];
    expect(rowsToCsvChunks(rows, 2)).toEqual([
      'name,price\n"A, b",1\n"He said ""hi""",2',
      'name,price\ntwo lines,3',
    ]);
  });

  it('makes nothing of a header alone', () => {
    expect(rowsToCsvChunks([['name', 'price']])).toEqual([]);
    expect(rowsToCsvChunks([])).toEqual([]);
  });
});
