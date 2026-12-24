import { describe, expect, it } from 'vitest';
import {
  FINE_KM,
  ZONE_KM,
  cellCenter,
  cellPolygon,
  cellsToGeoJson,
  circlePolygon,
  fromLocalKm,
  pointToCell,
  toLocalKm,
  type Position,
} from './hex';

const LA = { lat: 34.05, lng: -118.24 };

const kmApart = ([lng, lat]: Position, [lng2, lat2]: Position) => {
  const a = toLocalKm({ lng, lat }, LA);
  const b = toLocalKm({ lng: lng2, lat: lat2 }, LA);
  return Math.hypot(a.x - b.x, a.y - b.y);
};
const at = (q: number, r: number, size: number): Position => {
  const c = cellCenter(q, r, size, LA);
  return [c.lng, c.lat];
};

describe('pointToCell', () => {
  it('puts the store in cell (0, 0)', () => {
    expect(pointToCell(LA, FINE_KM, LA)).toEqual({ q: 0, r: 0 });
    expect(pointToCell(LA, ZONE_KM, LA)).toEqual({ q: 0, r: 0 });
  });

  // supabase/tests/customer_map_dry_run.sql asserts the same six in SQL. The last four are points
  // where rounding q and r on their own gives the wrong cell.
  it.each([
    [0.2, 0.1, FINE_KM, 0, 0],
    [1.3, -0.9, FINE_KM, 3, -2],
    [-3.1, -3.8, FINE_KM, -2, -7],
    [5.15, 2.9, FINE_KM, 6, 5],
    [-1.5, -0.5, ZONE_KM, -1, 0],
    [4.85, -5.25, ZONE_KM, 3, -2],
  ])('agrees with private.hex_axial: %d km, %d km at size %d', (x, y, size, q, r) => {
    expect(pointToCell(fromLocalKm(x, y, LA), size, LA)).toEqual({ q, r });
  });

  it.each([FINE_KM, ZONE_KM])('maps every cell centre within 10 cells back to its cell (size %d)', (size) => {
    for (let q = -10; q <= 10; q++) {
      for (let r = -10; r <= 10; r++) {
        const c = cellCenter(q, r, size, LA);
        expect(pointToCell(c, size, LA)).toEqual({ q, r });
      }
    }
  });

  it('is one axial step away across each of the six edges', () => {
    const { x, y } = toLocalKm(cellCenter(2, -3, ZONE_KM, LA), LA);
    const steps = [0, 60, 120, 180, 240, 300].map((deg) => {
      const a = (deg * Math.PI) / 180;
      const d = ZONE_KM * Math.sqrt(3);
      const c = pointToCell(fromLocalKm(x + d * Math.cos(a), y + d * Math.sin(a), LA), ZONE_KM, LA);
      return [c.q - 2, c.r + 3];
    });
    expect(steps).toEqual([[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]]);
  });
});

describe('polygons', () => {
  it('draws a closed hexagon whose corners are one size from its centre', () => {
    const ring = cellPolygon(4, -2, ZONE_KM, LA);
    expect(ring).toHaveLength(7);
    expect(ring[6]).toEqual(ring[0]);
    for (const corner of ring) {
      expect(Math.abs(kmApart(corner, at(4, -2, ZONE_KM)) - ZONE_KM)).toBeLessThan(0.001);
    }
  });

  it('shares its corners with the next cell, so the map has no gaps', () => {
    const right = cellPolygon(1, 0, ZONE_KM, LA);
    const shared = cellPolygon(0, 0, ZONE_KM, LA)
      .slice(0, 6)
      .filter((a) => right.some((b) => kmApart(a, b) < 0.001));
    expect(shared).toHaveLength(2);
  });

  it('draws the delivery radius as a closed circle', () => {
    const ring = circlePolygon(LA, 8, 32);
    expect(ring).toHaveLength(33);
    expect(ring[32]).toEqual(ring[0]);
    for (const p of ring) expect(kmApart(p, [LA.lng, LA.lat])).toBeCloseTo(8, 6);
    expect(circlePolygon(LA, 8)).toHaveLength(65);
  });

  it('carries only the count of each cell into the map source', () => {
    const cells = [{ q: 3, r: -1, n: 7 }];
    expect(cellsToGeoJson(cells, FINE_KM, LA)).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { n: 7 },
          geometry: { type: 'Polygon', coordinates: [cellPolygon(3, -1, FINE_KM, LA)] },
        },
      ],
    });
    expect(cellsToGeoJson([], FINE_KM, LA).features).toEqual([]);
  });
});
