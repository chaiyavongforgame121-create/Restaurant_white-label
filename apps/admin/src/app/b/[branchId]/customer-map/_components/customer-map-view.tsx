'use client';

import * as React from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ChevronRight, MapPin } from 'lucide-react';
import { MapView, hasMapboxToken, loadMapboxGl, type LatLng, type MapboxMap } from '@favornoms/maps';
import { getBrowserClient } from '@favornoms/database/client';
import { formatDistance, formatMoney, type DistanceUnit } from '@favornoms/shared';
import { Button, Card, Segmented, cn } from '@favornoms/ui';
import { addDays } from '../../reports/_components/report-range';
import {
  FINE_KM,
  ZONE_KM,
  cellCenter,
  cellPolygon,
  cellsToGeoJson,
  circlePolygon,
  pointToCell,
  type Cell,
} from '../_lib/hex';
import { ZonePanel, type ZoneTarget } from './zone-panel';

type Counted = { n: number; orders: number; spend: number };
type ZoneRow = Cell & Counted;

/** What get_customer_map sends: counts per hexagon, never a customer's coordinates. */
export interface CustomerMapData {
  enabled: true;
  from: string;
  to: string;
  timezone: string;
  /** The store's own location; null until the branch has one, and then only ZIP codes come back. */
  origin: LatLng | null;
  totals: { customers: number; located: number; no_location: number; far: number; hidden: number };
  cells: (Cell & { n: number })[];
  zones: ZoneRow[];
  zips: ({ zip: string } & Counted)[];
}
export type CustomerMapAnswer = CustomerMapData | { enabled: false };

export type Segment = 'all' | 'new' | 'returning';
interface Filters {
  days: number;
  minOrders: number;
  minSpend: number;
  segment: Segment;
}

const PERIODS = [30, 90, 180, 365];
const MIN_ORDERS = [1, 2, 3, 5];
const MIN_SPEND = [0, 25, 50, 100];
/** What page.tsx loads. */
const DEFAULTS: Filters = { days: 90, minOrders: 1, minSpend: 0, segment: 'all' };
/** Customers further than this from the store are counted, not drawn (get_customer_map). */
const FAR_KM = 80;

/** One hue, light to dark; each step starts at `from` customers. */
const RAMP = [
  { from: 3, color: '#f79a3e' },
  { from: 5, color: '#ea7317' },
  { from: 10, color: '#c2540a' },
  { from: 25, color: '#933c0b' },
  { from: 50, color: '#5e260c' },
];
const FILL_OPACITY = 0.6;
const INK = '#1f2937';

interface Props {
  branchId: string;
  /** null when the read failed. */
  initial: CustomerMapData | null;
  /** The branch's calendar date when the page was made: every period ends on it. */
  today: string;
  radiusKm: number;
  unit: DistanceUnit;
  currency: string;
  canExport: boolean;
  /** A manager sees the map but not the location card in Branch settings, so gets no link there. */
  canSetLocation: boolean;
}

