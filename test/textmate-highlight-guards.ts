// textmate-highlight-guards.ts — focused regression guards for TextMate-highlighter disambiguations
// that COMPILE cleanly (so the RedCMD/Onigmo guard passes) yet can silently mean the wrong
// thing. These were two green regressions in PR #13 (fixed 2026-06-07); kept here because the
// measured corpora did not contain `<operator> !/re/` or multi-line generic calls, so neither
// the measure nor the Onigmo guard catches a re-break. Asserts SEMANTICS by tokenizing
// with vscode-oniguruma — the engine VS Code actually uses. See memory: redcmd-onigmo-guard.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { includedByOthers } from '../javascript.ts';
import vsctm from 'vscode-textmate';
import onig from 'vscode-oniguruma';

const { INITIAL, Registry, parseRawGrammar } = vsctm;
const { loadWASM, OnigScanner, OnigString } = onig;
const require = createRequire(import.meta.url);
const wasmBin = readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
await loadWASM(wasmBin.buffer.slice(wasmBin.byteOffset, wasmBin.byteOffset + wasmBin.byteLength));

const grammarFiles: Record<string, string> = {
  'source.ts': 'typescript.tmLanguage.json',
  'source.tsx': 'typescriptreact.tmLanguage.json',
  'source.js': 'javascript.tmLanguage.json',
  'source.js.jsx': 'javascriptreact.tmLanguage.json',
  'text.html.basic': 'html.tmLanguage.json',
  'text.html.derivative': 'html-derivative.tmLanguage.json',
  'source.yaml': 'yaml.tmLanguage.json',
};

/** `injected`: grammars of other extensions, given for `text.html.derivative` as their `injectTo` says. */
function makeRegistry(injected: vsctm.IRawGrammar[] = []): InstanceType<typeof Registry> {
  return new Registry({
    getInjections: scopeName => scopeName === 'text.html.derivative' ? injected.map(i => i.scopeName) : undefined,
    onigLib: Promise.resolve({
      createOnigScanner: (p: string[]) => new OnigScanner(p),
      createOnigString: (s: string) => new OnigString(s),
    }),
    loadGrammar: async (scopeName: string) => {
      const other = injected.find(i => i.scopeName === scopeName);
      if (other) return other;
      const file = grammarFiles[scopeName];
      return file ? parseRawGrammar(readFileSync(file, 'utf-8'), file) : null;
    },
  });
}

const grammars: Record<string, vsctm.IGrammar> = {};
for (const scope of Object.keys(grammarFiles)) {
  const g = await makeRegistry().loadGrammar(scope);
  if (!g) throw new Error(`failed to load ${scope}`);
  grammars[scope] = g;
}

interface Check { line: number; text: string; scope: string; absent?: boolean; }
interface Case { label: string; scope: string; lines: string[]; checks: Check[]; }

/** Rows that a text has a scope (`<line> <text>`) or has it not (`!<line> <text>`). */
const drawn = (what: string, wanted: string) => (scope: string, lines: string[], texts: string[]): Case[] => [{ label: `${scope}: ${what} of ${JSON.stringify(lines[0])}`, scope, lines,
  checks: texts.map((n) => { const [, not, line, text] = /^(!?)(\d+) (.*)$/.exec(n)!; return { line: Number(line), text, scope: wanted, absent: not === '!' }; }) }];
const params = drawn('parameters', 'variable.parameter'), types = drawn('types', 'entity.name.type'), callees = drawn('called names', 'entity.name.function');
const names = drawn('names', 'variable.other.readwrite'), objects = drawn('the object of a member', 'variable.other.object'), keys = drawn('keys', 'meta.object-literal.key');
/** Keys whose name is a word of the language or a constant elsewhere: drawn as a key, and as nothing beside it. */
const plainKeys = (scope: string, lines: string[], texts: string[]): Case[] =>
  [...keys(scope, lines, texts), ...['keyword', 'storage', 'constant', 'support', 'variable'].flatMap((w) => drawn(`no ${w} among the keys`, w)(scope, lines, texts.map((t) => `!${t}`)))];
const typeBrackets = drawn('type-argument brackets', 'punctuation.definition.typeparameters.begin'), comparisons = drawn('comparisons', 'keyword.operator.relational');

