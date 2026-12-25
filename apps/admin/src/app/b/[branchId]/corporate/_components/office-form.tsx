'use client';

import * as React from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Plus, X } from 'lucide-react';
import { DEFAULT_UI_LOCALE, isUiLocale, type DropTimes } from '@favornoms/shared';
import { AddressAutofillInput, hasMapboxToken } from '@favornoms/maps';
import { Button, Sheet } from '@favornoms/ui';
import { INPUT_CLS, Labeled } from '../../catering/_components/quote-lines';
import { Problem } from '../../meal-plans/_components/meal-plans-view';
import { useCorporateSave } from './corporate-client';
import type { CompanyAccess } from './company-people';
import { MAX_DROP_TIMES, WEEKDAYS, addressText, withDropTime, withoutDropTime, type Office, type OfficeAddress, type Weekday } from './corporate-model';

/** A coordinate typed or filled in; null when it is not one. */
function coordinate(text: string, limit: number): number | null {
  const n = text.trim() === '' ? NaN : Number(text);
  return Math.abs(n) <= limit ? n : null;
}

/** An office this branch serves: where it is, where the food is left, and when it can come. */
export function OfficeForm({ office, weekdays, access, onClose, onSaved }: {
  office: Office | null;
  /** Monday first, short, written by the server. */
  weekdays: string[];
  access: CompanyAccess;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('corporate');
  const tMap = useTranslations('branch.location');
  const rawLocale = useLocale();
  const { run, busy, error, setError } = useCorporateSave(access.branchId);
  const [name, setName] = React.useState(office?.name ?? '');
  const [dropPoint, setDropPoint] = React.useState(office?.drop_point ?? '');
  const [active, setActive] = React.useState(office?.is_active ?? true);
  const [line1, setLine1] = React.useState(office?.address.line1 ?? '');
  const [rest, setRest] = React.useState<Omit<OfficeAddress, 'line1' | 'lat' | 'lng'>>(() => {
    const { line1: _1, lat: _2, lng: _3, ...other } = office?.address ?? ({} as Partial<OfficeAddress>);
    return other;
  });
  const [lat, setLat] = React.useState(office ? String(office.address.lat) : '');
  const [lng, setLng] = React.useState(office ? String(office.address.lng) : '');
  /** The street the location was looked up for; null once someone types the location by hand. */
  const pinned = React.useRef<string | null>(office?.address.line1 ?? null);
  const [times, setTimes] = React.useState<DropTimes>(office?.drop_times ?? {});
  /** Typed, not added yet. */
  const [drafts, setDrafts] = React.useState<Partial<Record<Weekday, string>>>({});

  const addTime = (day: Weekday) => {
    const time = drafts[day];
    if (!time) return;
    const next = withDropTime(times, day, time);
    if (!next) return setError(t('errors.invalid_drop_times'));
    setError(null);
    setTimes(next);
    setDrafts({ ...drafts, [day]: '' });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const at = { lat: coordinate(lat, 90), lng: coordinate(lng, 180) };
    if (!name.trim()) return setError(t('errors.name'));
    if (!line1.trim() || at.lat === null || at.lng === null) return setError(t('errors.invalid_address'));
    // A time typed and not added is meant too.
    let drop_times: DropTimes | null = times;
    for (const day of WEEKDAYS) if (drop_times && drafts[day]) drop_times = withDropTime(drop_times, day, drafts[day]);
    if (!drop_times) return setError(t('errors.invalid_drop_times'));
    const fields = {
      account_id: access.accountId,
      name: name.trim(),
      address: { ...rest, line1: line1.trim(), lat: at.lat, lng: at.lng },
      drop_point: dropPoint,
      drop_times,
      is_active: active,
    };
    if (await run('save_office', office ? { ...fields, id: office.id } : fields)) onSaved();
  };

  const byHand = (label: string, value: string, set: (text: string) => void) => (
    <Labeled label={label}>
      <input className={INPUT_CLS} maxLength={20} value={value} onChange={(e) => { setError(null); pinned.current = null; set(e.target.value); }} />
    </Labeled>
  );
  const tail = addressText({ ...rest, line1: '', lat: 0, lng: 0 });
  const title = office?.name ?? t('office.add');
  return (
    <Sheet open onClose={busy ? () => {} : onClose} side="right" title={title} ariaLabel={title} className="md:max-w-2xl">
      <form noValidate onSubmit={save} className="space-y-5 px-5 pt-2">
        <Labeled label={t('office.name')} className="block">
          <input className={INPUT_CLS} maxLength={60} value={name} onChange={(e) => { setError(null); setName(e.target.value); }} />
        </Labeled>
        <div>
          <Labeled label={t('office.address')} className="block">
            <AddressAutofillInput
              value={line1}
              onChange={(text) => {
                setError(null);
                setLine1(text.slice(0, 200));
                // Another street is another place: its location has to be found again.
                if (pinned.current !== null && text !== pinned.current) {
                  pinned.current = null;
                  setRest({});
                  setLat('');
                  setLng('');
                }
              }}
              onResolved={({ line1: street, lat: y, lng: x, ...other }) => {
                pinned.current = street;
                setRest(other);
                setLat(String(y));
                setLng(String(x));
              }}
              locale={isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE}
              inputClassName={INPUT_CLS}
            />
          </Labeled>
          {tail && <p className="mt-1 text-xs text-muted-foreground">{tail}</p>}
          {/* Without a map key there are no suggestions, and an address they do not know has no location either. */}
          <details open={!hasMapboxToken()} className="mt-2 rounded-xl border border-border px-3 py-2 text-sm">
            <summary className="focus-ring cursor-pointer rounded font-medium">{t('office.byHand')}</summary>
            <p className="mt-1 text-xs text-muted-foreground">{t('office.byHandHint')}</p>
            <div className="mt-2 grid grid-cols-2 gap-3">
              {byHand(tMap('latitude'), lat, setLat)}
              {byHand(tMap('longitude'), lng, setLng)}
            </div>
          </details>
        </div>
        <Labeled label={t('office.dropPoint')} className="block">
          <input className={INPUT_CLS} maxLength={80} value={dropPoint} onChange={(e) => setDropPoint(e.target.value)} />
        </Labeled>

        <fieldset>
          <legend className="text-sm font-medium">{t('office.dropTimes')}</legend>
          <p className="text-xs text-muted-foreground">{t('office.noTimes')}</p>
          <ul className="mt-2 divide-y divide-border">
            {WEEKDAYS.map((day, i) => {
              const list = times[day] ?? [];
              return (
                <li key={day} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="w-12 text-sm font-medium">{weekdays[i]}</span>
                  {list.map((time) => (
                    <span key={time} className="inline-flex items-center rounded-full bg-muted pl-3 text-sm tabular-nums">
                      {time}
                      <button
                        type="button"
                        aria-label={`${t('people.remove')}: ${weekdays[i]} ${time}`}
                        onClick={() => setTimes(withoutDropTime(times, day, time))}
                        className="focus-ring grid h-10 w-10 place-items-center rounded-full hover:bg-foreground/10"
                      >
                        <X aria-hidden className="h-4 w-4" />
                      </button>
                    </span>
                  ))}
                  {list.length < MAX_DROP_TIMES && (
                    <span className="ml-auto flex items-center gap-2">
                      <input
                        type="time"
                        aria-label={`${t('office.addTime')}: ${weekdays[i]}`}
                        className={`${INPUT_CLS} w-32`}
                        value={drafts[day] ?? ''}
                        onChange={(e) => { setError(null); setDrafts({ ...drafts, [day]: e.target.value }); }}
                        // Enter adds the time; it must not save the office.
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter') return;
                          e.preventDefault();
                          addTime(day);
                        }}
                      />
                      <Button
                        type="button"
                        variant="soft"
                        size="icon"
                        disabled={!drafts[day]}
                        aria-label={`${t('office.addTime')}: ${weekdays[i]} ${drafts[day] ?? ''}`}
                        onClick={() => addTime(day)}
                      >
                        <Plus aria-hidden className="h-4 w-4" />
                      </Button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </fieldset>

        <label className="flex min-h-touch cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" role="switch" className="focus-ring h-5 w-5 accent-primary" checked={active} onChange={(e) => setActive(e.target.checked)} />
          {t('office.active')}
        </label>
        <div className="sticky bottom-0 -mx-5 space-y-3 border-t border-border bg-card px-5 pb-safe pt-4">
          {error && <Problem>{error}</Problem>}
          <Button type="submit" fullWidth loading={busy}>{t('form.save')}</Button>
        </div>
      </form>
    </Sheet>
  );
}
