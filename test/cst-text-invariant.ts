// Gate: the CST contract.
//
//  SHAPE — a leaf is exactly {tokenType, offset, end}, a node exactly {rule, children, offset,
//    end}. No `text` (derivable: source.slice(offset, end)) and no `kind` (derivable: a leaf has
//    tokenType, a node has children — disjoint by construction) on either shape, and spans are
//    sane (0 ≤ offset ≤ end ≤ source.length).
//
//  TEXT — the tree IS the input: its leaves, in order, hold every token of the source, each
//    exactly once. A token the parser stepped over without placing it in a node (a failed
//    attempt that left the position advanced) breaks this, whatever the verdict. Checked on
//    every tree an engine hands out: the interpreter's and the emitted parser's accepted tree,
//    and the emitted parser's RECOVERED tree for a rejected input (recovery keeps the tokens it
//    cannot place in $error nodes, so that tree holds every token too). The emitted parser is the
//    TS target's recovery emission: `parseTotal(src, cstBuilder)` (its default CST keeps every
//    token, punctuation included); its verdict is `errors.length === 0`. Its recovered tree is
//    over the tokens of its TOTAL lex (tokenizeTotal), which differs from the strict lex on a
//    rejected text by design (an unclosed `/*` is one unterminated comment there, `/` `*` … in
//    the strict lex: docs/TARGETS.md, "Total parsing"): a recovered tree must hold every token of
//    that lex (and the gate counts the inputs where the two lexes differ).
//
// TRANSITION: the TS target's recovery emission refuses yaml (indent mode: no portable parser yet)
// and html (markup mode: a strict parser since fc5d809a, no total parsing yet), so for them the
// emitted parser is still the emitted-JS parser (EMITTED_JS below). Exit: each moves to the TS
// target when `emitParser(g, tsTarget, { recovery: true })` accepts it (land/portable-indent-* /
// land/portable-markup-* on master).
//
// Inputs, per grammar: the parity corpus (test/parity-corpus.ts — generated inputs, one-token
// mutants of them, and for the ECMAScript grammars the expressions an operator check refuses),
// each run through every engine; plus a stride sample of the real-world TS conformance corpus
// when present (skipped silently otherwise — check.ts gates must not require an external corpus).
//   node test/cst-text-invariant.ts
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createParser } from '../src/interpreter/interpreter.ts';
import { compileTokenizer, lexSpecOf } from '../src/interpreter/lexer.ts';
import { emitParser } from '../src/targets/target.ts';
import { jsTarget } from '../src/targets/target-js.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { cachedEmit } from './emit-cache.ts';
import { objectify, type TreeView } from './emitted-obj.ts';
import { parityInputs, type Tok } from './parity-corpus.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { scratchDir } from './scratch.ts';

const GRAMMARS = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'yaml', 'html'];
// TRANSITION (see the header): the grammars the TS target's recovery emission refuses; exit: it
// accepts them (land/portable-indent-* / land/portable-markup-* on master), then this goes.
const EMITTED_JS = new Set(['yaml', 'html']);
// A directory of this run's own: two runs at once must not read each other's emitted module.
const TMP = scratchDir('cst-text-invariant');

let leaves = 0;
let bad = 0;
const samples: { tag: string; tokenType: string; text: string; span: string }[] = [];

type AnyCst = { kind?: string; tokenType?: string; rule?: string; text?: string; offset: number; end: number; children?: AnyCst[] };
function check(n: AnyCst, src: string, tag: string): void {
  if (n.children === undefined) {
    leaves++;
    const ok = !('text' in n) && !('kind' in n)
      && typeof n.tokenType === 'string' && !('rule' in n)
      && typeof n.offset === 'number' && typeof n.end === 'number'
      && n.offset >= 0 && n.offset <= n.end && n.end <= src.length;
    if (!ok) {
      bad++;
      if (samples.length < 8) samples.push({ tag, tokenType: n.tokenType ?? '', text: String('text' in n ? n.text : '<shape bad>'), span: src.slice(n.offset, n.end) });
    }
    return;
  }
  if ('kind' in n || 'tokenType' in n || typeof n.rule !== 'string') {
    bad++;
    if (samples.length < 8) samples.push({ tag, tokenType: '<node shape bad>', text: String(n.rule), span: '' });
  }
  for (const c of n.children) check(c, src, tag);
}

