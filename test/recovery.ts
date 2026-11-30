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
//
//   node test/recovery.ts
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { scratchDir } from './scratch.ts';

const TMP = scratchDir('recovery');

const grammar = (await import('../typescript.ts')).default;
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
const strictRejects = (text: string): boolean => { try { return em.parse(text) === null; } catch { return true; } };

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

console.log(`recovery: valid ${validN}/${VALID.length} ≡ strict+clean · invalid ${invalidN}/${INVALID.length} total+deterministic · typing ${typedOk}/${TYPED.length} keystrokes ≡ fresh (${typedErr} rejected) · synthesis ${synthN}/${SYNTH.length} keep a $missing (expected-fail ${synthKnown})`);
if (fails > 0) {
  console.error('✗ total-parsing contract violated');
  process.exit(1);
}
console.log('✓ the total document is total: valid path byte-identical, errors exactly when strict rejects, typing sessions ≡ fresh');
