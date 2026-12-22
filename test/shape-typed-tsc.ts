// The typed AST of TypeScript (test/fixtures/shape-tsc-synthesized.ts, what the typed Rust target builds) ≡ tsc's tree:
// kinds, positions, fields, and the order of a node's children. What it catches that no other check does: a typed AST that is
// faithful to its own spec and not to tsc (until 2026-12-22 `export` was not in a declaration's modifiers, `A.B` was a
// TypeReference inside a TypeReference, and every gate was green), and a statement that quietly has no AST.
//
// - Every outermost statement the TypeScript target built (typed-cover.ts), on the original text, against tsc's node there:
//   on the four files the speed figures are measured on (corpus-pin.ts typedInputs) and the whole conformance corpus, each
//   `// @filename` part a file of its own.
// - The typed RUST parser's own trees: on the covered part of the four files (the very text that is measured) and on every
//   conformance file built whole.
// - What has no AST is a LIST, test/shape-typed-tsc-record.json: per input its share, and each construct with the number of
//   places it stops. It must be exactly this: longer or shorter fails (`--write` records it), so a gap neither grows nor
//   closes unseen. A text that is not compared is counted there by its reason.
// Needs rustc (on this box through the rustlink wrapper: PATH=$SHARED/rustlink/bin:$PATH).
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { builtOf, coveredText, type ShapeModule } from './bench-rust-profile/typed-cover.ts';
import { FETCH_HINT, typedInputs } from './corpus-pin.ts';
import shape from './fixtures/shape-tsc-synthesized.ts';
import { compareTrees, nestValue, orderDivergences, testParts, type NTree, type NValue } from './shape-oracle.ts';
import { tscOracle } from './shape-oracle-tsc.ts';
import { TYPED_TMP, typedRustLines, utf16Offsets } from './typed-rust-run.ts';

const RECORD = new URL('./shape-typed-tsc-record.json', import.meta.url);
const CONFORMANCE = '/tmp/ts-repo/tests/cases/conformance';
const KEYS = { kind: 'kind', start: 'start', end: 'end' };
/** The files where a tree is another than tsc's, each with the reason. */
const DIFFERENT: Record<string, string> = {
  'statements/VariableStatements/usingDeclarations/awaitUsingDeclarationsInForAwaitOf.3.ts': '`for await (await using of x)` holds no declaration by the specification (`await` of the name `using`); tsc reads an empty list',
  'statements/VariableStatements/usingDeclarations/awaitUsingDeclarationsInForOf.5.ts': '`for (await using of x)`, the same',
  'expressions/nullishCoalescingOperator/nullishCoalescingOperator5.ts': '`a ?? b || c` without parentheses is an early error by the specification, which tsc reports only in its checker: the operands are grouped differently',
  'parser/ecmascript5/ArrowFunctionExpressions/parserArrowFunctionExpression10.ts:fileTs.ts': '`a ? (b) : c => (d) : e => f`: tsc tries `(b): c => (d)` as an arrow function first, the grammar reads the conditional',
  'es6/unicodeExtendedEscapes/unicodeExtendedEscapesInStrings10.ts': 'the text of `"\\u{D800}"` is half a surrogate pair, which a Rust string cannot hold (U+FFFD)',
  'es6/unicodeExtendedEscapes/unicodeExtendedEscapesInStrings11.ts': 'the same for `"\\u{DC00}"`',
  'es6/unicodeExtendedEscapes/unicodeExtendedEscapesInTemplates10.ts': 'the same for the text of a template, `\\u{D800}`',
  'es6/unicodeExtendedEscapes/unicodeExtendedEscapesInTemplates11.ts': 'the same for `\\u{DC00}`',
  'internalModules/moduleDeclarations/asiPreventsParsingAsNamespace01.ts': '`namespace` and a name on the next line: tsc reads two statements (the name stands on the same line as the word), the grammar a namespace',
  'internalModules/moduleDeclarations/asiPreventsParsingAsNamespace02.ts': 'the same with the word `module`',
  'internalModules/moduleDeclarations/asiPreventsParsingAsNamespace03.ts': 'the same inside a namespace',
  'externalModules/asiPreventsParsingAsAmbientExternalModule01.ts': '`module` and a string on the next line: tsc reads two statements (the name stands on the same line as the word), the grammar an ambient module',
  'externalModules/asiPreventsParsingAsAmbientExternalModule02.ts': 'the same inside a namespace',
};