// ── TEXT: every token of the source is inside a leaf, leaves in source order ──
let trees = 0;
let textBad = 0;
const textSamples: string[] = [];
const textBadBy = new Map<string, number>();
let verdictBad = 0;
// EXPECTED-FAIL, still run and counted: grammars where the two engines are known to disagree for
// a reason that is not a position left advanced. Owed as its own fix; when a grammar listed
// here stops disagreeing the gate fails until its entry is removed.
const VERDICT_EXPECTED_FAIL: Record<string, string> = {};
const verdictKnown = new Map<string, number>();
const verdictBadBy = new Map<string, number>();
const verdictSamples: string[] = [];
function checkText(tree: AnyCst, toks: Tok[], src: string, tag: string): void {
  trees++;
  const ls: AnyCst[] = [];
  (function walk(n: AnyCst) { if (n.children === undefined) ls.push(n); else for (const c of n.children) walk(c); })(tree);
  let why = '';
  for (let i = 1; i < ls.length && !why; i++) {
    if (ls[i].offset < ls[i - 1].end) why = `leaf at ${ls[i].offset} starts before the previous leaf ends (${ls[i - 1].end})`;
  }
  let li = 0;
  for (let i = 0; i < toks.length && !why; i++) {
    const s = toks[i].offset, e = s + toks[i].text.length;
    if (e === s) continue;                         // a zero-width layout token has no text to hold
    while (li < ls.length && ls[li].end <= s) li++;
    if (li >= ls.length || ls[li].offset > s || ls[li].end < e) why = `token ${JSON.stringify(toks[i].text)} at ${s} is in no leaf`;
  }
  if (!why) return;
  textBad++;
  textBadBy.set(tag, (textBadBy.get(tag) ?? 0) + 1);
  if (textSamples.length < 12) textSamples.push(`${tag}: ${why} — ${JSON.stringify(src.length > 90 ? src.slice(0, 90) + '…' : src)}`);
}

type EmittedJs = {
  createParser(): {
    parse(s: string): { root: number; errors: unknown[] };
    visit(c: object, fns: object): void;
    tree: TreeView;
  };
};
type EmittedTs = { parseTotal(s: string, b: unknown): { root: AnyCst | null; errors: unknown[] }; cstBuilder: unknown; tokenizeTotal(s: string): { off: number; text: string }[] };
// The emitted parser of a grammar: its verdict on a text, the tree it hands out (accepted or
// recovered) and, for a recovered tree, the tokens it parsed when they are not the strict lex's.
let totalLexDiffers = 0;
const sameToks = (a: Tok[], b: Tok[]) => a.length === b.length && a.every((t, i) => t.offset === b[i].offset && t.text === b[i].text);
async function emittedOf(name: string, grammar: Grammar): Promise<(src: string, toks: Tok[]) => { ok: boolean; tree: AnyCst | null; toks: Tok[] }> {
  const emPath = `${TMP}/${name}.mts`;
  if (EMITTED_JS.has(name)) {
    writeFileSync(emPath, emitParser(grammar, jsTarget));
    const em = ((await import(emPath + '?v=' + process.pid)) as EmittedJs).createParser();
    return (src, toks) => {
      const c = em.parse(src);
      return { ok: c.errors.length === 0, tree: objectify(em.tree, (fns) => em.visit(c, fns)) as AnyCst, toks };
    };
  }
  writeFileSync(emPath, cachedEmit(`${name}.ts`, tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
  const em = (await import(emPath + '?v=' + process.pid)) as EmittedTs;
  return (src, toks) => {
    const t = em.parseTotal(src, em.cstBuilder);
    if (t.errors.length === 0) return { ok: true, tree: t.root, toks };
    const total = em.tokenizeTotal(src).map((k) => ({ offset: k.off, text: k.text }) as Tok);
    if (!sameToks(total, toks)) totalLexDiffers++;
    return { ok: false, tree: t.root, toks: total };
  };
}

for (const name of GRAMMARS) {
  const grammar: Grammar = (await import(`../${name}.ts`)).default;
  const parser = createParser(grammar);
  const tokenize = compileTokenizer(lexSpecOf(grammar)) as (s: string) => Tok[];
  const emitted = await emittedOf(name, grammar);

  // Every engine on one input; `legal` inputs also feed the shape check and the mutants.
  let parsed = 0, recovered = 0;
  const run = (src: string, tag: string, toks: Tok[]): void => {
    let cst: AnyCst | null = null;
    try { cst = parser.parse(src) as AnyCst; } catch { /* rejected */ }
    if (cst !== null) { check(cst, src, name); checkText(cst, toks, src, `${tag} interpreter`); parsed++; }
    const em = emitted(src, toks);
    // The two engines are one parser: a position one of them fails to step back from shows
    // first as a verdict only one of them gives (`f(++ ++y)`).
    if ((cst !== null) !== em.ok) {
      if (name in VERDICT_EXPECTED_FAIL) verdictKnown.set(name, (verdictKnown.get(name) ?? 0) + 1);
      else verdictBad++;
      verdictBadBy.set(tag, (verdictBadBy.get(tag) ?? 0) + 1);
      if (verdictSamples.length < 12) verdictSamples.push(`${tag}: interpreter ${cst !== null ? 'accepts' : 'rejects'}, emitted ${em.ok ? 'accepts' : 'rejects'} — ${JSON.stringify(src.length > 90 ? src.slice(0, 90) + '…' : src)}`);
    }
    if (em.tree === null) { textBad++; textBadBy.set(`${tag} emitted`, (textBadBy.get(`${tag} emitted`) ?? 0) + 1); if (textSamples.length < 12) textSamples.push(`${tag}: the emitted parser gave no tree — ${JSON.stringify(src.slice(0, 90))}`); }
    else if (em.ok) checkText(em.tree, em.toks, src, `${tag} emitted`);
    else { checkText(em.tree, em.toks, src, `${tag} emitted (recovered)`); recovered++; }
  };

  let nMut = 0, nCur = 0, nEdge = 0;
  const TAG = { generated: name, mutant: `${name} mutant`, 'refused-operand': `${name} refused-operand`, 'token-edge': `${name} token-edge` };
  for (const { src, kind, toks } of parityInputs(grammar, tokenize, { refusedOperands: name !== 'yaml' && name !== 'html' })) {
    if (kind === 'mutant') nMut++;
    if (kind === 'refused-operand') nCur++;
    if (kind === 'token-edge') nEdge++;
    if (toks !== null) run(src, TAG[kind], toks);   // not lexable: no token stream to hold
  }
  console.log(`${name.padEnd(18)} accepted: ${parsed}  recovered: ${recovered}  (mutants tried: ${nMut}, refused-operand inputs: ${nCur}, token edges: ${nEdge})`);
}

// Real-world TS sample (optional corpus).
const corpus = '/tmp/ts-repo/tests/cases/conformance';
if (existsSync(corpus)) {
  const files: string[] = [];
  (function walk(d: string) {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) files.push(p);
    }
  })(corpus);
  files.sort();
  const grammar: Grammar = (await import('../typescript.ts')).default;
  const parser = createParser(grammar);
  const tokenize = compileTokenizer(lexSpecOf(grammar)) as (s: string) => Tok[];
  const stride = Math.max(1, Math.floor(files.length / 300));
  let parsed = 0;
  for (let i = 0; i < files.length; i += stride) {
    const src = readFileSync(files[i], 'utf-8');
    let cst: AnyCst;
    try { cst = parser.parse(src) as AnyCst; } catch { continue; }
    check(cst, src, 'ts-corpus');
    checkText(cst, tokenize(src), src, 'ts-corpus interpreter');
    parsed++;
  }
  console.log(`${'ts-corpus'.padEnd(18)} corpus files parsed: ${parsed}`);
}

