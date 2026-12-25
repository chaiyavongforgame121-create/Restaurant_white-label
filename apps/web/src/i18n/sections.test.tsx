import fs from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { NextIntlClientProvider, useTranslations, type AbstractIntlMessages } from 'next-intl';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { UI_LOCALES, mergeMessages } from '@favornoms/shared';
import { AddMessages } from './add-messages';
import { messagesFor } from './messages';
import { ROOT_NAMESPACES, pickMessages } from './sections';

/**
 * A page's client components get the root list plus the lists of the <RouteMessages> layouts above
 * them. A text they read that is in none of these shows as 'ns.key', so the lists are checked against
 * the code: from every route file, every file it imports (transitively) that runs in the browser is
 * read for the namespaces and keys it translates with.
 */

const SRC = path.resolve(__dirname, '..');
const APP = path.join(SRC, 'app');
const EN = messagesFor('en') as AbstractIntlMessages;
const ROUTE_FILE = /^(layout|page|loading|error|not-found|global-error|template|default)\.tsx?$/;
const ASSET = /\.(css|json|svg|png|jpe?g|webp)$/;

/** The message or group of messages at a dotted path. */
function at(messages: AbstractIntlMessages, dotted: string): AbstractIntlMessages | string | undefined {
  return dotted
    .split('.')
    .reduce<AbstractIntlMessages | string | undefined>((m, k) => (typeof m === 'object' ? m[k] : undefined), messages);
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

function parse(name: string, text: string): ts.SourceFile {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? path.join(SRC, spec.slice(2)) : path.resolve(path.dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (/\.tsx?$/.test(c) && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

type Text = ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateHead;
const isText = (n: ts.Node | undefined): n is Text =>
  !!n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n));

interface Reads {
  /** The file starts with 'use client'. */
  client: boolean;
  imports: string[];
  /** useTranslations('ns') and full keys: read in the browser when the file runs there. */
  reads: string[];
  /** Full keys a server file holds as data (a prop, a map), which it may hand to a client component. */
  handed: string[];
}

function readFile(name: string, text: string): Reads {
  const source = parse(name, text);
  const out: Reads = { client: false, imports: [], reads: [], handed: [] };
  const first = source.statements[0];
  out.client = !!first && ts.isExpressionStatement(first) && isText(first.expression) && first.expression.text === 'use client';
  const visit = (node: ts.Node) => {
    // The list a layout gives is not something it reads.
    if (ts.isJsxAttribute(node) && node.name.getText() === 'namespaces') return;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      out.imports.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      out.imports.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && isText(arg)) out.imports.push(arg.text);
      if (ts.isIdentifier(node.expression) && node.expression.text === 'useTranslations' && isText(arg)) {
        out.reads.push(arg.text);
      }
    }
    if (isText(node) && node.text.includes('.') && !ts.isLiteralTypeNode(node.parent)) {
      // A template's head, or the 'ns.group.' of 'ns.group.' + x, stops short of its last segment, so only
      // the segments before it count.
      const open = ts.isTemplateHead(node) || node.text.endsWith('.');
      const key = open ? node.text.slice(0, node.text.lastIndexOf('.')) : node.text;
      if (at(EN, key) !== undefined) {
        out.reads.push(key);
        if (!ts.isCallExpression(node.parent)) out.handed.push(key);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const files = new Map<string, Reads>();
const fileReads = (file: string): Reads => {
  if (!files.has(file)) files.set(file, readFile(file, fs.readFileSync(file, 'utf8')));
  return files.get(file)!;
};

/** What the browser translates with on the way from one route file, and imports that were not found. */
function collect(entry: string): { reads: Map<string, string>; unresolved: string[] } {
  const reads = new Map<string, string>();
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const queue: Array<[string, boolean]> = [[entry, false]];
  while (queue.length > 0) {
    const [file, fromClient] = queue.pop()!;
    const info = fileReads(file);
    // Whatever a client file imports runs in the browser too, with or without its own 'use client'.
    const client = fromClient || info.client;
    if (seen.has(`${client}:${file}`)) continue;
    seen.add(`${client}:${file}`);
    for (const key of client ? info.reads : info.handed) reads.set(key, path.relative(SRC, file));
    for (const spec of info.imports) {
      // Bare package imports: packages/* do not use next-intl.
      if ((!spec.startsWith('.') && !spec.startsWith('@/')) || ASSET.test(spec)) continue;
      const target = resolveImport(file, spec);
      if (target) queue.push([target, client]);
      else unresolved.push(`${path.relative(SRC, file)} -> ${spec}`);
    }
  }
  return { reads, unresolved };
}

/** The `namespaces` of a folder's <RouteMessages> layout; none when it has no such layout. */
function folderList(dir: string): string[] {
  const file = path.join(dir, 'layout.tsx');
  if (!fs.existsSync(file)) return [];
  const list: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText() === 'RouteMessages') {
      const attribute = node.attributes.properties.find(
        (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === 'namespaces',
      );
      const value =
        attribute?.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined;
      if (!value || !ts.isArrayLiteralExpression(value) || !value.elements.every(ts.isStringLiteral)) {
        throw new Error(`${path.relative(SRC, file)}: <RouteMessages namespaces> must be a literal list of strings`);
      }
      list.push(...value.elements.map((e) => (e as ts.StringLiteral).text));
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, fs.readFileSync(file, 'utf8')));
  return list;
}

/** Every list a route file's client components get: the root one and those of the folders above it. */
function given(file: string): Array<readonly string[]> {
  const lists: Array<readonly string[]> = [ROOT_NAMESPACES];
  let dir = APP;
  for (const folder of path.relative(APP, path.dirname(file)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, folder);
    // A layout's own components may sit outside the provider it renders.
    if (path.basename(file) === 'layout.tsx' && dir === path.dirname(file)) break;
    lists.push(folderList(dir));
  }
  return lists;
}

/** The messages those lists make in the browser, built the way app/layout.tsx and AddMessages do. */
const sent = (full: AbstractIntlMessages, lists: Array<readonly string[]>) =>
  lists.map((list) => pickMessages(full, list)).reduce((parent, added) => mergeMessages(parent, added));

const ROUTES = walk(APP).filter((f) => ROUTE_FILE.test(path.basename(f)));

describe('the texts each storefront route gets', () => {
  it.each(ROUTES.map((f) => [path.relative(APP, f).replaceAll('\\', '/'), f]))('%s', (_name, file) => {
    const { reads, unresolved } = collect(file);
    expect(unresolved).toEqual([]);
    for (const locale of UI_LOCALES) {
      const full = messagesFor(locale) as AbstractIntlMessages;
      const got = sent(full, given(file));
      const missing = [...reads]
        .filter(([key]) => JSON.stringify(at(got, key)) !== JSON.stringify(at(full, key)))
        .map(([key, from]) => `${locale}: '${key}' read by ${from}: list it in the route folder's layout.tsx`);
      expect(missing).toEqual([]);
    }
  });

  it('sees the namespaces and keys the browser reads, in client files and in what they import', () => {
    const page = path.join(APP, 'r/[restaurant]/[branch]/catering/[quoteId]/page.tsx');
    expect([...collect(page).reads.keys()]).toEqual(
      expect.arrayContaining(['catering', 'checkout.tip', 'orders.receipt', 'tracking.closed.reasons']),
    );
    expect(readFile('a.tsx', "'use client'; const t = useTranslations(); t('mealPlans.creditLine'); t(`group.errors.${c}`); t('catering.err.' + c);")).toMatchObject({
      client: true,
      reads: ['mealPlans.creditLine', 'group.errors', 'catering.err'],
    });
    // A server component's own translator has every namespace; a key it passes on does not.
    expect(readFile('b.tsx', "t('catering.title'); <Row label=\"catering.chip\" />;")).toMatchObject({
      client: false,
      handed: ['catering.chip'],
    });
  });

  it('keeps route-only namespaces out of the root list', () => {
    const root = pickMessages(EN, ROOT_NAMESPACES);
    for (const ns of ['auth', 'catering', 'courier', 'help', 'landing', 'loyalty', 'mealPlans', 'orders', 'tracking']) {
      expect(root).not.toHaveProperty(ns);
    }
  });
});

describe('pickMessages', () => {
  it('keeps the listed namespaces and groups, and leaves the catalogue alone', () => {
    const messages = { a: { x: { one: '1' }, y: { two: '2' } }, b: { z: 'Z' }, c: { w: 'W' } };
    const before = structuredClone(messages);
    expect(pickMessages(messages, ['a.x', 'b', 'a.y.two', 'c.none', 'd'])).toEqual({
      a: { x: { one: '1' }, y: { two: '2' } },
      b: { z: 'Z' },
    });
    expect(pickMessages(messages, ['a', 'a.x'])).toEqual({ a: messages.a });
    expect(messages).toEqual(before);
  });
});

describe('AddMessages', () => {
  it("adds a route's texts to the page's, keeping its language and time zone", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const Probe = () => {
      const t = useTranslations();
      return <p>{[t('common.when', { at: new Date('2026-12-25T20:00:00Z') }), t('common.back'), t('catering.title'), t('catering.err.few')].join('|')}</p>;
    };
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () =>
      root.render(
        <NextIntlClientProvider
          locale="es"
          timeZone="Asia/Bangkok"
          now={new Date(0)}
          messages={{ common: { back: 'Volver', when: '{at, date, long}' }, catering: { title: 'Catering' } }}
          onError={(e) => { throw e; }}
        >
          <AddMessages messages={{ catering: { err: { few: 'Pocos' } } }}>
            <Probe />
          </AddMessages>
        </NextIntlClientProvider>,
      ),
    );
    // 20:00 UTC is already the 26th in Bangkok.
    expect(document.querySelector('p')!.textContent).toBe('26 de diciembre de 2026|Volver|Catering|Pocos');
    act(() => root.unmount());
  });
});
