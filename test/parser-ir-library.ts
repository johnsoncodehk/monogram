// Gate: each portable target's emitted file is a LIBRARY whose public tokenizer is usable from
// another module and owns its results.
//
//   TS   — imported as an ES module: tokenize() returns fresh caller-owned tokens; neither a
//          CST from parse() nor a createDoc() session notices interleaved tokenize() calls.
//   Go   — built as `package parser` inside a module and imported by a separate main package:
//          parser.Tokenize / parser.ParseWith; a caller-owned *CstBuilder is untouched by Tokenize;
//          malformed input yields a *SyntaxError; the package exports only its API. Each Doc owns
//          its tree: interleaved Docs / ParseWith calls never disturb another Doc's incremental
//          edit (≡ a fresh Doc, with reuse), and Docs used from concurrent goroutines (built
//          with the race detector when available) match the sequential results. Parser/lexer
//          state is per call / per Doc: no package-level mutable var, no lock, and every public
//          entry is reentrant from inside a consumer Builder's callback.
//   Rust — compiled with --crate-type lib and linked into a separate crate: parser::tokenize /
//          Doc; a Doc session with tokenize interleaved ≡ a fresh Doc after an edit; malformed
//          input panics with the lexer message (the crate's documented lexical error mechanism).
// Every target's token stream (kind/text/off/end/nl) is identical, and identical to the
// frozen lexer golden (type/span/newlineBefore). Missing go/rustc → logged + skipped.
//
//   node test/parser-ir-library.ts
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { goTarget } from '../src/targets/target-go.ts';
import { rustTarget } from '../src/targets/target-rust.ts';
import { goldenStream } from './golden-lexer.ts';
import calc from './fixtures/calc.ts';
import { scratchDir } from './scratch.ts';
import { cachedGoBuild, cachedRustc, RUSTC_LINTS } from './build-cache.ts';
import { QUICK } from './check-targets.ts';
import { cachedEmit } from './emit-cache.ts';
import type { PrattRule, RdRule, RuleIR, Step } from '../src/ir/parser-ir.ts';

let ok = 0, fail = 0;
const check = (label: string, cond: boolean, detail = '') => {
  if (cond) ok++;
  else { fail++; console.log(`  ✗ ${label}${detail ? ' — ' + detail : ''}`); }
};
const have = (cmd: string) => { try { execFileSync(cmd, ['version'], { stdio: 'pipe' }); return true; } catch { try { execFileSync(cmd, ['--version'], { stdio: 'pipe' }); return true; } catch { return false; } } };

const grammar = (await import('../typescript.ts')).default;
const A = 'function foo(a) { return a + 1; }\nfoo(`t${2}`);\nconst r = /x+/g;\n';
const B = 'let b = c / d\n++e;\n';
const EDIT = { start: A.indexOf('a + 1'), end: A.indexOf('a + 1') + 5, text: 'a * 2' };
const EDITED = A.slice(0, EDIT.start) + EDIT.text + A.slice(EDIT.end);
const BAD_LEX = 'let a = 1 # 2;';
// `null` cannot head a qualified type (the parser reads that leaf's source text), so NLL is
// rejected while NLL_OTHER, with the same token offsets, is accepted.
const NLL = 'let a: null.x = 1;';
const NLL_OTHER = 'let b: qqqq.x = 1;';
// `<` heads both type-argument continuations and the relational operator.
const LT_ACCEPT = ['a < b;', 'a < b >> c;', 'a < b > c;', 'f(a < b, c > d);', 'x = B<C>;'];
const badLex = goldenStream('typescript', BAD_LEX);
const refLexError = badLex !== undefined && 'error' in badLex ? badLex.error : '';
// ASCII-only samples, so a JSON string literal is also a valid Go and Rust string literal.
const lit = (s: string) => JSON.stringify(s);

type Tok5 = { kind: string; text: string; off: number; end: number; nl: boolean };
const five = (ts: { kind: string; text: string; off: number; end: number; nl: boolean }[]): Tok5[] =>
  ts.map(({ kind, text, off, end, nl }) => ({ kind, text, off, end, nl }));
const ref = (s: string): Tok5[] => {
  const g = goldenStream('typescript', s);
  if (g === undefined || !Array.isArray(g)) throw new Error(`no golden token stream for ${JSON.stringify(s)}`);
  return g.map(([kind, off, len, fl]) => ({ kind, text: s.slice(off, off + len), off, end: off + len, nl: (fl & 1) !== 0 }));
};
const json = (v: unknown) => JSON.stringify(v);
const dir = scratchDir('portable-library');

