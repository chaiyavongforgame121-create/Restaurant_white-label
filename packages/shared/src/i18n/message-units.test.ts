// Distances and money are formatted in code (formatDistance / formatMoney), never baked into a
// message: a "$" or "mi" in a string shows the wrong unit to a km branch. See wave0-foundation.md §4.5.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const APPS = ['web', 'admin', 'driver'] as const;

const UNIT_IN_TEXT =
  /\$\{|\$\d|\(\$\)|\{\w+\} ?(mi|km)\b|\d ?(mi|km)\b|\((mi|km)\)|\bmiles?\b|\bmillas?\b|ไมล์|dặm/i;

/** Places that name a unit on purpose: the US-only platform console and the unit pickers. */
function allowed(app: string, file: string, key: string): boolean {
  return (
    (app === 'admin' && file === 'platformBilling.json') ||
    (app === 'admin' && file === 'branch.json' && (key === 'units.mi' || key === 'units.km')) ||
    (app === 'driver' && file === 'profile.json' && key.startsWith('distanceUnit.'))
  );
}

type Tree = { [key: string]: string | Tree };

function offenders(app: string): string[] {
  const out: string[] = [];
  const dir = path.join(ROOT, 'apps', app, 'messages');
  for (const locale of fs.readdirSync(dir)) {
    const localeDir = path.join(dir, locale);
    if (!fs.statSync(localeDir).isDirectory()) continue;
    for (const file of fs.readdirSync(localeDir).filter((f) => f.endsWith('.json'))) {
      const walk = (tree: Tree, prefix: string) => {
        for (const [k, v] of Object.entries(tree)) {
          const key = prefix ? `${prefix}.${k}` : k;
          if (typeof v !== 'string') walk(v, key);
          else if (UNIT_IN_TEXT.test(v) && !allowed(app, file, key)) out.push(`${app}/${locale}/${file} ${key}: ${v}`);
        }
      };
      walk(JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8')) as Tree, '');
    }
  }
  return out;
}

describe('messages carry no hard-coded units or money', () => {
  for (const app of APPS) {
    it(app, () => {
      expect(offenders(app)).toEqual([]);
    });
  }

  it('the pattern catches what it guards', () => {
    for (const bad of ['${amount}', '$0.50', 'Base fee ($)', '{distance} mi', '5 km', 'Radius (mi)', '3 miles', '2 millas', '{d} ไมล์', '{d} dặm']) {
      expect(UNIT_IN_TEXT.test(bad), bad).toBe(true);
    }
    for (const ok of ['{distance}', '{amount}', 'Base fee ({symbol})', 'mild', 'Smile', 'Within {radius}']) {
      expect(UNIT_IN_TEXT.test(ok), ok).toBe(false);
    }
  });
});