const cases: Case[] = [
  // A call being typed among parameters takes neither the list's `)` nor the body (the member below keeps its colours) …
  ...drawn('an unfinished call among parameters', 'punctuation.definition.block')('source.ts', ['class A {', '  constructor(', "    foo('abc", '    private readonly b: B', '  ) {', '    c(() => {', '      if (d) {', '        e();', '      }', '    });', '  }', '  f() {}', '}'], ['4 {', '11 {']),
  // … the parameters below it stay parameters, and code below a list that never closed (a `(` with a bracket behind it) stays code …
  ...params('source.ts', ['class A {', '  constructor(', '    foo(a,', '    b,', '    private c: D', '  ) {'], ['3 b', '4 c']),
  ...params('source.tsx', ['f<{', "  foo('abc", '  a?: b;', '}>(({ c }) => ({', '  d: e,', '}));'], ['!4 d', '!4 e']),
  // … and an `if` whose `)` begins a line closes nothing around it: the name below is still one of the constructor's parameters.
  ...drawn('a head over lines inside a default value', 'variable.parameter')('source.ts', ['class A {', '  constructor(a = f(() => {', '    if (', '      b', '    ) {', '      d();', '    }', '  }), z: B) {', '  }', '}'], ['7 z']),
  // What is being typed does not reach the lines below it: a tag above another tag, whose own type arguments stand behind its name …
  ...(['source.tsx', 'source.js.jsx'] as const).flatMap(scope => drawn('the tags below an unfinished tag', 'support.class.component')(scope,
    ['a = <div>', '  <Field id', '  <Radio id="r" b={c} />', '  <Label d', '  <E>f</E>', '  </F', '  <G h />', '</div>;'], ['2 Radio', '4 E', '6 G'])),
  ...types('source.tsx', ['a = <Field<B, C> d />;', 'e = <F<', '  G', '> h="i" />;'], ['0 B', '0 C', '2 G']),
  // … and a `<` behind a name above a statement or a call, which finished code has too (`total<limit` above `return (`).
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...drawn('a statement below an open `<`', 'keyword.control')(scope, ['function f() {', '  const a = total<limit', '  return (b)', '}', 'c = d<E', 'if (g) h();', 'i = new Map<J, K', 'for (;;) {}'], ['2 return', '5 if', '7 for']),
    ...callees(scope, ['a = b<C', 'd(e)', 'f = g<H', 'i.j(k)', 'l = m<N,', '  O', '>(p);'], ['1 d', '3 j']),
    ...types(scope, ['l = m<N,', '  O', '>(p);'], ['0 N', '1 O']),
    // A signature without a name is no element, and a list at the very start of a line has its colours.
    ...params(scope, ['interface A {', '  <T>(p: T): T;', '  <U = any>(', '    q: U,', '  ): U;', '}', '<V,>(r: V) => r;'], ['1 p', '3 q', '6 r']),
    ...drawn('code below a signature without a name', 'storage.type')(scope, ['interface A {', '  <T>(p: T): T;', '}', 'const b = 1;'], ['3 const']),
  ]),
  // Between angle brackets no line begins with a member or an attribute; a function type and a conditional type may begin one.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...drawn('members below an open list of types', 'meta.object-literal.key')(scope, ['a = {', '  b: c<D,', '  e: 1,', '  f: g<H', '  i: 2,', '};'], ['2 e', '4 i']),
    ...types(scope, ['a = b<', '  <C>(d: C) => E,', '  F extends G', '    ? H', '    : I', '>(j);'], ['1 E', '2 F', '3 H', '4 I']),
  ]),
  // The operand of a type that a line leaves out is not the member, the call or the statement on the next one; a type there is.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...drawn('members below a type left out', 'variable.object.property')(scope, ['interface A {', '  a: keyof', '  b: c;', '  d: typeof', '  readonly e?: f;', '}'], ['2 b', '4 e']),
    ...callees(scope, ['{', '  let a: keyof', '  b(c);', '  d = e as', '  f.g(h);', '}'], ['2 b', '4 g']),
    ...drawn('a statement below a type left out', 'keyword.control')(scope, ['{', '  let a: typeof', '  if (b) c();', '  return d;', '}'], ['2 if', '3 return']),
    ...types(scope, ['let a: keyof', '  B;', 'c = d as', '  E;', 'type F = G &', '  H.I;'], ['1 B', '3 E', '5 I']),
    ...drawn('a comment below a statement in a return type', 'comment.block')(scope, ['declare function a(): {', '  b: c;', '  let d: typeof', '  /** e */', '  f: g;', '};'], ['3  e ']),
  ]),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...drawn('strings below a `<` that may be a list or a comparison', 'string.quoted.double')(scope, ['a = [', '  b<C,', '  "d-e",', '  "f",', ']; g = "h";'], ['2 d-e', '3 f', '4 h']),
    ...drawn('a statement behind the bracket around it', 'storage.type')(scope, ['a = [', '  b<C,', '  "d",', ']', 'const e = 1;'], ['4 const']),
  ]),
  ...drawn('attributes below a list of types typed between them', 'entity.other.attribute-name')('source.tsx', ['<A', '  b<C,', '  d-e={f}', '  g="h"', '/>'], ['2 d-e', '3 g']),
  ...drawn('tags below an open list of types', 'entity.name.tag')('source.tsx', ['a = b<C,', '  <div d="e">f</div>', 'g = h<I', '  </p>'], ['1 div']),
  ...drawn('an element below an unfinished interface', 'entity.name.tag')('source.tsx', ['interface A {', 'const b = () => (', '  <div>', '    <p c="d">e</p>', '  </div>', ');'], ['2 div', '3 p']),
  // A quote being typed at a key's place ends above the next entry of its column; a finished text over lines holds such a line deeper.
  ...drawn('keys below a quote being typed', 'entity.name.tag')('source.yaml', ['a:', '  b: c', "  'd", '  e: f', '  "g', '  - h: i', 'j: k'], ['3 e', '5 h', '6 j']),
  ...drawn('keys below an item\'s value being typed', 'entity.name.tag')('source.yaml', ['- a: \'b', '  c: |', '    d', '- e: f'], ['1 c', '3 e']),
  ...drawn('a quoted text below its key', 'string.quoted.single')('source.yaml', ['a:', "  'b c", '', '  d e', "    f: g'", 'h: i'], ['1 b c', '3 d e', '4   f: g']),
  // A handler over lines ends at its quote, whatever the script grammar leaves open there.
  ...drawn('tags behind a handler over lines', 'entity.name.tag')('text.html.basic', ['<b onclick="if (a) {', '  c();', '}">d</b>', "<i onclick='return e(1,", " 2)'>f</i>", '<p>g</p>'], ['2 b', '4 i', '5 p']),
  // The quotes of `style="…"` are those of every other value; the style sheet between them is no string.
  ...drawn('the quotes of a style sheet', 'string.quoted.double')('text.html.basic', ['<p style="color: red">a</p>', '<p style="color: red;', ' top: 1px">b</p>'], ['0 "', '!0 color', '1 "', '2 "']),
  // A start tag still open at a line that begins with a tag is one being typed, and so is a title or a textarea: the lines
  // below keep their colours. A quoted value over lines may hold such a line, and a finished textarea still ends at its close.
  ...['<title', '<title>', '<textarea rows="2"', '<textarea rows="2">', '<div class', '<div class="a"', '<script', '<style media="b"'].flatMap(typed =>
    drawn(`the lines below \`${typed}\``, 'entity.name.tag')('text.html.basic', ['<div>', `  ${typed}`, '  <p>c</p>', '  <!-- d -->', '</div>'], ['2 p', '4 div'])),
  ...drawn('a tag in a quoted value over lines', 'string.quoted.double')('text.html.basic', ['<p title="a', '<b>', '</b>" class="c">d</p>'], ['1 <b>', '2 </b>']),
  ...drawn('the tag behind a quoted value over lines', 'entity.other.attribute-name')('text.html.basic', ['<p title="a', '<b>', '</b>" class="c">d</p>'], ['2 class']),
  ...drawn('the close of a textarea over lines', 'entity.name.tag')('text.html.basic', ['<textarea', '  rows="2">', 'a &lt; b', '<', ' < c</textarea>', '<p>d</p>'], ['4 textarea', '5 p']),
  // A clause's expression over lines ends in `): {`, which is no return type: the block holds statements.
  ...drawn('statements of a clause over lines', 'keyword.control')('source.ts', ['switch (a) {', '  case b(c) ||', '    d(e): {', '    f({', '      g: h,', '    });', '    break;', '  }', '}'], ['6 break']),
  // A primitive's name behind an object's key is a value (`object` is a variable there), and a type in a member's place.
  ...names('source.ts', ['f({', '  a: object,', '  b: { c: symbol },', '});'], ['1 object', '2 symbol']),
  ...drawn('a primitive in a type', 'support.type.primitive')('source.ts', ['let a: { b: object, c: symbol };', 'x = {} as {', '  b: object,', '};'], ['0 object', '0 symbol', '2 object']),
  // JSX reads a reference in a tag's value as in its text; a string of the code has none.
  ...(['source.tsx', 'source.js.jsx', 'source.js'] as const).flatMap(scope => drawn('references', 'constant.character.entity')(scope, ['a = <b c="d &rarr;" e=\'&#10;\'>&amp;</b>;', 'f = "&lt;";'], ['0 rarr', '0 #10', '0 amp', '!1 &lt;'])),
  ...drawn('fields of a class', 'variable.object.property')('source.js', ['class A extends B {', '  static a = { b };', '  #c = 1;', '  d;', '  e = () => { f; };', '  [g] = 2;', '}', 'enum;'], ['1 a', '!1 b', '2 #c', '3 d', '!4 e', '!4 f', '!5 g']),
  // A comma ends a method in a type as a `;` does: what stands behind it is the next member.
  ...drawn('members behind a method', 'variable.object.property')('source.ts', ['type A = { b(c: d): any, e: any, f: g };', 'interface A { b(): any, e: any }'], ['0 e', '0 f', '1 e']),
  // `default:` is a clause at the level of a `switch`'s body and a key anywhere else, whatever its line shows.
  ...(['source.ts', 'source.js'] as const).flatMap(scope => drawn('`default` as a clause', 'keyword.control.switch')(scope,
    ['switch (a) {', '  case b: { c({ default: 1 }); }', '  default: {', '    d = {', '      default: e', '    };', '  }', '}', 'f = { default: g,', '  h: {', '    default: {', '    } } };',
      'switch (i({ default: 1 }))', '{ default: return () => { switch (j) { default: } }; }'],
    ['!1 default', '2 default', '!4 default', '!8 default', '!10 default', '!12 default', '13 default'])),
  // What a grammar of lines can tell of a word: a name where the keyword has no place.
  ...(['source.ts', 'source.js'] as const).flatMap(scope => [
    ...names(scope, ["import document, { as as a, type, module as b, let } from 'c';", 'export {', '  let as of,', '  process', '};'], ['0 document', '0 type', '0 module', '0 let', '2 let', '2 of', '3 process']),
    // `import {` typed above code is no list of what stands below it; a line typed among a list's names does not end it.
    ...drawn('code below an unfinished import list', 'storage.type')(scope, ['function f() {', '  import {', '  const a = b;', '}'], ['2 const']),
    ...drawn('names below an unfinished line of an import list', 'variable.other.readwrite')(scope, ['import {', '  a,', '  foo(`b${', '  document,', "} from 'c';"], ['3 document']),
    ...drawn('a string that opens a list', 'string.quoted')(scope, ['export {', '  "a",', '  b,', "} from 'c';"], ['1 a']),
    ...drawn('a name behind it', 'variable.other.readwrite')(scope, ['export {', '  "a",', '  document,', "} from 'c';"], ['2 document']),
    ...drawn('an import below an unfinished class head', 'keyword.control')(scope, ['class A extends', 'import b from "b"', 'import { c } from "c"'], ['1 from', '2 from']),
    // A class head typed above an import ends with it, and one among the names of a pattern with the pattern.
    ...drawn('code below a class head in a pattern', 'meta.brace.square')(scope, ['a(({', '  b,', '  class A', '  c,', '}) =>', '  d([', '    e(f),', '  ]));'], ['5 [', '7 ]']),
    ...drawn('code below an unfinished class head', 'punctuation.bracket.curly')(scope, ['class A extends', "import { a } from 'b';", 'if (c) {', '}'], ['2 {', '3 }']),
    ...drawn('the words of a list', 'keyword.control')(scope, ["import { as as a, default as b } from 'c';", 'export {', '  d as default,', '  as', '};', 'import {', '  e,', 'if (f) g;'], ['0 import', '0 default', '2 as', '2 default', '!3 as', '7 if']),
    ...drawn('labels', 'entity.name.label')(scope, ['a: for (;;) {', '  break a;', '  continue a;', '}', 'switch (b) { case c: if (d) e(); }', 'f = { g: h };'], ['0 a', '1 a', '2 a', '!4 c', '!5 g']),
    ...callees(scope, ['a = of(1); return of(2);', 'for (const b of(c)) {}', 'process(1); require(2);'], ['0 of', '!1 of', '0 of', '2 process']),
    ...drawn('the word of a loop', 'keyword.operator.expression.of')(scope, ['for (const [a] of[b]) {}', 'for (c of (d)) {}', 'for (e of f) {}'], ['0 of', '1 of', '2 of']),
    ...names(scope, ['var document = window.document, a;', 'process => process.b;'], ['0 document']),
    ...params(scope, ['a = ({ b, c = null, d = () => {}, e }) => b;'], ['0 b', '0 c', '0 d', '0 e', '!0 null']),
    ...drawn('the words of statements', 'keyword.control')(scope, ['class A {', '  static {', '    if (a) { b(); }', '    for (const c of d) { e(); }', '  }', '}'], ['2 if', '3 for']),
    ...drawn('a clause', 'keyword.control')(scope, ['switch (a) {', '  case b:', '    c = [', '  case d:', '    return e(f)', '  default:', '}'], ['5 default']),   // a bracket being typed takes no clause below it
    ...drawn('strings', 'string.quoted')(scope, ['a = "b \\\\', 'let c;', "d = 'e \\\\\\", "f'; g;"], ['!1 c', '2 e ', '3 f', '!3 g']),   // two backslashes are one escaped: the line ends the string
    ...drawn('strings', 'string.quoted')(scope, ['a = "b \\', '  let c \\', '  d"; e(f);', "g = 'h", 'i;'], ['1   let c ', '1 \\', '2   d', '!2 e', '!4 i']),
    ...drawn('constants', 'variable.other.constant')(scope, ['const a = b(1),', '  { c, d } = b(2),', '  [e] = f;'], ['1 c', '1 d', '2 e']),
    ...drawn('names in capitals', 'variable.other.constant')(scope, ['let A, b; return B;'], ['!0 A', '0 B']),
    ...plainKeys(scope, ['x = { code: "a => b" };'], ['0 code']),
    ...callees(scope, ['a = [...new B, ...new C(d)];'], ['0 B', '0 C']),
    ...names(scope, ['a = b !== set[c] && get[d];'], ['0 set', '0 get']),
    ...drawn('constants', 'variable.other.constant')(scope, ['const{ a, b } = c;'], ['0 a', '0 b']),
    ...callees(scope, ['a /* b */ (c); e /* f */ `g`; h /* i */ / j;'], ['0 a', '0 e', '!0 h']),
    ...drawn('the word of an import', 'keyword.control')(scope, ["import a from /* b */ 'c';", 'd.from /* e */;'], ['0 from', '!1 from']),
    // (last on its line, or alone there)
    ...names(scope, ['a = {', '  of,', '  set,', '  get', '};', 'b = {', '  set', '};', 'f(', '  of', ');', 'c = d ? get : set;'], ['1 of', '2 set', '3 get', '6 set', '9 of', '11 get', '11 set']),
    ...drawn('the word of a loop', 'keyword.operator.expression.of')(scope, ['for (const a of', '  b) {}', 'for (const [c] of // d', '  e) {}'], ['0 of', '2 of']),
    ...drawn('constants', 'variable.other.constant')(scope, ['const [a, b] = c(1, 2),', '  d = e;', 'f = g;'], ['0 a', '0 b', '1 d', '!2 f']),
  ]),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...callees(scope, ["a = await b<typeof import('c')>();", "d = e.f<Map<string, import('g').H>>(1);"], ['0 b', '1 f']),
    ...params(scope, ['type A = ({ a, b }: C, [d]: E) => void;', 'type F = (g, h?: I) => J;', 'let k: (l) => m;', 'type N = (O | P)[] | (Q);', 'let r = (s): (T | U) => v;', 'function w(x: any): asserts x;'],
      ['0 a', '0 b', '0 d', '1 g', '1 h', '2 l', '!3 O', '!3 Q', '4 s', '!4 T', '5 x']),
    ...names(scope, ['f(as, as[0]);', '  return as', 'a = b ? satisfies : c;', '  as,', '  type', '  satisfies)'], ['0 as', '1 as', '2 satisfies', '3 as', '4 type', '5 satisfies']),
    ...drawn('the operator', 'keyword.control')(scope, ['a as B; c() as D; e! as F; "g" as H; i[0] satisfies J;', 'a.default as B; c.in satisfies D;'], ['0 as', '0 satisfies', '1 as', '1 satisfies']),
    ...drawn('the words of a module', 'keyword.control')(scope, ["import a = require('b');", "import type c = require('d');", "e = require('f');", 'export as namespace G;'], ['0 require', '1 type', '1 require', '!2 require', '3 as']),
    ...drawn('the name of a module', 'entity.name.type.module')(scope, ["declare module 'a' {", '  global {', '  }', '}', 'global.b;'], ['1 global', '!4 global']),
    ...types(scope, ['switch (a) {', '  case b(c):', '    d(e);', '}', 'type F = G.delete.H;'], ['!2 e', '4 delete']),
    ...names(scope, ['a = b ? undefined : symbol;'], ['0 symbol']),
    ...params(scope, ['interface A {', '  (b, ...c): D;', '  ({ e }): F;', '}', 'let g: { (h?, i): J };'], ['1 b', '1 c', '!1 D', '2 e', '4 h', '4 i', '!4 J']),
    ...types(scope, ['class A { [b.c]?(d: E): F; [g]!: H; [i]?: J }'], ['0 E', '0 F', '0 H', '0 J']),
    ...drawn('members without a type', 'variable.object.property')(scope, ['let a: { b; c: D; e };', 'type F = {', '  g;', '  h:', '    I;', '};'], ['0 b', '0 e', '!0 D', '2 g', '!4 I']),
    ...drawn('the word of a module', 'keyword.control')(scope, ['import type A = b.C;'], ['0 type']),
    // (a value or a type over lines, in brackets or not, holds names and no fields; `j = (` itself may be given a function)
    ...drawn('fields behind a value over lines', 'variable.object.property')(scope, ['class A {', ...[['(', ')'], ['a ? {} : (', ')'], ['[', ']'], ['b(', ')'], ['c<D>(', ')'], ['e(f, (', '), g)'], ['h((', '))'], ['() => (', ')'], ['new I(', ')'], ['async (', ') => {}']].flatMap(([o, c]) => [`  j = ${o}`, '    k', `  ${c};`, '  l;']),
      '  m =', '    n;', '  o = p &&', '    q;', '  r:', '    | S', '    | T;', '  u;', '}'],
      [...Array.from({ length: 10 }, (_, i) => [`${[0, 7, 9].includes(i) ? '!' : ''}${1 + 4 * i} j`, `!${2 + 4 * i} k`, `${4 + 4 * i} l`]).flat(), '41 m', '!42 n', '43 o', '!44 q', '45 r', '!46 S', '!47 T', '48 u']),
    // (a body still being written: the rest of a statement holds no fields, and a bracket not yet closed ends where a member begins)
    ...drawn('fields of a body being written', 'variable.object.property')(scope, ['class A {', '  return undefined;', '  b(C, undefined, d);', '  f = (', '  private g = 1;', '  h;', '  i = (', '  constructor(j = 1) {', '  }', '  k;', '}'],
      ['!1 undefined', '!2 undefined', '4 g', '5 h', '9 k']),
    ...callees(scope, ['a.b!(c); d!(e); f?.g!<H>(i);', 'j.k!;', 'l.m != (n);'], ['0 b', '!0 c', '0 d', '0 g', '!0 i', '!1 k', '!2 m']),
    ...drawn('the sign of a modifier', 'keyword.operator.type.modifier')(scope, ['type A = { -readonly [B in C]: D; +readonly [E in F]: G };', 'type H = {', '  i:-1 };'], ['0 -', '0 +', '!2 -']),
    ...drawn('fields without a type', 'variable.object.property')(scope, ['class A {', '  private a = 1; b!;', '  declare c', '  static', '  d = e(', '    f,', '  );', '  g = (h) => h;', '  i = {', '    j,', '  };', '  return;', '}', 'interface B { k?; l }'],
      ['1 a', '1 b', '2 c', '3 static', '4 d', '!4 e', '!5 f', '!7 g', '8 i', '!9 j', '!11 return', '13 k', '13 l']),
    // (the body of a namespace holds statements, not members)
    ...drawn('the statements of a namespace', 'keyword.control')(scope, ['namespace A.B {', '  if (a) {', '    b();', '  }', '  for (const c of d) { e(); }', '  class F { if() {} }', '}', "declare module 'g' {", '  if (a) {}', '}'], ['1 if', '4 for', '!5 if', '8 if']),
    ...drawn('the names of a namespace', 'entity.name.type.module')(scope, ['namespace A.B {', '}'], ['0 A', '0 B', '!0 .']),
  ]),
  ...names('source.js', ['if (source) a.b = source', '  c.d = source'], ['0 source', '1 source']), ...objects('source.js', ['a = source', 'source.e;'], ['1 source']),
  ...typeBrackets('source.ts', ['a = (<{ b: C; d: E }>f).g || <number>h; i = <\'j\' | \'k\'>l;'], ['0 <']),
  // Names with a meaning of their own, and the same words as keys and properties.
  ...(['source.ts', 'source.js'] as const).flatMap(scope => [
    ...drawn('`arguments`', 'variable.language')(scope, ['a = arguments.length;', 'b = { arguments: c, arguments() {} };', 'd.arguments = e;'], ['0 arguments', '!1 arguments', '!2 arguments']),
    ...drawn('`import.meta`', 'support.variable.property.importmeta')(scope, ['a = import.meta.b;', 'c.meta;'], ['0 meta', '!1 meta']),
    ...drawn('the number constants', 'constant.language')(scope, ['a = b ? -Infinity : NaN;', 'c.NaN;'], ['0 Infinity', '0 NaN', '!1 NaN']),
    // a constant's word as a member's name: a key, a field, a method
    ...plainKeys(scope, ['a = { NaN: 1, Infinity: 2 };', 'b = {', '  undefined: 3,', '  true: 4,', '};'], ['0 NaN', '0 Infinity', '2 undefined', '3 true']),
    ...drawn('fields', 'variable.object.property')(scope, ['class A {', '  NaN = 1;', '  static Infinity = 2;', '  undefined = 3;', '}'], ['1 NaN', '2 Infinity', '3 undefined']),
    ...callees(scope, ['a = {', '  NaN() {},', '  undefined() {},', '  arguments() {},', '};'], ['1 NaN', '2 undefined', '3 arguments']),
    ...drawn('the constants before a `:` or a `=`', 'constant.language')(scope, ['a = b ? NaN : c;', 'd = b ? -Infinity: c;', 'switch (a) { case undefined: c; }', 'e = b ?', '  undefined :', '  c;', 'f = null == g;'], ['0 NaN', '1 Infinity', '2 undefined', '4 undefined', '6 null']),
    ...callees(scope, ['class A {', '  #a(b) { if (b) this.#c(d); return this.#e; }', '}'], ['1 #a', '!1 if', '1 #c', '!1 #e']),
  ]),
  ...drawn('the name of the global scope', 'entity.name.type.module')('source.ts', ['declare global {', '}', 'global.a;'], ['0 global', '!2 global']),
  // A class field's value is an expression, and what follows it a member again, with a `;` or without.
  ...(['source.ts', 'source.js'] as const).flatMap(scope => [
    ...drawn('the statement keywords in a field', 'keyword.control')(scope, ['class A {', '  a = () => { if (b) c(d); };', '  e = async (f) => {', '    for (const g of h) {}', '  }', '  i = function () { while (j) {} }', '}'], ['1 if', '3 for', '5 while']),
    ...params(scope, ['class A {', '  a = b(this, c);', '  d = e', '    .f(g)', '  h(i) { }', '  j =', '    k(l)', '  m(n) { }', '}'], ['!1 this', '!1 c', '!3 g', '4 i', '!6 l', '7 n']),
  ]),
  ...params('source.ts', ['class A {', '  a = b((', '    c: D,', '  ): E => {', '    return f(g);', '  });', '  h: I = (', '    j: K,', '  ) => {}', '  l(m: N) { }', '}'], ['2 c', '!4 g', '7 j', '9 m']),
  ...types('source.ts', ['class A {', '  b =', '    (', '      c: D,', '    ): E => {', '      f(g);', '    }', '  h: I', '}'], ['3 D', '4 E', '!5 g', '7 I']),
  // A comment that ends in the character of an operator does not take the next member into the field's value.
  ...params('source.ts', ['class A {', '  a = 0', '', '  // Allocated lazily.', '  b(c: D) { }', '  e = 1 // f =', '  g(h: I) { }', '  j = // k.', '    l(m)', '  n(o) { }', '}'], ['4 c', '6 h', '!8 m', '9 o']),
  // A name that begins with a declaration keyword is a name; the keyword still takes `function*g` without a space.
  ...['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'].flatMap((scope): Case[] => [
    { label: `${scope}: \`functionName\` is one name`, scope, lines: ['const x = [functionName, functions.length];'],
      checks: [{ line: 0, text: 'functionName', scope: 'variable.' }, { line: 0, text: 'functions', scope: 'variable.' }, { line: 0, text: 'length', scope: 'meta.function.', absent: true }] },
    { label: `${scope}: \`function*g\` declares g`, scope, lines: ['function*g() {}'],
      checks: [{ line: 0, text: 'function', scope: 'storage.type.function' }, { line: 0, text: 'g', scope: 'entity.name.function' }] },
  ]),
  // ── #2: a regex after a PREFIX `!` (`= !/re/`, `return !/re/`, `&& !/re/`, `! /re/`).
  // PR #13 emitted `s*` instead of `\s*` (a lone `\s` in a JS template literal collapses to
  // `s`), so the `(` of these forms lost regex highlighting whenever whitespace preceded `!`.
  { label: '#2 = !/re/ is a regex', scope: 'source.ts', lines: ['x = !/re/.test(y)'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: '#2 return !/re/ is a regex', scope: 'source.ts', lines: ['return !/re/.test(y)'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: '#2 a && !/re/ is a regex', scope: 'source.ts', lines: ['const ok = a && !/re/.test(y)'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: '#2 ! /re/ (space) is a regex', scope: 'source.ts', lines: ['if (! /re/.test(y)) {}'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: '#2 !!/re/ (chained) is a regex', scope: 'source.ts', lines: ['const b = !!/re/.test(y)'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  // Control: postfix non-null `x! / y` is DIVISION, never a regex (must not over-trigger).
  { label: '#2 control: x! / y is division', scope: 'source.ts', lines: ['const z = x! / y'],
    checks: [{ line: 0, text: '/', scope: 'keyword.operator.arithmetic' },
             { line: 0, text: '/', scope: 'string.regexp', absent: true }] },
  // A keyword is a regex position only where what follows it in the grammar can begin with a
  // regex (after `const`, `var`, `let` or `extends` it cannot), and only where it IS the keyword:
  // after a member access (`.`, `?.`) the same word is a property name, so a `/` after it is a
  // division, also for the words that do take a regex (`new /re/`, `typeof /re/`).
  ...['new', 'const', 'var', 'let', 'extends', 'class', 'get', 'typeof', 'in', 'delete', 'return'].map((w) => ({
    label: `a / after the property .${w} is division`, scope: 'source.ts', lines: [`x = o.${w} / 2 / y`],
    checks: [{ line: 0, text: '/', scope: 'keyword.operator.arithmetic' },
             { line: 0, text: '/', scope: 'string.regexp', absent: true }] })),
  { label: 'a / after the property ?.new is division', scope: 'source.ts', lines: ['x = o?.new / 2 / y'],
    checks: [{ line: 0, text: '/', scope: 'keyword.operator.arithmetic' },
             { line: 0, text: '/', scope: 'string.regexp', absent: true }] },
  // OptionalChainingPunctuator is `?.` [lookahead ∉ DecimalDigit] (Grammar.punctNotBefore): before a
  // digit the lexer reads the conditional's `?` and the number `.5`, and so must the highlighter.
  ...['source.ts', 'source.js.jsx'].map((scope) => ({ label: `${scope}: \`a ?.5 : b\` is a conditional and .5`, scope, lines: ['x = a ?.5 : b'],
    checks: [{ line: 0, text: '.5', scope: 'constant.numeric' }, { line: 0, text: '?', scope: 'accessor.optional', absent: true }] })),
  { label: 'new /re/ is a regex (a MemberExpression callee)', scope: 'source.ts', lines: ['x = new /re/g()'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: 'return /re/ is a regex', scope: 'source.ts', lines: ['return /re/.test(s)'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: 'typeof /re/ is a regex', scope: 'source.ts', lines: ['x = typeof /re/'],
    checks: [{ line: 0, text: 're', scope: 'string.regexp' }] },
  { label: 'of /re/ is a regex', scope: 'source.ts', lines: ['for (x of /a/g.exec(s)) {}'],
    checks: [{ line: 0, text: 'a', scope: 'string.regexp' }] },

  // ── #3: a generic-arrow `(` vs a generic-CALL / comparison `(` at end-of-line. PR #13
  // degraded the look-behind to `(?<=>)`, so multi-line `foo<Bar>(` / `a > (` were wrongly
  // scoped meta.parameters.arrow. Now owned by the #generic-arrow-function wrapper (no
  // look-behind), so only a real generic arrow opens params.
  { label: '#3 false-positive: multi-line generic CALL is NOT arrow params', scope: 'source.ts',
    lines: ['const r = useMemo<Foo>(', '  fn,', ')'],
    checks: [{ line: 0, text: '(', scope: 'meta.brace.round' },
             { line: 0, text: '(', scope: 'meta.parameters.arrow', absent: true }] },
  { label: '#3 false-positive: multi-line comparison `a > (` is NOT arrow params', scope: 'source.ts',
    lines: ['const c = a > (', '  b', ')'],
    checks: [{ line: 0, text: '(', scope: 'meta.parameters.arrow', absent: true }] },
  // Positive: the deferred (`(`-at-end-of-line) generic arrow STILL opens a typed param list.
  { label: '#3 deferred multi-line generic arrow keeps typed params', scope: 'source.ts',
    lines: ['const f = <T extends X>(', '  a: T,', ') => a'],
    checks: [{ line: 0, text: '<', scope: 'meta.type.parameters' },
             { line: 0, text: 'extends', scope: 'storage.modifier' },
             { line: 0, text: '(', scope: 'meta.parameters.arrow' },
             { line: 1, text: 'a', scope: 'variable.parameter' },
             { line: 1, text: 'T', scope: 'entity.name.type' }] },
  // Positive: single-line generic arrow unaffected.
  { label: '#3 single-line generic arrow opens params', scope: 'source.ts',
    lines: ['const g = <T,>(x: T) => x'],
    checks: [{ line: 0, text: '(', scope: 'meta.parameters.arrow' },
             { line: 0, text: 'x', scope: 'variable.parameter' }] },

  // ── .tsx: same disambiguation must hold alongside JSX.
  { label: '#3 tsx single-line generic arrow opens params', scope: 'source.tsx',
    lines: ['const g = <T,>(x: T) => x'],
    checks: [{ line: 0, text: '(', scope: 'meta.parameters.arrow' }] },
  { label: '#3 tsx deferred generic arrow keeps typed params', scope: 'source.tsx',
    lines: ['const f = <T,>(', '  x: T,', ') => x'],
    checks: [{ line: 0, text: '(', scope: 'meta.parameters.arrow' },
             { line: 1, text: 'x', scope: 'variable.parameter' }] },
  { label: '#3 tsx multi-line generic CALL is NOT arrow params', scope: 'source.tsx',
    lines: ['const r = useMemo<Foo>(', '  fn,', ')'],
    checks: [{ line: 0, text: '(', scope: 'meta.parameters.arrow', absent: true }] },
  // A generic arrow whose `<` ends its line: the first line of content decides (a type parameter, or nothing opened).
  ...(['source.ts', 'source.tsx'] as const).flatMap((scope) => [
    { label: `${scope}: \`<⏎T extends …⏎>(⏎x: T\` is a generic arrow`, scope,
      lines: ['const f = <', '  // note', '  T extends { a: string; b: () => void } | "s",', '  const U = Map<T, number>,', '>(', '  x: T,', '): U => x;', 'const y = 1;'],
      checks: [{ line: 0, text: '<', scope: 'punctuation.definition.typeparameters.begin' }, { line: 1, text: '// note', scope: 'comment.line' },
               { line: 2, text: 'T', scope: 'entity.name.type' }, { line: 2, text: 'extends', scope: 'storage.modifier' }, { line: 3, text: 'const', scope: 'storage' },
               { line: 3, text: 'U', scope: 'entity.name.type' }, { line: 4, text: '>', scope: 'punctuation.definition.typeparameters.end' },
               { line: 5, text: 'x', scope: 'variable.parameter' }, { line: 5, text: 'T', scope: 'entity.name.type' },
               { line: 6, text: 'U', scope: 'entity.name.type' }, { line: 7, text: 'const', scope: 'storage.type' }, { line: 7, text: 'y', scope: 'meta.', absent: true }] },
    { label: `${scope}: \`async <⏎T,⏎>\` is a generic arrow`, scope, lines: ['const f = async <', '  T,', '>(x: T) => x;'],
      checks: [{ line: 1, text: 'T', scope: 'entity.name.type' }, { line: 2, text: 'x', scope: 'variable.parameter' }] },
    { label: `${scope}: \`<\` being typed takes nothing of the next line`, scope, lines: ['const f = <', 'const y = 1;', 'foo(<', '  a, b);', 'const z = 1;'],
      checks: [{ line: 1, text: 'const', scope: 'meta.', absent: true }, { line: 1, text: '1', scope: 'constant.numeric' }, { line: 4, text: 'const', scope: 'meta.', absent: true }] },
    { label: `${scope}: \`a <⏎b, c\` is a comparison`, scope, lines: ['f(a <', '  b, c);'],
      checks: [{ line: 0, text: '<', scope: 'keyword.operator.relational' }, { line: 1, text: 'b', scope: 'variable' }] },
  ]),
  { label: '#3 tsx JSX element is a tag, not arrow params', scope: 'source.tsx',
    lines: ['const e = <div>{x}</div>'],
    checks: [{ line: 0, text: 'div', scope: 'entity.name.tag' }] },

  // ── .tsx: an element starts where the LEXER enters it, after a text that is no value (the
  // derived operand-entry set, region-view.ts operandEntry). The hand list it replaced had no
  // `+`, `??`, `;`, `else`, `typeof`, … so these were comparisons in the highlighter only.
  ...([['a + <b/>', '+'], ['a ?? <b/>', '??'], ['f(); <b/>', ';'], ['typeof <b/>', 'typeof'], ['a !== <b/>', '!=='], ['a * <b/>', '*']] as const).map(([src, op]) => ({
    label: `tsx element after \`${op}\` is a tag`, scope: 'source.tsx', lines: [`x = ${src}`],
    checks: [{ line: 0, text: 'b', scope: 'entity.name.tag' }] })),
  // A self-closed element inside a tag's attribute does not close that tag: the attribute after it and the children.
  ...(['source.tsx', 'source.js.jsx'] as const).flatMap(scope => ['{<I c="d" />}', '<I c="d" />'].map((value) => ({
    label: `${scope}: \`<a b=${value} e>\` stays open after its attribute`, scope, lines: [`x = <a b=${value} e>text</a>; const y = 1`],
    checks: [{ line: 0, text: 'e', scope: 'entity.other.attribute-name' }, { line: 0, text: 'text', scope: 'meta.jsx.children' },
             { line: 0, text: 'const', scope: 'storage.type' }] }))),
  // A tag name that something but white space or the tag's end touches is a tag's when a self-close follows.
  ...[['<obj. Member />', 'variable.other.object'], ['<obj . Member>', 'variable.other.object'], ['<b: />', 'entity.name.tag']].map(([src, first]) => ({ label: `tsx \`${src}\` is a tag`, scope: 'source.tsx', lines: [`x = ${src};`],
    checks: [{ line: 0, text: src.match(/\w+/)![0], scope: first }, { line: 0, text: src.match(/\/?>/)![0], scope: 'punctuation.definition.tag.end' }] })),
  // A tag name being typed (`<Foo.`) opens no tag yet: the lines after it keep their colours.
  ...(['source.tsx', 'source.js.jsx'] as const).map(scope => ({ label: `${scope}: \`<Foo.\` being typed`, scope, lines: ['x = <Foo.', 'const y = 1'],
    checks: [{ line: 1, text: 'const', scope: 'storage.type' }] })),
  // An unfinished close tag does not take the next one for its own: that one closes the element around it.
  ...(['source.tsx', 'source.js.jsx'] as const).map(scope => ({ label: `${scope}: \`<p><b>t</⏎</p>\` ends`, scope, lines: ['x = <p><b>t</', '</p>; const y = 1'],
    checks: [{ line: 1, text: 'p', scope: 'entity.name.tag' }, { line: 1, text: 'const', scope: 'storage.type' }] })),
  // A close tag whose parts stand on lines of their own ends its element: the code after it is code.
  ...(['source.tsx', 'source.js.jsx'] as const).flatMap(scope => [['x = <a>t</', 'a>; const y = 1'], ['x = <a>t</a', '>; const y = 1'], ['x = <>t</', '>; const y = 1']].map((lines) => ({
    label: `${scope}: \`${lines.join('⏎')}\``, scope, lines, checks: [{ line: 1, text: 'const', scope: 'storage.type' }, { line: 1, text: '>', scope: 'punctuation.definition.tag.end' },
      { line: 0, text: '</', scope: 'punctuation.definition.tag.begin' }] }))),
  // ... and nowhere a value stands: after `++` (a value ending with the operator `+`), after an
  // operand and a block comment, after an identifier.
  ...(['a++ <b', 'a /**/ <b', 'a <b'] as const).map((src) => ({
    label: `tsx \`${src}\` is a comparison`, scope: 'source.tsx', lines: [`x = ${src} > c`],
    checks: [{ line: 0, text: 'b', scope: 'entity.name.tag', absent: true }] })),

  // ── Zero-width guards in the grammar (the `>>`/`>=` rescan between the type arguments and
  // their `>`, `not(…)` inside a `not(…)`) must not hide the generic call or make a contextual
  // keyword look reserved.
  { label: 'generic call type arguments', scope: 'source.ts', lines: ['f<T>(x)'],
    checks: [{ line: 0, text: '<', scope: 'punctuation.definition.typeparameters.begin' },
             { line: 0, text: 'T', scope: 'entity.name.type' }] },
  { label: 'tsx generic call type arguments', scope: 'source.tsx', lines: ['f<T>(x)'],
    checks: [{ line: 0, text: '<', scope: 'punctuation.definition.typeparameters.begin' }] },
  { label: 'satisfies is contextual', scope: 'source.ts', lines: ['const satisfies = 1'],
    checks: [{ line: 0, text: 'satisfies', scope: 'keyword.operator', absent: true }] },
  // ── An element is entered only at an operand position (the lexer's `!prevIsValue()`): after
  // an expression-head keyword (`new`, `return`, …), but not when a member access precedes that
  // word, where it is a property name and so a value (`x.new <b> c` is two comparisons).
  ...(['source.tsx', 'source.js.jsx'] as const).flatMap(scope => [
    { label: `${scope}: \`x.new <b> c\` is no element`, scope, lines: ['y = x.new <b> c;'],
      checks: [{ line: 0, text: 'b', scope: 'entity.name.tag', absent: true }] },
    { label: `${scope}: \`x?.new <b> c\` is no element`, scope, lines: ['y = x?.new <b> c;'],
      checks: [{ line: 0, text: 'b', scope: 'entity.name.tag', absent: true }] },
    { label: `${scope}: \`x.return <b> c\` is no element`, scope, lines: ['y = x.return <b> c;'],
      checks: [{ line: 0, text: 'b', scope: 'entity.name.tag', absent: true }] },
    { label: `${scope}: \`return <b/>\` is an element`, scope, lines: ['return <b/>;'],
      checks: [{ line: 0, text: 'b', scope: 'entity.name.tag' }] },
    { label: `${scope}: \`renew <b/>\` is no element (a word, not \`new\`)`, scope, lines: ['y = renew <b> c;'],
      checks: [{ line: 0, text: 'b', scope: 'entity.name.tag', absent: true }] },
  ]),

  // ── HTML: a DOCTYPE is drawn as a tag, as VS Code's HTML grammar draws it (a text token of the root region that is a
  // `declaration`), over lines too.
  { label: 'html: a doctype is drawn as a tag', scope: 'text.html.basic', lines: ['<!doctype html PUBLIC', '  "-//W3C//DTD HTML 4.01//EN">', '<p>x</p>'],
    checks: [{ line: 0, text: '<!', scope: 'punctuation.definition.tag.begin.html' },
             { line: 0, text: 'doctype', scope: 'entity.name.tag.html' },
             { line: 0, text: 'PUBLIC', scope: 'entity.other.attribute-name.html' },
             { line: 1, text: '"-//W3C//DTD HTML 4.01//EN"', scope: 'meta.tag.metadata.doctype.html string.quoted.double.html' },
             { line: 1, text: '>', scope: 'punctuation.definition.tag.end.html' },
             { line: 2, text: 'p', scope: 'entity.name.tag.html' }] },
  // What VS Code draws as a mark of its own: the `*` of a module's names, a decorator's `@`, and an entity with its delimiters.
  ...(['source.ts', 'source.js'] as const).flatMap(scope => ["export * from 'a';", "export * as b from 'a';", "import * as b from 'a';"].map(line => (
    { label: `${scope}: the \`*\` of ${JSON.stringify(line)}`, scope, lines: [line], checks: [{ line: 0, text: '*', scope: 'constant.language.import-export-all' }] }))),
  { label: 'source.ts: a `*` that multiplies', scope: 'source.ts', lines: ['a = b * from;'], checks: [{ line: 0, text: '*', scope: 'keyword.operator.arithmetic' }] },
  { label: 'source.ts: `@a` is a mark and a name', scope: 'source.ts', lines: ['@a class B {}'],
    checks: [{ line: 0, text: '@', scope: 'punctuation.decorator' }, { line: 0, text: '@', scope: 'entity.', absent: true }, { line: 0, text: 'a', scope: 'entity.name.function.decorator' }] },
  { label: 'source.tsx: an entity with its delimiters', scope: 'source.tsx', lines: ['a = <b>c&apos;d</b>'],
    checks: ['&', ';', 'apos'].map(text => ({ line: 0, text, scope: 'constant.character.entity' })) },
  // ── HTML named character references: only a name of HTML's table (html-character-references.json) is one, the
  // legacy names also without `;` (the longest: `&noti;` is `&not` + `i;`), in an attribute value not before `=` or an
  // alphanumeric. The table is one trie regex: a wrong trie or follow condition still compiles.
  { label: 'html: `&bogus;` is text, `&amp;` a reference', scope: 'text.html.basic', lines: ['<p>&bogus; &amp;</p>'],
    checks: [{ line: 0, text: 'bogus; ', scope: 'constant.character.entity', absent: true },
             { line: 0, text: 'amp', scope: 'constant.character.entity.named' }] },
  { label: 'html: `&noti;` is `&not` then text; `&amp` without `;` a reference', scope: 'text.html.basic', lines: ['<p>&noti; &amp x</p>'],
    checks: [{ line: 0, text: 'not', scope: 'constant.character.entity.named' },
             { line: 0, text: 'i; ', scope: 'constant.character.entity', absent: true },
             { line: 0, text: 'amp', scope: 'constant.character.entity.named' }] },
  { label: 'html: a title and a textarea hold references and no tags, a script neither', scope: 'text.html.basic', lines: ['<title>a &amp; <b></title>', '<textarea>', '&lt;b', 'c &gt; d</textarea>', '<script>x &amp; y</script>'],
    checks: [{ line: 0, text: 'amp', scope: 'constant.character.entity.named.html' }, { line: 0, text: ' <b>', scope: 'entity.name.tag', absent: true },
             { line: 2, text: 'lt', scope: 'constant.character.entity.named.html' }, { line: 3, text: 'gt', scope: 'constant.character.entity.named.html' },
             { line: 4, text: 'amp', scope: 'constant.character.entity', absent: true }] },
  { label: 'html: in a value `&ampx` / `&copy=` are text, `&amp,` a reference', scope: 'text.html.basic', lines: ['<a title="&ampx &copy=1 &amp,">'],
    checks: [{ line: 0, text: 'ampx ', scope: 'constant.character.entity', absent: true }, { line: 0, text: 'copy=1 ', scope: 'constant.character.entity', absent: true },
             { line: 0, text: 'amp', scope: 'constant.character.entity.named' }] },

  // ── Parameters: at the level of a parameter list every name is a parameter, also inside a binding
  // pattern, on any line, before a comment, after a modifier; and the list of an arrow function is
  // found where it opens although its `=>` is lines below.
  ...params('source.ts', ['const makeIssue = (params: {', '  data: any;', '}): Issue => params;'], ['0 params', '!1 data']),
  ...params('source.ts', ['function F({ className, key: value = g(a, b), ...rest }: P, [q, { r }] = [1, z]) {}'], ['0 className', '0 value', '0 rest', '0 q', '0 r', '!0 key', '!0 a', '!0 b', '!0 z']),
  ...(['source.ts', 'source.js', 'source.js.jsx'] as const).flatMap(scope => [
    ...params(scope, ['function F({', '  className, // the class', '  id,', '}) {}'], ['1 className', '2 id', '!1 // the class']),
    ...params(scope, ['const Card = styled(MuiCard)(({ theme }) => ({', '  color: theme.x,', '}));'], ['0 theme', '!1 color', '!1 theme']),
    ...params(scope, ['foo(({', '  enabled,', '  other = 1,', '}) => enabled);'], ['1 enabled', '2 other', '!3 enabled']),
    ...params(scope, ['class A {', '  constructor( a, knots3 /* arrays */, cp ) {}', '}'], ['1 a', '1 knots3', '1 cp']),
    ...params(scope, ['z.f(async (a = g(1), b) => a);'], ['0 a', '0 b']),
    ...params(scope, ['w = f((', '  x,', '  y', ') => 1);'], ['1 x', '2 y']),
    // ... and nowhere else: an object literal in brackets, an expression in brackets, arguments.
    ...params(scope, ['x = a.map(b => ({', '  k: v,', '}));', 'return ({', '  k: w,', '});'], ['0 b', '!1 v', '!4 w']),
    ...params(scope, ['z = (', '  a', '    ? b', '    : c', ');', 'foo(', '  d,', '  e,', ');'], ['!1 a', '!2 b', '!3 c', '!6 d', '!7 e']),
    ...params(scope, ['x = (', '  f({', '    k: v,', '  }, u)', ');'], ['!2 v', '!3 u']),
  ]),
  ...params('source.ts', ['const onX = (', '  scope: T,', '  { a, b }: U,', '  c,', ') => a;'], ['1 scope', '2 a', '2 b', '3 c']),
  ...params('source.ts', ['class A {', '  constructor(public name_ = "x", private readonly b: T) {}', '  $handle(a: number): void { f(b); }', '}'], ['1 name_', '1 b', '2 a']),
  // a field's call the member patterns read as a method: its arrow body is code, not a pattern
  ...params('source.ts', ['class A {', '  private readonly s = derived(this, (reader) => {', '    const model = a.read(b);', '  });', '}'], ['1 reader', '!2 const', '!2 model', '!2 b']),
  // `= ({` begins an object too: the words of its code are no names
  ...params('source.js', ['x = ({', '  async foo() { return g(1); },', '  bar: function () { var y = 1; }', '});'], ['!1 async', '!1 return', '!2 function', '!2 var']),
  ...params('source.ts', ['s.replace(re, function (full, sub?, dollar?) {});'], ['0 full', '0 sub', '0 dollar']),
  ...params('source.ts', ['interface A {', '  [key: string]: T;', '  "k"(data: U): V;', '}'], ['1 key', '!1 string', '!1 T', '2 data']),
  ...params('source.ts', ['function isT(x: unknown, y: U): x is T {}', 'const f = (z: unknown): z is T => true;', 'let is = 1, u: is;'], ['0 x', '1 z', '!0 T', '!2 is', '!2 u']),
  ...params('source.tsx', ['x = React.memo(', '  ({', '    enabled,', '  }: P) => enabled);'], ['2 enabled']),
  ...params('source.tsx', ['x = forwardRef(', '  (', '    {', '      a,', '    }: B,', '    ref,', '  ) => 1);'], ['5 ref']),
  ...params('source.tsx', ['x = (', '  <a b={c}>', '    text, more', '  </a>', ');'], ['!1 c', '!2     text, more']),
  ...params('source.tsx', ['function x() {', '  return (', '    // d', '    <a b={c}>', '    text, more', '    </a>', '  );', '}'], ['!3 c', '!4     text, more']),
  ...params('source.tsx', ['function x() {', '  return (', '    /* d */ <a b={c}>', '    text, more', '    </a>', '  );', '}'], ['!2 c', '!3     text, more']),

  // ── Type arguments of a call: whatever the type rule can hold between `<` and the `>` a `(` or a template follows.
  // Where the list goes on over lines, the first line decides when it ends at a `<` or in a bracket opened there.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => Object.entries({
    'const a = z.brand<"s">();': ['brand'], 'const p = new Promise<T | D>((r) => r);': ['Promise', 'T', 'D'], 'x = useState<{ a: string; b: T[] }>(null);': ['useState', 'T'],
    'x = f<A.B, C[]>(1);': ['f', 'A', 'B', 'C'], 'x = f<typeof a, Map<K, [A, B]>>`x`;': ['', 'K', 'A', 'B'], 'x = g.h<(a: A) => B, C & D>(1);': ['h', 'A', 'B', 'C', 'D'], "x = f<T['a']['b']>({});": ['f', 'T'],
  }).flatMap(([line, [callee, ...names]]) => [...callee ? callees(scope, [line], [`0 ${callee}`]) : [], ...typeBrackets(scope, [line], ['0 <']), ...names.length ? types(scope, [line], names.map(n => `0 ${n}`)) : []])),
  ...callees('source.ts', ['y = useState<{', '  a: B;', '}>(null);'], ['0 useState']), ...types('source.ts', ['y = useState<{', '  a: B;', '}>(null);', 'c = d;'], ['1 B', '!3 c', '!3 d']),
  // ── A keyword word is a name where what follows it can follow a name and not the keyword.
  // ── The type after a key that is no identifier is a type; after a conditional's string it is a value.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...['interface A {', 'class A {', 'type A = {'].flatMap(head => types(scope, [head, "  'a': B;", '  "b"?: C<D>;', "  readonly 'c': E | F;", '  [g]: H<I>;', '  1: L;', '  [k: string]: M<N>;', '  o: P;', '}'],
      ['1 B', '2 C', '2 D', '3 E', '3 F', '4 H', '4 I', '5 L', '6 M', '6 N', '7 P'])),
    ...types(scope, ["let a: { 'b': C; 'd'?: E<F>, [g]: H<I> };"], ['0 C', '0 E', '0 F', '0 H', '0 I']),
    ...names(scope, ["class A { b = c ? 'd' : e; f = c ? 1 : g; }"], ['0 e', '0 g']),
  ]),

  // ── A member with a body has parameters, in an object as in a class; a call and a statement's head have none.
  ...(['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'] as const).flatMap(scope => [
    ...params(scope, ['const a = {', '  b(c, d = 1) { return c; },', '  async e({ f }, [g], ...h) {},', "  *i(j) {}, set k(l) {}, 'm'(n) {}, [o](p) {},", '  get(q) {}, delete (r) {},', '};'],
      ['1 c', '1 d', '2 f', '2 g', '2 h', '3 j', '3 l', '3 n', '!3 o', '3 p', '4 q', '4 r']),
    ...params(scope, ['f({ on(a) { b(c); } }, function (d) { e(g); });'], ['0 a', '0 d', '!0 c', '!0 g']),
    ...params(scope, ['a = {', '  1(b, c) { d; }, 0x2(e) { },', '  with(...f) { g; },', '};', 'with (h) { i; }', 'if (j) { k; }'], ['1 b', '1 c', '!1 d', '1 e', '2 f', '!2 g', '!4 h', '!5 j']),   // a method named by a number, or by a word of a statement
    ...drawn('the word of a constructor', 'storage.type')(scope, ['class A {', '  constructor(...b) { }', '}'], ['1 constructor']),
    ...callees(scope, ['const a = {', '  b(c) {},', '  get d() { return 1; },', '};'], ['1 b', '2 d']),
    ...drawn('the inside of a method', 'meta.method')(scope, ['export function about(a) { b; }', 'function into(c) { d; }', 'const e = { f(g) { h; } };'], ['!0 b', '!1 d', '2 h']),
    ...drawn('the inside of a method', 'meta.method')(scope, ['a(`b) {`);', 'c;', "d(') {');", 'e;', "const f = { g(h = '(', i = `)`) { j; } };"], ['!1 c', '!3 e', '4 j']),
    ...params(scope, ['class A {', '  #b(c) { this.#d(e); }', "  static 'f'(g) {}", '}'], ['1 c', '!1 e', '2 g']),
    ...drawn('the whole of a method, its name too', 'meta.method')(scope, ["const a = { 'b'(c) {}, *[d]() {},", '  get "e"() {}, ', '  [f.g[0]](h) { i; } };'], ['0 b', '0 [', '0 d', '1 "', '2 [', '2 g', '2 i']),
    ...drawn('the whole of a method, its name too', 'meta.method')(scope, ["class A extends B['c'](d) {", "  static 'e'(f) {}", '  *[ g ]() {}', '}'], ['!0 d', '1 e', '2 g']),
    ...params(scope, ['if (a) { b } else if (c) { d }', 'switch (e) { case 1: { f(g) } }', 'while (h) { i }', 'const j = k ?', '  l(m) : { n: o };', 'class A extends B(p) { }'], ['!0 a', '!0 c', '!1 e', '!1 g', '!2 h', '!4 m', '!5 p']),
  ]),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    ...drawn('built-in types', 'support.type')(scope, ['const a = { string: 1, number: string.b, c: any() }; if (number < 1 || symbol === d) { }'], ['!0 string', '!0 number', '!0 any', '!0 symbol']),
    ...drawn('built-in types', 'support.type')(scope, ['let a: string, b: number; // c', 'type H = {', '  i: string', '  j: K extends any ? never : object;', '};'], ['0 string', '0 number', '2 string', '3 any', '3 never', '3 object']),
    // the word of a type is a name wherever no type stands
    ...names(scope, ['f(a,', '  symbol,', '  b);', "import { never, any } from 'c';", 'g([string, 1]);'], ['1 symbol', '3 never', '3 any', '4 string']),
    // … and a type in the places that no region held: behind a later declarator, in a conditional's branch, in a predicate, behind a pattern
    ...types(scope, ['const a: A = b, c: B = d;', 'let e: A[],', '  f: C = g;', 'const h = i ? (j: A): D => k : l;', 'return ({', '  m,', '}: E<F> = {}) => n;'], ['0 A', '0 B', '2 C', '3 D', '!3 l', '6 E', '6 F', '!6 n']),
    ...drawn('built-in types', 'support.type')(scope, ['let a, b, c: any;', 'declare function f(a: unknown): a is (...b: any[]) => string;'], ['0 any', '1 any', '1 string']),
    // a decorator's arguments are an expression in a class body and in a parameter list alike; a bare `(` in a body still opens a signature
    ...types(scope, ['class A {', "  @B({ c: d, e: F.G, h: i ? 'j' : k })", '  l: M;', '  constructor(@N(O) p, @Q({ r: s }) t: U) {}', '}', 'interface V {', '  (w: X): Y;', '  z(a: B): C;', '}'],
      ['!1 d', '!1 F', '!1 G', '!1 i', '2 M', '!3 O', '!3 s', '3 U', '6 X', '6 Y', '7 B', '7 C']),
    ...params(scope, ['class A {', '  constructor(@B(C) d, @E.f(g) { h }, @I() j: K) {}', '}', 'interface L {', '  (m: N): O;', '}'], ['1 d', '1 h', '1 j', '!1 C', '!1 g', '4 m']),
    // … and the call has the name that other extensions look for: Angular's finds `template:` only inside it
    ...drawn('the region of a decorator', 'meta.decorator')(scope, ['@A({', '  template: `b`, styles: [`c`],', '})', 'class D { e = { template: f }; @G({ host: h }) i = j; }'],
      ['0 A', '1 template', '1 b', '1 styles', '1 c', '!3 D', '!3 template', '3 host', '!3 j']),
    // … and an `@` in a comment, a template or an element's text opens no decorator: the bracket behind it, left open, holds nothing below
    ...(lines => [
      ...drawn('decorators', 'entity.name.function.decorator')(scope, lines, ['!1  @b(c ', '!3 // @d(e', '!4  @f( ', '!5 @h(j', '7 k']),   // (each is one token whole: nothing began in it)
      ...types(scope, lines, ['2 C', '4 G', '6 J', '8 M']),
    ])(['class A {', '  /** @b(c */', '  a: C;', '  // @d(e', '  constructor(/* @f( */ g: G) {}', scope === 'source.tsx' ? '  i() { return <p>@h(j</p>; }' : '  i() { return `@h(j`; }', '  j: J;', '  @k(l)', '  m: M;', '}']),
    ...drawn('decorators', 'entity.name.function.decorator')(scope, ['class A {', '  a = `@b(${c}) @d(`;', '  e: F;', '}'], ['!1 @b(', '!1 ) @d(']),
    ...types(scope, ['class A {', '  a = `@b(${c}) @d(`;', '  e: F;', '}'], ['2 F']),
    // below a bracket that is being typed the signs of a type still tell one
    ...drawn('built-in types', 'support.type')(scope, ['const a = [', '  b: string;', '  | never', '  c: (d: e) => any;'], ['1 string', '2 never', '3 any']),
    // (an optional method is no branch of a conditional, which would stay open for its arrow)
    ...drawn('conditionals', 'meta.ternary-expression')(scope, ['if (a < b', '  c?(d: e): f', '  g; h', '}'], ['!2 g', '!2 h']),
    // … and below a keyword that is being typed the keys of an object stay keys
    ...keys(scope, ['const', '  a: "b",', '  c: d,', '};'], ['1 a', '2 c']),
    // a `<` that ends its line: in TypeScript an assertion, in TSX an element with that name and with text in it
    ...scope === 'source.ts' ? [
      ...drawn('built-in types', 'support.type')(scope, ['let d = <', '  any', '>(e as unknown || f);', 'let g = h;'], ['1 any', '2 unknown', '!2 e', '!3 h']),
      ...names(scope, ['let d = <', '  any', '>(e as unknown || f);', 'let g = h;'], ['2 e', '2 f', '3 h']),
    ] : [
      // (the element's own colours are missing there: its region begins at a `<` with the name on the same line)
      ...drawn('built-in types', 'support.type')(scope, ['let d = <', '  any', '>(e)</any>;', 'let g: string = h;'], ['!1 any', '!2 any', '3 string']),
    ],
    ...types(scope, ['class A {', '  a!: B;', '  static #c!: D<E>;', '  f = g!; h: I;', '}'], ['1 B', '2 D', '2 E', '!3 g', '3 I']),
    ...types(scope, ['type A = {', '  (b: C): D<E>;', '  <F>(g: H): I<J>[];', '  [K in L]-?: M<N>;', '  o(p): Q<R>;', '};'], ['1 D', '2 I', '3 M', '!4 o', '4 Q']),
    ...types(scope, ['class A {', '  a = new Map<string, {', '    b: C;', '  }>();', '  d: E;', '}', 'if (f < g && {', '  h: i }.h) j;'], ['2 C', '4 E', '!7 i']),   // the list stays open over the bracket, and the class body with it
    ...types(scope, ['function a() {', '  return (', '    b: C,', '    d: E,', '  ) => 1;', '  return (', '    f', '      ? g : h', '  );', '}'], ['2 C', '3 E', '!7 h']),
    ...names(scope, ['function a() {', '  return (', '    /* b */ (c).d &&', '    // e', '    f', '  );', '  return (', '    // g', '    h,', '  ) => 1;', '}'], ['2 c', '4 f', '!8 h']),   // code after a comment is code, a parameter below one a parameter
    ...types(scope, ['function a(b: c): b is { d: E } {', '  return f ? g : h;', '}', 'declare function i(j: k): asserts j is {', '  l: M;', '} & N;'], ['0 E', '!1 h', '4 M', '5 N']),
    ...types(scope, ['type A<', '  B extends C = D extends E[]', '    ? F', '    : G,', '  H = I,', '> = J;'], ['2 F', '3 G', '4 I', '5 J']),   // a type's branches begin their lines
    ...types(scope, ['a = function <B>(', '  this: C[],', ') { }'], ['0 B', '1 C']),
    ...types(scope, ['a(b<C, D>, e);', 'f = new g<H>;', 'i = new j<K /* l */, M>();', 'n(o<p, q>r);', 's = t<u>.5;', 'v<w /* x */, y>z;'], ['0 C', '0 D', '1 H', '2 K', '2 M', '!3 p', '!3 q', '!4 u', '!5 w']),   // nothing compares with a `,` or a `;`
    ...types(scope, ['let a: B | C, d: E[], f!: G;', 'let h: I = j ? k : l, m;'], ['0 B', '0 E', '0 G', '!0 d', '!1 k', '!1 l']),
    ...types(scope, ['a = {', '  b<C = any, D extends E = F>(', '    g?: H<C>,', '    ...i: J[]', '  ): K { return l; },', '  m(', '    { n }: O,', '  ) { },', '};', 'p(', '  q ? r : s,', '  { t: u },', ');'], ['1 C', '1 D', '1 E', '1 F', '2 H', '3 J', '4 K', '!4 l', '6 O', '!10 r', '!10 s', '!11 u']),   // a method of an object, and a call: no argument begins `name:`
    ...params(scope, ['a = {', '  b(', '    // c', '    g?: H,', '    ...i: J[]', '  ) { },', '  m(', '    { n }: O,', '  ) { },', '};', 'p(', '  q ? r : s,', '  { t: u },', ');'], ['3 g', '4 i', '7 n', '!11 q', '!11 r', '!12 u']),
    ...(scope === 'source.ts' ? types(scope, ['function a() { return <B>c; }', 'throw <D<E>>f;', 'g = h < i;', "j = <K>'l';", 'm = n < o > "p";'], ['0 B', '1 D', '1 E', '!2 i', '3 K', '!4 o']) : []),   // a word that a value follows is no operand
    ...types(scope, ['const { a, b }: { c: D } = e;', 'let [f]: [G, H] = i, j = k;', 'for (const { l } of m) { n ? { o } : p; }', 'const {', '  q', '}: R<S> = t;', 'u = v;'], ['0 D', '!0 e', '1 G', '1 H', '!1 i', '!1 k', '!2 m', '!2 p', '5 R', '5 S', '!5 t', '!6 v']),   // the type of a destructured variable
    ...types(scope, ['a = {', '  1(b: C, d) { e; },', '};'], ['1 C']),
    ...params(scope, ['a = {', '  b: c(', "  d: 'e',", '  f: 1,', '  g(', "    h: 'i' | 'j',", '    k: 0 | 1,', '  ) { },', '};'], ['!2 d', '!3 f', '5 h', '6 k']),   // a call that is still being typed takes no key below it
    ...drawn('the word for the object itself', 'variable.language')(scope, ['class A { b(): this is C { } }', 'function d(e): e is F { }'], ['0 this', '!1 e']),
    ...drawn('constants', 'variable.other.constant')(scope, ['const // a', '  b = 1, // c', '  /* d */', '  e = f(g, h = 2),', '', '  i = 3;', 'j = 4;', 'const k = 5, // l', '  m = 6', 'n = 7'], ['1 b', '3 e', '!3 h', '5 i', '!6 j', '8 m', '!9 n']),   // the list goes on over a comment and below its keyword
    // `using` names a constant as `const` does, and the `await` before it has the declaration's colour; elsewhere both are what they were
    ...((lines: string[]) => [
      ...drawn('constants', 'variable.other.constant')(scope, lines, ['1 a', '1 c', '2 f', '3 i', '4 k', '!6 m', '!8 using']),
      ...drawn('declaration words', 'storage.type')(scope, lines, ['1 using', '2 await', '2 using', '4 await', '!5 await', '!7 await']),
      ...drawn('called names', 'entity.name.function')(scope, ['using a = () => b;', 'using c = d();'], ['0 a', '!1 c']),
    ])(['async () => {', '  using a = b(), c = d;', '  await using f = g();', '  for (using i of j) {}', '  for (await using k of l) {}', '  await m(using);', '  n(m, using);', '  await using[0];', '  x = using;', '}']),
    ...drawn('the words before a member', 'storage.modifier')(scope, ['abstract class A {', '  public abstract b(c: D): E;', '  public static async f(g: H): Promise<I> { j; }', '  protected static override k(', '    l: M) { n; }', '}'], ['1 public', '1 abstract', '2 public', '2 static', '2 async', '3 protected', '3 static', '3 override']),
    ...drawn('the inside of a method', 'meta.method')(scope, ['a = new class extends B<C>() {', '  d(e: { f: G }): H<I, { j: K }>;', '  l: M;', '  n(): H<I, { j: K }> | H<L, { m: O }> {', '    p;', '  }', '};'], ['1 H', '!2 l', '3 H', '4 p']),
    ...params(scope, ['const a = {', '  b(c: D): E<F> { return c; },', '  g<H>(i: J): Promise<{ k: L }> {},', '  m(n): { o: P } {},', '};', 'switch (q) { case r(s): { t } }'], ['1 c', '2 i', '3 n', '!5 s']),
    ...types(scope, ['const a = {', '  b(c: D): E<F> { return c; },', '  g<H>(i: J): Promise<{ k: L }> {},', '};'], ['1 D', '1 E', '1 F', '2 H', '2 J', '2 L']),
  ]),
  ...(['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'] as const).flatMap(scope => [
    ...params(scope, ['a(accessor => accessor.g(b)).find(window => c); const d = async => 1; get => { e; };'], ['0 accessor', '0 window', '0 async', '0 get']),
    ...plainKeys(scope, ['a = { export: 1, function: 2, import: 3, in: 4, break: 5, return: 6 };'], ['0 export', '0 function', '0 import', '0 in', '0 break', '0 return']),
    ...plainKeys(scope, ['a = {', '  extends: "./b",', '  export: { c: 1 },', '};'], ['1 extends', '2 export']),
    ...objects(scope, ['if (a) accessor.get(b); accessor.c = d;'], ['0 accessor']),
    ...drawn('the class element keyword', 'storage.modifier')(scope, ['class A { accessor b = 1; accessor [c] = 2; static d; }'], ['0 accessor', '0 static']),
    ...drawn('the word before an operator', 'keyword.')(scope, ['switch (a) { case -1: return !b; case +c: throw -d; case ~e: f = typeof !g; h = [void -1]; }'], ['0 case', '0 return', '0 throw', '0 typeof', '0 void']),
    ...drawn('the word before a comment', 'keyword.')(scope, ['export /* a */ class A {}', 'if /* b */ (c) d; else // e', '  f();'], ['0 export', '1 if', '1 else']),
    ...drawn('the export keyword', 'keyword.control')(scope, ["export { default, a as b, c as default } from 'd';", 'export default a;', 'switch (a) { default: b; }'], ['0 default', '1 default', '2 default']),
  ]),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [...names(scope, ['c(out, 1);'], ['0 out']), ...objects(scope, ['if (a) out.add(b);'], ['0 out'])]),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [...names(scope, ['a = accessor', 'b = public', 'c()'], ['0 accessor', '1 public']),
    ...drawn('the modifiers', 'storage.modifier')(scope, ['class A {', '  public static b = 1;', '  protected @c() d;', '  private abstract override [e]: F;', '}'], ['1 public', '1 static', '2 protected', '3 private', '3 abstract', '3 override'])]),
  // ── The key of an object and its `:` have a scope of their own, told by what stands before the key on its line.
  ...(['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'] as const).flatMap(scope => [
    ...keys(scope, ['a = {', '  b: 1,', "  'c': 2,", '  3: d,', '  [e.f]: 4,', '  default: 5,', '  g:', '    h,', '  i: () => j,', '};'], ['1 b', '1 :', '2 c', '2 :', '3 3', '3 :', '4 [', '4 ]', '4 :', '5 default', '5 :', '6 g', '6 :', '8 i', '8 :']),
    ...keys(scope, ['a = { b: 1 };', 'f({c: d});', "return { ...e, 'g': 1 };", '({ h: i } = j);', 'k = { l:', 'm();'], ['0 :', '1 :', '2 :', '3 :', '4 :', '!5 m']),
    ...plainKeys(scope, ['a = { b: 1, [c]: 2 };'], ['0 b']), ...names(scope, ['a = { b: 1, [c]: 2 };', 'f({'], ['0 c']), ...callees(scope, ['a = { b: () => c, d: function () {} };'], ['0 b', '0 d']),
    // (a conditional, its branch on a line of its own too)
    ...keys(scope, ['a = b ? c : d;', 'a = b ?', '  c : d;', 'a = b ?', "  'c' : d;", 'a = b ?', '  { c: d }', '  : e;', 'a = b ? f(', '  c) : d;', 'a = { b: c ?', '  d : e, f };'], ['!0 :', '!2 :', '!4 :', '6 :', '!7 :', '!9 :', '10 :', '!11 :']),
    // (a clause's word before a function without a name)
    ...callees(scope, ['a = {', '  default: function () {},', '  default: b => c,', '};', 'switch (a) {', '  default: function b() {}', '}'], ['1 default', '2 default', '!5 default']),
    // (the attributes of an import have VS Code's look: the key's scope without the `:`; the strings and numbers of a pattern are no keys)
    ...keys(scope, ["import a from 'b' with { type: 'c' };"], ['0 type', '!0 :']),
    ...keys(scope, ["const { 'a': b, 1: c } = d;", 'e = ({', "  'f': g,", '}) => h;'], ['!0 a', '!0 1', '!0 :', '!2 :']),
    // (members whose head is not there, as while one types above them: a line that ends as a statement does is no object's)
    ...keys(scope, ['  a: b;', "  'c': d | 'e;';", '  f: \';\',', '  g: { h: i },'], ['!0 :', '!1 :', '2 :', '3 g']),
    // (the parameters of an exported function, and one with a name of the library's)
    ...params(scope, ['export default ({', '  a,', '  b = 1,', '}) => c;', 'd.then(document => document.e);'], ['1 a', '2 b', '4 document']),
    // (a declared constant is no member)
    ...(scope === 'source.ts' || scope === 'source.tsx' ? drawn('constants', 'variable.other.constant')(scope, ['declare const a: B;', 'declare const c: (d: E) => F;'], ['0 a', '!1 c']) : []),
    // (the first word below the brace of an object, though a block may follow `default:` on a line of its own)
    ...keys(scope, ['a = {', '  b: {', '    default: {', '    },', '  }', '};', 'return {', '  // c', '', '  default: {', 'switch (d) {', '  default: {', '  }', '}', 'if (e) {', '  default: {'], ['2 default', '2 :', '9 default', '!11 default']),
    // A name that is given a function is drawn as a function's: a variable, a member, a parameter by its default. One
    // with a look of its own keeps it, and a value in brackets is no function.
    ...drawn('names of functions', 'entity.name.function')(scope, ['a = () => 1;', 'b.c = function () {};', 'class D { e = async f => f; }', 'function g(h = () => 1, i = (j), k) {}', 'module.exports = function () {};', 'l.m = (n) + 1;', 'o = async (', 'p = ({'],
      ['0 a', '1 c', '!1 b', '2 e', '3 h', '!3 i', '!3 k', '!4 exports', '!5 m', '6 o', '7 p']),
    // A word of a type is a value where what stands before it takes one, and a type in one.
    ...(scope === 'source.ts' || scope === 'source.tsx' ? drawn('words of types', 'support.type.primitive')(scope, ['f(symbol); a.b(any, c); d(e, object);', 'if (number) {}', 'return string;', 'a = !never && unknown;', 'let bigint = a;', 'for (const b in object) {}', 'c = d as string;', 'type A = number', '  | symbol', '  | (any);'],
      ['!0 symbol', '!0 any', '!0 object', '!1 number', '!2 string', '!3 never', '!3 unknown', '!4 bigint', '!5 object', '6 string', '7 number', '8 symbol', '9 any']) : []),
    // A keyword word is a name behind what an operand follows and the keyword never does; it stays the keyword elsewhere.
    ...(scope === 'source.ts' || scope === 'source.tsx' ? names(scope, ['return out', 'a = b ? module : c;', 'd = [module, e];', 'out[f] = g;', 'export { default as h };', 'i = j as K;', 'interface L<out M> {}', 'class N { readonly o = 1; }', 'for (const p of (q)) {}'],
      ['0 out', '1 module', '2 module', '3 out', '!4 as', '!5 as', '!6 out', '!7 readonly', '!8 of']) : []),
    ...(scope === 'source.ts' || scope === 'source.tsx' ? callees(scope, ['a = () => of(b);', 'c(readonly(d));'], ['0 of', '1 readonly']) : []),
    // A word that is one after a `.` only (`new.target`) is a name elsewhere, and so is one before `as T` or `of`.
    ...(scope === 'source.ts' || scope === 'source.tsx' ? names(scope, ['a = b && target', 'a = type as B; b = out as C;', 'for (const type of d) {}', 'if (type instanceof E) {}', "import { type as } from 'g';", 'class H { static async i() {} }'],
      ['0 target', '1 type', '1 out', '3 type', '!4 type', '!5 static', '!5 async']) : []),
    ...drawn('members of a keyword', 'support.variable.property')(scope, ['x = new.target;', 'y(import.meta);', 'f(target, meta);', 'new b.target(c);'], ['0 target', '1 meta', '!2 target', '!2 meta', '!3 target']),
    // A `(` and a `{` that each have a line to themselves begin a function's parameters.
    ...(scope === 'source.ts' || scope === 'source.tsx' ? params(scope, ['a = f(', '  (', '    {', '      b,', '    }: C,', '    d,', '  ) => e,', '  (', '    g', '  ).h,', ');', 'i(', '  {', '    j,', '  },', ');'], ['3 b', '5 d', '!6 e', '!8 g', '!13 j']) : []),
    // `exports` (and `module`, which TypeScript reads as a keyword first) has the name VS Code's grammar gives it; `window` and the like are names as any other.
    ...drawn('names Node provides', 'support.type.object.module')(scope, ['c = exports;', 'exports.b;', 'var d,module,exports;', 'window.e;'], ['0 exports', '1 exports', '!2 module', '!2 exports', '!3 window']),
    ...drawn('names Node provides', 'support.variable')(scope, ['c = exports;'], ['0 exports']),
    ...objects(scope, ['window.a; f(window);', 'b.c(d);'], ['0 window', '1 b', '!1 d']),
    // (a word of the language that is a name there is one as well)
    ...objects(scope, ['a = source.b === from?.c;', 'd = [target.e, meta.f];', 'get.g(set);'], ['0 source', '0 from', '1 target', '1 meta', '2 get', '!2 set']),
    ...(scope === 'source.ts' || scope === 'source.tsx' ? objects(scope, ['global.a = b;'], ['0 global']) : []),
    // (an element read by `?.[` is no member by name)
    ...objects(scope, ['a?.[b]; c?.d;'], ['!0 a', '0 c']),
    ...drawn('names Node provides', 'support.variable')(scope, ['a=b,exports.c=d;'], ['0 exports']),
    ...(scope === 'source.ts' || scope === 'source.tsx' ? objects(scope, ['import a = Bc.D;', 'd = Ef.C;'], ['!0 Bc', '1 Ef']) : []),
    // The comma between two parameters is no comma of a list or a pattern, and `default` outside a switch no clause of one: themes colour them apart.
    ...drawn('commas between parameters', 'punctuation.separator.parameter')(scope, ['function a(b, c) {}', '(d, e) => f(g, h);', 'a = [i, j];', 'a = { k({ l, m }) {} };'], ['0 ,', '1 ,', '!2 ,', '!3 ,']),
    ...drawn('`default` of an export', 'keyword.control.default')(scope, ['export { a as default };', 'export default a;', 'switch (a) { default: b }'], ['0 default', '1 default', '!2 default']),
    // The brackets have the one name people's themes know them by: a second one beside it is a colour of its own in a theme that has a rule for it.
    ...drawn('brackets', 'meta.brace')(scope, ['a = b(c[0], { [d]: (e) });'], ['0 (', '0 [', '0 ]', '0 [', '0 ]', '0 (', '0 )']),
    ...drawn('no second name of the brackets', 'punctuation.bracket')(scope, ['a = b(c[0], [d], (e));'], ['!0 (', '!0 [', '!0 ]', '!0 )']),
    // A template's hole is code and stands in no string: the string's scope is on the text, its quotes and the hole's signs.
    ...drawn('texts', 'string.template')(scope, ['a = `b $c \\q ${d.e(`f${g}h`)} i', 'j` + k;', 'l = `m${{ n: 1 }}`;'], ['0 `', '0 b $c ', '0 q ', '0 ${', '!0 d', '!0 .', '!0 e', '!0 (', '0 f', '!0 g', '0 h', '!0 )', '0  i', '1 j', '!1 k', '!2 {', '!2 n', '0 }']),
    // (and by its type: a variable's, a parameter's, a member's)
    ...(scope === 'source.ts' || scope === 'source.tsx' ? drawn('names of functions', 'entity.name.function')(scope, ['let a: () => void;', 'function b(c: (d: E) => F, g?: () => H, i: (J | K)[]) {}', 'interface L {', '  m?: (n: O) => P;', '  q: (', '    r: S,', '  ) => T;', '  u: (V | W)[];', '}', 'class X { y: <Z>(a1: Z) => void; b1: () => void }'],
      ['0 a', '1 c', '1 g', '!1 i', '3 m', '4 q', '!7 u', '9 y', '9 b1']) : []),
    // A name in capitals is a constant where it is used, not where it is imported, declared or a key.
    ...drawn('names in capitals', 'variable.other.constant')(scope, ['a = MAX_A + B.MIN_B?.C;', 'f(D, E, [F], G ? H : I);', "import { J, K, L } from 'm';", 'n = { O, P, Q: R };', 'class S {', '  static T = `${U}`;', '}', 'let V = aB, Bc = W1;', 'switch (X) { case Y.Z: }'],
      ['0 MAX_A', '0 B', '0 MIN_B', '0 C', '1 D', '1 E', '1 F', '1 G', '1 H', '1 I', '!2 J', '!2 K', '!2 L', '3 O', '3 P', '!3 Q', '3 R', '!5 T', '5 U', '!7 V', '!7 aB', '!7 Bc', '7 W1', '8 X', '8 Y', '8 Z']),
    // (alone on its line, in a list or an object that goes on there, and as the value of an attribute)
    ...(scope === 'source.js' || scope === 'source.js.jsx' ? drawn('constants', 'variable.other.constant')(scope, ['const a = ('], ['0 a']) : []),
    ...drawn('names in capitals', 'variable.other.constant')(scope, ['f({', '  A,', '  B', '}, [C, D], [', '  E,', ']);', "import {", '  F,', "} from 'g';"], ['1 A', '2 B', '3 C', '3 D', '4 E', '!7 F']),
    ...(scope === 'source.js.jsx' || scope === 'source.tsx' ? drawn('names in capitals', 'variable.other.constant')(scope, ['a = <b c={D} />;'], ['0 D']) : []),
    // (a clause, a label, a pattern of a declaration)
    ...keys(scope, ['switch (a) {', '  case b:', "  case 'c': d();", '  default:', '  case B.e: f();', '}', 'outer: for (;;) {}', 'const { a: b } = c;', 'function f({ a: b }) {}'], ['!1 :', '!2 :', '!3 :', '!4 :', '!6 :', '!7 :', '!8 :']),
  ]),
  // (`<T>(` is an element in TSX)
  ...([['source.ts', '<T>'], ['source.tsx', '<T,>']] as const).flatMap(([scope, T]) => ([
    // (a member with a type, of a class without a name too, and of an object type)
    ['class A {', "  b: C = 'd';", '  readonly e: F;', '  [g]: H;', '  [i: string]: J;', "  'k': L;", '}'],
    ['a = class {', "  b: C = 'd';", '  [e]: F;', '};'], ['a = new class extends B {', '  c: D;', '};'], ['export default class {', '  a: B;', '}'],
    ['type A = {', '  b: C,', '  [d: string]: E;', '};'], ['let a: {', '  b: C,', '  d: E', '};'], ['interface A { b: C, d: E }'],
    // (its head not there, as while a type above it is typed: a line that ends as a statement does)
    ['b: C;', '  static readonly d?: { e: F } | G[];', '  h: (i: J) => K; // l'],
    // (parameters on lines of their own)
    ['a = (', '  b: string,', '  c: D,', ') => b;'], [`a = async ${T}(`, '  b: T,', '  c: D,', ') => b;'],
    ['a(b, (', '  c: D,', '  e: F,', ') => c);'], [`a(async ${T}(`, '  b: T,', ') => b);'], ['function a(', '  b: C,', '  d: E,', ') {}'],
    ['let a: B, c: D, e: F;'],
    ['a = function <T>(', '  b: T,', '  c: D,', ') {};'], ['a = {(', '  // b', '  c: D,', ') => e};'],
  ]).flatMap(lines => {
    const at = lines.flatMap((l, i) => [...l.matchAll(/(?<=: )[A-Z]/g)].map(m => `${i} ${m[0]}`));
    return [...keys(scope, lines, lines.flatMap((l, i) => l.includes(':') ? [`!${i} :`] : [])), ...types(scope, lines, at)];
  })),
  // ── A member access at the start of a line, after a string or a `}` is one as after a name.
  ...(['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'] as const).flatMap(scope => [
    ...callees(scope, ['x = z', '  .object({ a: 1 })', '  .catch(b)', '  ?.finally(c); d = "e".in(f); g = {}.new(h);'], ['1 object', '2 catch', '3 finally', '3 in', '3 new']),
    ...drawn('members', 'variable.other.property')(scope, ['x = z', '  .default', '  .b; c = [.5, ...d, ...in_];'], ['1 default', '2 b', '!2 d', '!2 in_']),
  ]),
  // The tag of a template is a called name too, with type arguments as without.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [...callees(scope, ['x = gql<Query>`q`; y = styled.div<{ a: B }>`a ${b}`; z = o?.t<A | B>`c`;'], ['0 gql', '0 div', '0 t', '!0 styled', '!0 o']), ...callees(scope, ['y = styled.a<{', '  b: C;', '}>`d`;'], ['0 a'])]),
  ...types('source.ts', ['x = f<A.default, B>(1);'], ['0 A', '0 B']), ...types('source.ts', ['w = foo<', '  A,', 'if (b) c = d;'], ['1 A', '!2 b', '!2 c', '!2 d']),
  ...callees('source.ts', ['o?.m<A>(1);'], ['0 m']), ...callees('source.ts', ['w = a.foo<', '  A,', '  B.C', '>(x);'], ['0 foo']), ...types('source.ts', ['w = a.foo<', '  A,', '  B.C', '>(x);'], ['1 A', '2 B', '2 C', '!3 x']),
  ...callees('source.ts', ['v = foo<Record<K, {', '  a: B;', '}>>(x);'], ['0 foo']), ...types('source.ts', ['v = foo<Record<K, {', '  a: B;', '}>>(x);'], ['0 Record', '0 K', '1 B', '!2 x']),
  ...(['source.ts', 'source.js'] as const).flatMap(scope => [...callees(scope, ['o.next?.(v); f?.(1); exec`a ${b}`; o.raw`c`; o.p?.q; z ? .5 : (1); o?.m?.(v); o?.t`d`;'], ['0 m', '0 t', '0 next', '0 f', '0 exec', '0 raw', '!0 p', '!0 z']), ...callees(scope, ['return `a`;'], ['!0 return'])]),
  // ... and a comparison stays one: with a space before the `<`, or when no type can stand between the two.
  ...['if (a < b && c > (d)) {}', 'f(a < b, c > d);', 'x = a<b*c>(d);', 'if (a<b && c>(d)) {}', 'x = a<b || c>(d);', 'if (a<b) { x = (c>(d)); }', 'x = a<f(b) && c>(d);', 'for (i = 0; i<n; i++) { g(i>(n)); }', 'x = i<g(n), j>(k);',
    'for (i=0;i<10;i++) {}', 'a<4;', 'a(b)<4.3 || c;', "a.b('c')<d && e;", 'a[b]<c.d;', 'if (a(b)<-1) c;']
    .flatMap(line => comparisons('source.ts', [line], ['0 <'])),
  // ── A region that opens never swallows the code after it. A regular expression literal contains no line break (its
  // token says so), so its region opens only where the whole literal stands on the line: `const a = /ab` being typed, or
  // a `</Name>` where elements are no syntax, leaves the next line alone. A `(` the literal leaves open ends with it.
  ...(['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'] as const).flatMap(scope => [
    { label: `${scope}: an unfinished regex ends with its line`, scope, lines: ['const a = /ab', 'const x = 1;'],
      checks: [{ line: 0, text: 'ab', scope: 'string.regexp', absent: true }, { line: 1, text: 'const', scope: 'storage.type' }] },
    { label: `${scope}: an unfinished regex after a prefix \`!\` ends with its line`, scope, lines: ['a = !/ab', 'const x = 1;'],
      checks: [{ line: 1, text: 'const', scope: 'storage.type' }] },
    { label: `${scope}: an unfinished regex class ends with its line`, scope, lines: ['a = /[ab/', 'const x = 1;'],
      checks: [{ line: 1, text: 'const', scope: 'storage.type' }] },
    { label: `${scope}: a group left open in a regex ends with the regex`, scope, lines: ['a = /(a(?=b/g; const y = 1;', 'const x = 1;'],
      checks: [{ line: 0, text: 'g', scope: 'keyword.other.regexp' }, { line: 0, text: 'const', scope: 'storage.type' }, { line: 1, text: 'const', scope: 'storage.type' }] },
    { label: `${scope}: a \`/\` in a class or an escape does not end a group`, scope, lines: ['a = /([/)]\\/c)/g;'],
      checks: [{ line: 0, text: 'c', scope: 'meta.group.regexp' }, { line: 0, text: 'g', scope: 'keyword.other.regexp' }] },
  ]),
  { label: 'source.js: a close tag is no regex to the end of the file', scope: 'source.js', lines: ['  </Avatar>', 'const x = 1;'],
    checks: [{ line: 1, text: 'const', scope: 'storage.type' }] },

  // ── A type ends at a line break unless the next line goes on with it (`|`, `&`, `.`, `=>`, a conditional's `?` / `:`) or
  // the type is still due (`x: A |`); inside a comment, a template or a bracket nothing ends. The line after each of these
  // begins a new statement: `next` is a function there, in no region of a type or declaration above it.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => ([
    ['an overload without a `;`', ['export function f(a: X): Lambda']],
    ['an overload that returns a union without a `;`', ['export function f(a: X):', '  | A', '  | B']],
    ['`as const` without a `;`', ['const a = [1] as const', '']],
    ['`as T` without a `;`', ['const a = b as T']],
    ['`satisfies T` without a `;`', ['const a = b satisfies T']],
    ['an annotated variable without a `;`', ['let a: A.B']],
    ['a type alias without a `;`', ['type A = B']],
    ['a comment with a fenced code block in an object type', ['type A = {', '\t/**', '\tthe.items, one by one: `B<1>`', '\tis what a value`s type', '\t@example', '\t*/', '\ta?: boolean;', '};']],
    ['a cast to an object type with a method, on one line', ['f(a as { new(): B });']],
    ['a template type', ['type A<B> = B extends `${infer C}.${string}` ? `a${C}` : never;']],
    ['a constraint of an inferred type in a template', ['type A<B> = B extends `-${infer C extends number}` ? C : `${B}` extends `c` ? B : C;']],
    ['a template type that is returned', ['declare function f(a: B): `a${string}` | `b${string}`;']],
    ['a comment with a backtick in a list of type parameters', ['export type A<', '\tB,', '\t/** doc `x` a\'s */', '\tC extends string | number,', '> = B;']],
    ['a method in an object type in a type parameter\'s constraint', ['type A<', '  C extends', '    | { new(a: any): B<any> }', '    | D,', '> = C;']],
    ['`type as` over several lines, `type` a name', ['f({ a: type as', '  | A', '  | B })']],
    ['an object type being typed', ['type A = {']],
    ['a type argument list being typed', ['type A = B<']],
    ['a type parameter list being typed', ['type A<B']],
    ['a tuple type being typed', ['let a: [B']],
    ['the brackets of an array type being typed', ['let a: B[']],
    ['the brackets of an array type in a list being typed', ['let a: A<B, C[']],
    ['a mapped type being typed', ['type A = {[K in']],
    ['`typeof a` without a `;`', ['type A = typeof a']],
    ['the operand of `typeof` being typed', ['type A = typeof a.']],
    ['`typeof` being typed', ['let a: typeof']],
    ['`as const` without a `;`', ['let a = [b] as const']],
    ['an import type being typed', ["let a: import('a'"]],
    ['a labelled tuple being typed', ['type A = [a: B, c?:']],
    ['a computed key being typed', ['type A = { [a.b']],
    ['an index signature being typed', ['type A = { [a:']],
    ['a function type that is returned, without a `;`', ['declare function f(): (a: B) => C']],
    ['a function type that is returned, being typed', ['declare function f(): (a: B']],
    ['the arrow of a returned function type being typed', ['declare function f(): () =>']],
    ['a type in brackets that is returned', ['declare function f(): (B | C)[]']],
    ['`let a!: ` being typed', ['let a!:']],
  ] as [string, string[]][]).map(([label, lines]) => ({
    label: `${scope}: ${label} leaves the next statement alone`, scope, lines: [...lines, 'export function next() {}'],
    checks: [{ line: lines.length, text: 'next', scope: 'entity.name.function' }, { line: lines.length, text: 'export', scope: 'keyword.control' },
      { line: lines.length, text: 'export', scope: 'meta.', absent: true }],
  }))),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => ([
    ['interface A {', '}'], ['type A = {', '};'], ['class A {', '}'],
  ] as const).map(([open, close]) => ({
    label: `${scope}: a member without a \`;\` ends with its type (\`${open}\`)`, scope, lines: [open, '  a: B', '  b: C', '  c(): D', '  d: (x: E) => F', '  e?: G', close],
    checks: ([[2, 'b', 'variable.object.property'], [3, 'c', 'entity.name.function'], [4, 'd', 'entity.name.function'], [5, 'e', 'variable.object.property']] as const).map(([line, text, scope]) => ({ line, text, scope })),
  }))),
  // ── A word in a type is what the grammar reads there: a reserved word a keyword, the operand of `typeof` a
  // value, `new` and `this` in the place of a name themselves, a tuple's label and a member's key no type.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => ([
    ['class A { new() {} }', 'new entity.name.function'],
    ['class A { new<B>(a: B): C<B> { return a; } }', 'new entity.name.function', 'C entity.name.type'],
    ['interface A { new (a: B): { c: D } }', 'new keyword.operator.new', 'D entity.name.type'],
    ['interface A { new <B>(a: B): () => { c: D } }', 'new keyword.operator.new', 'D entity.name.type'],
    ["type A = import('b').T<import('c').U>;", 'import keyword.operator.expression.import', 'T entity.name.type', 'U entity.name.type'],
    ['class A { private readonly exports = b; }', 'exports variable.object.property'],
    ['a.b(C.d, E?.f, g, H.i.j);', 'a variable.other.object', 'C variable.other.constant', 'g variable.other.readwrite'],
    ['A_B.c;', 'A_B variable.other.constant'],
    ['a = b?.5:c;', 'b variable.other.readwrite'],
    ['let a = b as const;', 'const storage.modifier'],
    ['f([b] as const, c);', 'const storage.modifier', 'c variable.other'],
    ['type A = B.default | C;', 'default entity.name.type', 'C entity.name.type'],
    ['type A = { import: T; const?: U; default(): V };', 'import variable.object.property', 'const variable.object.property', 'default entity.name.function'],
    ['type A = [in: B, new: C, const?: D, ...import: E[]];', 'in entity.name.label', 'new entity.name.label', 'const entity.name.label', 'import entity.name.label', 'E entity.name.type'],
    ['type A = typeof b;', 'typeof keyword.operator.expression.typeof', 'b variable.other.readwrite'],
    ['type A = B<typeof c.d.e, F>;', 'c variable.other.readwrite', 'd variable.other.property', 'e variable.other.property', 'F entity.name.type'],
    ['type A = (typeof b)[C] & typeof d | E;', 'b variable.other.readwrite', 'C entity.name.type', 'd variable.other.readwrite', 'E entity.name.type'],
    ["type A = typeof import('b') | C;", 'import keyword.operator.expression.import', 'C entity.name.type'],
    ['type A = B extends C ? typeof d : E;', 'd variable.other.readwrite', 'E entity.name.type'],
    ['let a: typeof this.b = c;', 'this variable.language.this', 'b variable.other.property', 'c variable.other'],
    ['interface A { new (b: C): D; new?: E; f(): G }', 'new keyword.operator.new', 'f entity.name.function', 'D entity.name.type'],
    ['type A = { new <B>(c: B): D };', 'new keyword.operator.new', 'D entity.name.type'],
    ['function f(this: B, c: D) {}', 'this variable.language.this', 'B entity.name.type', 'c variable.parameter'],
    ['type A = (this: B, c: D) => E;', 'this variable.language.this', 'B entity.name.type', 'c variable.parameter'],
    ['class A { m(this) {} n(thisArg: B) {} }', 'this variable.language.this', 'thisArg variable.parameter'],
    ['declare const a: unique symbol;', 'unique keyword.operator.expression.unique', 'symbol support.type.primitive'],
    ['unique.map(b);', 'unique variable.other', 'b variable.other'],
    ['type A = [b: C, d?: E, ...f: G[]];', 'b entity.name.label', 'd entity.name.label', 'f entity.name.label', 'C entity.name.type', 'E entity.name.type', 'G entity.name.type'],
    ['type A = [B, C];', 'B entity.name.type', 'C entity.name.type'],
    ['type A = { [b: string]: C; [D in E]: F[G] };', 'b variable.parameter', 'D entity.name.type', 'in keyword.operator.expression.in', 'G entity.name.type'],
    ['type A = { readonly [b.c]: D; [Symbol.iterator](): E };', 'b variable.other', 'c variable.other.property', 'D entity.name.type', 'iterator variable.other.property', 'E entity.name.type'],
    ['export { a as enum, b as default };', 'enum variable.other.readwrite.alias', 'default keyword.control'],
    // the brackets of an array, a tuple and an index are brackets, and what stands behind `[]` goes on as before
    ['type A = [];', '[] meta.brace.square'],
    ['type A = readonly [] | B;', '[] meta.brace.square', 'B entity.name.type'],
    // (round ones have a second name: Catppuccin gives a type's region a colour)
    ['let a: (B | C);', '( punctuation.bracket.round', ') punctuation.bracket.round'],
    ['function a<const B>() {}', 'const storage.modifier'],
    ['type A = (b: C, d: E) => F;', ', punctuation.separator.parameter'],
    ['type A<B, C> = D;', ', punctuation.separator.comma'],
    ['type A = B[C][];', '[ meta.brace.square', '] meta.brace.square', '[] meta.brace.square'],
    ['type A = (B | C)[] | D;', '[] meta.brace.square', 'D entity.name.type'],
    ['function f<A extends B[] = []>(c) {}', '[] meta.brace.square', 'c variable.parameter'],
    // the `.` and `...` of a type, and the `.` before the name that `new` calls
    ['let a: B.C;', '. punctuation.accessor', 'C entity.name.type'],
    ['type A = [b: C, ...D];', '... keyword.operator.spread', 'D entity.name.type'],
    ['a = new B.C(d);', '. punctuation.accessor', 'C entity.name.function'],
    // a function type that is returned keeps its own arrow
    ['function f(): () => B { return c; }', 'B entity.name.type', 'c variable.other'],
    ['function f(): () => { a: B } { return c; }', 'a variable.object.property', 'B entity.name.type', 'c variable.other'],
    ['class A { m(): (a: B) => C { return d; } }', 'a variable.parameter', 'C entity.name.type', 'd variable.other'],
    ['let f = (): (a: B) => () => C => d;', 'a variable.parameter', 'C entity.name.type', 'd variable.other'],
    ['let f = (): new <A>() => B => c;', 'new keyword.control.new', 'B entity.name.type', 'c variable.other'],
    ['let f = (): (A | B) => c;', 'B entity.name.type', 'c variable.other'],
    ['let f = (): (() => A) => b;', 'A entity.name.type', 'b variable.other'],
    ['a = b ? f(c) : (d) => e;', 'd variable.parameter', 'e variable.other'],
    ['a = b as void;', 'void support.type.primitive'],
    ['let a!: () => B;', 'B entity.name.type'],
  ] as string[][]).map(([line, ...wants]) => ({
    label: `${scope}: words of ${JSON.stringify(line)}`, scope, lines: [line!],
    checks: wants.map(w => ({ line: 0, text: w.slice(0, w.indexOf(' ')), scope: w.slice(w.indexOf(' ') + 1) })),
  }))),
  // The `*` of a generator and of an import is no product, the name behind `* as` no type, and the key of an object no variable.
  ...(['source.ts', 'source.js'] as const).flatMap(scope => ([
    ['function* a() {}', '* keyword.generator.asterisk'],
    ['  yield* b;', '* keyword.generator.asterisk'],
    ['let a = async function*() {};', '* keyword.generator.asterisk'],
    ['a = { async *b() {} };', '* keyword.generator.asterisk', 'b entity.name.function'],
    ['a = b.yield * c;', '* keyword.operator.arithmetic'],
    ["import * as b from 'c';", '* constant.language.import-export-all', 'as keyword.control.as', 'b variable.other.readwrite.alias'],
    ['a = { b: c };', 'b meta.object-literal.key', 'c variable.other.readwrite'],
  ] as string[][]).map(([line, ...wants]) => ({
    label: `${scope}: names and marks of ${JSON.stringify(line)}`, scope, lines: [line!],
    checks: wants.map(w => ({ line: 0, text: w.slice(0, w.indexOf(' ')), scope: w.slice(w.indexOf(' ') + 1) })),
  }))),
  // A constant with a type is a function where its value on the line is one, and so is a member with such a type in brackets.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => ([
    ["const a: B<C>['d'] = (e) => f;", 'a entity.name.function'],
    ['const a: B = async ({', 'a entity.name.function'],
    ['const a: B = (c + d);', 'a variable.other.constant'],
    ['const a: B = c, d = (e) => f;', 'a variable.other.constant'],
    // (most such lines begin a function in TypeScript, and as often an element in brackets in TSX: openParenIsFunction)
    ['const a = (', scope === 'source.ts' ? 'a entity.name.function' : 'a variable.other.constant'],
    ['const a: B = (', scope === 'source.ts' ? 'a entity.name.function' : 'a variable.other.constant'],
    ['const a = <B extends C<D>>(', 'a entity.name.function'],
    ['const a = async <B>(', 'a entity.name.function'],
    ['interface A { b?: ((c: D) => E) | F }', 'b entity.name.function'],
    ['interface A { b: ((c: D) => E)[] }', 'b variable.object.property'],
    ['interface A { b: ((', 'b variable.object.property'],
  ] as const).map(([line, want]) => ({ label: `${scope}: does ${JSON.stringify(line)} hold a function`, scope, lines: [line], checks: [{ line: 0, text: want.split(' ')[0]!, scope: want.split(' ')[1]! }] }))),
  // … and these lines go on with the type: `T` is one.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => ([
    ['a union', ['type A =', '  | B', '  | T']],
    ['a union of an annotation', ['let a: B', '  | T;']],
    ['a union of a cast', ['a = b as', '  | B', '  | T;']],
    ['a union in a return type', ['function f():', '  | B', '  | T {']],
    ['an operator that ends the line', ['type A = B &', '  // why', '  T;']],
    ['a type on its own line', ['type A =', '  T;']],
    ['a comment between the members of a union', ['type A =', '  /** one */', '  | B', '  /* two', '  lines */', '  | T']],
    ['a conditional type', ['type A<B> = B extends C', '  ? D', '  : B extends E', '    ? F', '    : T;']],
    ['a conditional type with its operators at the line ends', ['type A<B> = B extends C ?', '  D :', '  T;']],
    ['a conditional type whose `extends` ends the line', ['type A<B> = B extends', '  C<D> ? D', '  : T;']],
    ['a function type', ['type A = (', '  a: B,', ')', '  => T;']],
    ['a tail after an object type', ['type A = {', '  a: B;', '} & T;']],
    ['a mapped type', ['type A = {', '  [K in B]:', '    T;', '};']],
    ['the body of an alias after its type parameters', ['type A<', '  B extends C,', '> =', '  T;']],
    ['a member\'s type on its own line', ['type A = {', '  a:', '    T;', '};']],
    ['a hole of a template type', ['type A = `a${T}`;']],
    ['a constraint after other type parameters', ['type A<', '  B,', '  const C', '  , D = B,', '  E extends T,', '> = B;']],
    ['a constraint on its own lines', ['type A<', '  B,', '  C extends', '    | D', '    | T,', '> = B;']],
    ['a parameter\'s type over several lines', ['function f(', '  a:', '    | B', '    | T,', ') {}']],
  ] as [string, string[]][]).map(([label, lines]) => ({
    label: `${scope}: ${label} is a type to its end`, scope, lines, checks: [{ line: lines.map(l => /\bT\b/.test(l)).lastIndexOf(true), text: 'T', scope: 'entity.name.type' }],
  }))),

  // ── The last character of a line comment after a type is no operator.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => ([
    ['a cast', ['const a = b as B', '', '// so.', '// it is:']], ['an annotation', ['let a: B | C', '// as']], ['an alias', ['type A = B // =', '// = |']],
  ] as [string, string[]][]).map(([label, lines]) => ({
    label: `${scope}: comments after ${label} leave the next statement alone`, scope, lines: ['{', ...[...lines, 'const next = 1'].map(l => `  ${l}`)],
    checks: [{ line: lines.length + 1, text: 'const', scope: 'storage.type' }, { line: lines.length + 1, text: 'next', scope: 'variable.other.constant' },
      { line: lines.length, text: lines[lines.length - 1]!.slice(lines[lines.length - 1]!.indexOf('//')), scope: 'comment.line' }],
  }))),
  ...(['source.ts', 'source.tsx'] as const).map(scope => ({
    label: `${scope}: an operator before a comment still waits for its type`, scope, lines: ['type A = B | // so.', '  // it', '  T', 'const next = 1'],
    checks: [{ line: 2, text: 'T', scope: 'entity.name.type' }, { line: 3, text: 'next', scope: 'variable.other.constant' }],
  })),

  // ── A `<` after a name that no `>` closes ends at the next statement.
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [['a<'], ['a<B'], ['a<B,'], ['new A<', '  B,']].map(lines => ({
    label: `${scope}: \`${lines.join('⏎')}\` leaves the next statement alone`, scope, lines: [...lines, 'const next = b'],
    checks: [{ line: lines.length, text: 'const', scope: 'storage.type' }, { line: lines.length, text: 'next', scope: 'variable.other.constant' }],
  }))),

  // ── A tag being typed ends at what a tag cannot hold: the statement `const next = 1;` two lines on is one.
  ...(['source.tsx', 'source.js.jsx'] as const).flatMap(scope => ([
    ['a tag with no end', ['return <a', 'foo(b);']],
    ['an attribute with no value', ['return <a b=', 'foo(c);']],
    ['an attribute string with no end', ['return <a b="c', 'const d = "e";']],
    ['a member name with no end', ['return <a.', 'foo(b);']],
    ['a close tag with no name', ['return <a>b</', 'const c = 1;']],
    ['a close tag with no end', ['return <a>b</a', 'const c = 1;']],
  ] as [string, string[]][]).map(([label, lines]) => ({
    label: `${scope}: ${label} leaves the next statement alone`, scope, lines: [...lines, 'const next = 1;'],
    checks: [{ line: lines.length, text: 'const', scope: 'storage.type' }, { line: lines.length, text: 'next', scope: 'variable.other.constant' }, { line: lines.length, text: 'const', scope: 'meta.tag', absent: true }],
  }))),
  ...(['source.tsx', 'source.js.jsx'] as const).flatMap(scope => ([
    ['spread over lines', ['return <a.b', '  // c', '  d-e="f"', '  g:h=\'i', '  j\'', '  {...k}', '  /* l */ z={m}', '/>;']],
    ['with a string that holds code', ['return <a b="const c = (1);', '  if (d) { }" z />;']],
    ['closed over lines', ['return <a>b</a', '  // c', '>', 'z;']],
  ] as [string, string[]][]).map(([label, lines]) => ({
    label: `${scope}: a tag ${label} is one`, scope, lines, checks: [{ line: lines.map(l => /\bz\b/.test(l)).indexOf(true), text: 'z', scope: label.startsWith('closed') ? 'variable.other.readwrite' : 'entity.other.attribute-name' }],
  }))),

  // ── The branch of a conditional before its `:` ends, unfinished, at what it cannot hold at its own level (`,` `;` or a
  // closing bracket), and every bracket in it is a region: the `:` of an object is not the conditional's.
  ...(['source.ts', 'source.tsx', 'source.js', 'source.js.jsx'] as const).flatMap(scope => ([
    ['a `?` with no branch', ['f((a)?, b);', 'g({ a: 1 });'], 1, 'a', 'meta.ternary-expression', true],
    ['a branch with no `:`', ['f(a ? b, c);', 'g({ a: 1 });'], 1, 'a', 'meta.ternary-expression', true],
    ['an object in the branch', ['a = b ? { c: 1 } : d;'], 0, 'd', 'meta.ternary-expression', true],
    ['an object in the branch', ['a = b ? { c: 1 } : d;'], 0, 'c', 'meta.ternary-expression', false],
    ['a call in the branch', ['a = b ?', '  c(1, 2) :', '  d;'], 1, ':', 'keyword.operator.ternary', false],
    ['arrow parameters in the branch', ['a = b ? (c, d) => 1 : e;'], 0, 'c', 'variable.parameter', false],
  ] as [string, string[], number, string, string, boolean][]).map(([label, lines, line, text, what, absent]) => ({
    label: `${scope}: ${label}`, scope, lines, checks: [{ line, text, scope: what, absent }],
  }))),
  ...(['source.ts', 'source.tsx'] as const).flatMap(scope => [
    { label: `${scope}: a cast in the branch of a conditional ends at its \`:\``, scope, lines: ['a = b ? c as D : e;'],
      checks: [{ line: 0, text: ':', scope: 'keyword.operator.ternary' }, { line: 0, text: 'e', scope: 'variable.other' }] },
    { label: `${scope}: a cast ends at an operator that is no type's`, scope, lines: ['a = b as C ?? d;'], checks: [{ line: 0, text: 'd', scope: 'variable.other' }] },
  ]),
];

