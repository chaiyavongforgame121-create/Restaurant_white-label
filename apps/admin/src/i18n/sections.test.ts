import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  BACKOFFICE_NAMESPACES,
  COUNTER_NAMESPACES,
  KITCHEN_NAMESPACES,
  PLATFORM_NAMESPACES,
  ROOT_NAMESPACES,
  pickMessages,
} from './sections';

/**
 * Each section layout hands its client components only its own list of message sections, and a
 * nested NextIntlClientProvider replaces its parent's messages. A section a component reads but
 * its list leaves out shows 'ns.key' text instead of words, so the lists are checked against the
 * code: from every route file of a section, every file it imports (transitively) is read for the
 * namespaces it translates with.
 */

const SRC = path.resolve(__dirname, '..');
const APP = path.join(SRC, 'app');
const EN = path.resolve(SRC, '../messages/en');
/** The English catalogue by namespace: its file names are the known namespaces. */
const CATALOG = new Map<string, unknown>(
  fs.readdirSync(EN).map((f) => [f.replace(/\.json$/, ''), JSON.parse(fs.readFileSync(path.join(EN, f), 'utf8'))]),
);
const KNOWN = new Set(CATALOG.keys());

/** Capability names ('orders.refund', 'counter.access') read like message keys and are not. */
const CAPABILITIES = (() => {
  const file = path.join(SRC, 'lib/capabilities.ts');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'Capability' && ts.isUnionTypeNode(node.type)) {
      for (const t of node.type.types) {
        if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) names.add(t.literal.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
})();
/** Query-builder methods whose string arguments are columns, such as 'orders.status'. */
const COLUMN_METHODS = new Set(['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'filter', 'match', 'order', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'contains']);

/**
 * The namespace of a full key held as data (a KeyedError key, a dynamic key's fixed head), if it
 * names a message or a group of them in the catalogue. A template's head ends inside its last
 * segment, so only the segments before it count.
 */
function heldKeyNamespace(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateHead): string | null {
  const { text, parent } = node;
  if (!text.includes('.') || CAPABILITIES.has(text) || ts.isLiteralTypeNode(parent)) return null;
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    COLUMN_METHODS.has(parent.expression.name.text)
  ) {
    return null;
  }
  const [ns = '', ...rest] = text.split('.');
  let entry = CATALOG.get(ns);
  for (const seg of ts.isTemplateHead(node) ? rest.slice(0, -1) : rest) {
    if (!entry || typeof entry !== 'object' || !(seg in entry)) return null;
    entry = (entry as Record<string, unknown>)[seg];
  }
  return entry === undefined ? null : ns;
}

const BACKOFFICE_DIR = path.join(APP, 'b');
const KITCHEN_DIR = path.join(APP, 'kitchen');
const COUNTER_DIR = path.join(APP, 'counter');
const PLATFORM_DIR = path.join(APP, 'platform');
const SECTION_DIRS = [BACKOFFICE_DIR, KITCHEN_DIR, COUNTER_DIR, PLATFORM_DIR];
const ROUTE_FILE = /^(layout|page|loading|error|not-found|global-error|template|default|route)\.tsx?$/;
/** Imports that are not code, so there is nothing to follow. */
const ASSET = /\.(css|json|svg|png|jpe?g|webp)$/;

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

function routeFiles(dir: string, skip: string[] = []): string[] {
  return walk(dir).filter(
    (f) => ROUTE_FILE.test(path.basename(f)) && !skip.some((s) => f.startsWith(s + path.sep)),
  );
}

function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith('@/')
    ? path.join(SRC, spec.slice(2))
    : path.resolve(path.dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (/\.tsx?$/.test(c) && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function stringArg(node: ts.Expression | undefined): string | null {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
}

/** Namespaces read by everything reachable from `entries`, and imports that could not be found. */
function collect(entries: string[]): { namespaces: Set<string>; unresolved: string[] } {
  const namespaces = new Set<string>();
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const queue = [...entries];
  const addKey = (key: string) => {
    const [ns = ''] = key.split('.');
    if (KNOWN.has(ns)) namespaces.add(ns);
  };
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const follow = (spec: string) => {
      // Bare package imports: packages/* do not use next-intl.
      if (!spec.startsWith('.') && !spec.startsWith('@/')) return;
      if (ASSET.test(spec)) return;
      const target = resolveImport(file, spec);
      if (target) queue.push(target);
      else unresolved.push(`${path.relative(SRC, file)} -> ${spec}`);
    };
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        follow((node.moduleSpecifier as ts.StringLiteral).text);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
        follow((node.moduleSpecifier as ts.StringLiteral).text);
      } else if (ts.isCallExpression(node)) {
        const [arg] = node.arguments;
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const spec = stringArg(arg);
          if (spec) follow(spec);
        } else if (
          ts.isIdentifier(node.expression) &&
          (node.expression.text === 'useTranslations' || node.expression.text === 'getTranslations')
        ) {
          const ns = stringArg(arg);
          if (ns) addKey(ns);
          else if (arg && ts.isObjectLiteralExpression(arg)) {
            for (const p of arg.properties) {
              if (ts.isPropertyAssignment(p) && p.name.getText(source) === 'namespace') {
                const value = stringArg(p.initializer);
                if (value) addKey(value);
              }
            }
          }
        }
      }
      // Translated elsewhere, through a root translator (useTranslations() with no namespace).
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) {
        const ns = heldKeyNamespace(node);
        if (ns) namespaces.add(ns);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { namespaces, unresolved };
}

/** Everything outside the four sections: sign-in, sign-up, invite, onboarding, auth, and so on. */
const ROOT_ENTRIES = routeFiles(APP, SECTION_DIRS);

const SECTIONS: Array<[string, readonly string[], string[]]> = [
  ['root', ROOT_NAMESPACES, ROOT_ENTRIES],
  ['back office (/b)', BACKOFFICE_NAMESPACES, routeFiles(BACKOFFICE_DIR)],
  ['kitchen', KITCHEN_NAMESPACES, routeFiles(KITCHEN_DIR)],
  ['counter', COUNTER_NAMESPACES, routeFiles(COUNTER_DIR)],
  ['platform', PLATFORM_NAMESPACES, routeFiles(PLATFORM_DIR)],
];

describe('per-section message lists', () => {
  it.each(SECTIONS)('%s covers every namespace its screens translate with', (_name, list, entries) => {
    expect(entries.length).toBeGreaterThan(0);
    const { namespaces, unresolved } = collect(entries);
    expect(unresolved).toEqual([]);
    const missing = [...namespaces, 'common', 'errors'].filter((ns) => !list.includes(ns));
    expect(missing).toEqual([]);
    expect(list.filter((ns) => !KNOWN.has(ns))).toEqual([]);
  });

  it('the root list starts from the root layout and its splash', () => {
    const entries = ROOT_ENTRIES.map((f) => path.relative(APP, f));
    expect(entries).toEqual(expect.arrayContaining(['layout.tsx', 'loading.tsx']));
    expect(entries.some((f) => SECTION_DIRS.some((d) => f.startsWith(path.relative(APP, d) + path.sep)))).toBe(false);
  });

  it('pickMessages keeps only the listed top-level sections', () => {
    const messages = { common: { a: 'A' }, shell: { b: 'B' }, kitchen: { c: 'C' } };
    expect(pickMessages(messages, ['common', 'kitchen', 'auth'])).toEqual({
      common: { a: 'A' },
      kitchen: { c: 'C' },
    });
  });
});