type Row = { share: string; notCompared: Record<string, number>; differences: Record<string, number>; gaps: Record<string, number> };
const rows: Record<string, Row> = {}, problems: string[] = [], wholes: string[] = [], differ = new Set<string>();
const bump = (h: Record<string, number>, k: string, n = 1): void => { h[k] = (h[k] ?? 0) + n; };
/** One tree of `file` against tsc's; what differs goes into `h` by its class, and into `problems` unless the file has a reason. */
function same(file: string, where: string, want: NTree, got: NTree, h: Record<string, number>): boolean {
  const ds = compareTrees(want, got).divergences.map((d) => ({ is: `${d.cls} ${d.at}`, at: `${d.path}: tsc ${d.expected}, built ${d.got}` }));
  const all = [...ds, ...orderDivergences(want, got).map((o) => ({ is: `order ${o.split(':')[0]}`, at: o }))];
  for (const d of all) { bump(h, d.is); differ.add(file); if (!(file in DIFFERENT)) problems.push(`${where}: ${d.is} ${d.at}`); }
  return all.length === 0;
}
/** tsc's root without what no parser of this repository gives it: its extent over trailing trivia and the end-of-file token. */
const rootView = (t: NTree): NTree => ({ kind: t.kind, start: 0, end: 0, fields: Object.fromEntries(Object.entries(t.fields).filter(([k]) => k !== 'endOfFileToken')) });
const nodesOf = (t: NTree): Map<string, NTree[]> => {
  const out = new Map<string, NTree[]>();
  const walk = (v: NValue): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v === null || typeof v !== 'object' || !('kind' in v)) return;
    const n = v as NTree, k = `${n.start}:${n.end}`, at = out.get(k);
    if (at) at.push(n); else out.set(k, [n]);
    for (const x of Object.values(n.fields)) walk(x);
  };
  walk(t);
  return out;
};

const file = join(TYPED_TMP, 'typed-tsc-ts.ts');
writeFileSync(file, emitParser(shape.source, tsTarget, { shape }));
const m = await import(pathToFileURL(file).href) as ShapeModule;
const rust: { file: string; where: string; src: string; want: NTree; }[] = [];
function input(name: string, files: { name: string; src: string }[]): void {
  const row: Row = rows[name] = { share: '', notCompared: {}, differences: {}, gaps: {} };
  let equal = 0, statements = 0, whole = 0, wholeEqual = 0, read = 0;
  for (const f of files) {
    if (!/\.[cm]?ts$/.test(f.name)) { bump(row.notCompared, /x$/.test(f.name) ? 'elements (.tsx, .jsx)' : 'not TypeScript'); continue; }
    const want = tscOracle(f.src, f.name);
    if (!('tree' in want)) { bump(row.notCompared, 'skip' in want ? 'tsc reports a parse error' : 'tsc throws'); continue; }
    const got = builtOf(m, f.src);
    if (got === null) { bump(row.notCompared, 'the grammar rejects it'); continue; }
    read++;
    const at = nodesOf(want.tree);
    let ok = true;
    for (const u of got.units) {
      const g = nestValue(u.value, KEYS) as NTree, there = at.get(`${g.start}:${g.end}`) ?? [];
      const w = there.find((n) => n.kind === g.kind) ?? there[0] ?? { kind: 'nothing', start: g.start, end: g.end, fields: {} };
      if (same(f.name, `${f.name}@${u.off}`, w, g, row.differences)) equal += u.end - u.off;
      else ok = false;
    }
    statements += got.statements;
    for (const [k, n] of got.gaps) bump(row.gaps, k, n);
    if (got.root === undefined) wholes.push(`${f.name}: no AST: ${[...got.gaps.keys()].join(', ')}`);
    else if (!ok) wholes.push(`${f.name}: differs`);
    if (got.root !== undefined) { whole++; if (ok) wholeEqual++; if (files.length > 1) rust.push({ file: f.name, where: `${f.name} (rust)`, src: f.src, want: want.tree }); }
    if (files.length === 1) {
      const src = coveredText(f.src, got.units), w = tscOracle(src, f.name);
      if (!('tree' in w)) { problems.push(`${f.name}: tsc does not accept the covered part: ${JSON.stringify(w)}`); continue; }
      rust.push({ file: f.name, where: `${f.name}, covered part (rust)`, src, want: w.tree });
    }
  }
  row.share = `${equal} of ${statements} characters of statements equal to tsc; of ${read} files ${whole} built whole, ${wholeEqual} of them equal to tsc`;
}
const inputs = typedInputs();
if (inputs === null) throw new Error(`the typed AST's inputs are not here. ${FETCH_HINT}`);
for (const f of inputs) input(f.name, [f]);
const files: string[] = [];
const walk = (d: string): void => { for (const e of readdirSync(d).sort()) { const p = `${d}/${e}`; if (statSync(p).isDirectory()) walk(p); else if (/\.[cm]?tsx?$/.test(e)) files.push(p); } };
walk(CONFORMANCE);
input('conformance', files.flatMap((p) => testParts(p).map((x) => ({ name: x.name === p ? p.slice(CONFORMANCE.length + 1) : `${p.slice(CONFORMANCE.length + 1)}:${x.name}`, src: x.src }))));

