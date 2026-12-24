// Gate: TOTAL PARSING (issue #39) on the TS target's total document (the recovery emission's
// createTotalDoc). It never throws on input — every text produces a tree plus errors() — under
// these invariants:
//
//   1. VALID texts: the document's tree is byte-identical to the STRICT parse (parse(text)) with
//      no errors and no strict error (recovery cannot perturb the valid path).
//   2. INVALID texts never throw, report errors exactly when the strict parse rejects, parse
//      deterministically (same input twice → identical tree + errors), keep every token of the
//      text as a leaf, and every diagnostic span stays inside the document.
//   3. A TYPING session through transiently-invalid states (the editor reality: char-by-char
//      insertion makes most intermediate states invalid) keeps every intermediate edit
//      byte-identical to a fresh total parse (parseTotal) — tree, errors and strict error.
//   4. Missing-token SYNTHESIS: a construct cut short keeps its structure — the repaired tree
//      holds a zero-width $missing node (instead of an $error absorbing the rest) and every token.
//      The exact diagnostics are the engine's own (recovered trees and messages differ between
//      engines, docs/TARGETS.md); they are printed, not pinned.
//   5. An element left open (src/ir/mend-family.ts): a tag, a hole or an element typed into JSX is reported where
//      it stands, with nothing about the sound lines behind it. Pinned: a mending lex that does not run, or closes
//      the wrong thing, is seen here only (a document and a fresh parse read the same wrong tokens).
//
//   node test/recovery.ts
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { scratchDir } from './scratch.ts';

const TMP = scratchDir('recovery');