// ── TS ──
{
  const file = join(dir, 'parser.ts');
  writeFileSync(file, cachedEmit('typescript.ts', tsTarget.name, {}, () => emitParser(grammar, tsTarget)));
  const m = await import(file);
  const tA = m.tokenize(A);
  check('ts: tokenize ≡ lexer golden', json(five(tA)) === json(ref(A)));
  const t1 = m.tokenize(B), t2 = m.tokenize(B);
  check('ts: tokenize returns a fresh array of fresh objects', t1 !== t2 && t1.every((t: object, i: number) => t !== t2[i]));
  let tsErr = '';
  try { m.tokenize(BAD_LEX); } catch (e) { tsErr = (e as Error).message; }
  check('ts: tokenize throws the lexer error on malformed input', refLexError !== '' && tsErr === refLexError, `${tsErr} vs ${refLexError}`);
  const cst = m.parse(A);
  const before = json(cst);
  m.tokenize(B);
  check('ts: a parse() CST is unaffected by tokenize()', cst !== null && json(cst) === before);
  check('ts: parse() after tokenize(other) ≡ parse() alone', json(m.parse(A)) === before);
  const d = m.createDoc(A);
  m.tokenize(B);
  d.edit([EDIT]);
  m.tokenize(B);
  check('ts: createDoc edit with tokenize interleaved ≡ fresh parse', json(d.root()) === json(m.parse(EDITED)));
  // a Doc exists for a text that does not lex: no tree, and the lexer error tokenize reports
  const dBad = m.createDoc(BAD_LEX);
  const be = dBad.lexError();
  check('ts: createDoc of an unlexable text has no tree and its lexError()', dBad.root() === null && be !== null && be.message === refLexError && be.offset === BAD_LEX.indexOf('#') && d.lexError() === null, json(be));
}
// One parse at a time (TS): the parse state is the module's, so an entry called from a builder
// callback while a parse of the same module runs throws, before it touches that state; tokenize
// touches none of it and stays callable (the yaml check below). The module parses normally
// afterwards, also after a builder that throws.
{
  const file = join(dir, 'parser-rec.ts');
  writeFileSync(file, cachedEmit('typescript.ts', tsTarget.name, { recovery: true }, () => emitParser(grammar, tsTarget, { recovery: true })));
  const m = await import(file);
  const P = 'const a = 1;', Q = 'let b = [1, 2];', alone = json(m.parse(P)), aloneTotal = json(m.parseTotal(P, m.cstBuilder));
  const other = m.createDoc(Q), otherTotal = m.createTotalDoc(Q);
  const totalState = () => json([otherTotal.text(), otherTotal.tokens(), otherTotal.root(), otherTotal.errors()]), totalBefore = totalState();
  const cases: [string, string, (cb: () => void) => unknown][] = [
    ['parseWith, node() calls parse', 'parse', (cb) => m.parseWith(P, { ...m.cstBuilder, node: (...a: unknown[]) => { cb(); return m.cstBuilder.node(...a); } })],
    ['parseWith, leaf() calls parse', 'parse', (cb) => m.parseWith(P, { ...m.cstBuilder, leaf: (...a: unknown[]) => { cb(); return m.cstBuilder.leaf(...a); } })],
    ['createDoc, node() edits another document', 'edit', (cb) => m.createDoc(P, { builder: { ...m.cstBuilder, node: (...a: unknown[]) => { cb(); return m.cstBuilder.node(...a); } } })],
    ['parseWith, node() edits a total document', 'totalEdit', (cb) => m.parseWith(P, { ...m.cstBuilder, node: (...a: unknown[]) => { cb(); return m.cstBuilder.node(...a); } })],
    ['parseTotal, node() calls parseTotal', 'parseTotal', (cb) => m.parseTotal(P, { ...m.cstBuilder, node: (...a: unknown[]) => { cb(); return m.cstBuilder.node(...a); } })],
  ];
  const inner: Record<string, () => unknown> = {
    parse: () => m.parse(Q),
    edit: () => other.edit([{ start: 0, end: 3, text: 'var' }]),
    parseTotal: () => m.parseTotal(Q, m.cstBuilder),
    totalEdit: () => otherTotal.edit([{ start: 0, end: 3, text: 'var' }]),
  };
  for (const [label, nested, run] of cases) {
    let msg = '';
    try { run(inner[nested]!); } catch (e) { msg = (e as Error).message; }
    check(`ts: ${label}: throws`, msg.startsWith('parse re-entered from a builder callback'), msg || 'no error');
    check(`ts: ${label}: the module parses normally afterwards`, json(m.parse(P)) === alone && json(m.parseTotal(P, m.cstBuilder)) === aloneTotal);
  }
  check('ts: the refused nested edit left its document unchanged', other.text() === Q && json(other.root()) === json(m.parse(Q)));
  check('ts: the refused nested total-document edit left its text, tokens and tree as they were', totalState() === totalBefore, totalState());
  let boom = '';
  try { m.parseWith(P, { ...m.cstBuilder, node: () => { throw new Error('boom'); } }); } catch (e) { boom = (e as Error).message; }
  check('ts: after a builder that throws, the module parses normally', boom === 'boom' && json(m.parse(P)) === alone, boom);
}
// An indent grammar's token flags (a comment before the token, ...) belong to the parse's tokens: a
// builder that tokenizes another text in the middle of a parse gets the tree of a parse alone. The
// texts: the continuation line of `k: a` is a plain fold only when no comment flag stands before
// it, and most tokens of Z carry one.
{
  const file = join(dir, 'yaml.ts');
  const yaml = (await import('../yaml.ts')).default;
  writeFileSync(file, cachedEmit('yaml.ts', tsTarget.name, {}, () => emitParser(yaml, tsTarget)));
  const m = await import(file);
  const Z = 'a: 1 # c\nb: 2 # c\nc: 3 # c\n'.repeat(4);
  for (const Y of ['k: a\n  b\n', 'k: a\n  b\n  c\n']) {
    const alone = json(m.parse(Y));
    const b = { ...m.cstBuilder, node: (...a: unknown[]) => { m.tokenize(Z); return m.cstBuilder.node(...a); } };
    const mid = json(m.parseWith(Y, b));
    check(`ts: yaml ${json(Y)}: a builder that tokenizes mid-parse ≡ parse() alone`, alone !== 'null' && mid === alone, mid);
  }
}