let passed = 0;
let failed = 0;

for (const c of cases) {
  const grammar = grammars[c.scope];
  const lineResults: vsctm.ITokenizeLineResult[] = [];
  let ruleStack = INITIAL;
  for (const line of c.lines) {
    const r = grammar.tokenizeLine(line, ruleStack);
    lineResults.push(r);
    ruleStack = r.ruleStack;
  }
  for (const check of c.checks) {
    const line = c.lines[check.line];
    let found = false;
    for (const token of lineResults[check.line].tokens) {
      const text = line.slice(token.startIndex, token.endIndex);
      if (text !== check.text) continue;
      found = true;
      const scopes = token.scopes.join(' ');
      const present = scopes.includes(check.scope);
      const ok = check.absent ? !present : present;
      if (ok) {
        passed++;
      } else {
        failed++;
        const want = check.absent ? `NOT contain '${check.scope}'` : `contain '${check.scope}'`;
        console.log(`FAIL [${c.label}] L${check.line} '${check.text}' expected to ${want}, got: ${scopes}`);
      }
      break;
    }
    if (!found) {
      failed++;
      console.log(`FAIL [${c.label}] L${check.line} token '${check.text}' not found`);
    }
  }
}

// The names that other extensions include one by one (javascript.ts, `includedByOthers`): each is there, draws its text, and ends
// with it, so that the grammar which includes it goes on: `@@`, right behind the text, is that grammar's.
{
  const uses: Record<keyof typeof includedByOthers, { texts: string[]; word: string; scope: string; types?: true }> = {
    'template-substitution-element': { texts: ['${ b.c }', '${ {d: b} }', '${`x${b}`}', '${ f(b }', '${ b ? c }'], word: 'b', scope: 'variable.other' },
    'string-character-escape': { texts: ['\\n', '\\u{41}'], word: '', scope: 'constant.character.escape' },
    'object-literal': { texts: ['{ b: 1 }', '{ b: { c: [1, `d${e}`] }, f }', '{ b: f( }', '{ b: x ? y }', '{ b: }', '{ b: [1, }', '{ b: x < }', '{ b: (c) => }', '{ b: function }', '{ b: class }', '{ b: new }', '{ b: /c }'], word: 'b', scope: 'meta.object-literal.key' },
    expression: { texts: ['b', 'a + b', 'f(b)', '{ c: b }'], word: 'b', scope: 'variable.other' },
    comment: { texts: ['/* b */'], word: '', scope: 'comment.block' },
    'punctuation-comma': { texts: [','], word: '', scope: 'punctuation.separator.comma' },
    type: { texts: ['B', 'B[]', 'Array<B>', '{ a: B }'], word: 'B', scope: 'entity.name.type', types: true },
    'type-parameters': { texts: ['<B>', '<B, C>', '<A, B extends C>'], word: 'B', scope: 'entity.name.type', types: true },
  };
  const other = async (scope: string, name: string) => (await makeRegistry([parseRawGrammar(JSON.stringify({ scopeName: 'other', patterns: [
    { begin: '«', end: '»', name: 'other.use', patterns: [{ match: '@@', name: 'other.end' }, { include: `${scope}#${name}` }] }] }), 'other.json')]).loadGrammar('other'))!;
  const draw = (g: vsctm.IGrammar, text: string) => { const line = `«${text}@@»`; return g.tokenizeLine(line, INITIAL).tokens.map(t => ({ text: line.slice(t.startIndex, t.endIndex), scopes: t.scopes.slice(1).join(' ') })); };
  const goesOn = (tokens: ReturnType<typeof draw>) => tokens.some(t => t.text === '@@' && t.scopes === 'other.use other.end');
  for (const scope of ['source.ts', 'source.tsx', 'source.js', 'source.js.jsx']) {
    const { repository } = JSON.parse(readFileSync(grammarFiles[scope], 'utf-8'));
    for (const [name, use] of Object.entries(uses)) {
      if (use.types && !scope.startsWith('source.ts')) continue;
      if (!repository[name]) { failed++; console.log(`FAIL [included by others] ${scope}#${name} is gone`); continue; }
      const g = await other(scope, name);
      for (const text of use.texts) {
        const tokens = draw(g, text), drawn = tokens.some(t => t.scopes.includes(use.scope) && (use.word === '' || t.text === use.word));
        if (drawn && goesOn(tokens)) passed++; else { failed++; console.log(`FAIL [included by others] ${scope}#${name}: ${text} ${drawn ? 'does not end with its text' : `gives no ${use.scope}`}: ${JSON.stringify(tokens)}`); }
      }
    }
    // (a name that is not there takes nothing away from the grammar that includes it)
    if (goesOn(draw(await other(scope, 'no-such-name'), 'a '))) passed++; else { failed++; console.log(`FAIL [included by others] ${scope}: an include of a name that is not there stops the grammar`); }
  }
}

