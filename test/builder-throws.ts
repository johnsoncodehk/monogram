// Gate: a caller's builder that throws leaves nothing to the next parse.
//
// The parse state of an emitted TypeScript parser is its module's. A builder is the caller's code: it may throw, and the
// caller may catch that and parse the next text. Caught here, both on the parser of 2026-12-24: after a throw inside the
// body of an async function `parse('await = 1;')` was refused on every later call (the context word stayed set), and after
// one inside a total parse a sound text ended in an error of the parser's own (the lexer error of the text before stayed).
//
// Each builder call of each text below throws in turn, in every way a builder is handed over (parseWith, parseTotal, a new
// document, an edit), and the stack runs out at each depth a caller can call from; after each throw every probe text is read through every entry and must give what a module gives that
// parsed nothing before. The variables that are given back are read from the emitted module (src/targets/ts-state.ts): one
// that could not be must fail the emission, which the last checks show.
//
//   node test/builder-throws.ts [--grammars=a,b]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { withFresh } from '../src/targets/ts-state.ts';
import { cachedEmit } from './emit-cache.ts';
import { scratchDir } from './scratch.ts';

// Per grammar: the texts whose builder throws (sound and broken ones), the texts read afterwards. The probes hold what a
// left register changes: words a context reserves (typescript and typescriptreact have contexts and no goals), a slash in either reading, nesting, a template.
const SCRIPT = { thrown: ['async function f(){ await g(`a${b}c`); for await (const x of y) { return x / 2 } } function* h(){ yield* a; }', 'x = ({} / 1) y z', 'if (a) /b/.test(c); d = (e) / 2 / f; class A { m() { return () => this } }'],
  probes: ['await = 1;', 'function f() { yield = 1; return a / b / c }', 'x = [1, /"/];', 'const v = 1 / 2;', 'a = `x${ y }z` +;'] };
const TYPED = { thrown: [...SCRIPT.thrown, 'type A<T> = T extends infer U extends string ? [U] : { a: (b: T) => void }; let a = b < c > (d);'], probes: [...SCRIPT.probes, 'let a = b < c > (d);'] };
const MARKUP = 'const v = 1 <i a="/ 2;\n';
const CASES: Record<string, { thrown: string[]; probes: string[] }> = {
  typescript: TYPED,
  typescriptreact: { thrown: [...TYPED.thrown, MARKUP, 'x = <a b={c}>t{ d / 2 }</a>;'], probes: [...TYPED.probes, 'x = <a>{/b/}</a>;'] },
  javascriptreact: { thrown: [...SCRIPT.thrown, MARKUP], probes: [...SCRIPT.probes, 'x = <a>{/b/}</a>;'] },
  yaml: { thrown: ['a: [b, {c: d}, [e, f]]\ng:\n  - h: i\n  - ? j\n    : k\n', 'a: [b\nc: d\n'], probes: ['a: b\nc: [d, {e: f}]\n', '- a\n- - b\n', '[a: b\n'] },
  html: { thrown: ['<ul><li>a<li><b>c</b></ul><!-- d --><p>e', '<a b="c"><d></a>'], probes: ['<p>a<p>b', '<table><tr><td>a</table>', '</a><b>'] },
};
const only = process.argv.find((a) => a.startsWith('--grammars='))?.slice(11).split(',');

let ok = 0, fail = 0;
const check = (label: string, cond: boolean, detail = ''): void => { if (cond) ok++; else if (++fail <= 40) console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); };
const json = (f: () => unknown): string => { try { return JSON.stringify(f()) ?? 'undefined'; } catch (e) { return `! ${(e as Error).message}`; } };
type Parser = Record<string, (...args: unknown[]) => any> & { cstBuilder: Record<string, (...args: unknown[]) => unknown> };

const ENTRIES: [string, (m: Parser, t: string) => unknown][] = [
  ['tokenize', (m, t) => m.tokenize!(t)],
  ['parse', (m, t) => m.parse!(t)],
  ['parseTotal', (m, t) => m.parseTotal!(t, m.cstBuilder)],
  ['createDoc', (m, t) => { const d = m.createDoc!(t); return [d.root(), d.edit([{ start: 0, end: 0, text: ' ' }])]; }],
  ['createTotalDoc', (m, t) => { const d = m.createTotalDoc!(t); return [d.root(), d.errors(), d.strict()]; }],
];
class Mine extends Error {}