const grammar = (await import('../typescript.ts')).default, tsxGrammar = (await import('../typescriptreact.ts')).default;
const emPath = `${TMP}/emitted.mts`;
writeFileSync(emPath, cachedEmit('typescript.ts', tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
type Edit = { start: number; end: number; text: string };
type Diag = { offset: number; end: number; message: string; related?: { offset: number; end: number; message: string } };
type Cst = { rule?: string; tokenType?: string; offset: number; end: number; children?: Cst[] };
type TotalDoc = { root(): Cst | null; errors(): Diag[]; strict(): Diag | undefined; edit(edits: Edit[]): void };
type Em = {
  parse(s: string): Cst | null;
  parseTotal(s: string, b: unknown): { root: Cst | null; errors: Diag[]; strict?: Diag };
  createTotalDoc(s: string): TotalDoc;
  tokenizeTotal(s: string): { off: number; end: number }[];
  cstBuilder: unknown;
};
const em = (await import(emPath + '?v=' + process.pid)) as Em;

let fails = 0;
const bad = (msg: string) => { fails++; if (fails < 12) console.log('  ✗ ' + msg); };
const docKey = (d: TotalDoc) => JSON.stringify([d.root(), d.errors(), d.strict() ?? null]);
const freshKey = (text: string) => { const t = em.parseTotal(text, em.cstBuilder); return JSON.stringify([t.root, t.errors, t.strict ?? null]); };
// Every token of the text (its total lex) is a leaf of the tree, in order: null when so, else why not.
function missingToken(tree: Cst | null, text: string): string | null {
  if (tree === null) return 'no tree';
  const leaves = new Set<string>();
  (function walk(n: Cst) { if (n.children === undefined) leaves.add(`${n.offset}:${n.end}`); else for (const c of n.children) walk(c); })(tree);
  for (const t of em.tokenizeTotal(text)) if (t.end > t.off && !leaves.has(`${t.off}:${t.end}`)) return `token ${JSON.stringify(text.slice(t.off, t.end))} at ${t.off} is in no leaf`;
  return null;
}
const countMissing = (n: Cst): number => n.children === undefined ? 0 : (n.rule === '$missing' ? 1 : 0) + n.children.reduce((a, c) => a + countMissing(c), 0);
const strictRejects = (text: string): boolean => { try { em.parse(text); return false; } catch { return true; } };

// ── 1. valid corpus: the total document ≡ the strict parse, no errors ──
const VALID: string[] = [
  'const a = 1;\n',
  'function f(a: number): string { return `${a}`; }\nclass C<T> { m(x: T): T { return x; } }\n',
  'const x = a < b ? c : d;\nfor (const k of ks) { if (k) break; }\n',
];
for (const f of [
  '/tmp/ts-repo/tests/cases/conformance/fixSignatureCaching.ts',
  // parserRealSource12 (not 7): #7 has `new TypeLink[]` which is a tsc PARSE ERROR — it
  // only "passed" here by exploiting the mid-line opt(';') split that statement-ASI removes.
  '/tmp/ts-repo/tests/cases/conformance/parser/ecmascript5/parserRealSource12.ts',
]) if (existsSync(f)) VALID.push(readFileSync(f, 'utf-8'));
let validN = 0;
for (const text of VALID) {
  const d = em.createTotalDoc(text);
  const strict = em.parse(text);
  if (strict === null) bad(`valid text rejected by the strict parse (${text.slice(0, 30)}…)`);
  else if (JSON.stringify(d.root()) !== JSON.stringify(strict)) bad(`valid text: total document tree ≠ strict tree (${text.slice(0, 30)}…)`);
  else if (d.errors().length !== 0 || d.strict() !== undefined) bad(`valid text reported ${d.errors().length} errors`);
  else validN++;
}

// ── 2. invalid corpus: total, error-reporting, deterministic, every token kept, spans in bounds ──
const INVALID: string[] = [
  'const ] = ;',
  'const a = 1; ]] const b = 2;\n',
  'function f( { return 1; }\n',
  'class C { m( { } \n const after = 1;\n',
  'const s = "unterminated\nconst t = 2;\n',
  'const u = `tpl ${ x ;\n',
  'const v = 1; \\ const w = 2;\n',
  'if (a { b(); }\nconst tail = 3;\n',
  '@@@@\n',
  '}{)(\n',
  // session-found shapes: bar-ladder degeneracies, lex-recovered docs, glued junk
  'class za {" z',
  'funtionzaaz( a z { }',
  'function \\u{0} ( (aa ) { }',
  'functio aa (z az x1<) {  }',
];
let invalidN = 0;
for (const text of INVALID) {
  const rejects = strictRejects(text);
  let d: TotalDoc;
  try { d = em.createTotalDoc(text); } catch (e) { bad(`THROWS on «${text.slice(0, 24)}»: ${(e as Error).message.slice(0, 40)}`); continue; }
  if (rejects !== d.errors().length > 0) { bad(`errors(${d.errors().length}) vs strict ${rejects ? 'reject' : 'accept'} on «${text.slice(0, 24)}»`); continue; }
  const malformed = d.errors().find((g) => !(g.offset >= 0 && g.offset <= g.end && g.end <= text.length && g.message.length > 0));
  if (malformed) { bad(`malformed diagnostic ${JSON.stringify(malformed)} on «${text.slice(0, 24)}»`); continue; }
  const lost = missingToken(d.root(), text);
  if (lost !== null) { bad(`«${text.slice(0, 24)}»: ${lost}`); continue; }
  if (docKey(d) !== docKey(em.createTotalDoc(text))) { bad(`nondeterministic parse on «${text.slice(0, 24)}»`); continue; }
  invalidN++;
}

// ── 3. typing through invalid states: every keystroke ≡ fresh, tree AND errors ──
const BASE = 'function g(a) {\n  return a + 1;\n}\nconst tail = g(2);\n';
const TYPED = 'const x = f(1, "s");';
let typedOk = 0, typedErr = 0;
{
  const at = BASE.indexOf('}\n') + 2;   // between the function and the tail stmt
  const d = em.createTotalDoc(BASE);
  let text = BASE;
  for (let i = 0; i < TYPED.length; i++) {
    const ch = TYPED[i];
    const pos = at + i;
    d.edit([{ start: pos, end: pos, text: ch }]);
    text = text.slice(0, pos) + ch + text.slice(pos);
    if (d.errors().length > 0) typedErr++;
    if (docKey(d) !== freshKey(text)) { bad(`keystroke ${i} («${TYPED.slice(0, i + 1)}»): edit ≠ fresh`); break; }
    typedOk++;
  }
  if (d.errors().length !== 0) bad('completed statement still reports errors');
  // the session must pass through rejected states, or it proves only the valid path
  if (typedErr === 0) bad('the typing session never went through a rejected state');
}

// ── 4. missing-token synthesis: the repaired tree keeps its structure with a $missing node ──
// EXPECTED-FAIL, still run and counted: inputs the TS target's recovery repairs without a $missing
// node. Owed to the recovery lane (src/ir/recovery-family.ts); when one gets a $missing the gate
// fails until its entry is removed.
const SYNTH_EXPECTED_FAIL: Record<string, string> = {
  'if (x { y(); }': "the total parse skips the statement whole (`unexpected 'if'` at 0, no repair inside the parenthesis); the emitted-JS parser gave `expected ',' or ')'` with a $missing",
};
const SYNTH: string[] = [
  'const x = f(1, 2;',
  'function g() { return 1;',
  'if (x { y(); }',
  'const y = [1, ;',
  'const t = obj[i;',
  'const a = ;',
  'const x = a + ;',
  'const a = -;',
  'x ? y : ;',
  'a, ;',
  'f(1, ;',
];
let synthN = 0, synthKnown = 0;
for (const text of SYNTH) {
  const t = em.parseTotal(text, em.cstBuilder);
  const why = t.errors.length === 0 ? 'no diagnostic' : missingToken(t.root, text) ?? (countMissing(t.root!) === 0 ? 'no $missing node in the tree' : null);
  const known = text in SYNTH_EXPECTED_FAIL;
  if (why === null && known) bad(`synthesis on «${text}» now holds a $missing node: remove its SYNTH_EXPECTED_FAIL entry`);
  else if (why !== null && !known) bad(`synthesis on «${text}»: ${why}; diagnostics ${JSON.stringify(t.errors.map((g) => `${g.offset}:${g.message}`))}`);
  else if (known) synthKnown++;
  else synthN++;
}

// ── 5. an element left open: its diagnostics, offsets from where it is typed ──
const JSX_HEAD = 'const a = (\n  <p>\n    ', JSX_TAIL = '\n    <b c="d">e</b>\n  </p>\n);\nconst z = 1;\n';
const JSX_IN = 'const a = (\n  <p>\n    <b ', JSX_ON = ' c="d" />\n  </p>\n);\nconst z = 1;\n';
const OPEN: [string, string[], string?, string?][] = [
  ['<', ["0 unexpected '<'"]],
  ['<i', ["2 expected '>'", "26 expected '</i>'", "29 expected '</p>'"]],
  ['<i a=', ["24 expected '>'", "29 expected '</i>'", "32 expected '</p>'"]],
  ['<i a="x">', ["33 expected '</i>'", "36 expected '</p>'"]],
  ['<i a="x">t</i', ["13 expected '>'"]],
  ['<i<b>', ["5 expected '>'", "29 expected '</i>'", "32 expected '</p>'"]],
  ['{', ["1 expected '}'"]],
  ['{f(a', ["2 expected '=>'", "4 expected ')'", "4 expected '}'"]],
  ['{a && <i', ["8 expected '>'", "32 expected '</i>'", "35 expected '}'", "35 expected '</p>'"]],
  // ... an attribute's quote just opened takes nothing of the lines, the tag or the attribute behind it, with a quote further on or with none,
  ['<i a="', ["5 unterminated JSXString", "6 expected '>'", "30 expected '</i>'", "33 expected '</p>'"]],
  ['<i a="x', ["5 unterminated JSXString", "7 expected '>'", "31 expected '</i>'", "34 expected '</p>'"]],
  ['<i a="', ["5 unterminated JSXString", "6 expected '>'", "24 expected '</i>'", "27 expected '</p>'"], JSX_HEAD, '\n    <b>e</b>\n  </p>\n);\nconst z = 1;\n'],
  ['x="', ["2 unterminated JSXString"], JSX_IN, JSX_ON],
  // ... and a string that is whole stays whole beside another error: with `=` or `<` at its end, over a line, an attribute right behind it.
  ['(', ["0 unexpected '('"], 'let v = <i href="?q=" title="a b=" d="<x=" ', '/>;\n'],
  ['(', ["0 unexpected '('"], 'let v = <i a="x\n y"b="<z"c={1} ', '/>;\n'],
  // ... typed in front of a tag's attribute (JSX_IN, JSX_ON): the tag goes on behind it.
  ...([['foo() {', "3 unexpected '('"], ['foo({', "3 unexpected '('"], ['{', "0 unexpected '{'"], ['foo: {', "5 unexpected '{'"], ['{/* x */', "0 unexpected '{'"], ['{...x} (', "7 unexpected '('"]]
    .map(([t, d]): [string, string[], string, string] => [t!, [d!], JSX_IN, JSX_ON])),
  // ... what is wrong in one tag takes nothing of the next one, and a hole that closes is read as ever.
  ['<i a="x" (', ["9 unexpected '('", "19 expected '>'", "36 expected '</i>'", "39 expected '</p>'"], JSX_HEAD, '\n    text <b c="d" />\n  </p>\n);\nconst z = 1;\n'],
  ['<i', ["2 expected '>'", "26 expected '</i>'", "29 expected '</p>'"], 'const a = (\n  <p>\n    <b {...(e > f ? g : h)} c="d" />\n    '],
  // ... a close tag closes no outer element while the tag (1, 2) or the element (3) it stands in still ends behind it.
  ['</div>', ["0 expected '>'","1 unexpected '/'","5 unexpected '>'","40 expected '</i>'","42 expected '</p>'"], 'let v = <p>\n  <i\n    a="1"\n    ', 'b="2"\n    c="3"\n  />\n  <q>t</q>\n</p>;\nlet z = 1;\n'],
  ['</div>', ["0 expected '>'","1 unexpected '/'","5 unexpected '>'","40 expected '</i>'","44 expected '</div>'"], 'let v = <div>\n  <i\n    a="1"\n    ', 'b="2"\n    c="3"\n  />\n  <q>t</q>\n</div>;\nlet z = 1;\n'],
  ['</div>', ["2 expected '</p>'","25 expected '</div>'","33 expected ';'","41 unexpected '/'","46 unexpected '/'","64 expected '</div>'"], 'let v = <div>\n  <p>\n    ', '<b c="1">t</b>\n  </p>\n  <q r="1">t</q>\n</div>;\nlet z = 1;\n'],
  // ... and does where it does not.
  ['</div>', ["-3 expected '>'", "2 expected '</i>'", "7 expected '</div>'"], 'const A = () => (\n  <div>\n    <i a\n  ', '\n);\nconst B = (x) => (\n  <div>{x}</div>\n);\n'],
  ['<i>', ["8 expected '</i>'", "46 expected '</div>'"], 'let v = <div>\n  <div>\n    ', '\n  </div>\n  {x ? <q r="1">t</q> : 2}\n</div>;\nlet z = 1;\nf(z);\n'],
  // ... nor is the close tag stray that ends the element behind an unfinished tag: its own `>` is not the end of that tag.
  ['<b', ["5 expected '>'", "8 expected '</b>'"], 'let v = {\n  k: <c r={<r>\n    ', '<i>D</i>\n  </r>} />,\n  m: <q r={<r>e</r>}>f</q>,\n};\nlet z = 1;\n'],
  // ... nor is one that ends an element inside the tag behind the unfinished one.
  ['<b', ["2 unexpected '<'", "78 expected '</b>'"], 'let v = <r>\n  ', '<q r={(\n    <i>D</i>\n  )}>\n    {k.map((m) => (\n      <u>{m}</u>\n    ))}\n  </q>\n</r>;\nlet z = 1;\n'],
  // ... a comment behind a `<` between operands is no closing tag: the element left open before it is repaired as without that line.
  ['x</*c*/y;', ["-17 expected '</p>'"], "let a = <><p>It's</>{`${<b/>}`}</>;\n", ''],
];
const tsxPath = `${TMP}/emitted-tsx.mts`;
writeFileSync(tsxPath, cachedEmit('typescriptreact.ts', tsTarget.name, { recovery: true }, () => emitParser(tsxGrammar, tsTarget, { recovery: true })));
const tsx = (await import(tsxPath + '?v=' + process.pid)) as Em;
let openN = 0;
for (const [typed, want, head = JSX_HEAD, tail = JSX_TAIL] of OPEN) {
  const d = tsx.createTotalDoc(head + tail);
  for (let i = 0; i < typed.length; i++) d.edit([{ start: head.length + i, end: head.length + i, text: typed[i]! }]);
  const got = d.errors().map((g) => `${g.offset - head.length} ${g.message}`), fresh = tsx.parseTotal(head + typed + tail, tsx.cstBuilder);
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`«${typed}» typed into an element: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  else if (JSON.stringify(d.root()) !== JSON.stringify(fresh.root)) bad(`«${typed}» typed into an element: edit ≠ fresh`);
  else openN++;
}
// ... and a text the strict parse rejects whose tokens, closed, need no repair still has a diagnostic (here the strict parse is wrong:
// a slash read in another form leaves the last line break an element's text).
{
  const text = '{x=<a>{{}<>}</a>\ny={}/(2)/3;z=<b></b>}\n', d = tsx.createTotalDoc(text);
  let rejects = false;
  try { tsx.parse(text); } catch { rejects = true; }
  if (rejects !== d.errors().length > 0 || rejects !== (d.strict() !== undefined)) bad(`a rejected text without a diagnostic: strict ${rejects ? 'rejects' : 'accepts'}, ${d.errors().length} diagnostics`);
}

console.log(`recovery: open elements ${openN}/${OPEN.length} · valid ${validN}/${VALID.length} ≡ strict+clean · invalid ${invalidN}/${INVALID.length} total+deterministic · typing ${typedOk}/${TYPED.length} keystrokes ≡ fresh (${typedErr} rejected) · synthesis ${synthN}/${SYNTH.length} keep a $missing (expected-fail ${synthKnown})`);
if (fails > 0) {
  console.error('✗ total-parsing contract violated');
  process.exit(1);
}
console.log('✓ the total document is total: valid path byte-identical, errors exactly when strict rejects, typing sessions ≡ fresh');