// The VS Code extension folder (`node src/cli.ts … --vscode <dir>`): every file its package.json
// names is there and is the file the repository ships, so it tokenizes as that file does; and every
// scope the manifest speaks of is one the grammar writes (VS Code ignores any other silently).
{
  const dir = mkdtempSync(join(tmpdir(), 'monogram-vscode-'));
  const fail = (m: string) => { failed++; console.log(`FAIL [vscode extension] ${m}`); };
  try {
    execFileSync(process.execPath, ['src/cli.ts', 'typescript.ts', 'typescriptreact.ts', 'javascript.ts', 'javascriptreact.ts', 'html.ts', 'yaml.ts', 'xml.ts', 'gitconfig.ts', '--vscode', dir], { stdio: 'pipe' });
    const { contributes } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
    const named: string[] = [...contributes.grammars.map((g: { path: string }) => g.path), ...contributes.languages.map((l: { configuration: string }) => l.configuration)];
    for (const path of named) {
      if (!existsSync(join(dir, path))) fail(`package.json names ${path}, which is not written`);
      else if (readFileSync(join(dir, path), 'utf-8') !== readFileSync(path, 'utf-8')) fail(`${path} differs from the repository's (run npm run gen)`);
      else passed++;
    }
    for (const g of contributes.grammars) {
      if (!existsSync(join(dir, g.path))) continue;
      const text = readFileSync(join(dir, g.path), 'utf-8');
      // an alias is an include of the grammar that has the scopes
      const base = JSON.parse(text).repository ? text : readFileSync('html.tmLanguage.json', 'utf-8');
      const scopes = [...Object.keys(g.embeddedLanguages ?? {}), ...(g.unbalancedBracketScopes ?? []), ...Object.keys(g.tokenTypes ?? {}).flatMap(k => k.split(' '))];
      for (const scope of scopes) if (!new RegExp(`[" ]${scope.replace(/\./g, '\\.')}[." ]`).test(base)) fail(`${g.scopeName}: the manifest names ${scope}, which the grammar never writes`);
    }
    // A published folder carries the licences of others' material its grammars hold (the JSDoc and regular expression
    // patterns, HTML's character names), and every grammar says what it is.
    {
      const notices = existsSync(join(dir, 'THIRD-PARTY-NOTICES.md')) ? readFileSync(join(dir, 'THIRD-PARTY-NOTICES.md'), 'utf-8') : '';
      for (const text of ['Copyright (c) Microsoft Corporation', 'Copyright 2024 RedCMD', 'Copyright © WHATWG']) if (notices.includes(text)) passed++; else fail(`THIRD-PARTY-NOTICES.md lacks "${text}"`);
      for (const g of contributes.grammars) {
        const about: string[] = JSON.parse(readFileSync(join(dir, g.path), 'utf-8')).information_for_contributors ?? [];
        if (about[0]?.startsWith('This file was generated by Monogram')) passed++; else fail(`${g.path} does not say what it is`);
      }
      const plain = mkdtempSync(join(tmpdir(), 'monogram-vscode-'));
      try {
        execFileSync(process.execPath, ['src/cli.ts', 'gitconfig.ts', '--vscode', plain], { stdio: 'pipe' });
        if (!existsSync(join(plain, 'THIRD-PARTY-NOTICES.md'))) passed++; else fail('a folder whose grammars hold nothing of others has notices');
      } finally { rmSync(plain, { recursive: true, force: true }); }
    }
    // Other extensions draw their part of a page (a template's `{{ }}`) by an injection into `text.html.derivative`. An editor
    // looks for injections under the name of the grammar the file was opened with, not under the names that one includes.
    {
      const opened: string[] = contributes.grammars.filter((g: { language?: string }) => g.language === 'html').map((g: { scopeName: string }) => g.scopeName);
      const hole = parseRawGrammar(JSON.stringify({ scopeName: 'hole', injectionSelector: 'L:text.html.derivative -comment', patterns: [{ match: '\\{\\{.*?\\}\\}', name: 'meta.hole' }] }), 'hole.json');
      const g = await makeRegistry([hole]).loadGrammar(opened[0]);
      const line = '<p title="{{ a }}">{{ b }}</p><!-- {{ c }} -->';
      const drawn = g!.tokenizeLine(line, INITIAL).tokens.filter(t => t.scopes.includes('meta.hole')).map(t => line.slice(t.startIndex, t.endIndex));
      if (opened.length === 1 && drawn.join() === '{{ a }},{{ b }}') passed++; else fail(`html: opened with ${opened}, an injection into text.html.derivative draws ${drawn.join() || 'nothing'}`);
    }
    // The language VS Code takes at the START of a line decides which comment Ctrl+/ writes: `//` between the attributes of a
    // tag over lines, `{/* */}` between its children (which is a syntax error between attributes).
    const IDS = ['', 'typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'jsx-tags'];
    const TYPES = ['other', 'comment', 'string', 'regex'];
    const load = (m: { scopeName: string; embeddedLanguages?: Record<string, string>; tokenTypes?: Record<string, string> }, id: number) => makeRegistry().loadGrammarWithConfiguration(m.scopeName, id, {
      embeddedLanguages: Object.fromEntries(Object.entries(m.embeddedLanguages ?? {}).map(([s, l]) => [s, IDS.indexOf(l)])),
      tokenTypes: Object.fromEntries(Object.entries(m.tokenTypes ?? {}).map(([s, t]) => [s, TYPES.indexOf(t)])),
    });
    const tag = ['const a = <A', '    b={c}', '    d="e"', '    {...f}>', '    text', '    <i/>', '  </A>;'];
    for (const id of ['typescriptreact', 'javascript', 'javascriptreact']) {
      const m = contributes.grammars.find((g: { language?: string }) => g.language === id);
      const g = (await load(m, IDS.indexOf(id)))!;
      let stack = INITIAL;
      const got = tag.map(l => { const r = g.tokenizeLine2(l, stack); stack = r.ruleStack; return IDS[r.tokens[1] & 255]; });
      const want = [id, id, id, id, 'jsx-tags', 'jsx-tags', 'jsx-tags'];
      if (got.join() === want.join()) passed++; else fail(`${id}: the lines of a tag are ${got.join(' ')}, expected ${want.join(' ')}`);
    }
    // … and the type it takes a token for decides whether suggestions open while typing: not in a string, but in the path of an
    // import and in the attributes of any tag. `P` stands in each path, `S` in each string.
    for (const [id, lines] of Object.entries({
      typescript: ['import a from "P"', 'import "P"', "export { b } from /* c */ 'P';", 'import type c from "P', 'const d = "S", from = "S";', 'declare module "S" {}'],
      javascriptreact: ['import a from "P"', 'const b = <i c="S"/>;'],
      html: ['<script src="P">f("S")</script>', '<script src="P" type="module">', 'f("S")', '</script>', '<style media="P">', '</style>', '<textarea name="P">', '</textarea>', '<script', ' src="P">', 'f("S")', '</script>'],
    })) {
      const g = (await load(contributes.grammars.find((g: { language?: string }) => g.language === id), 1))!;
      let stack = INITIAL;
      for (const line of lines) {
        const r = g.tokenizeLine2(line, stack);
        stack = r.ruleStack;
        for (const at of line.matchAll(/[PS]/g)) {
          let i = 0;
          while (i + 2 < r.tokens.length && r.tokens[i + 2] <= at.index) i += 2;
          const got = TYPES[(r.tokens[i + 1] >>> 8) & 3], want = at[0] === 'P' ? 'other' : 'string';
          if (got === want) passed++; else fail(`${id}: ${line}: ${at[0]} is taken for ${got}, expected ${want}`);
        }
      }
    }
    // VS Code pairs brackets in tokens of the type `other` alone. The signs of a template's hole and the brackets in it have that type
    // from their names, without a line in a manifest: people take the grammar file into an extension of their own.
    for (const scopeName of ['source.ts', 'source.tsx', 'source.js', 'source.js.jsx']) {
      const g = (await load({ scopeName }, 1))!, line = 'a = `(${b(c)}{${{ d }}`;', r = g.tokenizeLine2(line, INITIAL), got = [...line].map((c, at) => {
        let i = 0;
        while (i + 2 < r.tokens.length && r.tokens[i + 2]! <= at) i += 2;
        return /[^\w\s=;]/.test(c) ? TYPES[(r.tokens[i + 1]! >>> 8) & 3]![0] : c;
      }).join('');
      if (got === 'a = ssoobocoosooo d oos;') passed++; else fail(`${scopeName}: the brackets of ${line} have the types ${got}`);
    }
    // Enter and words as the language configurations give them. A configuration replaces VS Code's own key by key, so a rule that
    // is missing here is one the reader loses. Enter: `<line above>⏎<line>|<behind the cursor>` and what the new line does.
    type Text = string | { pattern: string; flags: string } | undefined;
    const has = (r: Text, text: string) => r === undefined || (typeof r === 'string' ? new RegExp(r) : new RegExp(r.pattern, r.flags)).test(text);
    const config = (id: string) => JSON.parse(readFileSync(join(dir, `${id}.language-configuration.json`), 'utf-8'));
    const enter = (id: string, row: string): string => {
      const c = config(id), at = row.lastIndexOf('⏎'), above = row.slice(0, Math.max(at, 0)), [before, after] = row.slice(at + 1).split('|');
      const rule = c.onEnterRules.find((r: Record<string, Text>) => has(r.previousLineText, above) && has(r.beforeText, before) && has(r.afterText, after));
      if (rule) return rule.action.indent + (rule.action.appendText?.trim() ?? '');
      const i = c.indentationRules;
      return [i?.increaseIndentPattern, i?.indentNextLinePattern].some(p => p !== undefined && has(p, before)) ? 'indent' : 'none';
    };
    for (const [id, rows] of Object.entries({
      typescript: {
        '  case 1:|': 'indent', '  default:|': 'indent', '  if (x)|': 'indent', '  } else|': 'indent', '  for (const a of b)|': 'indent', 'const f = (a) =>|': 'indent',
        '  if (x)⏎    return 1;|': 'outdent', '  if (x)⏎    for (;;)|': 'indent', '  if (a &&⏎    b)|': 'none', '  // what there is to do|': 'none',
        'f(a, |)': 'indentOutdent', '/**⏎ * a|': 'none*', 'const x = price⏎    * rate|': 'none', 'const md = `⏎  * item|': 'none',
        '  f(); // a |b': 'none//', 'x = "//cdn.x/|b.js"': 'none', 'const o = {|': 'indent',
      },
      html: { '<script>|</script>': 'indentOutdent', '<style media="a">|</style>': 'indentOutdent', '<base-button>|</base-button>': 'indentOutdent', '<br>|': 'none', '<base href="a">|': 'none', '<p>|</p>': 'indentOutdent' },
      yaml: { 'color: "#fff |x"': 'none', '# a |b': 'none#' },
    })) for (const [row, want] of Object.entries(rows)) {
      const got = enter(id, row);
      if (got === want) passed++; else fail(`${id}: Enter in ${row} gives ${got}, expected ${want}`);
    }
    // (an editor that finds no word at the cursor offers no suggestions)
    for (const [id, words] of Object.entries({ typescript: ['größe', '变量名', '100', '0xFF', '1.5', '#count', '$el'], xml: ['größe', 'a-b', '100'] }))
      for (const word of words) {
        const got = `(${word}) `.match(new RegExp(config(id).wordPattern, 'g'));
        if (got?.length === 1 && got[0] === word) passed++; else fail(`${id}: the words of (${word}) are ${got}`);
      }
    const yaml = config('yaml');
    if (yaml.folding.offSide && ['[', '{'].every(o => yaml.autoClosingPairs.some((p: { open: string }) => p.open === o))) passed++; else fail('yaml: a flow bracket does not close itself, or blocks do not fold by indentation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// No repository key holds letters of a hash: another grammar and a reader name a rule by it, and such a name changes with
// the rule's members. A shared rule's key is the role its producer declares in the generator, so every word of a key is a
// word of the generator or of a grammar's definition.
{
  const sources = ['src/editor/gen-textmate.ts', 'src/editor/tm-rule-lowering.ts', 'src/editor/join-match-rules.ts', 'typescript.ts', 'javascript.ts', 'typescriptreact.ts', 'javascriptreact.ts', 'html.ts', 'yaml.ts', 'xml.ts', 'gitconfig.ts'];
  // (a token's key is its name in lower case, a role's and a rule's the words of a name)
  const words = new Set(sources.flatMap(f => { const t = readFileSync(f, 'utf-8'); return `${t} ${t.replace(/([a-z0-9])([A-Z])/g, '$1 $2')}`.toLowerCase().split(/[^a-z0-9]+/); }));
  for (const id of ['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'html', 'yaml', 'xml', 'gitconfig']) {
    const lettered = Object.keys(JSON.parse(readFileSync(`${id}.tmLanguage.json`, 'utf-8')).repository).filter(k => k.split('-').some(w => !words.has(w.toLowerCase())));
    if (lettered.length === 0) passed++; else { failed++; console.log(`FAIL [rule names] ${id}: ${lettered.join(' ')}`); }
  }
}

console.log(`\nTM highlight guards: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
