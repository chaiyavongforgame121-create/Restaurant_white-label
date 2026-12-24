import { describe, expect, it } from 'vitest';
import { changedColumns, columnsOf, fieldsShown, servesFrom } from './catering-item-fields';

const was = { sell_unit: 'item', serves: null, min_qty: 1, lead_hours: 0 } as const;
const untouched = { sell_unit: 'item', serves: '', min_qty: '1', lead_hours: '0' } as const;

describe('changedColumns', () => {
  it('writes nothing for a dish left alone, or with its fields emptied back to the defaults', () => {
    expect(changedColumns(untouched, was)).toEqual({});
    expect(changedColumns({ ...untouched, min_qty: '', lead_hours: '' }, was)).toEqual({});
  });

  it('writes only what changed, within the limits of the columns', () => {
    expect(changedColumns({ ...untouched, sell_unit: 'tray', serves: '12' }, was)).toEqual({ sell_unit: 'tray', serves: 12 });
    expect(changedColumns({ ...untouched, serves: '9999', min_qty: '0', lead_hours: '9999' }, was)).toEqual({
      serves: 1000,
      lead_hours: 720,
    });
  });

  it('clears a serves that was set', () => {
    expect(changedColumns(untouched, { ...was, serves: 10 })).toEqual({ serves: null });
  });
});

describe('fieldsShown', () => {
  it('hides the fields without catering, unless the dish still carries a value that refuses orders', () => {
    expect(fieldsShown(true, columnsOf(null))).toBe(true);
    expect(fieldsShown(false, columnsOf(null))).toBe(false);
    expect(fieldsShown(false, columnsOf({ sellUnit: 'item', minQty: 1, leadHours: 0 }))).toBe(false);
    expect(fieldsShown(false, columnsOf({ minQty: 10 }))).toBe(true);
    expect(fieldsShown(false, columnsOf({ leadHours: 24 }))).toBe(true);
  });
});

describe('servesFrom', () => {
  it('reads a blank or a zero as not known', () => {
    expect([servesFrom(''), servesFrom('0'), servesFrom('8')]).toEqual([null, null, 8]);
  });
});