export function CustomerMapView({
  branchId, initial, today, radiusKm, unit, currency, canExport, canSetLocation,
}: Props) {
  const t = useTranslations('customerMap');
  const tCommon = useTranslations('common');
  const [filters, setFilters] = React.useState(DEFAULTS);
  // The answer on screen with the filters it was asked with: a zone opened while the next answer
  // is on its way must list the people its own count was made of.
  const [shown, setShown] = React.useState(initial && { data: initial, filters: DEFAULTS });
  const [loading, setLoading] = React.useState(false);
  const [problem, setProblem] = React.useState<'errors.generic' | 'locked' | null>(
    initial ? null : 'errors.generic',
  );
  const [target, setTarget] = React.useState<ZoneTarget | null>(null);

  const run = React.useRef(0);
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);

  const load = async (next: Filters, id: number) => {
    const { data, error } = await getBrowserClient().rpc('get_customer_map', {
      p_branch_id: branchId,
      p_from: addDays(today, 1 - next.days),
      p_to: today,
      p_min_orders: next.minOrders,
      p_min_spend: next.minSpend,
      p_segment: next.segment,
    });
    if (id !== run.current) return;
    setLoading(false);
    const answer = data as unknown as CustomerMapAnswer | null;
    if (error || !answer?.enabled) {
      if (error) console.error('[customer-map] get_customer_map failed', error);
      setProblem(error || !answer ? 'errors.generic' : 'locked');
      // The controls go back to what the screen shows, so the same choice can be made again.
      if (shown) setFilters(shown.filters);
      return;
    }
    setShown({ data: answer, filters: next });
  };

  const change = (patch: Partial<Filters>) => {
    const next = { ...filters, ...patch };
    setFilters(next);
    setProblem(null);
    setLoading(true);
    clearTimeout(timer.current);
    // Taken now, not when the timer fires, so an answer still on its way is dropped at once.
    const id = ++run.current;
    timer.current = setTimeout(() => void load(next, id), 300);
  };

  const openPanel = React.useCallback(
    (area: Pick<ZoneTarget, 'name' | 'q' | 'r' | 'zip'>) => {
      if (!shown) return;
      const { minOrders, minSpend, segment } = shown.filters;
      setTarget({ from: shown.data.from, to: shown.data.to, minOrders, minSpend, segment, ...area });
    },
    [shown],
  );
  const openZone = React.useCallback(
    (i: number) => {
      const zone = shown?.data.zones[i];
      if (zone) openPanel({ name: t('zones.name', { n: i + 1 }), q: zone.q, r: zone.r });
    },
    [shown, openPanel, t],
  );

  const data = shown?.data;
  const origin = data?.origin ?? null;
  const row = (a: Counted) =>
    t('zones.row', { count: a.n, orders: a.orders, spend: formatMoney(a.spend, currency) });

  return (
    <div className="container max-w-6xl py-8">
      <header className="mb-4 px-2 lg:px-0">
        <h1 className="font-display text-3xl font-bold">{t('title')}</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t('subtitle')}</p>
      </header>

      {/* The padding keeps the focus rings inside the box that scrolls sideways on a phone. */}
      <div className="flex items-end gap-3 overflow-x-auto p-2 lg:px-1">
        <Choice
          label={t('filters.period')}
          value={filters.days}
          options={PERIODS}
          text={(count) => t('filters.days', { count })}
          onChange={(days) => change({ days })}
        />
        <Choice
          label={t('filters.minOrders')}
          value={filters.minOrders}
          options={MIN_ORDERS}
          text={(count) => t('filters.ordersAtLeast', { count })}
          onChange={(minOrders) => change({ minOrders })}
        />
        <Choice
          label={t('filters.minSpend')}
          value={filters.minSpend}
          options={MIN_SPEND}
          text={(amount) =>
            amount === 0 ? t('filters.anySpend') : t('filters.spendAtLeast', { amount: formatMoney(amount, currency) })
          }
          onChange={(minSpend) => change({ minSpend })}
        />
        <div role="group" aria-label={t('filters.segment')} className="shrink-0">
          <Segmented<Segment>
            value={filters.segment}
            onChange={(segment) => segment !== filters.segment && change({ segment })}
            options={[
              { value: 'all', label: t('filters.all') },
              { value: 'new', label: t('filters.new') },
              { value: 'returning', label: t('filters.returning') },
            ]}
            className="whitespace-nowrap"
          />
        </div>
      </div>

      {problem && (
        <div role="alert" className="mx-2 mt-2 flex flex-wrap items-center gap-3 text-sm text-danger lg:mx-0">
          <p>{t(problem)}</p>
          {!shown && (
            <Button variant="soft" size="sm" onClick={() => change({})}>
              {tCommon('retry')}
            </Button>
          )}
        </div>
      )}

      <div role="status" className="mt-2 flex min-h-7 flex-wrap items-center gap-1.5 px-2 lg:px-0">
        {data && (
          <>
            <Chip strong>{t('totals.customers', { count: data.totals.customers })}</Chip>
            {data.totals.no_location > 0 && (
              <Chip>{t('totals.noLocation', { count: data.totals.no_location })}</Chip>
            )}
            {data.totals.hidden > 0 && <Chip>{t('totals.hidden', { count: data.totals.hidden })}</Chip>}
            {data.totals.far > 0 && (
              <Chip>
                {t('totals.far', { count: data.totals.far, distance: formatDistance(FAR_KM, unit) })}
              </Chip>
            )}
          </>
        )}
        {loading && <span className="text-xs text-muted-foreground">{tCommon('loading')}</span>}
      </div>

      {data && (
        <div
          aria-busy={loading}
          className={cn(
            'mt-4 grid gap-6 transition-opacity md:grid-cols-[minmax(0,1fr)_20rem]',
            loading && 'opacity-60',
          )}
        >
          <div>
            {!origin ? (
              <Card className="p-5 text-sm">
                {canSetLocation ? (
                  <Link
                    href={`/b/${branchId}/branch`}
                    className="focus-ring inline-flex min-h-touch items-center gap-2 rounded-lg font-medium text-primary hover:underline"
                  >
                    <MapPin className="h-4 w-4 shrink-0" aria-hidden />
                    {t('noLocation')}
                  </Link>
                ) : (
                  <p>{t('noLocation')}</p>
                )}
              </Card>
            ) : (
              <HexMap data={data} origin={origin} radiusKm={radiusKm} onZone={openZone} />
            )}
            {origin && hasMapboxToken() && (
              <div className="mt-3 px-2 text-xs text-muted-foreground lg:px-0">
                <p className="font-medium text-foreground">{t('legend.title')}</p>
                <ul className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  {RAMP.map(({ from, color }, i) => {
                    const next = RAMP[i + 1];
                    return (
                      <li key={from} className="flex items-center gap-1.5">
                        {/* White under it: the map behind the real cells stays light in dark mode too. */}
                        <span className="h-3.5 w-3.5 overflow-hidden rounded-sm bg-white" aria-hidden>
                          <span className="block h-full w-full" style={{ background: color, opacity: FILL_OPACITY }} />
                        </span>
                        {next ? `${from}–${next.from - 1}` : `${from}+`}
                      </li>
                    );
                  })}
                  <li className="flex items-center gap-1.5">
                    <MapPin className="h-3.5 w-3.5" aria-hidden />
                    {t('legend.store')}
                  </li>
                  <li className="flex items-center gap-1.5">
                    <span className="w-5 border-t-2 border-dashed border-current" aria-hidden />
                    {t('legend.radius', { distance: formatDistance(radiusKm, unit) })}
                  </li>
                </ul>
              </div>
            )}
          </div>

          <div className="space-y-6 px-2 lg:px-0">
            {origin && (
              <AreaList
                title={t('zones.title')}
                empty={t('zones.empty')}
                areas={data.zones.map((z, i) => ({
                  key: `${z.q},${z.r}`,
                  name: t('zones.name', { n: i + 1 }),
                  row: row(z),
                  open: () => openZone(i),
                }))}
              />
            )}
            {(!origin || data.zips.length > 0) && (
              <AreaList
                title={t('zips.title')}
                empty={t('zones.empty')}
                areas={data.zips.map((z) => {
                  const name = t('zips.name', { zip: z.zip });
                  return { key: z.zip, name, row: row(z), open: () => openPanel({ name, zip: z.zip }) };
                })}
              />
            )}
          </div>
        </div>
      )}

      <ZonePanel
        branchId={branchId}
        target={target}
        timezone={data?.timezone ?? 'UTC'}
        currency={currency}
        canExport={canExport}
        onClose={() => setTarget(null)}
      />
    </div>
  );
}