console.log(`leaves checked: ${leaves}, contract violations: ${bad}`);
for (const s of samples) console.log('  ', JSON.stringify(s).slice(0, 160));
console.log(`trees checked: ${trees}, trees not holding every token: ${textBad} (recovered trees over a total lex that is not the strict lex: ${totalLexDiffers})`);
for (const [tag, n] of textBadBy) console.log(`   ${String(n).padStart(5)}  ${tag}`);
for (const s of textSamples) console.log('  ', s);
console.log(`inputs where the interpreter and the emitted parser give different verdicts: ${verdictBad}`);
let staleExpectedFail = false;
for (const [g, reason] of Object.entries(VERDICT_EXPECTED_FAIL)) {
  const n = verdictKnown.get(g) ?? 0;
  console.log(`   expected-fail ${g}: ${n} disagreeing inputs — ${reason}`);
  if (n === 0) { staleExpectedFail = true; console.error(`✗ ${g} no longer disagrees: remove its VERDICT_EXPECTED_FAIL entry`); }
}
for (const [tag, n] of verdictBadBy) console.log(`   ${String(n).padStart(5)}  ${tag}`);
for (const s of verdictSamples) console.log('  ', s);
if (bad > 0) console.error('✗ CST shape violates the contract');
if (textBad > 0) console.error('✗ a tree does not hold every token of its input');
if (verdictBad > 0) console.error('✗ the interpreter and the emitted parser disagree on a verdict');
if (bad > 0 || textBad > 0 || verdictBad > 0 || staleExpectedFail) process.exit(1);
console.log('✓ every leaf is {tokenType, offset, end} and every node {rule, children, offset, end}');
console.log('✓ every tree (accepted or recovered, interpreter and emitted) holds every token of its input, in order');
const expectedFail = Object.keys(VERDICT_EXPECTED_FAIL);
console.log(`✓ the interpreter and the emitted parser give the same verdict on every input${expectedFail.length > 0 ? ` (expected-fail: ${expectedFail.join(', ')})` : ''}`);
