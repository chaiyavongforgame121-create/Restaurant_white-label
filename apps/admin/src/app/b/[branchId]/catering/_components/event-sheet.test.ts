import { describe, expect, it } from 'vitest';
import { eventSheetHtml, type SheetQuote, type SheetWords } from './event-sheet';

const words: SheetWords = {
  order: (n) => `ออเดอร์ ${n}`,
  event: 'เวลางาน',
  ready: 'พร้อมเมื่อ',
  guests: (n) => `แขก ${n} คน`,
  pickup: 'รับเอง',
  delivery: 'จัดส่ง',
  customer: 'ลูกค้า',
  contact: 'ผู้ติดต่อหน้างาน',
  item: 'รายการ',
  quantity: 'จำนวน',
  unit: (u) => (u === 'tray' ? 'ถาด' : u),
  serves: (n) => `สำหรับ ${n} คน`,
  equipment: 'อุปกรณ์',
  customerNotes: 'หมายเหตุจากลูกค้า',
  staffNotes: 'บันทึกของพนักงาน',
  when: (iso) => `<${iso}>`,
};

const quote: SheetQuote = {
  event_name: 'Ann & Bob <wedding>',
  event_at: '2027-01-10T18:00:00Z',
  ready_at: '2027-01-10T17:30:00Z',
  guests: 40,
  channel: 'delivery',
  event_address: { line1: '1 "Main" St', city: 'Austin', notes: 'Gate <b>4</b>', lat: 1, lng: 2 },
  onsite_contact_name: "O'Hara",
  onsite_contact_phone: '555-0100',
  customer_notes: '<script>alert(1)</script>',
  staff_notes: 'Ring & wait',
  equipment: ['2 chafing dishes', 'sternos <12>'],
  customer: { name: 'Ann', phone: null },
  lines: [
    {
      kind: 'menu',
      name: 'Pad Thai (Half)',
      quantity: 3,
      unit_price: 45,
      modifier_total: 5,
      modifiers: [
        { group_id: 'g1', group_name: 'Size', option_id: 'o1', option_name: 'Half', price_delta: 5, quantity: 1 },
        { group_id: 'g2', group_name: 'Add', option_id: 'o2', option_name: 'Tofu <x>', price_delta: 0, quantity: 2 },
      ],
      sell_unit: 'tray',
      serves: 10,
      notes: 'no <peanuts>',
      line_total: 150,
    },
    { kind: 'custom', name: 'Setup fee', quantity: 1, unit_price: 75, modifier_total: 0, modifiers: [], line_total: 75 },
  ],
};

describe('eventSheetHtml', () => {
  const html = eventSheetHtml(quote, { order_number: 'A-7' }, words);

  it('escapes every name, note and address', () => {
    expect(html).toContain('<h1>Ann &amp; Bob &lt;wedding&gt;</h1>');
    expect(html).toContain('1 &quot;Main&quot; St, Austin · Gate &lt;b&gt;4&lt;/b&gt;');
    expect(html).toContain('O&#39;Hara · 555-0100');
    expect(html).toContain('no &lt;peanuts&gt;');
    expect(html).toContain('Tofu &lt;x&gt; ×2');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Ring &amp; wait');
    for (const raw of ['<wedding>', '<script>', '<peanuts>', '<12>', '<x>']) expect(html).not.toContain(raw);
  });

  it('lists each line with its size, how many it feeds and how many to make', () => {
    expect(html).toContain('<strong>Pad Thai (Half)</strong>');
    expect(html).toContain('สำหรับ 30 คน');
    expect(html).toContain('<td class="q">3<span class="small"> ถาด</span></td>');
    expect(html).toContain('<strong>Setup fee</strong>');
    // The size is in the dish's name, and the paper carries no prices.
    expect(html).not.toContain('>Half');
    expect(html).not.toContain('150');
  });

  it('prints the equipment as a checklist, and no empty one', () => {
    expect(html).toContain('<h2>อุปกรณ์</h2>');
    expect(html.match(/<li><span class="box"><\/span>/g)).toHaveLength(2);
    expect(html).toContain('sternos &lt;12&gt;');
    expect(eventSheetHtml({ ...quote, equipment: [], staff_notes: ' ' }, null, words)).not.toMatch(/<h2>(อุปกรณ์|บันทึกของพนักงาน)/);
  });

  it('is in the words it is given', () => {
    for (const w of ['เวลางาน', 'พร้อมเมื่อ', 'แขก 40 คน · ออเดอร์ A-7', 'จัดส่ง', 'ผู้ติดต่อหน้างาน', 'บันทึกของพนักงาน']) expect(html).toContain(w);
    const pickup = eventSheetHtml({ ...quote, channel: 'pickup' }, null, words);
    expect(pickup).toContain('<dt>รับเอง</dt><dd></dd>');
    expect(pickup).not.toContain('Austin');
  });
});