function Choice({
  label,
  value,
  options,
  text,
  onChange,
}: {
  label: string;
  value: number;
  options: number[];
  text: (option: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="shrink-0">
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="focus-ring min-h-touch rounded-xl border border-border bg-background px-3 py-2 text-sm"
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {text(o)}
          </option>
        ))}
      </select>
    </label>
  );
}

function Chip({ strong, children }: { strong?: boolean; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        'rounded-full bg-muted px-2.5 py-1 text-xs',
        strong ? 'font-semibold text-foreground' : 'text-muted-foreground',
      )}
    >
      {children}
    </span>
  );
}

function AreaList({
  title,
  empty,
  areas,
}: {
  title: string;
  empty: string;
  areas: { key: string; name: string; row: string; open: () => void }[];
}) {
  return (
    <section>
      <h2 className="font-display text-lg font-semibold">{title}</h2>
      {areas.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ol className="mt-2 space-y-2">
          {areas.map((a) => (
            <li key={a.key}>
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={a.open}
                className="focus-ring flex min-h-touch w-full items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-left hover:bg-muted"
              >
                <span>
                  <span className="block text-sm font-medium">{a.name}</span>
                  <span className="block text-xs text-muted-foreground">{a.row}</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function HexMap({
  data,
  origin,
  radiusKm,
  onZone,
}: {
  data: CustomerMapData;
  origin: LatLng;
  radiusKm: number;
  /** The index in data.zones of the zone that was tapped. */
  onZone: (index: number) => void;
}) {
  const t = useTranslations('customerMap');
  const [map, setMap] = React.useState<MapboxMap | null>(null);
  const fitted = React.useRef(false);

  React.useEffect(() => {
    if (!map) return;
    const { cells, zones } = data;
    const store: [number, number] = [origin.lng, origin.lat];
    const circle = circlePolygon(origin, radiusKm);
    const zoneShapes = cellsToGeoJson(zones, ZONE_KM, origin);
    // The count sits on its own point: a label on the hexagon itself repeats where map tiles cut it.
    const zoneCounts = zones.map((z) => {
      const c = cellCenter(z.q, z.r, ZONE_KM, origin);
      return {
        type: 'Feature' as const,
        properties: { n: z.n },
        geometry: { type: 'Point' as const, coordinates: [c.lng, c.lat] },
      };
    });
    const sources = {
      'cm-cells': cellsToGeoJson(cells, FINE_KM, origin),
      'cm-zones': { ...zoneShapes, features: [...zoneShapes.features, ...zoneCounts] },
      'cm-radius': {
        type: 'Feature' as const,
        properties: {},
        geometry: { type: 'LineString' as const, coordinates: circle },
      },
    };

    let fresh = false;
    for (const [id, geojson] of Object.entries(sources)) {
      const source = map.getSource(id);
      if (source?.type === 'geojson') source.setData(geojson);
      else {
        map.addSource(id, { type: 'geojson', data: geojson });
        fresh = true;
      }
    }
    if (fresh) {
      const [first, ...rest] = RAMP;
      map.addLayer({
        id: 'cm-cells',
        type: 'fill',
        source: 'cm-cells',
        paint: {
          'fill-color': ['step', ['get', 'n'], first!.color, ...rest.flatMap((s) => [s.from, s.color])],
          'fill-opacity': FILL_OPACITY,
        },
      });
      map.addLayer({
        id: 'cm-zones',
        type: 'line',
        source: 'cm-zones',
        filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'line-color': INK, 'line-width': 1.5 },
      });
      map.addLayer({
        id: 'cm-radius',
        type: 'line',
        source: 'cm-radius',
        paint: { 'line-color': INK, 'line-width': 2, 'line-dasharray': [2, 2] },
      });
      map.addLayer({
        id: 'cm-zone-counts',
        type: 'symbol',
        source: 'cm-zones',
        filter: ['==', ['geometry-type'], 'Point'],
        layout: { 'text-field': ['to-string', ['get', 'n']], 'text-size': 14, 'text-allow-overlap': true },
        paint: { 'text-color': INK, 'text-halo-color': '#ffffff', 'text-halo-width': 2 },
      });
    }

    // Once: after that the view belongs to whoever is looking at it.
    if (!fitted.current) {
      fitted.current = true;
      const around = zones.length > 0 ? zones.flatMap((z) => cellPolygon(z.q, z.r, ZONE_KM, origin)) : circle;
      const lngs = [store, ...around].map((p) => p[0]);
      const lats = [store, ...around].map((p) => p[1]);
      map.fitBounds(
        [
          [Math.min(...lngs), Math.min(...lats)],
          [Math.max(...lngs), Math.max(...lats)],
        ],
        { padding: 40, maxZoom: 14, duration: 0 },
      );
    }
  }, [map, data, origin, radiusKm]);

  React.useEffect(() => {
    if (!map) return;
    const onClick = (e: { lngLat: LatLng }) => {
      const cell = pointToCell(e.lngLat, ZONE_KM, origin);
      const i = data.zones.findIndex((z) => z.q === cell.q && z.r === cell.r);
      if (i >= 0) onZone(i);
    };
    map.on('click', onClick);
    return () => {
      map.off('click', onClick);
    };
  }, [map, data, origin, onZone]);

  const onMapReady = (m: MapboxMap) => {
    setMap(m);
    void loadMapboxGl().then((gl) => {
      const marker = new gl.Marker({ color: INK }).setLngLat([origin.lng, origin.lat]).addTo(m);
      // Mapbox calls every marker "Map marker", in English, to a screen reader.
      marker.getElement().setAttribute('aria-label', t('legend.store'));
    });
  };

  const view = (
    <MapView
      center={origin}
      zoom={12}
      className="h-[55vh] overflow-hidden rounded-xl md:h-[60vh]"
      onMapReady={onMapReady}
      fallback={<p className="rounded-xl bg-muted px-4 py-3 text-sm text-muted-foreground">{t('noMap')}</p>}
    />
  );
  // region, not img: the map can be moved and tapped, and an img hides what is inside it from a
  // screen reader. The lists beside it hold the same zones as buttons.
  return hasMapboxToken() ? (
    <div role="region" aria-label={t('mapLabel')}>
      {view}
    </div>
  ) : (
    view
  );
}