const dir = scratchDir('builder-throws');
for (const [name, { thrown, probes }] of Object.entries(CASES)) {
  if (only && !only.includes(name)) continue;
  const file = join(dir, `${name}.ts`), path = `${name}.ts`, grammar = (await import(`../${path}`)).default;
  writeFileSync(file, cachedEmit(path, tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
  const url = pathToFileURL(file).href, m = await import(url) as Parser, first = await import(`${url}?first`) as Parser;
  const want = probes.map((t) => ENTRIES.map(([, read]) => json(() => read(first, t))));
  // The builder whose n-th call throws (n 0: none), and whether it did.
  let n = 0, calls = 0, threw = false;
  const hit = (): void => { if (++calls === n) { threw = true; throw new Mine('the caller\'s builder'); } };
  const c = m.cstBuilder, builder = Object.fromEntries(['leaf', 'node', 'shift'].map((k) => [k, (...a: unknown[]) => { hit(); return c[k]!(...a); }]));
  const HANDED: [string, (t: string) => void][] = [
    ['parseWith', (t) => m.parseWith!(t, builder)],
    ['parseTotal', (t) => m.parseTotal!(t, builder)],
    ['createDoc', (t) => m.createDoc!(t, { builder })],
    ['edit', (t) => { n = -n; const d = m.createDoc!(t, { builder }); n = -n; calls = 0; d.edit([{ start: t.length, end: t.length, text: '\n' }, { start: 0, end: 0, text: '\n' }]); }],
  ];
  let throws = 0;
  for (const text of thrown) for (const [how, parse] of HANDED) for (n = 1; ; n++) {
    calls = 0; threw = false;
    let error: unknown;
    try { parse(text); } catch (e) { error = e; }
    if (!threw) break;   // the text has fewer calls
    throws++;
    check(`${name}: ${how} hands on what the builder threw`, error instanceof Mine, String(error));
    // (each probe through one entry first, which must not depend on another having cleaned up: they take turns)
    const at = throws % ENTRIES.length;
    for (let i = 0; i < probes.length; i++) for (let k = 0; k < ENTRIES.length; k++) {
      const e = (at + k) % ENTRIES.length, got = json(() => ENTRIES[e]![1](m, probes[i]!));
      check(`${name}: ${how} of ${JSON.stringify(text.slice(0, 40))} thrown at call ${n}, then ${ENTRIES[e]![0]}(${JSON.stringify(probes[i])})`, got === want[i]![e], `${got.slice(0, 90)} instead of ${want[i]![e]!.slice(0, 90)}`);
    }
  }
  check(`${name}: the builder threw`, throws > 20);

  // The stack runs out inside a parse: the caller is that deep in calls of its own. From the deepest call back up, one call less each time, until
  // the text parses; after each time it did not, the next parse is right.
  let spent = 0;
  for (let up = 0, parsed = false; !parsed; up++) {
    let left = up, e: unknown = null;
    const down = (): void => { try { down(); } catch { /* the deepest call */ } if (left-- === 0) try { m.parseTotal!(thrown[0]!, c); parsed = true; } catch (x) { e = x; } };
    down();
    if (parsed) break;
    if (!(e instanceof RangeError)) { check(`${name}: the stack ran out in a parse ${up} calls from the end`, false, String(e)); break; }
    spent++;
    const i = up % probes.length, k = 1 + up % (ENTRIES.length - 1), got = json(() => ENTRIES[k]![1](m, probes[i]!));
    check(`${name}: the stack ran out ${up} calls from the end, then ${ENTRIES[k]![0]}(${JSON.stringify(probes[i])})`, got === want[i]![k], `${got.slice(0, 90)} instead of ${want[i]![k]!.slice(0, 90)}`);
  }
  check(`${name}: the stack ran out`, spent > 20, `${spent} times`);
  console.log(`  ${name}: ${throws} throws, the stack ran out ${spent} times`);

  // A builder that parses with the same module: refused, and the parse it is called from goes on as if it had not asked.
  const plain = json(() => m.parseTotal!(thrown[0]!, c));
  for (const [entry, read] of ENTRIES.slice(1)) {
    let refused = 0, asked = 0;
    const inner = Object.fromEntries(['leaf', 'node', 'shift'].map((k) => [k, (...a: unknown[]) => { asked++; try { read(m, probes[0]!); } catch (x) { if (String(x).includes('re-entered')) refused++; } return c[k]!(...a); }]));
    const got = json(() => m.parseTotal!(thrown[0]!, inner));
    check(`${name}: ${entry} inside a callback is refused`, asked > 0 && refused === asked, `${refused} of ${asked}`);
    check(`${name}: the parse around ${entry} is not changed`, got === plain, `${got.slice(0, 90)} instead of ${plain.slice(0, 90)}`);
  }
}

// A variable the reset cannot give back is no silent hole: the emission ends.
const emission = (text: string): string => { try { withFresh(text); return 'no error'; } catch (e) { return (e as Error).message; } };
check('a const container that is written to is refused', emission('const _seen = [1, 2];\nfunction f(): void { _seen[0] = 3; }\n').includes('the const _seen is written to'), emission('const _seen = [1, 2];\nfunction f(): void { _seen[0] = 3; }\n'));
check('one nothing writes to is not', emission('const _seen = [1, 2];\nfunction f(): number { return _seen[0]!; }\n') === 'no error');
check('every variable of a declaration is given back', withFresh('let a: Map<string, number> = new Map<string, number>(), b = 1 << 3, c: { x: number } | null = null, d = 0; let e: string | undefined;\n').includes('d = 0; c = null; e = undefined; a = new Map<string, number>(); b = 1 << 3;'),
  withFresh('let a: Map<string, number> = new Map<string, number>(), b = 1 << 3, c: { x: number } | null = null, d = 0; let e: string | undefined;\n'));

console.log(`builder-throws: ${ok}/${ok + fail} checks pass`);
process.exit(fail === 0 ? 0 : 1);
