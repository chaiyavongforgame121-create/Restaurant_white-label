import type { LatLng } from '@favornoms/maps';

// The same flat projection and cube rounding as private.hex_axial and get_customer_map
// (supabase/migrations/20261223100000_customer_map.sql). The database sends only cell indexes, so
// a cell is drawn, and a tap finds its zone, only while the two sides agree.
export const FINE_KM = 0.35;
export const ZONE_KM = 1.4;
export const KM_PER_DEG_LAT = 110.574;
export const KM_PER_DEG_LNG = 111.32;

export interface Cell {
  q: number;
  r: number;
}
export type Position = [lng: number, lat: number];

const kmPerDegLng = (origin: LatLng) => KM_PER_DEG_LNG * Math.cos((origin.lat * Math.PI) / 180);

export function toLocalKm(p: LatLng, origin: LatLng): { x: number; y: number } {
  return { x: (p.lng - origin.lng) * kmPerDegLng(origin), y: (p.lat - origin.lat) * KM_PER_DEG_LAT };
}

export function fromLocalKm(x: number, y: number, origin: LatLng): LatLng {
  return { lat: origin.lat + y / KM_PER_DEG_LAT, lng: origin.lng + x / kmPerDegLng(origin) };
}

export function pointToCell(p: LatLng, sizeKm: number, origin: LatLng): Cell {
  const { x, y } = toLocalKm(p, origin);
  const q = ((Math.sqrt(3) / 3) * x - y / 3) / sizeKm;
  const r = ((2 / 3) * y) / sizeKm;
  const s = -q - r;
  let rq = Math.round(q);
  let rr = Math.round(r);
  const rs = Math.round(s);
  const dq = Math.abs(rq - q);
  const dr = Math.abs(rr - r);
  const ds = Math.abs(rs - s);
  if (dq > dr && dq > ds) rq = -rr - rs;
  else if (dr > ds) rr = -rq - rs;
  // + 0 turns -0 into 0.
  return { q: rq + 0, r: rr + 0 };
}

export function cellCenter(q: number, r: number, sizeKm: number, origin: LatLng): LatLng {
  return fromLocalKm(sizeKm * Math.sqrt(3) * (q + r / 2), sizeKm * 1.5 * r, origin);
}

/** A closed [lng, lat] ring of `steps` points, the first one repeated at the end. */
function ring(center: LatLng, origin: LatLng, radiusKm: number, steps: number, startDeg: number): Position[] {
  const c = toLocalKm(center, origin);
  const points = Array.from({ length: steps }, (_, i): Position => {
    const a = ((startDeg + (360 / steps) * i) * Math.PI) / 180;
    const p = fromLocalKm(c.x + radiusKm * Math.cos(a), c.y + radiusKm * Math.sin(a), origin);
    return [p.lng, p.lat];
  });
  return [...points, ...points.slice(0, 1)];
}

export function cellPolygon(q: number, r: number, sizeKm: number, origin: LatLng): Position[] {
  return ring(cellCenter(q, r, sizeKm, origin), origin, sizeKm, 6, -30);
}

export function circlePolygon(origin: LatLng, radiusKm: number, steps = 64): Position[] {
  return ring(origin, origin, radiusKm, steps, 0);
}

export function cellsToGeoJson(cells: (Cell & { n: number })[], sizeKm: number, origin: LatLng) {
  return {
    type: 'FeatureCollection' as const,
    features: cells.map((c) => ({
      type: 'Feature' as const,
      properties: { n: c.n },
      geometry: { type: 'Polygon' as const, coordinates: [cellPolygon(c.q, c.r, sizeKm, origin)] },
    })),
  };
}
