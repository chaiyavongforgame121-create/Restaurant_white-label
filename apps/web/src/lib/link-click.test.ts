import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLICK_SESSION_KEY,
  clearClickId,
  consentFrom,
  isUuid,
  moveClickToSession,
  readClickId,
} from './link-click';

const ID = '3f2b8c1e-9a4d-4e5f-8b6a-1c2d3e4f5a6b';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function memorySession(initial: Record<string, string> = {}): Pick<Storage, 'getItem'> {
  return { getItem: (key: string) => initial[key] ?? null };
}

describe('consentFrom', () => {
  it('reads the banner answer and nothing else', () => {
    expect(consentFrom('')).toBeNull();
    expect(consentFrom('cookie_consent=accept')).toBe('accept');
    expect(consentFrom('a=1; cookie_consent=reject; b=2')).toBe('reject');
    expect(consentFrom('cookie_consent=maybe')).toBeNull();
    expect(consentFrom('my_cookie_consent=reject')).toBeNull();
  });
});

describe('readClickId', () => {
  it('prefers the cookie', () => {
    expect(readClickId(`x=1; fn_click=${ID}`, memorySession({ [CLICK_SESSION_KEY]: OTHER }))).toBe(ID);
  });

  it('falls back to the session', () => {
    expect(readClickId('x=1', memorySession({ [CLICK_SESSION_KEY]: OTHER }))).toBe(OTHER);
    expect(readClickId('fn_click=not-a-uuid', memorySession({ [CLICK_SESSION_KEY]: OTHER }))).toBe(OTHER);
  });

  it('rejects anything that is not a uuid', () => {
    expect(readClickId('fn_click=abc', memorySession({ [CLICK_SESSION_KEY]: '123' }))).toBeNull();
    expect(readClickId('', null)).toBeNull();
  });

  it('a session that throws reads as no click', () => {
    const blocked = {
      getItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(readClickId('', blocked)).toBeNull();
  });

  it('isUuid', () => {
    expect(isUuid(ID)).toBe(true);
    expect(isUuid(ID.toUpperCase())).toBe(true);
    expect(isUuid(`${ID}x`)).toBe(false);
    expect(isUuid(null)).toBe(false);
  });
});

describe('clearClickId and moveClickToSession', () => {
  let written: string[];
  let jar: string;

  beforeEach(() => {
    written = [];
    jar = '';
    sessionStorage.clear();
    // A fake cookie jar: record every write, read back what the test put there.
    vi.spyOn(document, 'cookie', 'get').mockImplementation(() => jar);
    vi.spyOn(document, 'cookie', 'set').mockImplementation((v: string) => {
      written.push(v);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clearClickId expires the cookie and empties the session', () => {
    sessionStorage.setItem(CLICK_SESSION_KEY, ID);
    clearClickId();
    expect(written).toEqual(['fn_click=; Max-Age=0; Path=/']);
    expect(sessionStorage.getItem(CLICK_SESSION_KEY)).toBeNull();
  });

  it('moveClickToSession copies the cookie into the session, then expires it', () => {
    jar = `cookie_consent=reject; fn_click=${ID}`;
    moveClickToSession();
    expect(sessionStorage.getItem(CLICK_SESSION_KEY)).toBe(ID);
    expect(written).toEqual(['fn_click=; Max-Age=0; Path=/']);
  });

  it('moveClickToSession does nothing without a click cookie', () => {
    jar = 'cookie_consent=reject';
    moveClickToSession();
    expect(sessionStorage.getItem(CLICK_SESSION_KEY)).toBeNull();
    expect(written).toEqual([]);
  });
});