const lines = typedRustLines('tsc-synthesized', shape, rust.map((r) => r.src));
rust.forEach((r, i) => {
  const l = lines[i] ?? '';
  if (!l.startsWith('A\t')) { problems.push(`${r.where}: built by the TypeScript target, and the typed Rust parser says ${l.slice(0, 200)}`); return; }
  same(r.file, r.where, rootView(r.want), rootView(nestValue(utf16Offsets(JSON.parse(l.slice(2)), r.src), KEYS) as NTree), {});
});

const sorted = (h: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(h).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
for (const r of Object.values(rows)) { r.gaps = sorted(r.gaps); r.notCompared = sorted(r.notCompared); r.differences = sorted(r.differences); }
for (const [n, r] of Object.entries(rows)) console.log(`${n}: ${r.share}; not compared ${JSON.stringify(r.notCompared)}; ${Object.keys(r.gaps).length} constructs without an AST: ${Object.entries(r.gaps).slice(0, 6).map(([k, c]) => `${k} ${c}`).join(', ')}`);
if (process.argv.includes('--files')) console.log(wholes.join('\n'));   // the files that are not built whole and equal, each with why
for (const k of Object.keys(DIFFERENT)) if (!differ.has(k)) problems.push(`${k} is tsc's now: remove its reason`);
if (process.argv.includes('--write')) { writeFileSync(RECORD, JSON.stringify(rows, null, 1) + '\n'); console.log(`recorded ${RECORD.pathname}`); }
else {
  const was = JSON.parse(readFileSync(RECORD, 'utf8')) as Record<string, Row>;
  for (const n of new Set([...Object.keys(was), ...Object.keys(rows)])) {
    const a = was[n], b = rows[n];
    if (!a || !b) { problems.push(`${n}: ${a ? 'recorded, not read' : 'read, not recorded'}`); continue; }
    if (a.share !== b.share) problems.push(`${n}: recorded ${a.share}, now ${b.share}`);
    for (const f of ['gaps', 'notCompared', 'differences'] as const) for (const k of new Set([...Object.keys(a[f]), ...Object.keys(b[f])])) if (a[f][k] !== b[f][k]) problems.push(`${n}: ${f}: ${k}: recorded ${a[f][k] ?? 0}, now ${b[f][k] ?? 0}`);
  }
}
if (problems.length) {
  // the first of each class (the text without its place and numbers), with how many there are
  const byClass = new Map<string, string[]>();
  for (const p of problems) { const k = p.replace(/^\S+?(, covered part)?( \(rust\))?: /, '').replace(/\d+/g, '#').slice(0, 60), xs = byClass.get(k); if (xs) xs.push(p); else byClass.set(k, [p]); }
  console.error(`✗ shape-typed-tsc: ${problems.length} problems (a change of the list is recorded with --write)\n${[...byClass.values()].sort((a, b) => b.length - a.length).slice(0, 40).map((xs) => { const also = [...new Set(xs.map((x) => x.split(/@\d|: | \(rust\)|, covered/)[0]!))].slice(1); return `  ${xs.length}x ${xs[0]}${also.length ? `\n      and in ${also.slice(0, 12).join(', ')}${also.length > 12 ? ` and ${also.length - 12} more files` : ''}` : ''}`; }).join('\n')}`);
  process.exit(1);
}
console.log(`✓ shape-typed-tsc: every statement with a typed AST is tsc's node (${rust.length} trees of the typed Rust parser, whole)`);
