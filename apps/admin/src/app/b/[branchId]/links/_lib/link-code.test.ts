import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANNELS, CODE_RE, codeError, conversionPct, linkUrl, normalizeCode } from './link-code';

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../../../../supabase/migrations/20261218110000_link_tracking.sql',
);

describe('normalizeCode', () => {
  it('trims, lowercases and turns spaces into dashes', () => {
    expect(normalizeCode(' Insta Bio ')).toBe('insta-bio');
    expect(normalizeCode('Spring   Flyer')).toBe('spring-flyer');
  });
});

describe('codeError', () => {
  it('allows empty (automatic code)', () => {
    expect(codeError('')).toBeNull();
  });

  it.each(['ab', 'a'.repeat(33), '-ab', 'ab-', 'a_b', 'ÄBC', 'Abc'])('refuses %s', (code) => {
    expect(codeError(code)).toBe('format');
  });

  it.each(['ok1', 'insta-bio', 'a'.repeat(32), '123'])('accepts %s', (code) => {
    expect(codeError(code)).toBeNull();
  });
});

describe('the database check', () => {
  const sql = fs.readFileSync(MIGRATION, 'utf8');

  it('is the same regex', () => {
    const check = /marketing_links_code_check check \(code ~ '([^']+)'\)/.exec(sql)?.[1];
    expect(check).toBe(CODE_RE.source);
  });

  it('lists the same channels in the same order', () => {
    const list = /marketing_links_channel_check check \(channel in\s*\(([^)]+)\)/.exec(sql)?.[1] ?? '';
    expect(Array.from(list.matchAll(/'([^']+)'/g), (m) => m[1])).toEqual([...CHANNELS]);
  });
});

describe('linkUrl', () => {
  it('joins with exactly one slash', () => {
    expect(linkUrl('https://app.favornoms.com/l/', 'insta-bio')).toBe('https://app.favornoms.com/l/insta-bio');
    expect(linkUrl('https://app.favornoms.com/l', 'insta-bio')).toBe('https://app.favornoms.com/l/insta-bio');
  });
});

describe('conversionPct', () => {
  it('is orders per 100 clicks to one decimal, null with no clicks', () => {
    expect(conversionPct(1, 3)).toBe(33.3);
    expect(conversionPct(2, 3)).toBe(66.7);
    expect(conversionPct(0, 10)).toBe(0);
    expect(conversionPct(0, 0)).toBeNull();
  });
});