// Which rules an indent grammar's documents reuse is computed from what their steps read (parser-ir.ts planSites), not from the
// grammar being one: a block whose steps read tokens is a site; one that reads the context word is a site whose key holds the word;
// one that reads another register of the parse around it, or takes a step the planner does not know, is refused (no grammar can
// state one with an indent section, so the step is put into the planned rules here).
{
  const { portableIR, planSites, rowIdOf } = await import('../src/ir/parser-ir.ts');
  const { keeper } = await import('../src/ir/kept.ts');
  const { readsOf } = await import('../src/ir/reads.ts');
  const api = await import('../src/api.ts');
  const { token, rule, defineGrammar, many, opt, plus, range, never, when, ctx } = api;
  const toy = (word: boolean) => {
    const Indent = token(never(), {}), Dedent = token(never(), {}), Newline = token(never(), {});
    const Word = token(plus(range('a', 'z')), { scope: 'variable.other' });
    const Item: ReturnType<typeof rule> = rule(() => [[Word, opt(word ? when('+deep', '!') : '!'), opt(':', Indent, Block, Dedent)]]);
    const Block: ReturnType<typeof rule> = rule(() => [[Item, many(Newline, Item)]]);
    const Doc = rule(() => [[Block], [word ? ctx({ deep: true }, '-', Block) : '-']]);
    return defineGrammar({ name: 'indenttoy', scopeName: 'source.indenttoy', tokens: { Indent, Dedent, Newline, Word }, prec: [], ...(word ? { params: { deep: false } } : {}), rules: { Doc, Item, Block }, entry: Doc, indent: { indentToken: 'Indent', dedentToken: 'Dedent', newlineToken: 'Newline' } });
  };
  const plain = portableIR(toy(false)), word = portableIR(toy(true));
  check('sites: an indent grammar whose steps read tokens is planned', rowIdOf(plain.sites!, 'Item') !== null && plain.sites!.word === false, json(plain.sites));
  check('sites: one whose steps read the context word has the word in its key', rowIdOf(word.sites!, 'Item') !== null && word.sites!.word === true, json(word.sites));
  // Each way an operator can depend on its left operand's form, alone, makes its rule read `node`: unnamed, a kept result would not hold it.
  {
    const base = { op: '=', lbp: 1, rbp: 1, requireAssignTarget: false, noUnaryLhs: false }, js = portableIR((await import('./fixtures/minijs.ts')).default), pratt = js.rules.find((r) => r.kind === 'pratt')!;
    const rest = { nudForm: undefined, binForm: undefined, prefix: [], postfix: [], leds: [], nudBrackets: [], nudSeqs: [], nudCapped: [], ledNames: [] };
    const readsNode = (o: object): boolean => { const x = readsOf({ ...js, rules: [{ ...pratt, ...rest, binary: [{ ...base, ...o }] } as typeof pratt] }).get(pratt.name)!; return x.inside.has('node') || x.before.has('node'); };
    check('reads: a plain operator reads no form', !readsNode({}), '');
    const readsPower = (capBp?: number): boolean => readsOf({ ...js, rules: [{ ...pratt, ...rest, binary: [], ledLbp: [], nudOrder: [{ kind: 'seq', index: 0, ...(capBp !== undefined ? { capBp } : {}) }] } as unknown as typeof pratt] }).get(pratt.name)!.before.has('power');
    check('reads: an arm that is a candidate only below a level reads the binding power asked for, another does not', readsPower(4) && !readsPower());
    for (const o of [{ requireAssignTarget: true }, { noUnaryLhs: true }, { operandsAt: true }, { assignTargetCtx: true }, { needCtx: 16 }, { accLeft: 16 }]) check(`reads: an operator with ${Object.keys(o)[0]} reads its left operand's form`, readsNode(o), '');
  }
  // A rule that reads the context word only in a lookahead's body: without the word in its key, a document kept `( no ; )` when `deep ` was
  // typed before its block, a text a fresh parse refuses.
  let look: ReturnType<typeof portableIR>;
  {
    const Word = token(plus(range('a', 'z')), { identifier: true, scope: 'variable.other' });
    const Item: ReturnType<typeof rule> = rule(() => [[api.not([when('+deep', 'no'), ';']), Word, ';'], ['(', many(Item), ')']]);
    const Block = rule(() => [['{', many(Item), '}'], ['deep', '{', ctx({ deep: true }, many(Item)), '}']]);
    const Doc = rule(() => [[Block]]);
    look = portableIR(defineGrammar({ name: 'lookword', scopeName: 'source.lookword', tokens: { Word }, prec: [], params: { deep: false }, rules: { Doc, Item, Block }, entry: Doc }));
    check('sites: a rule that reads the context word only in a lookahead has the word in its key', rowIdOf(look.sites!, 'Item') !== null && look.sites!.word === true, json(look.sites));
  }
  // A parameter no step sets has one value for the whole parse: what depends on it needs no word in its key, and is no reason to refuse.
  {
    const Word = token(plus(range('a', 'z')), { identifier: true, scope: 'variable.other' });
    const E: ReturnType<typeof rule> = rule(() => [['(', E, ')'], ['(', E, ')', '!', Word], [when('+wide', 'new'), Word], [Word]]);
    let got = ''; try { got = `${portableIR(defineGrammar({ name: 'oneword', scopeName: 'source.oneword', tokens: { Word }, prec: [], params: { wide: false }, rules: { E }, entry: E })).kept.length} results kept`; } catch (e) { got = (e as Error).message; }
    check('kept: a grammar that reads a parameter no step sets is planned', /^[1-9]\d* results kept$/.test(got), got);
  }
  // Every result a parse keeps holds what it was computed from (src/ir/kept.ts). Each defect a document once had is put back here: the plan is refused.
  {
    const { checkKept, KEPT } = await import('../src/ir/kept.ts');
    // A mark of a kept thing that nobody asked about does not compile (Kept): the generator has no other way to make one.
    // @ts-expect-error
    const site: Step = { t: 'rule', name: 'Item', site: 1 };
    // @ts-expect-error
    const failure: Step = { t: 'star', step: site, fmemo: 0 };
    void failure;
    type Kept = typeof KEPT; type IR = ReturnType<typeof portableIR>;
    const no = (store: keyof Kept, at: 'before' | 'inside', input: string): Kept => ({ ...KEPT, [store]: { ...KEPT[store], [at]: { ...KEPT[store][at], [input]: null } } });
    const refused = (what: string, ir: IR, kept: Kept, said: RegExp): void => { let e = ''; try { checkKept(ir, kept); } catch (x) { e = (x as Error).message; } check(`kept: refused: ${what}`, said.test(e), e || 'not refused'); };
    const ts = portableIR(grammar), html = portableIR((await import('../html.ts')).default), targets = portableIR((await import('./fixtures/patterncalc.ts')).default);
    refused('rows without the context word in their key, read in a lookahead', { ...look, sites: { ...look.sites!, word: false } }, KEPT, /: rows .* keeps Item, which reads the context word/);
    refused('failures without the context word', ts, no('failmemo', 'before', 'word'), /: failmemo .* reads the context word/);
    refused('failures without the slash demands', ts, no('failmemo', 'before', 'demands'), /: failmemo .* reads the slash forms/);
    refused('failures without the element name', html, no('failmemo', 'before', 'name'), /: failmemo .* reads the inherited element-name/);
    refused('rows without the line break before their first token', ts, no('rows', 'before', 'line'), /: rows .* keeps TypeMember, which reads the line break/);
    refused('a broken text\'s tree over an edit that changes a text the parse reads', ts, no('tree', 'inside', 'text'), /: tree .* reads a token's text/);
    refused('rows without the levels', ts, no('rows', 'before', 'levels'), /: rows .* reads the levels left/);
    refused('kept ends without the levels', portableIR((await import('./fixtures/picklevels.ts')).default), no('picks', 'before', 'levels'), /: picks .* reads the levels left/);
    // (a body inside an arm that sets or reads the arm's assignment-target state: planFailMemo leaves such a body out)
    const steps: Step[] = [];
    const find = (x: unknown): void => { if (typeof x !== 'object' || x === null) return; const y = x as Step; if ((y.t === 'star' || y.t === 'opt' || y.t === 'sep') && JSON.stringify(x).includes('"acc":')) steps.push(y); Object.values(x).forEach(find); };
    targets.rules.forEach(find);
    refused('a failure inside an arm that reads assignment targets', { ...targets, kept: [...targets.kept, { store: 'failmemo', body: { name: 'a body', steps: steps.slice(0, 1), inner: true } }] }, KEPT, /: failmemo .* reads the form of the node before it/);
  }
  // What a call leaves behind for the frame around it (src/ir/leaves.ts): an operator rule's arm that ends in a block of statements reads, once its
  // steps are done, what a statement parsed last would have left and an adopted one would not. The plan as it stands has no such place.
  {
    const { leftBySites } = await import('../src/ir/leaves.ts'), { nudBody } = await import('../src/ir/parser-ir.ts');
    const ts = portableIR(grammar);
    const left = (change: (expr: PrattRule, arm: number, rules: RuleIR[]) => void): string => {
      const rules = structuredClone(ts.rules), expr = rules.find((r): r is PrattRule => r.kind === 'pratt' && r.name === 'Expr')!, body = (r: PrattRule, i: number): Step[] | null => { const a = r.nudOrder[i]!; return a.kind === 'seq' || a.kind === 'bracket' || a.kind === 'capped' ? nudBody(r, a) : null; };
      const arm = expr.nudOrder.findIndex((a, i) => a.kind === 'bracket' && JSON.stringify(body(expr, i)!.at(-1)).includes('"Block"'));
      change(expr, arm, rules);
      return json([...leftBySites(rules, ts.lookaheads, body)]);
    };
    const same = left(() => {}); check('left: no rule with rows leaves what is read behind it', same === '[]', same);
    const capped = left((e, i) => { e.nudBracketCapsFromTail[(e.nudOrder[i] as { index: number }).index] = true; }); check('left: an arm that takes its cap from a block', /"Stmt","leaves its operand's capped to /.test(capped), capped);
    const form = left((e, i) => { (e.nudForm ??= [])[i] = { k: 'unit' }; }); check('left: an arm that takes its form from a block', /"Stmt","leaves its operand's form to /.test(form), form);
    const cut = left((e, i, rules) => { (e.nudCut ??= []).push({ arm: i, keys: [] } as never); (rules.find((r) => r.name === 'Stmt') as RdRule).alts[0]!.push({ t: 'cut', test: { t: 'adjacent' }, ahead: [] }); }); check('left: a commit point around a block whose statements have one', /"Stmt","leaves the commit flag to /.test(cut), cut);
  }
  for (const [what, step] of [['the element-name register', { t: 'mkTest', op: 'same' }], ['a step it does not know', { t: 'column' }]] as const) {
    const rules = structuredClone(plain.rules);
    (rules.find((r) => r.name === 'Block') as unknown as { alts: unknown[][] }).alts[0]!.unshift(step);
    const got = planSites(rules, null, null, 'Doc', readsOf({ ...plain, rules }), keeper().keep);
    check(`sites: an indent grammar whose block reads ${what} is refused`, got !== null && got.rules.length === 0 && got.refused.some((x) => x.rule === 'Item'), json(got));
  }
}

// ── Go ──
if (!have('go')) console.log('  go: (toolchain not found — skipped)');
else {
  const gdir = join(dir, 'go');
  mkdirSync(join(gdir, 'parser'), { recursive: true });
  writeFileSync(join(gdir, 'go.mod'), 'module consumer\n\ngo 1.21\n');
  const goSrc = cachedEmit('typescript.ts', goTarget.name, {}, () => emitParser(grammar, goTarget));
  writeFileSync(join(gdir, 'parser', 'parser.go'), goSrc);
  // The exported surface is the tokenizer, the Doc/builder API and the tables a custom
  // Builder needs — no generated rule helper or lexer constant.
  const GO_API = new Set(['Tokenize', 'Token', 'SyntaxError', 'LexError', 'Error', 'Tok', 'Node', 'Edit', 'Align', 'Doc', 'NewDoc', 'DocWith', 'NewDocWith', 'Document',
    'SetValidate', 'Text', 'Root', 'Tree', 'Builder', 'Shifter', 'CstBuilder', 'SlimBuilder', 'SlimNode', 'Checkpoint', 'Restore', 'Leaf', 'Finish', 'SpanOf', 'HeadSpan', 'Shift',
    'ParseWith', 'LeafType', 'CstJSONWith', 'SlimJSONWith', 'CstJSON', 'TT_NAMES', 'RULE_NAMES',
    // A builder that keeps the engine's buffers between parses (Rust: Builder::workspace_mut, Workspace).
    'Workspace', 'WorkspaceOwner']);
  const exported = [...goSrc.matchAll(/^(?:func (?:\([^)]*\) )?|type |var |const )([A-Z]\w*)/gm)].map((x) => x[1]!);
  const extra = [...new Set(exported.filter((x) => !GO_API.has(x)))];
  check('go: package parser exports only its API', extra.length === 0, extra.slice(0, 12).join(' '));
  // Parser/lexer state lives on a per-call engine (a Doc owns its own): the only package-level
  // vars are read-only tables, and nothing is serialized behind a lock.
  const GO_TABLE = /^(?:_|RULE_NAMES|TT_NAMES|kindStr|_lids|_lidFirstBits|_flowD|_tokenSets|_divT|_divK|_rxT|_phK|_mem|_pav|lex(?:First|Cont|Units)\w+|relexUnits\d+|(?:atom|bin|pre|post|row)_\w+)$/;
  const pkgVars = [...goSrc.matchAll(/^var (\w+)/gm)].map((x) => x[1]!).filter((x) => !GO_TABLE.test(x));
  check('go: no package-level mutable parser/lexer state', pkgVars.length === 0 && !/^var \($/m.test(goSrc), pkgVars.slice(0, 12).join(' '));
  check('go: package parser does not import sync', !/^\s*"sync"$/m.test(goSrc));
  // The quick tier (CHECK_QUICK=1) runs the source checks above and leaves the build and run
  // below to `--changed` and CI.
  if (QUICK) console.log('  go: build and run: not in the quick sample');
  else {
    writeFileSync(join(gdir, 'main.go'), `package main

import (
\t"encoding/json"
\t"errors"
\t"os"
\t"reflect"
\t"strings"
\t"sync"
\t"sync/atomic"

\t"consumer/parser"
)

func main() {
\tb := &parser.CstBuilder{}
\th, err := parser.ParseWith(${lit(A)}, b)
\tnodes := append([]parser.Node(nil), b.Nodes...)
\tkids := append([]int32(nil), b.Kids...)
\tt1, _ := parser.Tokenize(${lit(B)})
\tt1[0].Text = "MUTATED"
\tt2, _ := parser.Tokenize(${lit(B)})
\tbad, lexErr := parser.Tokenize(${lit(BAD_LEX)})
\tvar le *parser.SyntaxError
\tlexMsg, lexOff := "", -1
\tif errors.As(lexErr, &le) { lexMsg, lexOff = le.Message, le.Offset }
\ttA, _ := parser.Tokenize(${lit(A)})
\tunchanged := reflect.DeepEqual(nodes, b.Nodes) && reflect.DeepEqual(kids, b.Kids)
\tb2 := &parser.CstBuilder{}
\th2, err2 := parser.ParseWith(${lit(A)}, b2)
\tsame := h == h2 && err2 == nil && reflect.DeepEqual(b.Nodes, b2.Nodes) && reflect.DeepEqual(b.Kids, b2.Kids)
\tbig := strings.Repeat("let q = [1, 2, 3];\\n", 40)
\tbigEdit := []parser.Edit{{Start: len(big), End: len(big), Text: "let w = 2;\\n"}}
\taEdit := []parser.Edit{{Start: ${EDIT.start}, End: ${EDIT.end}, Text: ${lit(EDIT.text)}}}
\tdA := parser.NewDoc(${lit(A)})
\tdBig := parser.NewDoc(big)
\tparser.ParseWith(${lit(B)}, &parser.CstBuilder{})
\tcb := &parser.CstBuilder{}
\tdC := parser.NewDocWith(${lit(A)}, cb).(*parser.Doc)
\tdA.Edit(aEdit)
\tdBig.Edit(bigEdit)
\twantA := parser.NewDoc(${lit(EDITED)}).CstJSON()
\twantBig := parser.NewDoc(big + "let w = 2;\\n").CstJSON()
\tisoA := dA.CstJSON() == wantA && dA.Align().Reused > 0
\tisoBig := dBig.CstJSON() == wantBig && dBig.Align().Reused > 0
\townB := len(cb.Nodes) > 0 && dC.CstJSON() == parser.NewDoc(${lit(A)}).CstJSON()
\tdNull := parser.NewDoc(${lit(NLL)})
\tparser.ParseWith(${lit(NLL_OTHER)}, &parser.CstBuilder{})
\tdNull.Edit([]parser.Edit{{Start: ${NLL.length}, End: ${NLL.length}, Text: " "}})
\townSrc := dNull.Root() < 0 && parser.NewDoc(${lit(NLL + ' ')}).Root() < 0 && parser.NewDoc(${lit(NLL_OTHER + ' ')}).Root() >= 0
\tvar badDocs []any
\tfor _, bd := range []parser.Document{parser.NewDoc(${lit(BAD_LEX)}), parser.NewDocWith(${lit(BAD_LEX)}, &parser.SlimBuilder{})} {
\t\tif e := bd.LexError(); e != nil && bd.Root() < 0 { badDocs = append(badDocs, map[string]any{"msg": e.Message, "off": e.Offset}) }
\t}
\tbadDocs = append(badDocs, dA.LexError() == nil)
\tvar wg sync.WaitGroup
\tvar badConc atomic.Int32
\tfor g := 0; g < 8; g++ {
\t\twg.Add(1)
\t\tgo func(g int) {
\t\t\tdefer wg.Done()
\t\t\tfor i := 0; i < 25; i++ {
\t\t\t\tif (g+i)%2 == 0 {
\t\t\t\t\td := parser.NewDoc(${lit(A)}); d.Edit(aEdit)
\t\t\t\t\tif d.CstJSON() != wantA { badConc.Add(1) }
\t\t\t\t} else {
\t\t\t\t\td := parser.NewDoc(big); d.Edit(bigEdit)
\t\t\t\t\tif d.CstJSON() != wantBig { badConc.Add(1) }
\t\t\t\t}
\t\t\t\tparser.Tokenize(${lit(B)})
\t\t\t\tparser.ParseWith(${lit(B)}, &parser.CstBuilder{})
\t\t\t}
\t\t}(g)
\t}
\twg.Wait()
\tvar ltRejected []string
\tfor _, s := range []string{${LT_ACCEPT.map(lit).join(', ')}} {
\t\tif _, err := parser.ParseWith(s, &parser.SlimBuilder{}); err != nil { ltRejected = append(ltRejected, s) }
\t}
\tjson.NewEncoder(os.Stdout).Encode(map[string]any{"ltRejected": ltRejected, "ok": err == nil, "unchanged": unchanged, "same": same, "tokensA": tA, "tokensB": t2, "badNil": bad == nil, "lexMsg": lexMsg, "lexOff": lexOff,
\t\t"isoA": isoA, "isoBig": isoBig, "ownB": ownB, "ownSrc": ownSrc, "badConc": badConc.Load(), "badDocs": badDocs})
}
`);
    try {
      let race = true;
      try { cachedGoBuild(['-race', '-o', 'consumer', '.'], { cwd: gdir }); }
      catch { race = false; cachedGoBuild(['-o', 'consumer', '.'], { cwd: gdir }); }
      const out = JSON.parse(execFileSync(join(gdir, 'consumer'), { encoding: 'utf8' }));
      const lower = (ts: { Kind: string; Text: string; Off: number; End: number; Nl: boolean }[]) =>
        ts.map((t) => ({ kind: t.Kind, text: t.Text, off: t.Off, end: t.End, nl: t.Nl }));
      check('go: external package builds against parser.Tokenize / parser.ParseWith', out.ok === true);
      check('go: a Builder parse (parserW) leaves a failed type-argument `<` to the comparison', out.ltRejected === null, json(out.ltRejected));
      check('go: Tokenize ≡ lexer golden', json(lower(out.tokensA)) === json(ref(A)));
      check('go: a mutated Tokenize result does not leak into the next call', json(lower(out.tokensB)) === json(ref(B)));
      check('go: a caller-owned CstBuilder is untouched by Tokenize', out.unchanged === true);
      check('go: ParseWith after Tokenize(other) ≡ ParseWith alone', out.same === true);
      check('go: Tokenize returns a *SyntaxError (nil tokens) on malformed input', out.badNil === true && out.lexMsg === refLexError && out.lexOff === BAD_LEX.indexOf('#'), `${out.lexMsg} @${out.lexOff}`);
      check('go: a Doc edit after other Docs / ParseWith ≡ a fresh Doc, with reuse', out.isoA === true && out.isoBig === true);
      check('go: NewDocWith(*CstBuilder) builds its tree into that builder', out.ownB === true);
      check('go: a Doc reparsing after a rejected text reads its own source, not the last parsed one', out.ownSrc === true);
      const badDoc = { msg: refLexError, off: BAD_LEX.indexOf('#') };
      check('go: NewDoc / NewDocWith of an unlexable text have no tree and their LexError()', json(out.badDocs) === json([badDoc, badDoc, true]), json(out.badDocs));
      check(`go: Docs on concurrent goroutines ≡ sequential results (race detector ${race ? 'on' : 'unavailable'})`, out.badConc === 0, `${out.badConc} mismatches`);
    } catch (e) {
      check('go: external package builds and runs', false, String((e as { stderr?: Buffer }).stderr ?? e).slice(0, 800));
    }
    // A consumer Builder that calls back into the package from Leaf, under ParseWith and under a
    // DocWith edit: every public entry must run independently of the parse in progress, and the
    // outer tree must equal the same builder's tree without the nested calls.
    mkdirSync(join(gdir, 'reenter'));
    writeFileSync(join(gdir, 'reenter', 'main.go'), `package main

import (
\t"encoding/json"
\t"os"
\t"reflect"

\t"consumer/parser"
)

var (
\twantTok  []parser.Token
\twantA0   string
\twantA    string
\taEdit    = []parser.Edit{{Start: ${EDIT.start}, End: ${EDIT.end}, Text: ${lit(EDIT.text)}}}
\tnested   int
\tbadNest  int
)

type reBuilder struct{ *parser.CstBuilder }

func (r reBuilder) Leaf(scratch *[]int32, ttId uint16, tokIdx, off, end uint32) bool {
\tif nested < 6 {
\t\tnested++
\t\tif t, _ := parser.Tokenize(${lit(B)}); !reflect.DeepEqual(t, wantTok) { badNest++ }
\t\tcb := &parser.CstBuilder{}
\t\tif h, err := parser.ParseWith(${lit(A)}, cb); err != nil || parser.CstJSONWith(cb, h) != wantA0 { badNest++ }
\t\td := parser.NewDoc(${lit(A)}); d.Edit(aEdit)
\t\tif d.CstJSON() != wantA { badNest++ }
\t}
\treturn r.CstBuilder.Leaf(scratch, ttId, tokIdx, off, end)
}

func main() {
\twantTok, _ = parser.Tokenize(${lit(B)})
\tcb := &parser.CstBuilder{}
\th, _ := parser.ParseWith(${lit(A)}, cb)
\twantA0 = parser.CstJSONWith(cb, h)
\twantA = parser.NewDoc(${lit(EDITED)}).CstJSON()
\tnested = 6
\tref := reBuilder{&parser.CstBuilder{}}
\thRef, errRef := parser.ParseWith(${lit(A)}, ref)
\tnested = 0
\trb := reBuilder{&parser.CstBuilder{}}
\th1, err1 := parser.ParseWith(${lit(A)}, rb)
\touter := err1 == nil && errRef == nil && h1 == hRef && reflect.DeepEqual(rb.Nodes, ref.Nodes) && reflect.DeepEqual(rb.Kids, ref.Kids)
\tnParse := nested
\tnested = 6
\trefB := reBuilder{&parser.CstBuilder{}}
\trefD := parser.NewDocWith(${lit(A)}, refB)
\trefD.Edit(aEdit)
\tnested = 0
\tdwB := reBuilder{&parser.CstBuilder{}}
\tdw := parser.NewDocWith(${lit(A)}, dwB)
\tnested = 0
\tdw.Edit(aEdit)
\tdocOk := dw.Root() >= 0 && dw.Root() == refD.Root() && dw.Align().Reused > 0 && reflect.DeepEqual(dwB.Nodes, refB.Nodes) && reflect.DeepEqual(dwB.Kids, refB.Kids)
\tjson.NewEncoder(os.Stdout).Encode(map[string]any{"outer": outer, "docOk": docOk, "nParse": nParse, "nEdit": nested, "bad": badNest})
}
`);
    try {
      let race = true;
      try { cachedGoBuild(['-race', '-o', 'reenter-consumer', './reenter'], { cwd: gdir }); }
      catch { race = false; cachedGoBuild(['-o', 'reenter-consumer', './reenter'], { cwd: gdir }); }
      const out = JSON.parse(execFileSync(join(gdir, 'reenter-consumer'), { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }));
      check(`go: Tokenize / ParseWith / NewDoc+Edit from inside a Builder callback ≡ standalone (race detector ${race ? 'on' : 'unavailable'})`,
        out.outer === true && out.docOk === true && out.nParse > 0 && out.nEdit > 0 && out.bad === 0, json(out));
    } catch (e) {
      const err = e as { stderr?: Buffer; signal?: string };
      check('go: public entries are reentrant from a Builder callback', false, (err.signal ? `killed by ${err.signal}; ` : '') + String(err.stderr ?? e).slice(0, 400));
    }
  }
}

// ── Rust ──
if (!have('rustc')) console.log('  rust: (toolchain not found — skipped)');
else if (QUICK) console.log('  rust: build and run: not in the quick sample');
else {
  const rdir = join(dir, 'rust');
  mkdirSync(rdir);
  writeFileSync(join(rdir, 'parser.rs'), cachedEmit('typescript.ts', rustTarget.name, {}, () => emitParser(grammar, rustTarget)));
  writeFileSync(join(rdir, 'main.rs'), `use parser::{tokenize, Doc, Edit, Token};

fn toks_json(t: &[Token]) -> String {
    let items: Vec<String> = t.iter().map(|t| format!("{{\\"kind\\":{:?},\\"text\\":{:?},\\"off\\":{},\\"end\\":{},\\"nl\\":{}}}", t.kind, t.text, t.off, t.end, t.nl)).collect();
    format!("[{}]", items.join(","))
}

fn main() {
    let a = ${lit(A)};
    let b = ${lit(B)};
    let mut d: Doc = Doc::new(a.to_string());
    let before = d.cst_json();
    let mut t1 = tokenize(b).unwrap();
    t1.clear();
    let t2 = tokenize(b).unwrap();
    let unchanged = before.is_some() && d.cst_json() == before;
    d.edit(&[Edit { start: ${EDIT.start}, end: ${EDIT.end}, text: ${lit(EDIT.text)}.to_string() }]);
    let _ = tokenize(b);
    let fresh: Doc = Doc::new(${lit(EDITED)}.to_string());
    let edit_eq = d.cst_json().is_some() && d.cst_json() == fresh.cst_json();
    let lex_msg = match tokenize(${lit(BAD_LEX)}) { Ok(_) => String::new(), Err(e) => e.message };
    let after_panic = toks_json(&tokenize(b).unwrap());
    let bad: Doc = Doc::new(${lit(BAD_LEX)}.to_string());
    let bad_doc = match bad.lex_error() { Some(e) if bad.root_handle().is_none() && d.lex_error().is_none() => format!("{{\\"msg\\":{:?},\\"off\\":{}}}", e.message, e.offset), _ => "null".to_string() };
    println!("{{\\"unchanged\\":{},\\"editEq\\":{},\\"tokensA\\":{},\\"tokensB\\":{},\\"lexMsg\\":{:?},\\"afterPanic\\":{},\\"badDoc\\":{}}}", unchanged, edit_eq, toks_json(&tokenize(a).unwrap()), toks_json(&t2), lex_msg, after_panic, bad_doc);
}
`);
  try {
    cachedRustc([...RUSTC_LINTS, '--crate-type', 'lib', '--crate-name', 'parser', 'parser.rs'], { cwd: rdir, stdio: 'pipe' });
    cachedRustc(['--edition', '2021', 'main.rs', '--extern', 'parser=libparser.rlib', '-o', 'consumer'], { cwd: rdir, stdio: 'pipe' });
    const out = JSON.parse(execFileSync(join(rdir, 'consumer'), { encoding: 'utf8' }));
    check('rust: external crate links against parser::tokenize / parser::Doc', true);
    check('rust: tokenize ≡ lexer golden', json(out.tokensA) === json(ref(A)));
    check('rust: tokenize returns an independent Vec', json(out.tokensB) === json(ref(B)));
    check('rust: a Doc is untouched by tokenize', out.unchanged === true);
    check('rust: Doc edit with tokenize interleaved ≡ fresh Doc', out.editEq === true);
    check('rust: tokenize returns Err(SyntaxError) with the lexer message on malformed input', out.lexMsg === refLexError, out.lexMsg);
    check('rust: tokenize works after a lexer error', json(out.afterPanic) === json(ref(B)));
    check('rust: Doc::new of an unlexable text has no tree and its lex_error()', json(out.badDoc) === json({ msg: refLexError, off: BAD_LEX.indexOf('#') }), json(out.badDoc));
  } catch (e) {
    check('rust: library crate builds, links and runs', false, String((e as { stderr?: Buffer }).stderr ?? e).slice(0, 800));
  }
}

// ── The documented examples (docs/TARGETS.md "Documents and total parsing, from outside") ──
// Each is a whole program compiled against the emitted file from outside it: a signature or a call the page gets wrong
// does not compile, or prints something else than its own comments say.
{
  const xdir = join(dir, 'documents');
  mkdirSync(join(xdir, 'parser'), { recursive: true });
  const page = readFileSync('docs/TARGETS.md', 'utf8');
  const fixtures = { ts: 'test/documented/documents.ts', go: 'test/fixtures/documents.go', rust: 'test/fixtures/documents.rs' };
  for (const [fence, path] of Object.entries(fixtures)) check(`docs/TARGETS.md holds ${path} verbatim`, page.includes(`\`\`\`${fence}\n${readFileSync(path, 'utf8')}\`\`\`\n`));
  const emitted = (target: typeof tsTarget) => cachedEmit('test/fixtures/calc.ts', target.name, { recovery: true }, () => emitParser(calc, target, { recovery: true }));
  const prints = (lang: string, run: () => string, want: string[]) => {
    try {
      const got = run().trimEnd();
      check(`${lang}: the documents example prints what it says`, got === want.join('\n'), JSON.stringify(got));
    } catch (e) {
      check(`${lang}: the documents example builds and runs`, false, String((e as { stderr?: unknown }).stderr ?? e).slice(0, 800));
    }
  };
  writeFileSync(join(xdir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(xdir, 'parser.ts'), emitted(tsTarget));
  copyFileSync(fixtures.ts, join(xdir, 'documents.ts'));
  prints('ts', () => execFileSync(process.execPath, ['documents.ts'], { cwd: xdir, encoding: 'utf8', timeout: 30_000 }), ['let sum = 2 + b;', '16', 'null null', 'true 1 8']);
  if (!have('go')) console.log('  go: (toolchain not found — skipped)');
  else if (!QUICK) {
    writeFileSync(join(xdir, 'go.mod'), 'module consumer\n\ngo 1.21\n');
    writeFileSync(join(xdir, 'parser', 'parser.go'), emitted(goTarget));
    copyFileSync(fixtures.go, join(xdir, 'main.go'));
    prints('go', () => { cachedGoBuild(['-o', 'documents-go', '.'], { cwd: xdir }); return execFileSync(join(xdir, 'documents-go'), { encoding: 'utf8', timeout: 30_000 }); },
      ['let sum = 2 + b;', 'true', '-1 <nil>', 'true true 1 8 true']);
  }
  if (have('rustc') && !QUICK) {
    writeFileSync(join(xdir, 'parser.rs'), emitted(rustTarget));
    copyFileSync(fixtures.rust, join(xdir, 'documents.rs'));
    prints('rust', () => {
      cachedRustc([...RUSTC_LINTS, '--crate-type', 'lib', '--crate-name', 'parser', 'parser.rs'], { cwd: xdir, stdio: 'pipe' });
      cachedRustc(['--edition', '2021', 'documents.rs', '--extern', 'parser=libparser.rlib', '-o', 'documents-rs'], { cwd: xdir, stdio: 'pipe' });
      return execFileSync(join(xdir, 'documents-rs'), { encoding: 'utf8', timeout: 30_000 });
    }, ['let sum = 2 + b;', 'true', 'None None', 'true 1 8 true']);
  }
}

console.log(`\n${ok}/${ok + fail} portable-library checks pass${fail ? '' : ' ✓'}`);
if (fail) process.exit(1);
