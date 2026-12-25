// Gate class of the portable targets (test/portable-harness.ts): EDITED ≡ FRESH. In every target,
// a Doc edited by exhaustive one-character edits (template holes, regex attempts, reads past a
// token's end, element regions) and by the edit sessions below gives a fresh parse's verdict and
// CST, its relexed stream aligns with the old one as the oracle lexer's does, and the fast
// (unvalidated) session reports what the validated one does. The total document (the emit option
// `recovery`: createTotalDoc, a document of any text) after the same one-character edits, the edits
// that introduce, remove and edit inside each kind of unterminated token, and a typing trace: its
// tokens and lexer diagnostics ≡ a fresh total lex's, in every target alike.
import { slashFormsOf } from '../src/grammar/grammar-analysis.ts';
import type { Grammar } from '../src/grammar/types.ts';
import { compileTokenizer, lexSpecOf } from '../src/interpreter/lexer.ts';
import { HOLE_EDIT_DOCS, LOOK_EDIT_DOCS } from './relex-edit-docs.ts';
import { CTX_DOCS, ctxEdits } from './context-cases.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { CASES } from './portable-cases.ts';
import { applyEdits, cstInOracleForm, finish, gate, prepareAll, selectedCases, utf16Offsets, TMP, type Align, type DiagRow, type EditBatch, type Runner, type Total, type TotalState, type TsLib } from './portable-harness.ts';
import { emitParser } from '../src/targets/target.ts';
import { tsTarget } from '../src/targets/target-ts.ts';
import { QUICK } from './check-targets.ts';
import { hasMend } from '../src/ir/mend-family.ts';
import { hasCut } from '../src/ir/lex-family.ts';
import { DEPTH_LIMIT, portableIR } from '../src/ir/parser-ir.ts';
const QUICK_EDIT_STRIDE = 3;
// The depth of the DEEP session's tree (the calc grammar's).
const DEEP = 100_000;


// fl: the flags beyond nl an indent grammar's tokens carry (comment 2, multi-line flow 4), which its
// parser reads: the alignment compares them as the engine's does (relex-family.ts relexAlign).
type AlignMeta = { kind: string; off: number; end: number; nl: boolean; fl: number };
// The oracle lexer is compiled once per grammar, and the oracle's alignment of an edit is computed
// once for all the runners that are compared with it (a lexer error is cached and thrown again).
const tokenizers = new WeakMap<Grammar, ReturnType<typeof compileTokenizer>>();
const oracleToks = (g: Grammar, src: string): AlignMeta[] => {
  let tokenize = tokenizers.get(g);
  if (!tokenize) tokenizers.set(g, (tokenize = compileTokenizer(lexSpecOf(g))));
  return tokenize(src).map((t) => ({ kind: t.type, off: t.offset, end: t.offset + t.text.length, nl: t.newlineBefore, fl: (t.commentBefore ? 2 : 0) | (t.multilineFlowBefore ? 4 : 0) }));
};
const aligns = new WeakMap<Grammar, Map<string, { align: Align } | { error: unknown }>>();
// adj: the grammar has an `adjacent` test, which reads the gap before a token: an unchanged suffix
// token keeps that gap too (relex-family.ts relexAlign).
const glued = (toks: AlignMeta[], i: number): boolean => i > 0 && toks[i].off === toks[i - 1].end;
const computeAlign = (oldText: string, oldToks: AlignMeta[], newText: string, newToks: AlignMeta[], adj: boolean): Align => {
  const oldN = oldToks.length, newN = newToks.length;
  let prefix = 0;
  while (prefix < oldN && prefix < newN) {
    const o = oldToks[prefix], n = newToks[prefix];
    if (o.kind !== n.kind || o.off !== n.off || o.end !== n.end || o.nl !== n.nl || o.fl !== n.fl) break;
    if (oldText.slice(o.off, o.end) !== newText.slice(n.off, n.end)) break;
    prefix++;
  }
  const delta = newText.length - oldText.length;
  const minN = Math.min(oldN, newN);
  let suffix = 0;
  while (prefix + suffix < minN) {
    const o = oldToks[oldN - 1 - suffix], n = newToks[newN - 1 - suffix];
    if (o.kind !== n.kind || o.nl !== n.nl || o.fl !== n.fl || n.off !== o.off + delta || n.end !== o.end + delta) break;
    if (adj && glued(oldToks, oldN - 1 - suffix) !== glued(newToks, newN - 1 - suffix)) break;
    if (oldText.slice(o.off, o.end) !== newText.slice(n.off, n.end)) break;
    suffix++;
  }
  return { oldN, newN, prefix, suffix };
};
const expectAlign = (g: Grammar, init: string, batches: EditBatch[]): Align => {
  let memo = aligns.get(g);
  if (!memo) aligns.set(g, (memo = new Map()));
  const key = JSON.stringify([init, batches]);
  let hit = memo.get(key);
  if (!hit) {
    try { hit = { align: computeExpectAlign(g, init, batches) }; } catch (error) { hit = { error }; }
    memo.set(key, hit);
  }
  if ('error' in hit) throw hit.error;
  return { ...hit.align };
};
const computeExpectAlign = (g: Grammar, init: string, batches: EditBatch[]): Align => {
  const text = applyEdits(init, batches);
  // (a text that does not lex has no tokens: the document's are those of the last one before it that did)
  let k = batches.length - 1, oldText = applyEdits(init, batches.slice(0, k)), oldToks: AlignMeta[] | null = null;
  while (oldToks === null) {
    try { oldToks = oracleToks(g, oldText); } catch (error) { if (k === 0) throw error; oldText = applyEdits(init, batches.slice(0, --k)); }
  }
  return computeAlign(oldText, oldToks, text, oracleToks(g, text), JSON.stringify(g.rules).includes('"type":"adjacent"'));
};

type EditScenario = {
  init: string;
  batches: EditBatch[];
  large?: boolean;
  maxRelexed?: number;
  fullRelex?: boolean;
  /** Minimum reused top-level kids (tree reuse) — all targets. */
  minReused?: number;
  /** Exact reused count — all targets. */
  reused?: number;
  /** Reused must be strictly less than this (lookahead / ext gate) — all targets. */
  maxReused?: number;
  /** Assert treeEq, and the tree a caller reads (or none) ≡ a fresh parse's, after every cumulative batch prefix. */
  longSession?: boolean;
};
// Statements nested in one function: an edit in one of them re-parses that one (and the nodes around it).
const nestLets = (n: number): string => Array.from({ length: n }, (_, i) => `  let v${i} = g(${i});\n`).join('');
const nestFnInit = `function f() {\n${nestLets(30)}}\nh();\n`;
const nestClassInit = `class C {\n${Array.from({ length: 20 }, (_, i) => `  m${i}() { a; b; }\n`).join('')}}\nh();\n`;
const nestSwitchInit = `switch (k) {\n${Array.from({ length: 20 }, (_, i) => `  case ${i}: p(${i}); break;\n`).join('')}}\nh();\n`;
const NEST_SCENARIOS: EditScenario[] = [
  // An edit inside one nested statement / class member / switch case: the others are reused.
  { init: nestFnInit, batches: [[[nestFnInit.indexOf('g(15)') + 2, nestFnInit.indexOf('g(15)') + 4, '7']]], minReused: 29 },
  { init: nestClassInit, batches: [[[nestClassInit.indexOf('m10() { a') + 8, nestClassInit.indexOf('m10() { a') + 9, 'x']]], minReused: 19 },
  { init: nestSwitchInit, batches: [[[nestSwitchInit.indexOf('p(10)') + 2, nestSwitchInit.indexOf('p(10)') + 4, '7']]], minReused: 19 },
  // MUST NOT REUSE. `*` / `async` typed on or deleted from the enclosing function: its body's
  // statements were parsed under another context word (`yield (a)` / `await (a)` is a call or an
  // operator), so none of them is reused; `d;` outside is.
  { init: 'function f() {\n  yield\n  (a);\n  b;\n  c;\n}\nd;\n', batches: [[[8, 8, '*']]], reused: 1 },
  { init: 'function* f() {\n  yield\n  (a);\n  b;\n  c;\n}\nd;\n', batches: [[[8, 9, '']]], reused: 1 },
  { init: 'function f() {\n  await\n  (a);\n  b;\n  c;\n}\nd;\n', batches: [[[0, 0, 'async ']]], reused: 1 },
  { init: 'async function f() {\n  await\n  (a);\n  b;\n  c;\n}\nd;\n', batches: [[[0, 6, '']]], reused: 1 },
  // A statement that ends by reading the token after it (no `;`: `a = b` then `c` on the next
  // line): an edit of that token makes it part of the statement, so the row before the edit is
  // not reused although its tokens are unchanged; `d;` `e;` after it and `h();` are.
  { init: 'function f() {\n  a = b\n  c;\n  d;\n  e;\n}\nh();\n', batches: [[[25, 25, '+']]], reused: 3 },
];
// The same block inside an expression, once per way a file wraps its text in one. The first edit in it makes the
// statements' rows (opening the document makes none there), the second parses its own statement again and keeps the
// others: a way that lost its rows keeps the one or two nodes outside and fails here.
const WRAPS: [string, string][] = [
  ['(function () {', '})();'], ["it('x', () => {", '});'], ["it('x', async function () {", '});'], ['x = function () {', '};'], ['const x = (a) => {', '};'],
  ['(() => {', '})();'], ['x = [() => {', '}];'], ['x = { m: () => {', '} };'], ['x = { m() {', '} };'], ['new P(() => {', '});'], ['a.f(() => {', '}).g(1);'], ['x = class { m() {', '} };'],
];
// The rows an operator rule takes back (fixtures/operatorrows.ts), one text for each place. The first edit makes the rows of `a`, `b`, `c`, the second
// looks at them: one that was not taken back is a second row for the same tokens (more entries reused, and the validator's error).
const OPERATOR_ROWS: EditScenario[] = [
  '#({a b c})! ;',        // the second candidate wins over the first one's rows
  '#({a b c} ;',          // both candidates fail
  '#[{a b c} ;',          // an arm that is alone at its token fails
  '#@{a b c}. ;',         // an arm fails past its commit point
  '#x:{a b c} ;',         // an operator with steps of its own fails
  '%-{a b c}:x: ;',       // the prefix operator wins over a candidate's rows
  '%-{a b c} ;',          // the prefix operator is no longer than the candidate
  '%x+ ++ ++{a b c} ;',   // the right operand is refused, its rows left to the loop
  '%++ ++{a b c} ;',      // an operand is refused, its rows left to the choice around it
  '&{a b c} ++ ++{x} ;', // ... and to the repetition around it
].map((t) => { const init = `x ${t} y`, at = init.indexOf(' b ') + 1; return { init, batches: [[[at, at + 1, 'd']], [[at, at + 1, 'e']]], reused: 4 }; });
const WRAPPED_SCENARIOS: EditScenario[] = [
  ...WRAPS.map(([open, close]): EditScenario => {
    const init = `${open}\n${nestLets(30)}${close}\n`, at = init.indexOf('g(15)') + 2;
    return { init, batches: [[[at, at + 2, '71']], [[at, at + 1, '2']]], minReused: 29 };
  }),
  // The operands of `?` … `:` that are read again up to an earlier `:` make no rows: an arrow function's body read as one
  // of them is not the one that stays when the `:` is typed.
  { init: 'r?(b)c=>{1}', batches: [[[11, 11, ':']], [[12, 12, 'd']]] },
  { init: 'x = a ? (b = function () { c; d; }) : e => f;', batches: [[[27, 28, 'g']], [[27, 28, 'h']]] },
];
// ── A statement whose parse refused a template piece in an attempt it undid ──
// `await` / `declare` tried as a keyword over a template with an invalid escape (refused: an untagged
// template needs a cooked value), then the statement parsed with the word as the template's tag. The
// refused piece stays noted (a farthest-failure record, never undone), but the statement examined the
// token after it, so the note can decide no diagnostic and the statement keeps its row. Each failed in
// the three targets while a row was withheld for any noted piece: the validator's "entry rows vs root
// kids" at the edit (the nested one withheld the enclosing function's row as well). Edit: `b` -> `x`.
const refusedPiece = (init: string, reused: number): EditScenario => {
  const at = init.lastIndexOf('b;');
  return { init, batches: [[[at, at + 1, 'x']]], reused };
};
const REFUSED_PIECE_ROWS: Record<string, EditScenario[]> = {
  javascript: [refusedPiece('await`\\u`;\nb;', 1)],
  typescript: [refusedPiece('declare`\\1`>c;\nb;', 1), refusedPiece('function f() { declare`\\1`>c; b; }\nd;', 2)],
};
// Small nested documents for the exhaustive one-character edits (blocks, class bodies, switch
// cases, bodies of async / generator functions whose statements read differently under another
// context word, a statement that ends by reading the next one's first token): every `}` deleted,
// every `*` / `async ` / `{` / `}` typed at every offset.
const NEST_INS = ['{', '}', ';', '*', 'async ', '(', ')', '+', 'x', ' ', '\n', ':'];
const NEST_EDIT_DOCS: { doc: string; ins: string[] }[] = [
  'function f() { yield (a); { await (b); c } d }\nasync function* g() { e; { yield (h) } }\nk;',
  'class C { m() { x; y } static { z } n = 1; *o() { yield (p); q } }\nr;',
  'switch (k) { case 1: p; { q } break; default: r; s }\nfor (;;) { if (a) { b } else { c = d\ne; g } }\nh;',
].map((doc) => ({ doc, ins: NEST_INS }));
// The last `}` deleted: the repair's bar is then at the end of the text, and members of the old tree whose parse read up
// to it must not be taken over in a run (recovery-family.ts riBarMin).
NEST_EDIT_DOCS.push({ doc: 'class A{c;x(){}\ny}', ins: [' '] });
// (types: members of an interface and of an object type, a class and a function in a namespace)
const NEST_EDIT_DOCS_TS: { doc: string; ins: string[] }[] = [
  { doc: 'interface I { m(): void; get a(): T }\nnamespace N { class D<T> { private x: T; f(): void { let y: { k: 1; l(): T }; y } } }\nz;', ins: NEST_INS },
  // `...` typed at the end: the arrow head tried at `(` leaves a slash read as a division, and the document kept a row the edit had made stale.
  { doc: 'x=(a={}/1/3', ins: ['...'] },
];
// (JSX: elements in nested statements, a block in an attribute's and a child's expression)
const NEST_EDIT_DOCS_JSX: { doc: string; ins: string[] }[] = [
  { doc: 'function f() { a; return <p q={() => { b; c }}>{g(() => { d; e })}<i/></p>; }\nh;', ins: [...NEST_INS, '<', '>', '/'] },
];
const htmlLargeInit = '<div class="a" id=\'x\' onclick="f(1)"><p hidden>some text</p><img src="a.png"></div>\n'.repeat(60);
const htmlLargeEdit = htmlLargeInit.length / 2 + htmlLargeInit.indexOf('some') + 2;
const htmlRows = (tag: string, n: number): string => `<div>${`<${tag}>a</${tag}>`.repeat(20)}</div>`.repeat(n);
const htmlRowsInit = `<div>${htmlRows('p', 35)}</div>`, htmlRowsPaste = htmlRows('i', 60);
const vuesfcLargeInit = `<template>\n${'<div class="a" :id="x"><p v-if="ok">{{ msg }} some text</p><img src="a.png"></div>\n'.repeat(60)}</template>\n`;
const vuesfcLargeEdit = vuesfcLargeInit.indexOf('some', vuesfcLargeInit.length / 2) + 2;
const sfcLargeInit = `<tpl>\n${'<div class="a" v-bind:id="x"><p v-if="ok">some text</p><img src="a.png"></div>\n'.repeat(60)}</tpl>\n`;
const sfcLargeEdit = sfcLargeInit.indexOf('some', sfcLargeInit.length / 2) + 2;
const vuetplLargeInit = `<div id="app">\n${'<div class="a" :id="x"><p v-if="ok">{{ msg }} some text</p><img src="a.png"></div>\n'.repeat(60)}</div>\n`;
const vuetplLargeEdit = vuetplLargeInit.indexOf('some', vuetplLargeInit.length / 2) + 2;
// The large documents above have 60 lines of at least four site nodes each (reuse sites: an element in a
// repetition, the node around an element or a text): an edit inside one line reuses the nodes of the other 59. On a
// parser without sites the count is 0.
const SITE_ROW_MIN = 59 * 4;
const calcLargeInit = '1+2*3+'.repeat(199) + '1+2*3';
const calcReuseInit = Array.from({ length: 40 }, (_, i) => `let x${i}=${i};`).join('\n');
const calcReuseMid = calcReuseInit.indexOf('let x20=') + 'let x20='.length;
const calcReuseFirstEq = calcReuseInit.indexOf('=') + 1;
const calcReuseLastEq = calcReuseInit.lastIndexOf('=') + 1;
const calcReuseSemi = calcReuseInit.indexOf(';');
const calcLongInit = Array.from({ length: 80 }, (_, i) => `let y${i}=${i};`).join('\n');
const calcLongBatches: EditBatch[] = Array.from({ length: 24 }, (_, i) => {
  const needle = `let y${i}=`;
  const at = calcLongInit.indexOf(needle) + needle.length;
  return [[at, at + 1, String((i * 7 + 3) % 10)]] as EditBatch;
});
const envspecLargeInit = 'A=1\n'.repeat(300);
const envtplRetypeInit = 'A=`x${b}y`\nB=1\n'.repeat(4);
const envtplRetypeAt = envtplRetypeInit.indexOf('B=1') + 2;
const envReuseInit = Array.from({ length: 40 }, (_, i) => `K${i}=${i}`).join('\n');
const envReuseMid = envReuseInit.indexOf('K20=') + 'K20='.length;
const envReuseFirstEq = envReuseInit.indexOf('=') + 1;
const envReuseLastEq = envReuseInit.lastIndexOf('=') + 1;
const envFlowInit = 'A=1\nB=fn(a,\nb)\nC=3';
const envFlowEdit = envFlowInit.indexOf('fn(a') + 'fn('.length; // 'a' inside hanging flow stmt
const envMultiBatches: EditBatch[] = [
  [[envReuseMid, envReuseMid + 1, '9']],
  [[envReuseInit.indexOf('K5=') + 'K5='.length, envReuseInit.indexOf('K5=') + 'K5='.length + 1, '7']],
  [[envReuseLastEq, envReuseLastEq + 1, '8']],
];
// Shape-B adopted entry ext must shift with tokDelta: insert-front (adopt suffix) then poke a later
// value whose align.prefix sits in the stale-ext..shifted-ext window — unshifted Ext over-reuses.
const envSegExtInit = Array.from({ length: 8 }, (_, i) => `K${i}=${i}`).join('\n');
const envSegExtIns = 'Z=9\n';
const envSegExtPoke = envSegExtInit.indexOf('K3=') + 'K3='.length + envSegExtIns.length;
const regexjsLargeInit = 'var r = /abc/g; a / b;\n'.repeat(60);
const regexjsAfterParen = 'if (a) /b/g; c / d / e;';
const tplLargeInit = ('`a${x}b`; f(1);\n').repeat(50);
const jsLargeInit = ('var r = /a/g; `t${x}u`; f(1);\n').repeat(40);
const jsLargeEdit = jsLargeInit.indexOf('f(1)', 600) + 2;
const jsLookaheadInit = 'let x = (a)\nfoo;\nbar;';
const jsLookaheadEdit = jsLookaheadInit.indexOf('\n') + 1; // first char of peeked-into second stmt
// Edits that move a body in and out of an async / generator function, and keystrokes inside and
// around such bodies (test/context-cases.ts): one session per document, the tree ≡ a fresh parse
// after every batch.
const CTX_EDITS: EditScenario[] = CTX_DOCS.map((init) => ({ init, batches: ctxEdits(init).map((e): EditBatch => [[e.start, e.end, e.text]]), longSession: true }));
// Documents for the exhaustive one-character edits (above the edit sessions): template holes, and
// a `/` decided by what follows it.
const HOLE_EDIT_GRAMMARS = new Set(['javascript', 'typescript']);
// The nesting limit (parser-ir.ts DepthPlan) across an edit: the deepest blocks accepted (a block is
// one level; javascript holds one level more around them), then two `if (a)` inserted before them (over
// the limit: rejected) and taken out again (accepted). What fails here: a reuse row adopted one level
// deeper whose call's reach (the levels it reached, stored in the row's flags) no longer fits, so the
// edited document accepts what a fresh parse rejects; and an edit back that does not return to the fresh parse.
const DEPTH_EDIT: Record<string, { init: string; batches: EditBatch[] }> = Object.fromEntries(([['javascript', 144], ['typescript', 145]] as const).map(([g, n]) => {
  const ins = 'if (a) if (a) ';
  return [g, { init: '{ '.repeat(n) + 'x;' + ' }'.repeat(n), batches: [[[0, 0, ins]], [[0, ins.length, '']]] as EditBatch[] }];
}));
// The levels a kept end stands for (fixtures/picklevels.ts, src/ir/pick.algo.ts): a row made under a live pick frame, then `<`
// becomes `(`s and `{`, which takes the frame away and puts the row deeper. What fails here: an end served from the memo that
// counts no levels gives the row too small a reach, and the document has a tree (44 of these 174 edits, strict and total) where a
// fresh parse refuses the text for its nesting.
const LEVEL_EDITS: Record<string, { init: string; batches: EditBatch[] }[]> = {
  picklevels: [10, 20, 31, 40, 60, 100].flatMap((n) => Array.from({ length: 29 }, (_, i) => ({
    init: `<|[a]?${'['.repeat(n)}a${']'.repeat(n)}.|}`, batches: [[[0, 1, '('.repeat(5 * i) + '{']]] as EditBatch[] }))),
};
// Edits after characters beyond ASCII (fixtures/widecomment.ts), the offsets in UTF-16 units: a Go or Rust document takes them as
// bytes. What fails here: a read before the edit counted in UTF-16 units there (`//※` kept, and with it no comment).
const WIDE_EDITS: Record<string, { init: string; batches: EditBatch[] }[]> = {
  widecomment: [
    { init: '//※x ;\na;', batches: [[[3, 4, '※']]] }, { init: '//※ ;', batches: [[[3, 3, '※']]] }, { init: 'a;\n//※x ;', batches: [[[6, 7, '※']]] },
    { init: '//※※ a;\nb', batches: [[[3, 4, 'x']]] }, { init: '//※※ a;\nb', batches: [[[3, 4, '']]] }, { init: '※ //※ ;※', batches: [[[5, 6, '※']]] },
  ],
};
const bytesOf = (init: string, batches: EditBatch[]): EditBatch[] => {
  let text = init;
  return batches.map((b) => b.map(([s, e, t]) => { const at = utf8Offset(text); const out: EditBatch[number] = [at(s), at(e), t]; text = text.slice(0, s) + t + text.slice(e); return out; }));
};
const utf8Offset = (text: string) => (i: number): number => Buffer.byteLength(text.slice(0, i));
// Element regions share the frame stack: text, tags, holes, templates in holes, a type-parameter
// signature decided by lexing its group (an edit can flip it), an attribute string, `</*` outside
// elements, code children with directives and a dynamic tag (as test/incremental-grammars.ts).
// the text dialect's (test/incremental-grammars.ts TEXT_INS)
const TEXT_INS = ['{', '}', '<', '>', '/', ';', 'x', ' ', '\n', '9', '_', '.'];
const INDENT_INS = [' ', '\n', '#', 'x', ':', '-', '?', '[', ']', '{', '}', ',', '"', "'", '|', '\t'];
const FRAME_INS = ['`', '$', '{', '}', '(', ')', '<', '>', '/', ':', ',', '=', 'x', ' ', '\n', '"', "'", '\\'];
// A document is its text, or its text with the insertions it is edited with (FRAME_INS otherwise).
const FRAME_EDIT_DOCS: Record<string, (string | { doc: string; ins: string[] })[]> = {
  // Indent grammars: edits that indent, dedent, join and split lines (zero-width Indent / Dedent /
  // Newline tokens at one offset), make and break comments (the comment flag), flows over lines (the
  // multi-line flow flag), quotes, block scalars, and a tab in indentation (a hard lexer error: no tree).
  indententries: [{ doc: 'x\na  \n  b\n  c\nd #\ne\n  f', ins: INDENT_INS }],
  // names beyond ASCII: a character typed after a name, inside one, one that begins none (fixtures/menu.ts; the doc itself is ASCII:
  // the native runners take these offsets as bytes)
  menu: [{ doc: 'when cafe\n  e(b=$n): [o "x"]\n  entre 1\n\n    u\nz', ins: [' ', '\n', 'é', '\u0301', '𝒳', '😀', '$', '(', ']', '"', '#', 'a', '9'] }],
  // templates over lines: a backquote, a hole's ends and line breaks typed in and around them (fixtures/card.ts)
  card: [{ doc: 'a(b=`x${c}`)\n  d = `y ${ {e: 1} }\n z` + f\n  g\nh', ins: [' ', '\n', '`', '$', '{', '}', '${', '\\', '(', ')', 'x', '/'] }],
  // names, templates, raw blocks, brackets and kept comments in one grammar (fixtures/stage.ts)
  stage: [{ doc: 'Lamp%l(a=`x${b}`\n c="d")\n  e > f:md\n    g\n\n  ~h {i\n--! j\n| k -- l\nm', ins: [' ', '\n', '`', '${', '}', '(', ')', ':', '"', '%', '-', '!', 'é', 'x'] }],
  // raw blocks: what opens one and ends one, typed (fixtures/leaf.ts)
  leaf: [{ doc: 'a(b "c d"):md\n  x\n\n   y\nb\n  c:\n    z\n  d\ne', ins: [' ', '\n', '\t', ':', '-', '(', ')', '"', "'", '1', 'x', '\r'] }],
  // brackets that suspend the indentation, comments of which one form is a node, a string over lines (fixtures/outline.ts)
  outline: [{ doc: 'a.b(x="1"\n y) t\n  b\n  //! n\n  | c // q\nd', ins: [' ', '\n', '/', '!', '(', ')', '"', '|', '.', '=', 'x', '\t'] }],
  // An `adjacent` test reads the gap before a token: edits that open and close the gaps of a dotted
  // name and of a top-level entry glued to the one before (test/fixtures/adjjs.ts).
  adjjs: [{ doc: 'a.b;.c;x;', ins: [' ', '.', 'a'] }],
  // A regex the parse asks for, in a grammar without slash skips: the total document of the TypeScript target threw a
  // ReferenceError when it put back a token list (kpOld named the slash lists, which are not emitted here).
  regexjs: [{ doc: 'y/[\\]]/', ins: [' '] }],
  // A template language whose attributes are tokens and rules (test/fixtures/vuetpl.ts): edits that
  // split and join a directive's glued parts, open and close a tag, make text of a keyword (`v-if`),
  // and open and close an interpolation.
  vuetpl: [{ doc: '<a @u:s.o="x" v-if :id #d :[k] [j]>{{ v }}v-if<Input/></a>', ins: [' ', '.', ':', '@', '#', '<', '>', '/', '=', '"', 'v', '{', '}', '[', ']'] },
  // An inert element (`v-pre`, `elements.inert`): edits that make and unmake the attribute (delete a unit of
  // `v-pre`, complete `v-pr`, glue a unit to it, put it in a value or after the tag's end), on the tag's first line and
  // on a later one, and edits inside the inert element (its nested tags, its text, its close tag): the lexer decides a
  // tag at its `<` by reading to the tag's end.
    { doc: '<p :a="b">{{ c }}</p><div :a v-pre @b=c>{{ d }}<i :e/><b :f>{{ g }}</b><br :h></div>{{ k }}<u v-pr :l>{{ m }}</u><s\n :n\n v-pre>{{ o }}</s>{{ q }}', ins: [' ', 'e', 'x', '<', '>', '/', '=', '"', '{', ':', '\n'] },
    // A tag is read for the attribute only when `v-pre` occurs after it: edits that make the first occurrence after
    // the tags before them (`v-pr` completed) or remove the last one (a unit of the last `v-pre` deleted), with tags
    // before them that a relex keeps (outside every element): their choice flips, so the relex lexes them again.
    { doc: '<p v-pre>{{ a }}</p><i :b>{{ c }}</i>{{ d }}<u :e v-pr>{{ f }}</u>{{ g }}<s :h v-pre>{{ k }}</s>{{ m }}', ins: [' ', 'e', 'x'] },
    { doc: '<p v-pre>{{ a }}</p><i :b>{{ c }}</i>{{ d }}<u :e v-pr>{{ f }}</u>{{ g }}', ins: [' ', 'e', 'x'] },
    // A text run that stops at a `<` read the unit after it: an edit there must relex the text token.
    { doc: '<p><br>x y</p>', ins: [' ', 'x'] },
    // A text run that stops where an interpolation starts read that interpolation's match: an edit inside it (`{={`)
    // must relex the text token before it (an anchor after a close tag, at the root's depth 0).
    { doc: '<b></b>x{{ a }}', ins: ['='] },
    // Finding a raw-text body's close tag read through its name: an edit inside `</script>` or `</title>` must relex.
    { doc: '<p>a</p><script>x</script>y<title></title>z', ins: [' ', '/', 'x'] }],
  // A root region (html.ts): edits that open and close tags, comments and raw-text bodies, make and
  // break an unquoted value, a void name, a self-close a raw-text tag ignores, and a tag's
  // whitespace (the relex depth does not count the root frame: the root's children anchor). ASCII
  // insertions: the sessions compare the targets' offsets, which are their own string units.
  // A Vue SFC (test/fixtures/vuesfc.ts): edits that move a block in and out of the root (the root
  // frame's element count), make a template raw by its `lang` and back, and touch a raw block's
  // close tag.
  vuesfc: [{ doc: '<template lang=""><template v-if><Input :a></Input><input/></template>{{ b }}</template>\n<docs>a < b</docs><x/>', ins: [' ', '<', '>', '/', '=', '"', 'x', 'l', '{', ':'] },
    // Inside a template block the root word holds the block's element count (and an inert element's state): its
    // children restart a relex with that word restored. Edits that make and unmake `v-pre` (the word's inert state
    // flips for what follows), open and close elements (the count), and touch a raw element's close tag.
    { doc: '<template><p v-pre>{{ a }}<i>x</i></p>{{ b }}<u v-pr>{{ c }}</u><b>d</b></template>\n<script>x</script>\n', ins: [' ', 'e', 'x', '<', '>', '/', '{'] },
    { doc: '<template><p>a</p><script>x</script>y<title></title>z</template>', ins: [' ', '/', 'x'] }],
  // The SFC-shaped markup (test/fixtures/sfc.ts): the same edits as vuesfc's over its blocks (a `tpl` raw by its
  // `lang` and back, a block in and out of the root), and edits inside a raw-text element's close tag in a `tpl` body.
  sfc: [{ doc: '<tpl lang=""><tpl v-if><In a:b></In><input/></tpl>{{ b }}</tpl>\n<docs>a < b</docs><x/>', ins: [' ', '<', '>', '/', '=', '"', 'x', 'l', '{', ':'] },
    { doc: '<tpl><p>a</p><scr>x</scr>y<sty></sty>z</tpl>', ins: [' ', '/', 'x'] }],
  // Reuse sites under longest match (fixtures/sitemoves.ts): edits that make and unmake the longer alternative.
  sitemoves: [{ doc: 'x ; (a : b c)! ; {a : b}! [t a : (b : c)! d]! <t a : b>! ; y', ins: ['!', ':', ' ', 'a', '(', ')', '[', ']', ';'] }],
  html: [{ doc: '<p a=b c="d">x <br> y</p><!-- c --><script/>a</b></script><ul><li>z</ul>', ins: [' ', '<', '>', '/', '!', '-', '=', '"', 'x', '\n', '\t'] },
    // A text run that stops at a `<` read the unit after it (it starts a tag): an edit there (`x y< /p>`) must relex
    // the text token, which no attribute value before it keeps from being an anchor here.
    { doc: '<p><br>x y</p>', ins: [' ', 'x'] },
    // Finding a raw-text body's close tag read through its name: an edit inside `</script>` or `</title>` (a body
    // and an empty one, outside every element) must relex the body token and the tag before it.
    { doc: '<p>a</p><script>x</script>y<title></title>z', ins: [' ', '/', 'x'] }],
  yaml: [
    { doc: 'a: 1\nb:\n  - c\n  - d # n\ne: [f, {g: h}]\n', ins: INDENT_INS },
    { doc: 'k: |\n  t\nj: "q\n  r"\n# c\nm: n  \n  o\n', ins: INDENT_INS },
    { doc: '? a\n: [b,\n c]\n--- x\n...\n', ins: INDENT_INS },
    // the windowed relex, by edits after which the text does not lex (the others: EDIT_SCENARIOS): a quoted scalar cut at a
    // document marker was matched up to its closer after the marker (delete that one); a quote that is more of a plain scalar in a
    // flow was read to the end of the text (type its closer there); the restart's holder (`x`'s, which `t` must pass: delete a blank before `t`)
    { doc: '? ? a\n  : - k: b\n      j: c\n: - - []: d\n      e: f\n    - g\n', ins: [' ', '- '] },
    { doc: 'a: "b\n---\nc: d"\ne: f\n', ins: ['"'] },
    { doc: 'a: [b\n "c, d]\ne: f\ng: h\n', ins: ['"'] },
    { doc: 'a:\n    b: 1\n  x: [1,\n   2] y: "s\n   t"\nz: 1\n', ins: [' '] },
  ],
  typescriptreact: [...NEST_EDIT_DOCS, ...NEST_EDIT_DOCS_TS, ...NEST_EDIT_DOCS_JSX,
    "let a = <p>It's {x} 50%</p>;\nlet b = 1;",
    'f(<a b={c > d}><i/>t</a>, `x${<b>y</b>}`);',
    'type F = <T>(x: T) => T;\nlet g = <T,>(y: T) => <q>{y}</q>;',
    'let h = <T>(x: T) => x; z = 1;',
    // a head veto decided by the characters after its tagOpen: an edit there can make it an element
    'let a = <T,>x</T>;\nlet b = <T extends U>y</T>;',
    'let m = new Map</* c */string, X>();',
    'let a = <a b="\\" c=\'d\ne\'>t</a>;\nlet z = "q";',
    // a type-parameter signature read ahead and found to be an element: the slashes of the tokens read ahead went on
    // being asked for by the bracket checks of a fresh parse, not of an edited document (which lists its own again).
    // The first two texts are broken, a different recovery; the third is valid, and a fresh parse rejected it
    { doc: '<b>({(x:T=x=<>/', ins: [' '] }, { doc: '<T,>(<b>(/>', ins: [' '] }, { doc: '<b>(1,1,1,1,1,1,1/2)</b>; (p = {} / b(1), c = (3 / 1)) => p;', ins: [' '] },
    // a strict run that demanded a slash form examined tokens of a list that is gone: the related place of its error was
    // one past the examined extent in the document (whose run notes it per entry), and none in a fresh parse
    { doc: '<T extends U>(a=({})={}/b)=><b/>;c,{}/(/', ins: [' '] },
    // a division demanded early moves every token after it: the list of slash tokens made before (at `(z)`) has none inside the
    // arrow head's brackets, and a bracket check that asked it would skip the arrow
    { doc: '(z);x={}/2+b+c+d+e/f;\n(p={}/q)=>r/1', ins: [' '] },
    // an element that does not end: the total lexer and the strict one make different tokens of it, and a fresh parse began with
    // the one's and went on with the other's: the related place of its error was an index into the wrong ones (the document had none)
    { doc: '({}/(/<a>(/*):', ins: [' '] },
    // an unterminated token after a type-parameter signature: the strict lex of the edited text, which stops at it, wrote
    // the tokens it read ahead into the document's own list (Go)
    { doc: '<b>(</"', ins: [' '] },
    // an attempt that left a slash read as a division, inside a longer one: how far the longer one had read was an index
    // into the tokens from before, so a rule remembered and the same rule read again put the repairs at two places
    { doc: 'x (({}/{} / /</r(/=1;', ins: [','] },
  ],
  javascriptreact: ['let s = `a${b}c${`${d}`}`;\nx = 1;', "let a = <><p>It's</p>{`${<b/>}`}</>;\nx</*c*/y;", 'x = <a/> / 2; y = <b c={1}>t</b>;',
    // the lexer's guess (a regex `/ 2, '/`) leaves a quote no token begins with, the parser's forms lex: a
    // document of it and of each edit has parse()'s tree (it had none, or threw from edit())
    { doc: "x = {} / 2, '/';\ny;", ins: [' ', "'"] },
    // a parse that demands division (the lexer's guess is the regex `/ 2; y = 3 /`) records rows over its own
    // stream, not the document's list: an edit after it reuses none of them (Go: siteTab.dem)
    { doc: 'x = {} / 2; y = 3 / 4;\nz = 5;\nw = 6;', ins: [' '] }],
  // an edit inside a failed attribute string's read, past the element's end (`{x}` → `{x'}`),
  // makes it a string
  // and a token at depth 0 right after the read's end (`ab`, past the line the failed attempt read):
  // an edit right after it (`ab c` → `abc`) must not keep it as the restart anchor
  tagtokdialect: ["<a k=n'/> {w} {x}\n<b m='n'>{y}</b>", "<a k=n'/>\nab c"],
  elementdialect: [
    'component C(a) {\n  <a k="v">@if (a) { <b/> } @else { "e" } {a}</a> "z" <c/>\n}',
    'component D() { <a><b>{1}</b><{t} id="d">"s"</{t}></a> }\ncomponent E() { "q" }',
    // a raw-text element: one body token up to its close tag; edits that break or make the close tag, an empty body
    'component S() { <a><style k="v">.a { b: "c" } <i></style>"t"</a> <style></style> }',
  ],
  // a tag start made or broken (`<` before a blank, a digit, `<`, a letter, `{`), a comparison
  // next to an element, a `<style>` raw or not by the `{` after its open tag (as the
  // interpreter's test/incremental-grammars.ts)
  'textdialect-tagstart': [
    { doc: 'component C(a) {\n  <p k="v">1 < 2 {a} <b/>x<9 <></></p>;\n  const z = a <b;\n  return <{a}>y</{a}>;\n}', ins: TEXT_INS },
    { doc: 'component S() { <style>{a}</style>; <style> .x{}</style>; <script>a<b</script> }', ins: TEXT_INS },
  ],
  // comments in text: edits that make or break `/*`, `*/`, `//` and the blank before it; an
  // unterminated `/*` in text reads to the end of the file, past the element
  'textdialect-text': [
    { doc: 'component C(a) {\n  <p>hi // n\n a/* c */b {a}// m\n</p>;\n  const z = 1; /* k */\n}', ins: [...TEXT_INS, '*'] },
    { doc: 'component C() { <p>q /*</p>; const z = 1; }', ins: ['*/', '*', '/', ' ', 'x'] },
    // the same at a run's start: the text token's failed attempt there is the read's only record
    { doc: 'component C() { <p>/*</p>; const z = 1; }', ins: ['*/', '*', '/', ' ', 'x'] },
    { doc: 'component C(a) {\n  <p k="v">1 < 2 {a} <b/>x<9 <></></p>;\n  const z = a <b;\n  return <{a}>y</{a}>;\n}', ins: TEXT_INS },
  ],
  // directives: edits that make and break an opener (`@if (` / `@iffy`), a head's parens and braces,
  // a body's closer, a continuation; and an opener / a continuation made by closing a comment
  // after the element (their tests read the comment to the end of the file)
  'textdialect-dir': [
    // a read through a line comment that ENDS (no failed attempt to record), past the element's
    // close: only the opener's / continuation's own read (its far end) records it
    { doc: 'component C(a) { <p>@if // x</p>\n; const z = 1; }', ins: ['(', '(a) {y}</p>', ' '] },
    { doc: 'component C(a) { <p>@if (a) {y} @else // x</p>\n; const z = 1; }', ins: ['{', '{n}</p>', ' '] },
    { doc: 'component C(a) { <p>@if /* (a) {y}</p>; const z = 1; }', ins: ['*/ (a) {y}</p>; ', '*/'] },
    { doc: 'component C(a) { <p>@if (a) {y} @else /* {n}</p>; const z = 1; }', ins: ['*/ {n}</p>; ', '*/'] },
  ],
  textdialect: [
    { doc: 'component C(a) {\n  <p>x @if (a) { y <b/> } @else if ({a}.a) {m} @else { n } z@for await (i of a) {{i}} @empty {e}</p>;\n}', ins: ['{', '}', '<', '/', ';', 'x', ' ', '\n', '@', '(', ')', 'e', 'f'] },
    // a `)` too many in a directive's head: it takes a `(` open before the element, where there is one
    { doc: 'component A(a) { return <b>@if (a)) {x}</b>; }', ins: ['(', ')'] },
    { doc: 'component C(a) { <p>@if /* (a) {y}</p>; const z = 1; }', ins: ['*/ (a) {y}</p>; ', '*/'] },
    { doc: 'component C(a) { <p>@if (a) {y} @else /* {n}</p>; const z = 1; }', ins: ['*/ {n}</p>; ', '*/'] },
    { doc: 'component C(a) {\n  <p>hi // n\n a/* c */b {a}// m\n</p>;\n  const z = 1; /* k */\n}', ins: [...TEXT_INS, '*'] },
    { doc: 'component S() { <style>{a}</style>; <style> .x{}</style>; <script>a<b</script> }', ins: TEXT_INS },
  ],
};
// Edits whose relexed stream is known to differ from a fresh lex, each with its cause; the gate
// fails when one passes.
const HOLE_EDIT_EXPECTED_FAIL: { doc: string; edit: [number, number, string]; reason: string }[] = [];
// Insert each of a few characters that open, close or end something at every offset, and delete
// every character.
// ── The total document: edited ≡ a fresh total lex ──
// Each kind a total lex delivers as a token (an unterminated single-line string, block comment,
// template piece, a template hole open at the end of input, a character no token begins with): an
// edit that introduces it, one that removes it, and one inside it (for the character: one beside
// it), each in the middle of a document so that the relex must stop or run on past it.
const TOTAL_KIND_EDITS: { kind: string; init: string; batch: [number, number, string] }[] = [
  { kind: 'string, introduced', init: 'let a = 1;\nf(a);\ng();', batch: [8, 8, '"'] },
  { kind: 'string, removed', init: 'let a = "1;\nf(a);\ng();', batch: [8, 9, ''] },
  { kind: 'string, inside', init: 'let a = "1;\nf(a);\ng();', batch: [9, 9, 'x'] },
  { kind: 'block comment, introduced', init: 'a; b; c;\nd;', batch: [3, 3, '/*'] },
  { kind: 'block comment, removed', init: 'a; /*b; c;\nd;', batch: [3, 5, ''] },
  { kind: 'block comment, inside', init: 'a; /*b; c;\nd;', batch: [6, 6, ' x'] },
  { kind: 'template, introduced', init: 'x = 1;\ny = 2;\nz;', batch: [4, 4, '`'] },
  { kind: 'template, removed', init: 'x = `1;\ny = 2;\nz;', batch: [4, 5, ''] },
  { kind: 'template, inside', init: 'x = `1;\ny = 2;\nz;', batch: [9, 9, 'q'] },
  { kind: 'open hole, introduced', init: 'x = `a${b}`;\ny;', batch: [9, 11, ''] },
  { kind: 'open hole, removed', init: 'x = `a${b;\ny;', batch: [9, 9, '}`'] },
  { kind: 'open hole, inside', init: 'x = `a${b;\ny;', batch: [9, 9, ' + c'] },
  { kind: 'unknown character, introduced', init: 'a + b;\nc;', batch: [2, 2, '#'] },
  { kind: 'unknown character, removed', init: 'a # b;\nc;', batch: [2, 3, ''] },
  { kind: 'unknown character, beside', init: 'a # b;\nc;', batch: [3, 3, '#'] },
];
// A malformed edit (relex-family.ts editRange) between two good ones: the document rejects its whole
// batch and is left as it was, so the session ends as a fresh parse of the good edits' text
// (applyEdits skips the batch): an end past the text, an end before the start, a start past the
// text, a good edit then a bad one in one batch, and a bad one after an edit that does not lex (a
// lexer error the relex returns early, before the bad edit is reached).
const MALFORMED_EDITS: EditScenario[] = ([
  [[3, 99, '']], [[4, 3, 'b']], [[20, 20, 'x']], [[0, 0, 'var x;'], [2, 40, '']], [[0, 0, '"'], [3, 99, '']],
] as EditBatch[]).map((bad) => ({ init: 'let a = 1;\nf(a);', batches: [[[8, 9, '42']], bad, [[0, 3, 'var']]] }));

// The total document keeps its flagged tokens (a character no token begins with, or a token with a lexer
// diagnostic) beside its token lists, changed by each edit's relex window (relex-family.ts relexFlagSplice).
// Sessions of several edits, so the list one edit left is what the next one changes: each kind typed and
// then deleted (an entry the second edit must drop), and edits before, between and after flagged tokens (an
// entry after the window moved by the token delta; an entry before the anchor kept and asked again).
const TOTAL_FLAG_SESSIONS: { name: string; init: string; batches: EditBatch[] }[] = [
  { name: 'unknown character typed and deleted', init: 'a + b;\nc;', batches: [[[2, 2, '#']], [[2, 3, '']]] },
  { name: 'string typed and deleted', init: 'let a = 1;\nf(a);\ng();', batches: [[[8, 8, '"']], [[8, 9, '']]] },
  { name: 'block comment typed and deleted', init: 'a; b; c;\nd;', batches: [[[3, 3, '/*']], [[3, 5, '']]] },
  { name: 'template typed and deleted', init: 'x = 1;\ny = 2;\nz;', batches: [[[4, 4, '`']], [[4, 5, '']]] },
  { name: 'edits after, before and between unknown characters', init: 'a # b;\nc;\nd # e;\nf;', batches: [[[17, 17, 'x']], [[0, 0, 'y;\n']], [[10, 10, 'zz;\n']], [[10, 14, '']]] },
  { name: 'edits after and before an unterminated string', init: 'let a = "1;\nf(a);\ng();\nh();', batches: [[[20, 20, 'q']], [[0, 0, 'v;\n']], [[0, 3, '']], [[19, 22, '']]] },
  // (a document that keeps its rows over a lexer error, two panics: the strict error where the error is behind the last token and the
  // strict parse stopped before the strict lexer did; Go's check of the rows, over the root of the state before)
  { name: 'before many tokens, block comment typed and deleted', init: 'a b' + ', a'.repeat(40), batches: [[[1, 1, '/*']], [[1, 3, '']]] },
  { name: 'behind a demanded slash, open template closed', init: "import{}from''\n/ /\nclass h extends l{r(){`}}", batches: [[[41, 41, '`']]] },
  // (edits that leave every token as the parse reads it: the whole tree is kept, its places and the errors that quote a token moved)
  { name: 'inside an open comment, before it and in a skipped word', init: 'x = [1 bcd];\ng( ;\nh; /* i', batches: [[[25, 25, 'x']], [[8, 8, 'yy']], [[15, 15, ' ']], [[7, 9, '']], [[21, 21, '\n']], [[26, 27, '']]] },
];

// The typing trace: a 60-character statement (a newline, then a line with a string, a template with
// a hole, a block comment) typed one character at a time at the end of a line in the middle of
// src/editor/region-view.ts (its non-ASCII characters made ASCII, so every target's offsets agree).
const TRACE_STMT = '\n        const t = "n" + n + `: ${rows[i]}` + /* c */ total;';
function typingTrace(): { init: string; at: number; batches: EditBatch[] } {
  const init = readFileSync(new URL('../src/editor/region-view.ts', import.meta.url), 'utf8').replace(/\u2014/g, '-').replace(/\u2026/g, '...').replace(/[^\x00-\x7f]/g, '?');
  const line = 'return { rule: cur, joiners, prefix, member, within };';
  const at = init.indexOf(line) + line.length;
  if (TRACE_STMT.length !== 60 || init.indexOf(line) < 0) throw new Error('typing trace: the statement or its line moved');
  return { init, at, batches: [...TRACE_STMT].map((ch, i): EditBatch => [[at + i, at + i, ch]]) };
}
// A session's states, in the same runner: the document's own validation holds (its tokens ≡ a fresh
// total lex's: every field, so its lexer diagnostics, a function of the text and the tokens, are a
// fresh lex's too), its tree, diagnostics and strict error ≡ parseTotal's of the text, and where the
// total lex stops, the state ≡ a fresh total document's (the error's offset). The texts are the
// session's own, replayed.
const sameState = (a: TotalState, b: TotalState): boolean => a.e === b.e && JSON.stringify([a.t, a.d, a.x, a.g, a.p]) === JSON.stringify([b.t, b.d, b.x, b.g, b.p]);
// The tree and diagnostics of a state against parseTotal of its text (the runner's own).
const sameTotal = (a: TotalState, t: Total): boolean => JSON.stringify([a.x, a.g, a.p]) === JSON.stringify([t.cst ?? null, t.errors, t.strict]);
// A state with no tree: only the documented case, a total lex stopped (an invalid escape in a template).
let treeless = 0;
// The tokens of a state against the leaves of its tree, in order: each leaf spans whole tokens (one; the tokens of a
// composite `>>`) and none is left out. null, or the first offset where they part. Fails where a total document hands
// out the lexer's guess while its tree was read with a slash in the other form (`{} / 2, 3 / 4`: a regex in tokens(),
// two divisions in the tree). Of grammars with slash forms only: elsewhere every parse reads the one list.
const treeTokens = (a: TotalState): number | null => {
  let k = 0;
  const walk = (n: { children?: unknown[]; offset: number; end: number; tokenType?: string }): number | null => {
    if (n.children !== undefined) { for (const c of n.children) { const r = walk(c as typeof n); if (r !== null) return r; } return null; }
    if (n.tokenType === undefined) return null;
    if (a.t[k] !== n.offset) return n.offset;
    while (k < a.t.length && a.t[k + 1]! < n.end) k += 5;
    if (a.t[k + 1] !== n.end) return n.offset;
    k += 5;
    return null;
  };
  return walk(JSON.parse(a.x!)) ?? (k < a.t.length ? a.t[k]! : null);
};
function totalCheck(r: Runner, sessions: { init: string; batches: EditBatch[] }[], bad: string[], label: (i: number, k: number) => string, slash: boolean): TotalState[][] {
  const got = r.totalEdit(sessions.map((s) => JSON.stringify({ init: s.init, batches: s.batches })));
  if (slash) got.forEach((ss, i) => ss.forEach((a, k) => { const at = a.x === null ? null : treeTokens(a); if (at !== null) bad.push(`${label(i, k)}: tokens() is not the list the tree's leaves are of, from offset ${at} on`); }));
  const texts = sessions.flatMap((s) => s.batches.reduce((acc, b) => [...acc, applyEdits(acc[acc.length - 1]!, [b])], [s.init]).slice(1));
  const total = r.total(texts);
  const stopped = sessions.flatMap((s, i) => got[i]!.slice(1, s.batches.length + 1).map((a) => a.e >= 0));
  const stoppedTexts = texts.filter((_, j) => stopped[j]);
  const freshOf = stoppedTexts.length === 0 ? [] : r.totalEdit(stoppedTexts.map((t) => JSON.stringify({ init: t, batches: [] }))).map((f) => f[0]!);
  const fresh: (TotalState | undefined)[] = [];
  for (let j = 0, q = 0; j < texts.length; j++) fresh.push(stopped[j] ? freshOf[q++] : undefined);
  let j = 0;
  sessions.forEach((s, i) => {
    if (got[i]!.length !== s.batches.length + 1) { bad.push(`${label(i, 0)}: ${got[i]!.length} states for ${s.batches.length} batches`); j += s.batches.length; return; }
    for (let k = 1; k <= s.batches.length; k++, j++) {
      const a = got[i]![k]!, f = fresh[j];
      if (a.x === null) { if (a.e < 0) bad.push(`${label(i, k)}: no tree, and the total lex did not stop`); else treeless++; }
      if (!a.s) bad.push(`${label(i, k)}: its validation fails (tokens ≡ a fresh total lex; where the recovering parse reuses rows also tree, diagnostics and strict error ≡ a fresh parseTotal)`);
      else if (!sameTotal(a, total[j]!)) bad.push(`${label(i, k)}: edited tree / diagnostics ≢ parseTotal: ${JSON.stringify([a.x, a.g, a.p]).slice(0, 300)} vs ${JSON.stringify([total[j]!.cst ?? null, total[j]!.errors, total[j]!.strict]).slice(0, 300)}`);
      else if (f && !sameState(a, f)) bad.push(`${label(i, k)}: edited ≢ fresh total document: ${JSON.stringify(a).slice(0, 300)} vs ${JSON.stringify(f).slice(0, 300)}`);
    }
  });
  if (!r.utf8Edits) return got;
  // (for crossCheck: the offsets of a text beyond ASCII, bytes in this target, as UTF-16 units)
  let q = 0;
  return got.map((ss, i) => ss.map((a, k) => { const t = k === 0 ? sessions[i]!.init : texts[q++]!; return t === undefined || !/[^\x00-\x7f]/.test(t) ? a : inUtf16(a, t); }));
}
/** A state whose offsets are UTF-8 bytes of its text, with offsets in UTF-16 units. */
function inUtf16(a: TotalState, text: string): TotalState {
  const u = utf16Offsets(text), at = (o: number): number => (o < 0 ? o : u[o]!);
  const row = (d: DiagRow): DiagRow => [at(d[0]), at(d[1]), d[2], at(d[3]), at(d[4]), d[5]];
  return { ...a, e: at(a.e), t: a.t.map((v, j) => (j % 5 < 2 ? at(v) : v)), d: a.d.map(([o, e, m]) => [at(o), at(e), m]), x: a.x === null ? null : cstInOracleForm(a.x, text, true), g: a.g.map(row), p: a.p && row(a.p) };
}
// Parsed strictly: a tree and no diagnostic at all.
const strictTree = (q: TotalState): boolean => q.x !== null && q.g.length === 0 && q.p === null;
// The total document of a grammar with reuse sites, edited from a text that parses strictly into
// one that does not, the damage after (or inside) nodes the strict run of the edit adopts from the
// old tree. The strict error is read from that run (there is no second, fresh strict run): this
// row fails when an adopting run leaves another position or examined extent than a fresh one (the
// error's offset, its message, its related span: totalCheck compares them with parseTotal's).
// Each session: the breaking edit, one more character in the broken text, then the break undone.
const adoptBreak = (init: string, at: number): { init: string; batches: EditBatch[] }[] => [
  // `<` in a text in the middle; a close tag's `>` deleted near the end; a stray close tag at the end
  [at, '<'], [init.lastIndexOf('</div>') + 5, ''], [init.length - 1, '</p>'],
].map(([o, ins]): { init: string; batches: EditBatch[] } => ({ init, batches: [
  [ins === '' ? [o as number, o as number + 1, ''] : [o as number, o as number, ins as string]], [[at, at, 'y']], [[at, at + 1, '']],
  [ins === '' ? [o as number, o as number, '>'] : [o as number, o as number + (ins as string).length, '']],
] }));
// The entry group (javascript, typescript: the statements are the rows). The first statement holds
// a tagged template with an invalid escape (a piece a cooked reading refuses: the register a
// rejected run's diagnostic reads, recovery-family.ts rejectDiag) and is adopted before each break:
// a stray `)` in a statement in the middle, an unclosed `(` there (the error is at the end of the
// text, past every statement after the edit), a stray `}` at the end.
const stmtBreak = (first: string): { init: string; batches: EditBatch[] }[] => {
  const init = first + Array.from({ length: 12 }, (_, i) => `let v${i} = f(${i});\n`).join('') + 'done();\n';
  const mid = init.indexOf('f(6)') + 3, at = init.indexOf('v3') + 1;
  return ([[mid, ')'], [mid, '('], [init.length - 1, '}']] as [number, string][]).map(([o, ins]) => ({ init, batches: [[[o, o, ins]], [[at, at, 'y']], [[at, at + 1, '']], [[o, o + 1, '']]] }));
};
const ADOPT_BREAK: Record<string, { init: string; batches: EditBatch[] }[]> = {
  javascript: stmtBreak('const t = tag`a\\xg${1}b`;\n'),
  typescript: stmtBreak('const t: T<string> = tag`a\\xg${1}b`;\n'),
  html: adoptBreak(htmlLargeInit, htmlLargeEdit),
  vuetpl: adoptBreak(vuetplLargeInit, vuetplLargeEdit),
  vuesfc: adoptBreak(vuesfcLargeInit, vuesfcLargeEdit),
};
// The total document's recovering parse records and adopts rows too (docs/REGIONS.md "Reuse in a broken
// text"; in every target). Each UNSOUND row below is a session a fuzzer found and shrank (createTotalDoc with
// validation: after every edit tree, diagnostics and strict error ≡ a fresh parseTotal, and the document's
// own row check), one per way a row was once kept or adopted wrongly; each fails when its fix is removed
// from the TypeScript engine, and each fails when its fix is removed from the Go engine:
//  entry run: an entry run taken natively with the look-back mark at its start (the entries after the
//    first are not parsed again by the look-back): enIter takes ONE iteration;
//  entry shortcuts: `_adopt`'s prefix run and `rest` taken while recovering;
//  final counting: an entry row counted final where an attempt adopted it, the attempt undone below it;
//  dropped slots: a longest match's beaten candidate's rows left in the table (enRowsDown);
//  re-bind: a recording form called while a re-bind is open (its marks hold no table length, its capped
//    operand reads a cut token stream).
// The KEYSTROKE sessions type a statement, a block or an element one character at a time into a text
// that parses, through every broken state, and delete it again the same way; `reused`: the rows the
// TypeScript, the Rust and the Go document each reused over the session (a recovering parse that adopts
// nothing reuses fewer; where the Rust or the Go document's arena holds too much garbage, by one rule:
// shouldReclaim, it is compacted and the edit adopts as before, so the three counts are one).
const typedAndBack = (name: string, init: string, at: number, typed: string, reused: number): BrokenReuse => ({ name, init, reused, batches: [
  ...[...typed].map((ch, i): EditBatch => [[at + i, at + i, ch]]),
  ...[...typed].map((_, i): EditBatch => [[at + typed.length - 1 - i, at + typed.length - i, '']]),
] });
type BrokenReuse = { name: string; init: string; batches: EditBatch[]; reused?: number };
const UNSOUND_TS: BrokenReuse[] = [
  { name: "entry run", init: "catch (e) { }\n;\nit(\"n\", function () { a(); const q = k ? 1 : () => { r(); }; });\n", batches: [[[15, 15, "function"]]] },
  { name: "entry shortcuts", init: "x = c ? (y) => { g(); h(); } : z;\nr (const v of xs) { if (v) continue; h(v); }\nasync function* q() { yield await z; }\n", batches: [[[99, 99, "function"]]] },
  { name: "final counting", init: "it(\"n\", function /() { a(); const q = k ? 1 () => ){ r(); }; });\n", batches: [[[56, 59, ""]]] },
  { name: "re-bind (a ternary whose operand holds a function)", init: "it(\"n\", functifutionon () { a(finally); const q( = k ?  : () *=> ${{ r(); }; });\n", batches: [[[44, 44, "=>"]]] },
];
const UNSOUND_JS: BrokenReuse[] = [
  { name: "dropped slots", init: "export default function () { }\nfor (const v of xcase 1:s) { if (v) continue; h(v); }\nconst t = `a${b}c`;\n", batches: [[[101, 102, ""]], [[68, 68, "."]]] },
];
// The strict run passes the nesting limit (parser-ir.ts DEPTH_LIMIT) in an attempt it then drops, reads the text to its end and is
// refused for it: the statement after the damage, which it adopted, is not moved a second time by the recovering parse. (It was: an
// offset past the text in TypeScript, and a token index past the list, which panics where the tree is read, in Go and Rust.)
const atLimit = (name: string, levels: number, open: string, core: string, close: string, typed: string): BrokenReuse => {
  const at = open.length * levels + core.length;
  return { name: `typed at the nesting limit: ${name}`, init: `${open.repeat(levels)}${core}${close.repeat(levels)};\nz;\n`, batches: [[[at, at, typed]], [[at, at + typed.length, '']]] };
};
const codeKeysInit = 'import { a, b } from "m";\nfunction big(xs) {\n' + Array.from({ length: 12 }, (_, i) => `  let v${i} = f(${i}, xs[${i}]);\n`).join('') + '  return v0;\n}\n'
  + Array.from({ length: 8 }, (_, i) => `const w${i} = () => { g(${i}); };\n`).join('') + 'class K { m() { return 1; } }\ndone();\n';
const codeKeysAt = codeKeysInit.indexOf('  let v6');
const codeKeys = (stmt: number, block: number): BrokenReuse[] => [
  typedAndBack('a statement typed in a function and deleted', codeKeysInit, codeKeysAt, '  foo(a, [b, 1]).then((r) => r ? 1 : 2);\n', stmt),
  typedAndBack('a block typed in a function and deleted', codeKeysInit, codeKeysAt, '  if (ok) { while (n) { n--; } } else { h(); }\n', block),
];
const htmlKeysInit = '<div class="a" id=\'x\'><p hidden>some text</p><img src="a.png"><ul><li>one<li>two</ul></div>\n'.repeat(12);
// (Go compacted an old tree whose rows a demanded slash had dropped, after the bounded strict run had taken its arena: "kid ranges out of order")
const UNSOUND_JSX: BrokenReuse[] = [
  { name: 'edited after a demanded slash', init: 'import r from""\nimport e from""\nimport e from"\nfunction e,t}{<m<`/', batches: [[[58, 58, '`']], [[45, 45, '=>']]] },
];
// An edit inside a token ahead of an end tag of another name: the tree is kept, and with it an error that quotes the start tag's name.
// Two edits inside a token whose text the parse reads (relex-family.ts relexHeld): a kept tree is not the fresh parse's.
// An element left open: the recovering parse reads the text from another token list (mend-family.ts), and after the first and the fourth edit from
// the document's own. A tree of the one keeps no rows for a parse of the other. The mending lex reads the text of strings too (mendStray): an edit in one
// that leaves every token as it was may make it mend, or not.
// (Rust's relex counted one down from the length of an empty token list: a panic in a debug build, found by the fuzz)
const FROM_EMPTY: BrokenReuse = { name: 'typed into an empty document', init: '', batches: [[[0, 0, '<b']], [[2, 2, '>']], [[0, 3, '']], [[0, 0, '(']]] };
const ELEMENT_KEYS: BrokenReuse[] = [
  FROM_EMPTY,
  { name: 'before an end tag of another name', init: 'y = "ab";\nx = <b>c</d>;\n', batches: [[[6, 6, 'q']], [[7, 7, 'r']], [[0, 1, 'zz']]] },
  { name: 'a digit in the start of a part of a name', init: '<a-1b></a-1b', batches: [[[3, 3, '3']], [[3, 4, '']], [[12, 12, 'o']], [[12, 13, '']]] },
  { name: 'a text that a type parameter list may stand before', init: 'new<T>(1o</', batches: [[[7, 8, '']], [[7, 7, '1']]] },
  { name: 'a `<` in a string behind an open element', init: 'x = <p>\n  <"ab"<i c="ab"/> ', batches: [[[12, 12, '<']], [[12, 13, '']]] },
  // (every token as it was, but the value's second quote now stands behind `=`: mend-family.ts mendQuote takes the value for one left open)
  { name: 'an `=` typed at the end of a value over two lines', init: 'x = <i a="b\nc"{...d}>f</i>;\ny = [1 2];\n', batches: [[[13, 13, '=']], [[13, 14, '']], [[13, 13, 'd']]] },
  { name: 'an element left open and not, in turns', init: 'x = <p>\n  <i>\n  <b c="d">e</b>\n  f(a);\n</p>;\ny = [1, 2];\nz = 3;\n', batches: [[[12, 12, '/']], [[12, 13, '']], [[1, 1, 'x']], [[17, 18, '']], [[17, 17, 'b']], [[16, 16, ' ']]] },
];
// An edit that keeps a token's kind and makes it begin with `/` (no literal of these grammars): the recovering parse then reads the text from another
// token list (mend-family.ts mendAsk), and a kept tree is not the fresh parse's.
const MEND_BY_EDIT: BrokenReuse = { name: 'an unknown character that becomes the mark of an end tag', init: '<b><b<#', batches: [[[6, 7, '/']], [[6, 7, '#']], [[6, 7, '/']]] };
// A raw body cut at its unfinished close tag (lex-family.ts cutFns): edits that make, move, name and take away the cut, one of them far behind it.
const cutEdits = (name: string, a: string, body: string, b: string, end: string): BrokenReuse => {
  const at = (a + body).length, far = (n: number) => at + n + b.length;
  return { name, init: a + body + b, batches: [[[at, at, '</']], [[at + 2, at + 2, end.slice(0, 2)]], [[far(4), far(4), `</${end}>`]], [[far(4), far(4) + end.length + 3, '']], [[at + 4, at + 4, end.slice(2)]], [[at - 1, at, '']], [[at + 1, at + 1, 'q']], [[0, 0, ' ']]] };
};
// Many of them, of an element that needs no close tag: without the failure memo in the recording forms (target-ts.ts REC_MEMO_TS), 2^30 tries.
const MANY_CUTS: BrokenReuse = { name: 'thirty raw elements without the end of their close tags', init: '<title>a</title <i>x</i>\n'.repeat(30), batches: [[[8, 8, 'b']], [[400, 400, '<']]] };
// Two comparisons that read as a tag with a body cut to nothing: edits behind its `>`, in a name and far before the `>` (relex-family.ts relexCutBody).
const NOT_CUT: BrokenReuse = { name: 'comparisons that read as a raw element cut to nothing', init: 'T<style a b c></s<b>', batches: [[[17, 17, 'Y']], [[17, 18, '']], [[6, 7, '']], [[6, 6, 'e']], [[17, 20, '']], [[17, 17, 'Y']]] };
const CLOSE_NOT_CUT: BrokenReuse = { name: 'a close tag with a `<` in it that reads as a raw element cut to nothing', init: '<></<style></style ', batches: [[[18, 18, 'b']], [[18, 19, '']]] };
// An edit in a close tag's name that makes the cut and takes it away: the tokens are the same, the strict lex is not (the document kept the strict
// error of the text before).
const CUT_IN_NAME: BrokenReuse = { name: 'a raw body cut to nothing by an edit in the close tag\'s name', init: 'component C() { <style></style x }', batches: [[[25, 25, 's']], [[25, 26, '']], [[30, 30, 'e']], [[30, 31, '']]] };
// The other way round, from a document opened with the cut (Rust: no strict error at all was left).
const CUT_FROM_NAME: BrokenReuse = { name: 'a raw body no longer cut to nothing after an edit in the close tag\'s name', init: 'component C() { <style></stylee x }', batches: [[[30, 31, '']], [[30, 30, 'e']]] };
// The strict verdict of a text with a cut raw body is asked over the first 64 tokens after the last one at level zero, and a page has more in one element:
// a row that starts at the 65th was adopted without a step forward, for ever (Go and Rust: memory to the end, one key).
const VERDICT_WINDOW: BrokenReuse = { name: 'a raw body cut far behind the start of the element around it', init: `<div>${'<p>x</p>'.repeat(12)}<textarea>x</textare\n</div>\n`, batches: [[[121, 121, 'a']], [[121, 122, '']]] };
const BROKEN_REUSE: Record<string, BrokenReuse[]> = {
  elementdialect: [MEND_BY_EDIT, cutEdits('a raw body cut and not', 'component C() { <a><style>a {}', ' b', '<b/></a> <c/> }', 'style'), CUT_IN_NAME, CUT_FROM_NAME],
  'textdialect-tagstart': [NOT_CUT, CLOSE_NOT_CUT],
  tagdialect: [MEND_BY_EDIT],
  attrdialect: [{ ...MEND_BY_EDIT, init: '=  =<b><<~b>', batches: [[[9, 10, '/']], [[9, 10, '~']], [[9, 10, '/']]] }],
  javascriptreact: [...UNSOUND_JSX, ...ELEMENT_KEYS],
  // typescript 1982 -> 2048 and 2280 -> 2312, javascript 1982 -> 1976 and 2212 -> 2234, html 11511 -> 11503
  // (land/recovery-bar-at-failure: the first repair point where the strict parse failed): the broken states are
  // repaired differently, so other rows lie where the next keystroke can adopt them (every state still ≡ parseTotal).
  // javascript's statement session loses 54 rows and gains 48 at the keystrokes where the recovered tree switches
  // between closing `big` at the cursor (`expected '}'`, the statements after it top-level, the last `}` stray) and
  // repairing the typed call in place (the statements after it inside `big`); html's trees are the same at 100 of 106
  // keystrokes (the others: a stray tag's `$error` one level up), and the count moves by 1-3 at 48 keystrokes, 46 of
  // them with the same tree: the attempts that reach it differ, and so do the rows they adopt (34 lost, 26 gained).
  // typescript 2048 -> 2024 (land/bracket-follow): at four keystrokes of the statement session (the text ending in
  // `.then((` and `.then((r)`, typed and deleted) 25 rows -> 19. There a `(` is not closed, so the bracket check before a
  // parenthesized candidate reads to the end of the text for its close, and the reads are in the entry's extent: the
  // rows that read was over are no longer adoptable at the next keystroke (states ≡ parseTotal at every keystroke).
  // typescript 2312 -> 2342, html 11503 -> 11851, javascript 2234 -> 2246 (land/recovery-kept-rows): where a key leaves the tokens as the parse reads
  // them, the whole broken tree is kept, and every row of its table counts.
  typescript: [
    // a declaration that fails after it asked for a division, and a statement that ends before that slash: the document's parse left
    // the slash read as a division, the fresh one as the regex the lexer guessed, and the skipped tokens show it
    { name: 'a slash asked for by a declaration that failed', init: 'declare class C{x=B<>=', batches: [[[21, 21, '/e/']], [[25, 25, ' ']]] },
    FROM_EMPTY, ...UNSOUND_TS, atLimit('type arguments that are a `<`', DEPTH_LIMIT, '[', 'y', ']', '<T'), atLimit('a pattern that is an array', DEPTH_LIMIT, '[', '', ']', '[]'), ...codeKeys(2024, 3006)],
  javascript: [...UNSOUND_JS, atLimit('a pattern that is an array', DEPTH_LIMIT - 1, '[', '', ']', '[]'), ...codeKeys(1976, 2910)],
  // (Go's parseTotal, not the edit: the strict parse reads the text after the last `>` in the form it needs, the recovery skips all of
  // it, and the tree named the strict parse's tokens: it ended a byte early. The document of the same text was right.)
  typescriptreact: [{ name: 'a text the recovery skips past the nesting limit', init: `${'<i>'.repeat(DEPTH_LIMIT + 1)}${'</i>'.repeat(DEPTH_LIMIT + 1)}\ninterface I{<>()`, batches: [[[3 * (DEPTH_LIMIT + 1), 3 * (DEPTH_LIMIT + 1), '{}']]] }, ...ELEMENT_KEYS],
  // html 5532 -> 11511 (land/tag-scoped-repair): the element typed half-way is a broken text whose recovered tree is the
  // document's own (a missing end tag supplied, recovery-family.ts "Repairs scoped by a tag") where it was one `$error` over
  // the rest of the text, so the keystrokes after it reuse that tree's rows (typescript, go and rust alike).
  // html 11851 -> 12416 (land/quotes): while `id="` and `id="s` are typed the value ends at its line's end, not at the next quote of the
  // page, so the elements behind it keep their rows.
  html: [FROM_EMPTY, cutEdits('a raw body cut and not', '<div><textarea>a', 'b', '<p>c</p></div>', 'textarea'), MANY_CUTS, VERDICT_WINDOW,
    // (lex-family.ts lexQuoteCut: the edit is far behind the open quote, whose end it moves: relexCutsHold asks each of them again)
    { name: 'an open quote whose second one is typed far behind it', init: '<div><a b="c <p>d</p></div>', batches: [[[17, 17, '"']], [[17, 18, '']], [[18, 18, '"']], [[18, 19, '']], [[17, 17, '>']], [[17, 17, '"']]] },
    typedAndBack('an element typed between elements and deleted', htmlKeysInit, htmlKeysInit.length / 2, '<section id="s"><p>new <b>text</b></p><br></section>\n', 12416)],
};
// The same sessions in two targets: equal states (totalCheck gives the offsets in UTF-16 units). Not the
// entries reused: each target's equal its own strict Doc's (checked per runner).
function crossCheck(a: TotalState[][], b: TotalState[][], who: string, name: (i: number) => string, bad: string[]): void {
  a.forEach((s, i) => {
    const diff = s.findIndex((x, k) => { const y = b[i]?.[k]; return !y || !sameState(x, y) || x.r !== y.r; });
    if (diff >= 0) {
      const x = s[diff]! as Record<string, unknown>, y = (b[i]?.[diff] ?? {}) as Record<string, unknown>;
      const fields = Object.keys(x).filter((f) => JSON.stringify(x[f]) !== JSON.stringify(y[f]));
      bad.push(`${who}: ${name(i)}, state ${diff} differs in ${fields.join(', ')}: ${fields.map((f) => `${f} ${JSON.stringify(x[f]).slice(0, 120)} vs ${JSON.stringify(y[f]).slice(0, 120)}`).join('; ')}`);
    }
  });
}
// a token of no kind and no literal: a character no token begins with
const unknownChar = (st: TotalState): boolean => st.t.some((v, j) => j % 5 === 2 && v === 0 && st.t[j + 1] === 0);
const median = (xs: number[]): number => { const s = [...xs].sort((p, q) => p - q); return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; };

function oneCharEdits(doc: string, ins: string[] = ['x', ' ', '}', '{', '`', '$', '/']): [number, number, string][] {
  const out: [number, number, string][] = [];
  for (let at = 0; at <= doc.length; at++) {
    for (const ch of ins) out.push([at, at, ch]);
    if (at < doc.length) out.push([at, at + 1, '']);
  }
  return out;
}
// The reuse an edit keeps, as a total that may only rise: per grammar and target, the rows reused
// (the Doc's `reused`) summed over the grammar's edit sessions (EDIT_SCENARIOS, the validated run).
// A change that makes a document re-parse more than before lowers a total and fails here; a gain
// is recorded (ADOPT_COVERAGE_RECORD=1 writes the totals of the targets and grammars that ran).
const COVERAGE_FILE = new URL('./adopt-coverage.json', import.meta.url);
const ADOPT_COVERAGE = JSON.parse(readFileSync(COVERAGE_FILE, 'utf8')) as Record<string, Record<string, number>>;
const RECORD_COVERAGE = process.env.ADOPT_COVERAGE_RECORD === '1';
const CUT_UNDO = `x = 1;${' b;'.repeat(65)} /**/`;
const EDIT_SCENARIOS: Record<string, EditScenario[]> = {
  // Tokens decided by what stands behind them (lex-family.ts lineWalk): a value may go on over an escaped line end, a name is one only before
  // `=` or its line's end. A key near the end of a file relexes its own line; taken by the units its pattern holds, each of these tokens had
  // read to the end of the file, and every key lexed all of it.
  gitconfig: [
    { init: `[a]\n${'\tb = "c d" e\n\tf\n'.repeat(300)}`, batches: [[[4800, 4800, 'x']], [[4801, 4801, 'y']]], maxRelexed: 8 },
    // The edit is in what a token looked at, not in the token: the `=` behind a name and its blanks, the line end behind a name alone.
    { init: '[a]\nb   = c\nd = e\n', batches: [[[8, 9, '']], [[8, 8, '=']]] },
    { init: '[a]\nb   \nd = e\n', batches: [[[8, 8, 'c']], [[8, 9, '=']]] },
    // At the end of the text: a backslash that ends the last value, then a line it continues on; a name, then its value.
    { init: '[a]\nb = c\\', batches: [[[10, 10, '\nd']]] },
    { init: '[a]\nb', batches: [[[5, 5, ' ']], [[6, 6, '= c']]] },
    // A quote opened over an escaped line end and closed on the next line; a character beyond ASCII, then an escape before it.
    { init: '[a]\nb = c\nd = e\n', batches: [[[8, 8, '"']], [[10, 10, '\\']], [[16, 16, '"']]] },
    { init: '[a]\nb = "cd"\ne = f\n', batches: [[[10, 10, '\u00e9']], [[10, 10, '\\n']]] },
  ],
  // An indent grammar with a reuse plan (test/fixtures/indententries.ts): a comment that replaces
  // white space of its length changes only the Indent's comment flag, which the item's
  // `noCommentBefore` reads (the item that held a nested block no longer parses); the reverse edit
  // gives it back. Items before the edit are reused, edits that indent or dedent move zero-width
  // Indent / Dedent tokens at one offset.
  indententries: [
    { init: 'x\na  \n  b\nc', batches: [[[4, 5, '#']]] },
    { init: 'x\na  \n  b\nc', batches: [[[4, 5, '#']], [[4, 5, ' ']]] },
    { init: 'x\na\n  b\n  d\nc\ne', batches: [[[8, 8, '  ']]] },
    { init: 'x\na\n  b\n  d\nc\ne', batches: [[[6, 8, '']]] },
    { init: 'x\na\nb\nc\nd', batches: [[[4, 4, '  ']]] },
    { init: 'x\na\n  b\nc\nd', batches: [[[3, 3, '\n']]] },
    { init: Array.from({ length: 30 }, (_, i) => `k${String.fromCharCode(97 + (i % 26))}\n  v`).join('\n'), batches: [[[40, 41, 'q']]], minReused: 5 },
  ],
  // yaml (rows for entries, items and documents): a comment that replaces white space of
  // its length before a plain scalar's continuation (the comment flag ends the scalar), and a line
  // break inside a flow that becomes a blank (the multi-line flow flag of the token after it).
  yaml: [
    // One call of two edits, the text between them does not lex (quotes put around a value, in both orders; a flow opened and closed)
    { init: 'a: b\nc: d\n', batches: [[[3, 3, '"'], [5, 5, '"']]] },
    { init: 'a: b\nc: d\n', batches: [[[4, 4, '"'], [3, 3, '"']]] },
    { init: 'a: b\nc: d\ne: f\n', batches: [[[3, 3, '['], [10, 10, ']'], [5, 6, ','], [7, 8, ':']]] },
    // A string being typed: the text does not lex until it is closed. The document keeps the tokens and the entries of the last one that did.
    { init: 'k:\n  - a: 1\n    b: c\n'.repeat(80), batches: [[[808, 808, '"']], [[810, 810, 'x']], [[0, 0, '#\n']], [[813, 813, '"']]] },
    { init: 'k:\n  - a: 1\n    b: c\n'.repeat(80), batches: [[[808, 808, '"']], [[810, 810, 'x']], [[811, 811, '"']]], maxRelexed: 24, minReused: 230 },
    { init: 'a: b  \n  c\nd: e\n', batches: [[[5, 6, '#']]] },
    { init: 'a: b #\n  c\nd: e\n', batches: [[[5, 6, ' ']]] },
    { init: 'a: [b,\n c]\nd: e\n', batches: [[[6, 7, ' ']]] },
    { init: 'a: [b,  c]\nd: e\n', batches: [[[6, 7, '\n']]] },
    { init: 'a: 1\nb:\n  - c\n  - d\n', batches: [[[9, 9, '  ']]] },
    { init: '::\n-: x\n', batches: [[[4, 4, ' ']]] },
    // The windowed relex (src/ir/indent-family.ts "The lexer restarted"). One word of 80 entries relexes a few lines.
    { init: 'k:\n  - a: 1\n    b: c\n'.repeat(80), batches: [[[807, 807, 'x']]], maxRelexed: 24 },
    { init: 'k:\n  - a: 1\n    b: c\n'.repeat(80), batches: [[[808, 808, 'x']]], maxRelexed: 24, minReused: 237 },
    // An entry's nested nodes are reused at another depth, under another kind of parent, and beside a flow whose entry changed.
    { init: 'a:\n  b:\n    c: 1\n    d: 2\n  e: 3\nf: 4\n', batches: [[[3, 5, '- ']], [[3, 5, '  ']]] },
    { init: 'a: {b: [c, {d: e}], f: g}\nh: &x\n  i: j\n  k: *x\nl: |\n  m\nn: o\n', batches: [[[4, 5, 'q']], [[34, 34, ' ']], [[34, 35, '']]] },
    // Each condition of a restart, by the edit that gives another tree without it:
    // a line scan that began at an unterminated quote passes its line feed (`it's`: the edit makes the entry nest);
    { init: "a:\n- it's\n- foo\nb: 1\n", batches: [[[15, 15, ': x']]] },
    // so does a quoted region's at a line feed after a backslash, and at the next one;
    { init: 'a:\n- x "a\\\n  b\n- foo\nb: 1\n', batches: [[[20, 20, ': x']]] },
    // a verbatim tag without its `>` was read to the end of the text;
    { init: 'a: !<b\nc: d\ne: f\n', batches: [[[16, 16, '>']]] },
    // a `?` waits for its `:`; a tag handle is in force; one is declared for the next document;
    { init: '? a\n: b\nc: d\n', batches: [[[6, 6, '- ']]] },
    { init: '%TAG !e! tag:x,2000:\n---\na: b\nc: d\n', batches: [[[33, 33, '!e!t ']]] },
    { init: '%TAG !e! tag:x,2000:\n---\na: b\nc: d\n', batches: [[[24, 24, ' !e!t']]] },
    // inside a flow; after a block scalar.
    { init: 'a: [b,\n c,\n d,\n e]\nf: g\n', batches: [[[12, 12, 'x: ']]] },
    { init: 'k: |\n  b\n# x\nd: e\n', batches: [[[13, 13, 'x']]] },
    // The resync: the same token at the same stack height, under another column of the stack.
    { init: 'a:\n    b:\n      c: 1\n      d: 2\n   e: 3\n   f: 4\n', batches: [[[3, 4, '']]] },
    // The same token on the same stack, held by another node: `- b` is text of `a`, until a `- ` before `&x` makes it the next item.
    { init: 'k:\n  &x\n      a\n  - b\n' + 'j: c\n'.repeat(20), batches: [[[5, 5, '- ']], [[5, 7, '']]], minReused: 19 },
    // Levels opened by several indicators of one line: their columns read back at a restart, and lost and found by an edit of the line.
    { init: '- - - a\n' + '    - b\n'.repeat(20) + '  - c\n', batches: [[[79, 79, 'x']], [[4, 6, '']], [[4, 4, '- ']]] },
    { init: '- []: a\n  b: c\nd\n', batches: [[[4, 5, '']], [[4, 4, ':']]] },
    // The outer `?` still waits when the inner one has its `:`; the inner one waits at the column of its own level.
    { init: '? ? a\n  : b\nc: d\n', batches: [[[12, 12, ': - ']]] },
    { init: '- ? a\n  : b\n', batches: [[[10, 10, '- c: ']]] },
    // The holder read back at a restart: the edit is on the line after the token.
    { init: 'k:\n  &x\n      a\n  - b\nj: c\n', batches: [[[20, 20, 'd']], [[18, 19, '']]] },
    // The holder's column alone changes what a further line is; a further line begins and ends at a comment, a `:` and a column.
    { init: 'k: a\n    b\n  | c\nj: d\nl: e\n', batches: [[[15, 15, ':']], [[15, 16, '']], [[12, 12, '#']], [[12, 13, '']], [[10, 12, '']]] },
    { init: 'k: a\n    b\n  c\nj: d\nl: e\n', batches: [[[0, 0, '- ']], [[0, 2, '']], [[0, 0, ' - ']], [[9, 10, ' ']], [[9, 10, '\n']]] },
    { init: '---\n  a: b\n  c: d\n---\n- e\n', batches: [[[4, 6, '']], [[11, 13, '']], [[4, 4, ' ']], [[12, 12, ' ']]] },
  ],
  calc: [
    // A document opened on a text without a reused node, its first parse refused, then edited again (Go crashed: it kept the old
    // tree's root over an arena the refused parse had begun again).
    { init: '', batches: [[[0, 0, '1;=']], [[3, 3, ' ']], [[2, 3, '']]], longSession: true },
    { init: ' ', batches: [[[0, 0, '=']], [[0, 0, ' ']], [[0, 1, '-(-a);\n']], [[7, 8, '']]], longSession: true },
    { init: '1+2*3', batches: [[[3, 3, '4']]] },
    { init: '1+2*3', batches: [[[1, 3, '']]] },
    { init: '1+2*3', batches: [[[2, 5, '(7-8)']]] },
    { init: '1+2*3', batches: [[[0, 0, '9-']], [[6, 7, '']]] },
    { init: calcLargeInit, batches: [[[600, 601, '9']]], large: true, maxRelexed: 8 },
    { init: '1 2;', batches: [[[1, 2, '']]] },
    { init: calcLargeInit, batches: [[[calcLargeInit.length, calcLargeInit.length, '+4']]], maxRelexed: 5 },
    { init: calcLargeInit, batches: [[[0, 1, '9']]], maxRelexed: 8 },
    // S7b tree-reuse scenarios
    { init: calcReuseInit, batches: [[[calcReuseMid, calcReuseMid + 1, '9']]], minReused: 30 },
    { init: calcReuseInit, batches: [[[calcReuseFirstEq, calcReuseFirstEq + 1, '9']]], minReused: 1 },
    { init: calcReuseInit, batches: [[[calcReuseLastEq, calcReuseLastEq + 1, '9']]], minReused: 1 },
    { init: calcReuseInit, batches: [[[calcReuseSemi - 1, calcReuseSemi + 1, '9;']]], minReused: 1 },
    { init: calcReuseInit, batches: [[[calcReuseMid, calcReuseMid + 1, '9']], [[calcReuseMid, calcReuseMid + 1, '8']]], minReused: 30 },
    // Boundary-hit must be exact (===): merging b;c via `;`→`+` lands on `d`; a `>=` mutant would adopt too early.
    { init: 'a;\nb;\nc;\nd;', batches: [[[4, 5, '+']]] },
    // Mid overshoot past the suffix candidates (`c;` and `d;` merge into the last entry): the entry
    // group keeps the two prefix rows `a;` `b;` (reused 2; the old top-level mechanism gave up and
    // parsed afresh, reused 0). ≡ fresh.
    { init: 'a;\nb;\nc;\nd;', batches: [[[7, 8, '+']]], reused: 2 },
    // A rejected text between accepted ones, then an edit that makes one statement two: the
    // document's reuse state after a rejection is no state of an earlier tree (a row table that
    // the next parse both read and filled lost `d;` and `f;` here: reused 2).
    { init: 'a;\nb;\nc+e;\nd;\nf;', batches: [[[3, 4, 'x']], [[3, 4, '+']], [[3, 4, 'b']], [[7, 8, ';']]], reused: 4 },
    // S7c long arena session: ≥20 continuous edits; each cumulative prefix treeEq + final ≡ fresh.
    { init: calcLongInit, batches: calcLongBatches, longSession: true, minReused: 1 },
    // Reject-then-edit: batch 1 breaks the doc; batch 2 must not resurrect a partial old
    // tree via reuse (a Go parse wrapper without the full-consumption guard did exactly that).
    { init: 'let a = 1;\nlet b = 2;\nlet c = 3;', batches: [[[19, 20, '']], [[29, 30, '4']]], reused: 0 },
    // Reject-then-repair: same setup, batch 2 restores validity: the statements around it are taken from the last text that parsed
    // (until 2026-12-23 the rejected text left the document nothing: reused 0). ≡ fresh.
    { init: 'let a = 1;\nlet b = 2;\nlet c = 3;', batches: [[[19, 20, '']], [[19, 19, '2']]], reused: 2 },
    // Relex across the edit merges tokens (`12`+`34` → `1234`): resync only after the merge.
    { init: '12+34+56', batches: [[[2, 3, '']]] },
  ],
  javascript: [
    // A comment typed in front of 66 statements takes them all, and goes again: more than 128 tokens to read in a text without a tree, where the
    // document's lexing stops early, the parse needs more, and the edit is made again in full (relex-family.ts THE CUT).
    { init: CUT_UNDO, batches: [[[4, 4, '/*']], [[4, 6, '']]] },
    // Calls one after another whose texts do not lex or do not parse (a string left open; a bracket left open; both), the
    // second and third row with an edit before the open place: the first text that parses again takes the statements from the last one that did.
    { init: 'f();\nx = a;\ng();\nh();\n', batches: [[[9, 9, '"']], [[11, 11, 'b']], [[12, 12, '"']]], reused: 3 },
    { init: 'f();\nx = a;\ng();\nh();\n', batches: [[[9, 9, '(']], [[0, 1, 'ff']], [[12, 12, ')']]], reused: 2 },
    { init: 'f();\nx = a;\ng();\nh();\n', batches: [[[9, 9, '["']], [[0, 0, 'q;\n']], [[15, 15, '"']], [[16, 16, ']']]], reused: 2 },
    // One call of two edits, the text between them does not lex (a template made of a name): the tokens and the statements around it are kept.
    { init: 'f();\nx = a;\ng();\nh();\n', batches: [[[9, 9, '`'], [11, 11, '`']]], maxRelexed: 5, reused: 3 },
    // The document's kept tokens across edits (relex-family.ts: kept, lexed, shifted): an identifier made a
    // keyword by one edit is in the shifted suffix of the next, in the kept prefix of the one after, and an
    // identifier again at the end; every state's tokens and tree ≡ a fresh document's.
    { init: "a = b\nfoo;\nc = d;\ne = f;\n", batches: [[[4, 5, 'void']], [[0, 0, 'q;\n']], [[28, 29, 'g']], [[7, 11, 'b']]], longSession: true },
    { init: 'let a = 1;\nf(a);', batches: [[[8, 9, '42']]] },
    { init: 'let a = 1;\nf(a);', batches: [[[11, 16, '']]] },
    { init: 'let a = 1;\nf(a);', batches: [[[4, 5, 'b'], [12, 13, 'b']]] },
    { init: 'let a = 1;\nf(a);', batches: [[[16, 16, '\ng(b);']], [[0, 4, 'var']]] },
    { init: 'let a = 1;\nf(a);\n'.repeat(80), batches: [[[688, 689, '9']]], large: true, maxRelexed: 15 },
    { init: 'var q = `x${a/b}y`;', batches: [[[12, 13, 'c']]] },
    // predecessor peeked into second stmt (ext > tokEnd); editing that region must not keep stmt0
    { init: jsLookaheadInit, batches: [[[jsLookaheadEdit, jsLookaheadEdit + 1, '+']]], maxReused: 1 },
    // Same-text token re-entering at template depth 1 must not resync (see templatejs).
    { init: 'a = {b} // `\n;', batches: [[[4, 5, '`${']]] },
    // Edit inside a hole: regex/division state and template depth both resume from the anchor.
    { init: 'a; `b${x}c`; d / e / f;', batches: [[[7, 8, 'g / h']]] },
    // Division → regex flip far from the edit; suffix adoption needs equal prev-token/paren state.
    { init: 'x = a / b / c; `t${y}u`;', batches: [[[4, 6, '']]] },
    { init: jsLargeInit, batches: [[[jsLargeEdit, jsLargeEdit + 1, '9']]], large: true, maxRelexed: 15 },
    // A template with an invalid escape is valid only tagged (a `cooked` reference refuses it): an
    // edit that removes or adds its tag, or the line break that makes it one, changes the verdict
    // of the same template tokens, so the document must not adopt the old node.
    { init: 'x = 1;\ntag`\\u${a}`;\ny = 2;', batches: [[[7, 10, '']]] },
    { init: 'x = 1;\n`\\u${a}`;\ny = 2;', batches: [[[7, 7, 'tag']]] },
    { init: 'x = a\n`\\u`;\ny = 2;', batches: [[[5, 5, ';']]] },
    { init: 'x = a;\n`\\u`;\ny = 2;', batches: [[[5, 6, '']]] },
    // A program on one line, divisions far before the edit: the window is around the edit. (Each was taken for a failed regular
    // expression, which would have read its line, so a keystroke in a minified file lexed again from the first one.)
    { init: `x=a/b;y=f(a)/2/c;${'var c=1;f(c);'.repeat(80)}`, batches: [[[17 + 13 * 50 + 6, 17 + 13 * 50 + 7, '9']]], large: true, maxRelexed: 15 },
    // The regular expression behind the `)` of an `if` and behind a block, its closing slash taken away and typed again: there
    // the lexer did try one, and read to the end of the line.
    { init: 'if(a)/b;c/;', batches: [[[9, 10, '']], [[9, 9, '/']]] },
    { init: '{}/b;c/;', batches: [[[6, 7, '']], [[6, 6, '/']]] },
    ...CTX_EDITS,
    ...MALFORMED_EDITS,
    ...NEST_SCENARIOS,
    ...WRAPPED_SCENARIOS,
    ...REFUSED_PIECE_ROWS.javascript!,
  ],
  // The same edits of the [Await]/[Yield] context (test/context-cases.ts) on the typescript grammar.
  typescript: [
    ...CTX_EDITS,
    ...NEST_SCENARIOS,
    ...WRAPPED_SCENARIOS,
    ...REFUSED_PIECE_ROWS.typescript!,
  ],
  javascriptreact: WRAPPED_SCENARIOS,
  typescriptreact: [
    ...NEST_SCENARIOS,
    ...WRAPPED_SCENARIOS,
    // One of an element's two names renamed (rejected), then the other (accepted again), around and inside another element.
    { init: 'x = <a.b k="1"><c>t</c>{y}</a.b>;\nz = 1;', batches: [[[7, 8, 'd']], [[30, 31, 'd']], [[16, 17, 'e']], [[21, 22, 'e']], [[5, 6, 'f']], [[28, 29, 'f']]] },
    // A text `(` behind a fragment's `<>`: the guess at `<Name>(` is not made there, so its read may not count for the `<`
    // behind it (the fresh lex saw three tokens, `=<>`, the edit's window two: other restart points).
    { init: '=<><', batches: [[[3, 3, '(']]] },
    // An edit far after a type-parameter signature (`<T>(x: T) => x` in a type, `<b>(x) y</b>` an element):
    // the lexer's guess read the bracket and what follows it and no further, so the document relexes a window around the
    // edit. (Every token after the signature was relexed while its recorded reach was the end of the text.)
    ...['type F = <T>(x: T) => x;\n', 'const g = <b>(x) y</b>;\n'].map((head): EditScenario => {
      const init = head + 'let a = 1;\nf(a);\n'.repeat(80);
      return { init, batches: [[[head.length + 688, head.length + 689, '9']]], large: true, maxRelexed: 15 };
    }),
    // An edit inside an element or a template's hole, no token near it at depth 0: the window begins before that element or
    // template, as many tokens in a text four times as long. (It began at the start of the text.)
    ...['x = <a b="c">t {y}</a>;\n', 'x = `t${f(y)}`;\n'].flatMap((tail) => [80, 320].map((n) => ({ tail, n }))).map(({ tail, n }): EditScenario => {
      const init = 'let a = 1;\nf(a);\n'.repeat(n) + tail, at = init.lastIndexOf('y');
      return { init, batches: [[[at, at + 1, 'z']]], large: true, maxRelexed: 24 };
    }),
  ],
  templatejs: [
    { init: '`a${x}b`;', batches: [[[4, 5, 'y']]] },
    { init: '`a${ {x} }b`;', batches: [[[6, 7, 'y']]] },
    { init: '`a${x}b`;', batches: [[[2, 4, '']]] },
    { init: '`a${x}b${y}c`;', batches: [[[6, 7, 'z']]] },
    { init: ('`a${x}b`; f(1);\n').repeat(50), batches: [[[600, 601, '9']]], large: true, maxRelexed: 15 },
    { init: '`a`; z; `b${x}c`;', batches: [[[5, 6, 'w']]] },
    // Removing a hole: the head/tail split of the first template disappears.
    { init: '`a${x}b` + c + `d${y}e`;', batches: [[[2, 6, '']]] },
    // Adding a hole next to an existing one: template depth after the edit differs from the old stream.
    { init: 'f(`a${x}b`, c);', batches: [[[8, 8, '${y}']]] },
    // `{` → `${`: the old `b` (td 0) reappears at the shifted offset inside a hole (td 1) with equal text —
    // adopting it would keep `}` as a brace; the comment-swallowed backtick keeps both texts lexable.
    { init: 'a = {b} // `\n;', batches: [[[4, 5, '`${']]] },
    // Edit inside the first hole: anchor search must back off to a td == 0 token, then resync.
    { init: tplLargeInit, batches: [[[3, 4, 'y']]], maxRelexed: 15 },
  ],
  envspec: [
    // Existing scenes — reused pinned from S8 measurement (was 0 under shape-A-only).
    { init: 'A=1\nB=2', batches: [[[2, 2, '3']]], minReused: 1 },
    { init: envspecLargeInit, batches: [[[600, 601, '9']]], large: true, maxRelexed: 10, minReused: 200 },
    // Comma→digit rejects the doc → full-parse fallback, reused:0.
    { init: 'A=fn(1,\n2)\nB=3', batches: [[[6, 7, '9']]], reused: 0 },
    { init: 'A=fn(1,\n2)\nB=3', batches: [[[4, 4, '(']]], reused: 0 },
    { init: 'A=1\n# note\nB=2', batches: [[[7, 7, 'x']]], minReused: 1 },
    { init: 'A=1\n\n\nB=2', batches: [[[4, 4, '\n']]], minReused: 1 },
    { init: 'A=1\nB=2\nC=3', batches: [[[3, 4, '\r\n\r\n']]] },
    { init: 'A=1\r\nB=2', batches: [[[4, 5, '']]] },
    { init: envspecLargeInit, batches: [[[envspecLargeInit.length, envspecLargeInit.length, 'Z=9']]], large: true, maxRelexed: 10, minReused: 200 },
    { init: 'A=fn(1,\n2)\nB=3', batches: [[[0, 0, 'X']], [[7, 7, '0']]], minReused: 1 },
    // S8 segment-reuse scenes
    { init: envReuseInit, batches: [[[envReuseMid, envReuseMid + 1, '9']]], minReused: 30 },
    { init: envReuseInit, batches: [[[envReuseFirstEq, envReuseFirstEq + 1, '9']]], minReused: 1 },
    { init: envReuseInit, batches: [[[envReuseLastEq, envReuseLastEq + 1, '9']]], minReused: 1 },
    { init: 'A=1\n\n\n\nB=2', batches: [[[4, 5, '']]], minReused: 1 }, // blank-line fold
    { init: 'A=1\n\nB=2', batches: [[[4, 4, '\n']]], minReused: 1 }, // blank-line expand
    { init: envFlowInit, batches: [[[envFlowEdit, envFlowEdit + 1, 'x']]], minReused: 2 }, // mid flow stmt; sides reused
    { init: envReuseInit, batches: envMultiBatches, longSession: true, minReused: 1 },
    // Go adopted entry Ext + tokDelta (pre-fix: reused 9 from stale keep-prefix watermarks).
    { init: envSegExtInit, batches: [[[0, 0, envSegExtIns]], [[envSegExtPoke, envSegExtPoke + 1, '9']]], reused: 8 },
    // Dropping a flow `(`: later tokens change flowDepth, so equal-text old tokens are not adopted.
    { init: 'A=fn(1,\n2)\nB=3\nC=4', batches: [[[4, 5, '']]] },
    // Opening a flow at the head swallows the next line break.
    { init: 'A=fn(1,\n2)\nB=3\nC=4', batches: [[[0, 0, 'X=g(\n']]] },
  ],
  envtpl: [
    { init: 'A=`x${B}y`\nC=2', batches: [[[6, 7, 'Q']]], fullRelex: true },
    { init: 'A=fn(`a`,\nb)\nB=`q${r}s`', batches: [[[4, 5, '']]], fullRelex: true },
    { init: 'A=1\nB=2', batches: [[[3, 3, '\nC=`z`']]], fullRelex: true },
    // A digit retyped 24 times: the Go and Rust documents' arena reaches the reclaim rule about every 12 edits and is
    // compacted (arCompact); every iteration's line break is a slot row whose handle is a leaf, which the compaction
    // must leave as it is (it panicked on a leaf handle: fc54e0f4).
    { init: envtplRetypeInit, batches: Array.from({ length: 24 }, (_, i): EditBatch => [[envtplRetypeAt, envtplRetypeAt + 1, String((i + 2) % 10)]]) },
  ],
  regexjs: [
    { init: 'var re = /[a-z]+/i; x / y;', batches: [[[11, 12, '0']]] },
    { init: 'x = a / b / c;', batches: [[[4, 6, '']]] },
    { init: 'if (x) /y/;', batches: [[[0, 2, 'f']]] },
    { init: regexjsLargeInit, batches: [[[600, 601, '9']]], large: true, maxRelexed: 15 },
    { init: 'f(x); a / b;', batches: [[[2, 2, '(']]] },
    { init: 'if (x) /y/;', batches: [[[11, 11, ' /z/;']]] },
    // `if (a)` → `f (a)`: the paren head flag flips, `/b/g` becomes division; adoption waits for equal state.
    { init: regexjsAfterParen, batches: [[[0, 2, 'f']]] },
    // `(a) / b` → `if (a) / b`: the reverse flip.
    { init: '(a) / b / c; d / e;', batches: [[[0, 0, 'if ']]] },
    // Edit at the head of a large doc: resume right after it.
    { init: regexjsLargeInit, batches: [[[4, 5, 's']]], maxRelexed: 15 },
  ],
  // A character typed into the text of the middle line of a page whose tags carry quoted attribute values: the relex
  // starts a few tokens before the edit, not at the head (a quoted value's failed `"…"` attempt at a `'` read one unit).
  // Reuse sites under longest match (fixtures/sitemoves.ts): `…!` is the second alternative, longer than the first
  // that matched the same tokens and made rows for `a`, `b`, `c`. The first edit moves everything (the rows and, in
  // place, the tree's nodes); the second deletes the `!`, so the first alternative is parsed again and asks for `a`,
  // `b`, `c` at its sites. A row left by the beaten candidate would give a node that is not the tree's and was not
  // moved (seen: treeEq false on each of the four with the row move taken out).
  sitemoves: [
    { init: 'x ; {a : b c}! ; y', batches: [[[0, 0, 'z ']], [[15, 16, '']]], reused: 3 },      // a rule's longest match, the winner without rows
    { init: 'x ; (a : b c)! ; y', batches: [[[0, 0, 'z ']], [[15, 16, '']]], reused: 5 },      // the winner with rows (`b`, `c`), moved down
    { init: 'x ; <t a : b c>! ; y', batches: [[[0, 0, 'z ']], [[17, 18, '']]], reused: 3 },    // a shared prefix's suffixes, the winner without rows
    { init: 'x ; [t a : b c]! ; y', batches: [[[0, 0, 'z ']], [[17, 18, '']]], reused: 5 },    // the winner with rows
    { init: 'x ; (a : b c)! ; y', batches: [[[0, 0, 'z ']]], reused: 5 },
    { init: 'x ; [t a : (b : c d)! e]! ; y', batches: [[[0, 0, 'z ']], [[26, 27, '']], [[22, 23, '']]], longSession: true, reused: 7 },
  ],
  operatorrows: OPERATOR_ROWS,
  // An entry rule that a rule calls (fixtures/nestedprogram.ts). Its rows were taken as the entry's: the statement after the edit
  // inside a block, and with it all that follows, over the `}`, so the document refused a text a fresh parse accepts.
  nestedprogram: [
    { init: '{a; b;} c;', batches: [[[2, 2, 'x']], [[2, 3, '']]] },
    { init: '{a; (b;) c;} (d;) e;', batches: [[[2, 2, 'x']], [[14, 14, '{']], [[21, 21, '}']]], longSession: true },
    // a `{` typed before statements, and its `}`: refused, then all of them inside the block
    { init: 'a; (b;) c;', batches: [[[0, 0, '{']], [[11, 11, '}']]], longSession: true },
  ],
  // Reuse sites (parser-ir.ts SitePlan; Node and Element): the nodes an edit reuses, and edits that must not reuse one.
  html: [
    // (as calc's first)
    { init: '', batches: [[[0, 0, '<br/></x>']], [[9, 9, ' ']], [[5, 9, '']]], longSession: true },
    { init: '<!-- c -->', batches: [[[10, 10, '<br/></x>']], [[19, 19, ' ']], [[15, 20, '']]], longSession: true },
    // One call of two edits, the text between them does not lex (quotes put around an attribute's value); the elements before are reused.
    { init: '<i>0</i><b>1</b><p a=x>y</p>', batches: [[[21, 21, '"'], [23, 23, '"']]], minReused: 1 },
    // The same in two calls: the text between them is one of the document, which keeps the elements of the last text that lexed.
    { init: '<i>0</i><b>1</b><p a=x>y</p>', batches: [[[21, 21, '"']], [[23, 23, '"']]], minReused: 1 },
    // The typed character re-parses the elements around it; every other element of the page is reused.
    { init: htmlLargeInit, batches: [[[htmlLargeEdit, htmlLargeEdit, 'x']]], large: true, maxRelexed: 15, minReused: SITE_ROW_MIN },
    // A node's end decided by the tokens after it: `<p>` ends at `<ul` (an omitted end tag) and not at `<xl`. Its own
    // tokens are unchanged by the edit; the tokens its parse read are not (a row is adopted by ext, not by tokEnd).
    // Reused: the text node `a` alone (with `tokEnd <= prefix` the `<p>` element and its node too, and the tree differs).
    { init: '<div><p>a<ul>b</ul></div>', batches: [[[10, 11, 'x'], [16, 17, 'x']]], reused: 1 },
    // The same with elements before and after: the text nodes `1` and `a`, the element `<b>` and its text node (the
    // page's first element is not in a repetition: no site).
    { init: '<i>1</i><div><p>a<ul>b</ul></div><b>2</b>', batches: [[[18, 19, 'x'], [24, 25, 'x']]], reused: 5 },
    // A deleted close tag rejects the page: nothing is reused, and the edit that puts it back takes from the tree before it.
    { init: '<div><b>a</b><i>c</i></div><u>d</u>', batches: [[[9, 13, '']]], reused: 0 },
    { init: '<div><b>a</b><i>c</i></div><u>d</u>', batches: [[[21, 27, '']], [[21, 21, '</div>']]], reused: 5 },
    // An omitted end tag deleted and typed: `<li>` ends at the next `<li>` either way; the elements around are reused.
    { init: '<ul><li>a</li><li>b<i>c</i></li><li>d</li></ul>', batches: [[[9, 14, '']]], reused: 6 },
    // A site's unit is the part of an iteration that reads nothing of the frame around it: the
    // child `<div>` was parsed under `<dd>`; under `<p>` its start tag ends the parent (the test
    // before the child's call reads the parent's name). Adopting the old row before that test
    // keeps the div inside the p (seen in a copy of the parser with the lookup moved before the
    // test: treeEq false).
    { init: '<dl><dd><div>x</div></dl>', batches: [[[5, 7, 'p']]], reused: 2 },
    // An opened raw-text element: what follows is its body, no element of it is a node any more.
    { init: '<div><b>a</b><i>c</i></div><u>d</u>', batches: [[[5, 5, '<script>']], [[5, 13, '']]], reused: 0 },
    // A typing session inside one element: each edit adopts from the table the edit before it left.
    { init: htmlLargeInit, batches: [[[htmlLargeEdit, htmlLargeEdit, 'x']], [[htmlLargeEdit + 1, htmlLargeEdit + 1, 'y']], [[htmlLargeEdit, htmlLargeEdit + 2, '']], [[htmlLargeInit.length - 1, htmlLargeInit.length - 1, '<a>k</a>']]], longSession: true, minReused: SITE_ROW_MIN },
    // A paste that makes more rows of its own than the page has: the parse's table grows to eight times the rows it needs, then past the page's own
    // table (siteRoom). Rows that found no room are not seen in the tree, only in the nodes the next step reuses.
    { init: htmlRowsInit, batches: [[[5, 5, htmlRowsPaste]]], reused: 1433 },
    // The keys after it need few rows: that table is let go (siteEnd), the next key fills a new one, and a second paste grows it again.
    { init: htmlRowsInit, batches: [[[5, 5, htmlRowsPaste]], [[14, 14, 'b']], [[14, 15, '']], [[htmlRowsInit.length - 6, htmlRowsInit.length - 6, htmlRowsPaste]], [[14, 14, 'b']]], longSession: true, minReused: 6000 },
  ],
  // The same inside a Vue SFC's template block (the root word holds the block's element count there).
  vuesfc: [
    { init: vuesfcLargeInit, batches: [[[vuesfcLargeEdit, vuesfcLargeEdit, 'x']]], large: true, maxRelexed: 15, minReused: SITE_ROW_MIN },
    { init: '<template><div><b>a</b><i>c</i></div><u>d</u></template>\n<script>x</script>\n', batches: [[[19, 23, '']]], reused: 0 },
    { init: '<template><div><b>a</b><i>c</i></div><u>d</u></template>\n<script>x</script>\n', batches: [[[15, 15, '<script>']], [[15, 23, '']]] },
    { init: '<template><p>{{ a }}<i :b>x</i></p>{{ c }}<u>{{ d }}</u></template>\n', batches: [[[12, 12, ' v-pre']], [[12, 18, '']]] },
  ],
  sfc: [
    { init: sfcLargeInit, batches: [[[sfcLargeEdit, sfcLargeEdit, 'x']]], large: true, maxRelexed: 15, minReused: SITE_ROW_MIN },
    // A deleted close tag rejects the document (no optional end tags): nothing is reused, and the edit that puts it
    // back takes from the tree before it.
    { init: '<tpl><div><b>a</b><i>c</i></div><u>d</u></tpl>\n<scr>x</scr>\n', batches: [[[14, 18, '']]], reused: 0 },
    { init: '<tpl><div><b>a</b><i>c</i></div><u>d</u></tpl>\n<scr>x</scr>\n', batches: [[[14, 18, '']], [[14, 14, '</b>']]], reused: 1 },
  ],
  vuetpl: [
    { init: vuetplLargeInit, batches: [[[vuetplLargeEdit, vuetplLargeEdit, 'x']]], large: true, maxRelexed: 15, minReused: SITE_ROW_MIN },
    // A deleted close tag rejects the template: nothing is reused, and the edit that puts it back takes from the tree before it.
    { init: '<div><b>a</b><i>c</i></div><u>d</u>', batches: [[[9, 13, '']]], reused: 0 },
    { init: '<div><b>a</b><i>c</i></div><u>d</u>', batches: [[[9, 13, '']], [[9, 9, '</b>']]], reused: 4 },
    { init: '<div><b>a</b><i>c</i></div><u>d</u>', batches: [[[5, 5, '<script>']], [[5, 13, '']]], reused: 0 },
    // `v-pre` typed and deleted: the element's content changes from Vue's syntax to text and back; no node of it is
    // reused, the element after it is (`<u>`, its node and its interpolation's).
    { init: '<p>{{ a }}<i :b>x</i></p>{{ c }}<u>{{ d }}</u>', batches: [[[2, 2, ' v-pre']], [[2, 8, '']]], reused: 3 },
    { init: '<p>{{ a }}<i :b>x</i></p>{{ c }}<u>{{ d }}</u>', batches: [[[2, 2, ' v-pre']]], reused: 3 },
    { init: vuetplLargeInit, batches: [[[vuetplLargeEdit, vuetplLargeEdit, 'x']], [[vuetplLargeEdit + 1, vuetplLargeEdit + 1, 'y']], [[vuetplLargeEdit, vuetplLargeEdit + 2, '']], [[vuetplLargeInit.length - 7, vuetplLargeInit.length - 7, '<a>k</a>']]], longSession: true, minReused: SITE_ROW_MIN },
  ],
};

// ── (land/total-relex-failed-scan) A total lex's token made after a failed scan: its reads ──
// A total lex delivers a token where the strict lex would stop: a character no token begins with, after every
// candidate of its dispatch arm failed, and an unterminated token, after its own kind's strict scan failed. Those
// failed scans may read far past the token (to the end of the line or the text); an edit there must relex the
// token. Each row failed before the total relex's look plan noted them (lex-family.ts lexLookPlan, total):
// - an unknown `\` whose identifier-escape scan read to the end: `\u{` typed into `\u{a}` (one identifier);
// - an unterminated `"` of one character whose strict string scan read to the end of its line: `"\x1` typed
//   into `"\x1E` (an unterminated string of five);
// - the same, the second edit of a session: the first recorded the `"` in the document's long readers.
const TOTAL_FAILED_SCAN_SESSIONS: { name: string; init: string; batches: EditBatch[] }[] = [
  { name: 'unknown character after a failed identifier-escape scan', init: '\\u{', batches: [[[3, 3, 'a}']]] },
  { name: 'unterminated string after a failed string scan', init: '"\\x1', batches: [[[4, 4, 'E']]] },
  { name: 'unterminated string, a long reader the first edit recorded', init: '"\\x1\nb;', batches: [[[7, 7, 'c']], [[4, 4, 'E']]] },
  // An open quote whose text goes on over an escaped line end (one unit or two), edits on the line it reaches and on the one behind it.
  { name: 'unterminated string over an escaped line end', init: 'a = "b\\\nc\nd;\ne;', batches: [[[9, 9, 'x']], [[12, 12, 'y']], [[10, 10, '"']], [[10, 11, '']], [[7, 7, ' ']]] },
  { name: 'unterminated string over an escaped CR LF', init: "a = 'b\\\r\nc\nd;", batches: [[[9, 9, 'x']], [[7, 8, '']], [[9, 9, "'"]]] },
  { name: 'unterminated string, a character beyond ASCII behind its backslash', init: 'a = "b\\n\nc;', batches: [[[7, 8, '\u00e9']], [[5, 5, 'x']]] },
  // A bracket check of the edited text asks for its slash tokens (cursor.algo.ts slashIn: the arrow head, whose guessed
  // regex `/ b(1), c = (3 /` hides a bracket); the Go document answered from the list of the text before, which has none.
  { name: 'slash tokens typed into a bracket checked before', init: '(a = {} * b(1), c = (3 * 1)) => a;', batches: [[[8, 9, '/'], [23, 24, '/']], [[8, 9, '*']], [[8, 9, '/']]] },
];
// ── (end land/total-relex-failed-scan) ──

// The windowed relex of an indent grammar's total document (src/ir/indent-family.ts): a quote no token closes is a token of
// no kind whose scan read to the end of the text, so no token after it is a restart point.
const YAML_INDENT_SESSIONS: { name: string; init: string; batches: EditBatch[] }[] = [
  { name: 'a closing quote deleted and typed again two lines later', init: 'a: "b"\nc: d\ne: f\n', batches: [[[5, 6, '']], [[15, 15, '"']]] },
  { name: 'an unknown character typed, then a line after it edited', init: 'a:\n  - b\n  - c\nd: e\nf: g\n', batches: [[[7, 7, '`']], [[21, 21, 'h']], [[7, 8, '']]] },
];
// Templates open inside each other, more than 8 bits count (fixtures/card.ts), a line break in every hole so that the lines inside are places
// a lexer could start again at: an edit after them all while they are open, in the innermost of closed ones, among the closers and in the
// line after. A depth that came round to 0 restarts the lexer there with no template open: `}` is then no template's.
const DEEP_HOLES: typeof YAML_INDENT_SESSIONS = [255, 256, 257, 512].flatMap((n) => {
  const open = `a = ${'`x${\n'.repeat(n)}b +\nc +\nd`, shut = `${open}${'\n}y`'.repeat(n)}\nh\n`, end = open.length;
  return [
    { name: `${n} open templates, closed one by one at the end`, init: open, batches: [[[end, end, ' + e']], [[end + 4, end + 4, '\n}y`']], [[end + 8, end + 8, '\n}`']]] as EditBatch[] },
    { name: `${n} closed templates, edited inside, among the closers and after them`, init: shut, batches: [[[end - 1, end, 'e + f']], [[end - 5, end - 5, '}']], [[end - 5, end - 4, '']], [[end + 4 + 4 * (n >> 1), end + 4 + 4 * (n >> 1), 'z']], [[shut.length + 5, shut.length + 5, '\n  k']]] as EditBatch[] },
  ];
});
const TOTAL_INDENT_SESSIONS: Record<string, typeof YAML_INDENT_SESSIONS> = { yaml: YAML_INDENT_SESSIONS, card: DEEP_HOLES };

// A document opened in a goal keeps it through its edits (JavaScript's goals, docs/GRAMMAR.md "Goals"). Each row's final
// text is read differently under its goal than with none named (one rejects what the other accepts), so a document
// that dropped its goal on an edit gives the no-goal verdict and the row fails. It was probed in TypeScript; in Go and
// Rust it was only type-checked, until these rows ran an edit session there.
const GOAL_EDIT_SESSIONS: { goal: string; only?: string; name: string; init: string; batches: EditBatch[] }[] = [
  { goal: 'script', name: 'import.meta typed into a script', init: 'a;\nb;\n', batches: [[[5, 5, 'import.meta;']]] },
  { goal: 'script', name: 'top-level await typed into a script', init: 'a;\nb;\n', batches: [[[0, 0, 'await 0;\n']]] },
  { goal: 'module', name: 'return typed into a module', init: 'a;\nb;\n', batches: [[[5, 5, 'return;']]] },
  { goal: 'module', name: 'a name edited into await in a module', init: 'var x;\nvar y;\n', batches: [[[4, 5, 'await']]] },
  { goal: 'commonjs', name: 'export typed into a commonjs script', init: 'return;\nb;\n', batches: [[[8, 8, 'export {};']]] },
  // (a document whose first parse is not told its goal: in TypeScript it was not, and only an edit read the goal)
  { goal: 'module', name: 'return in a module, opened and not edited', init: 'return;', batches: [] },
  // (Annex B.1.1's comments: the relex is handed the goal, and the break that makes `-->` first on its line is before the tokens it changes)
  { goal: 'script', only: 'javascript', name: 'a line break typed before `-->`', init: 'a; --> b c\n', batches: [[[2, 2, '\n']]] },
  { goal: 'script', only: 'javascript', name: 'a comment\'s line break before `-->` deleted and typed again', init: 'a;/*\n*/ --> b c\nd;\n', batches: [[[4, 5, '']], [[4, 4, '\n']]] },
  // (`<` was decided after an attempt at `<!--` that read as far as the edit)
  { goal: 'commonjs', only: 'javascript', name: '`<!-` completed to `<!--`', init: 'a <!- b c;\nd;\n', batches: [[[5, 5, '-']]] },
  // (the tokens a document opens with, kept by an edit before them)
  { goal: 'script', only: 'javascript', name: 'an edit before a `-->` comment', init: 'a;\nb;\n--> c d\n', batches: [[[2, 3, ' ']]] },
  { goal: 'module', name: 'a module edited three times', init: 'a;\n', batches: [[[3, 3, 'return;']], [[3, 10, '']], [[3, 3, 'var await;']]] },
];
// The class runs every grammar that a table above names, and each name is a portable case: the grammars were once
// chosen by three of the tables, and a row of another one, or under a name that is no case, would not run and nothing would say so.
const EDIT_TABLES: Record<string, object> = { FRAME_EDIT_DOCS, ADOPT_BREAK, BROKEN_REUSE, EDIT_SCENARIOS, DEPTH_EDIT, LEVEL_EDITS, WIDE_EDITS, HOLE_EDIT_GRAMMARS: Object.fromEntries([...HOLE_EDIT_GRAMMARS].map((g) => [g, true])) };
const noCase = Object.entries(EDIT_TABLES).flatMap(([table, rows]) => Object.keys(rows).filter((g) => !CASES.some((c) => c.grammar === g)).map((g) => `${table}.${g}`));
if (noCase.length) { console.error(`rows of test/portable-edits.ts that never run (no such grammar in test/portable-cases.ts): ${noCase.join(', ')}`); process.exit(1); }
for (const { c, grammar, runners, oracleOut } of await prepareAll(selectedCases((c) => Object.values(EDIT_TABLES).some((rows) => c.grammar in rows)))) {
  const slash = slashFormsOf(grammar) !== null;
  const mends = hasMend(portableIR(grammar)), cuts = hasCut(portableIR(grammar));
  // The strict lex accepts the text and the total lex adds nothing to it (the tail of a hole open at the end).
  // (Not seen here: a relex window too wide on a text the strict lexer refuses and the total one reads without a diagnostic.)
  const lexesClean = (text: string): boolean => { const r = runners.find((x) => x.lexToks)!, t = r.lexToks!(text); return t !== null && t.length === r.lexTotal!(text)?.length; };
  // The total document's states per runner, compared across the targets after the runners ran.
  let traceReuse: string | undefined;   // the typing trace's reuse counts, of the first target
  const totalStates: { label: string; kind: string; states: TotalState[][]; name: (i: number) => string }[] = [];
  for (const r of runners) {
    // Every one-character insertion and deletion at every offset of small documents with template
    // holes (nested, holding strings, braces, templates, comments): the edited Doc ≡ a fresh parse
    // of the edited text, on the verdict and the CST, and its own validation (stream and tree
    // against a fresh lex and parse) holds. Exhaustive, not random: a random edit rarely lands
    // inside a hole, where the relex window must not restart.
    if (HOLE_EDIT_GRAMMARS.has(c.grammar) || FRAME_EDIT_DOCS[c.grammar]) {
      const sessions = (HOLE_EDIT_GRAMMARS.has(c.grammar) ? [...HOLE_EDIT_DOCS.map((doc) => ({ doc, ins: undefined as string[] | undefined })), ...LOOK_EDIT_DOCS, ...NEST_EDIT_DOCS, ...(c.grammar === 'typescript' ? NEST_EDIT_DOCS_TS : [])] : FRAME_EDIT_DOCS[c.grammar]!.map((d) => (typeof d === 'string' ? { doc: d, ins: FRAME_INS } : d)))
        .flatMap(({ doc: init, ins }) => oneCharEdits(init, ins).map((e) => ({ init, e, final: init.slice(0, e[0]) + e[2] + init.slice(e[1]) })))
        // the quick tier's sample (CHECK_QUICK=1): one edit in QUICK_EDIT_STRIDE of the list, which runs
        // offset by offset, so the sample moves across offsets and inserted characters alike
        .filter((_, i) => !QUICK || i % QUICK_EDIT_STRIDE === 0);
      const fresh = r.batch(sessions.map((x) => x.final));
      const edited = r.editBatch(sessions.map((x) => JSON.stringify({ init: x.init, batches: [[x.e]] })), false);
      const bad: string[] = [];
      let knownHit = 0;
      sessions.forEach((x, i) => {
        const a = edited[i]!, b = fresh[i]!;
        // The relexed stream itself (before the Doc parses it) ≡ a fresh lex: its alignment with
        // the old stream is the oracle's.
        let want: Align | null = null;
        try { want = expectAlign(grammar, x.init, [[x.e]]); } catch { /* the edited text does not lex */ }
        const why = a.ok !== b.ok ? `edited ${a.ok ? 'accepts' : 'rejects'}, fresh ${b.ok ? 'accepts' : 'rejects'}`
          : a.ok && a.cst !== b.cst ? 'CSTs differ'
          : a.align && (a.align.streamEq === false || a.align.treeEq === false) ? `validation streamEq=${a.align.streamEq} treeEq=${a.align.treeEq}`
          : want && (!a.align || a.align.oldN !== want.oldN || a.align.newN !== want.newN || a.align.prefix !== want.prefix || a.align.suffix !== want.suffix) ? `relexed stream ≠ a fresh lex (align ${JSON.stringify(a.align)}, oracle ${JSON.stringify(want)})` : '';
        const known = HOLE_EDIT_EXPECTED_FAIL.find((k) => k.doc === x.init && JSON.stringify(k.edit) === JSON.stringify(x.e));
        if (known) { if (!why) bad.push(`expected-fail passes now, remove it (${known.reason}): ${JSON.stringify(x.init)} edit ${JSON.stringify(x.e)}`); else knownHit++; return; }
        if (why) bad.push(`${why}: ${JSON.stringify(x.init)} edit ${JSON.stringify(x.e)}`);
      });
      console.log(`  ${c.grammar}/${r.label}: ${sessions.length - bad.length - knownHit}/${sessions.length} one-character edits in and around template holes, regex attempts and reads past a token's end ≡ fresh (${knownHit} expected-fail)`);
      for (const smp of bad.slice(0, 6)) console.log(`      ${smp}`);
      gate.failures += bad.length;

      // The total document after the same edits (most leave an unterminated token or a character no
      // token begins with); where the text lexes before and after, its relex window is the strict
      // Doc's (the total relex costs a valid edit nothing).
      {
        const tb: string[] = [];
        const got = totalCheck(r, sessions.map((x) => ({ init: x.init, batches: [[x.e]] })), tb, (i) => `${JSON.stringify(sessions[i]!.init)} edit ${JSON.stringify(sessions[i]!.e)}`, slash);
        totalStates.push({ label: r.label, kind: 'one-character edits', states: got, name: (i) => `${JSON.stringify(sessions[i]!.init)} edit ${JSON.stringify(sessions[i]!.e)}` });
        let valid = 0, invalid = 0, vv = 0;
        sessions.forEach((x, i) => {
          const a = edited[i]!.align, st = got[i]![1];
          if (!st) return;
          if (st.d.length > 0 || unknownChar(st)) invalid++;
          // the strict Doc lexed the old text and the edited one: equal windows
          // (so too where a total lex cuts a raw body at an unfinished close tag: parse() may accept such a text, whose cut the total document keeps)
          // (a grammar with slash forms or a mending lex: a state's tokens are its tree's, so whether the lexer's own reading, the one a
          // relex keeps, meets an error is asked of the lexer)
          const st0 = got[i]![0]!, lexes = (q: TotalState, text: () => string): boolean => q.e < 0 && (slash || mends || cuts ? lexesClean(text()) : q.d.length === 0 && !unknownChar(q));
          const clean = lexes(st0, () => x.init) && lexes(st, () => applyEdits(x.init, [[x.e]]));
          if (a && a.relexed !== undefined && clean) {
            valid++;
            if (a.relexed !== st.r) tb.push(`${JSON.stringify(x.init)} edit ${JSON.stringify(x.e)}: total relex window ${st.r} ≠ the strict Doc's ${a.relexed}`);
          }
          // parsed strictly before and after: the strict Doc's reuse
          if (a && strictTree(st0) && strictTree(st) && (!cuts || clean)) {
            vv++;
            if (a.reused !== st.u) tb.push(`${JSON.stringify(x.init)} edit ${JSON.stringify(x.e)}: the total document reused ${st.u} entries, the strict Doc ${a.reused}`);
          }
        });
        console.log(`  ${c.grammar}/${r.label}: total document: ${sessions.length - tb.length}/${sessions.length} of the same edits ≡ a fresh total lex (tokens, lexer diagnostics) and parseTotal (tree, diagnostics); ${valid} that lex strictly relex the strict Doc's window, ${vv} that parse strictly before and after reuse the strict Doc's entries, ${invalid} leave an unterminated token or an unknown character`);
        for (const smp of tb.slice(0, 6)) console.log(`      ${smp}`);
        gate.failures += tb.length;
      }
    }

    const indentSessions = TOTAL_INDENT_SESSIONS[c.grammar];
    if (indentSessions) {
      const tb: string[] = [];
      const st = totalCheck(r, indentSessions, tb, (i, k) => `${indentSessions[i]!.name}, edit ${k}`, slash);
      totalStates.push({ label: r.label, kind: 'windowed indent relex', states: st, name: (i) => indentSessions[i]!.name });
      for (const m of tb) console.log(`  ${c.grammar}/${r.label}: ${m}`);
      gate.failures += tb.length;
    }

    // The total document: the edits that introduce, remove and edit inside each kind, and the typing trace.
    if (HOLE_EDIT_GRAMMARS.has(c.grammar)) {
      const tb: string[] = [];
      const kinds = TOTAL_KIND_EDITS.map((k) => ({ init: k.init, batches: [[k.batch]] as EditBatch[] }));
      const ks = totalCheck(r, kinds, tb, (i) => TOTAL_KIND_EDITS[i]!.kind, slash);
      // each introduced kind shows: a lexer diagnostic, or a token of no kind
      TOTAL_KIND_EDITS.forEach((k, i) => {
        const st = ks[i]![1]!, open = st.d.length > 0 || unknownChar(st);
        if (open !== !k.kind.endsWith('removed')) tb.push(`${k.kind}: the edited text ${open ? 'still holds' : 'holds no'} unterminated token or unknown character`);
      });
      const malformed = [...MALFORMED_EDITS, { init: 'x = `a`;\ny;', batches: [[[6, 6, '!']], [[5, 5, '\\u{'], [3, 99, '']], [[9, 10, 'z']]] as EditBatch[] }];
      const ms = totalCheck(r, malformed, tb, (i, k) => `malformed edit, session ${i}, batch ${k}`, slash);
      const fl = totalCheck(r, TOTAL_FLAG_SESSIONS, tb, (i, k) => `${TOTAL_FLAG_SESSIONS[i]!.name}, edit ${k}`, slash);
      // the nesting limit across an edit (DEPTH_EDIT): the total document's states ≡ parseTotal's, the strict Doc's ≡ a fresh parse's
      {
        const de = DEPTH_EDIT[c.grammar]!;
        const states = totalCheck(r, [de], tb, (_, k) => `nesting limit, edit ${k}`, slash)[0]!;
        const texts = de.batches.reduce((acc, b) => [...acc, applyEdits(acc[acc.length - 1]!, [b])], [de.init]);
        const want = [false, true, false];
        states.forEach((st, k) => { if ((st.g.length > 0) !== want[k]) tb.push(`nesting limit, edit ${k}: ${st.g.length} diagnostics, expected ${want[k] ? 'the limit\'s' : 'none'}`); });
        const edited = r.editBatch(de.batches.map((_, k) => JSON.stringify({ init: de.init, batches: de.batches.slice(0, k + 1) })), false);
        const fresh = r.batch(texts.slice(1));
        edited.forEach((e, k) => { if (e.ok !== fresh[k]!.ok || e.cst !== fresh[k]!.cst || e.ok !== !want[k + 1]) tb.push(`nesting limit, strict Doc, edit ${k + 1}: ${e.ok ? 'accepted' : 'rejected'}, a fresh parse ${fresh[k]!.ok ? 'accepts' : 'rejects'}${e.ok && fresh[k]!.ok ? ' (another tree)' : ''}`); });
      }
      // each session's edits leave a flagged token, and the ones typed and deleted, or closed, end with none
      TOTAL_FLAG_SESSIONS.forEach((f, i) => fl[i]!.slice(1).forEach((st, k) => {
        const open = st.d.length > 0 || unknownChar(st), want = !(/(deleted|closed)$/.test(f.name) && k === f.batches.length - 1);
        if (open !== want) tb.push(`${f.name}, edit ${k + 1}: the edited text ${open ? 'still holds' : 'holds no'} unterminated token or unknown character`);
      }));
      totalStates.push({ label: r.label, kind: 'sessions over flagged tokens', states: fl, name: (i) => TOTAL_FLAG_SESSIONS[i]!.name });
      // (land/total-relex-failed-scan) tokens made after a failed scan
      const fs = totalCheck(r, TOTAL_FAILED_SCAN_SESSIONS, tb, (i, k) => `${TOTAL_FAILED_SCAN_SESSIONS[i]!.name}, edit ${k}`, slash);
      totalStates.push({ label: r.label, kind: 'tokens made after a failed scan', states: fs, name: (i) => TOTAL_FAILED_SCAN_SESSIONS[i]!.name });
      const trace = typingTrace();
      const ts = totalCheck(r, [trace], tb, (_, k) => `typing trace, character ${k}`, slash);
      totalStates.push({ label: r.label, kind: 'the kinds and the typing trace', states: [...ks, ...ts, ...ms], name: (i) => TOTAL_KIND_EDITS[i]?.kind ?? (i === ks.length ? 'typing trace' : `malformed edit, session ${i - ks.length - 1}`) });
      const states = ts[0]!.slice(1);
      // The strict Doc over each prefix of the trace: where the text parses strictly before and after the last edit, the total document
      // reused what the strict Doc reused, or more: the rows below an operator rule are made in an edit's parse and not on opening
      // (onEditTs), and in a text that is refused the total document has parsed more of it again (behind an unclosed template: all the rest),
      // where the strict Doc kept the rows it opened with. Up to the first such text: the same.
      const strictRuns = r.editBatch(trace.batches.map((_, k) => JSON.stringify({ init: trace.init, batches: trace.batches.slice(0, k + 1) })), true);
      const vvu: number[] = [], both: string[] = [];
      let refused = false, same = 0;
      states.forEach((st, k) => {
        const prev = ts[0]![k]!, a = strictRuns[k]!.align;
        refused ||= !strictTree(st);
        if (!strictTree(prev) || !strictTree(st)) return;
        vvu.push(st.u);
        both.push(`${k + 1}: ${a?.reused}/${st.u}`);
        if (!refused) same++;
        if (a?.reused === undefined || a.reused > st.u || (!refused && a.reused !== st.u)) tb.push(`typing trace, character ${k + 1}: the total document reused ${st.u} entries, the strict Doc ${a?.reused}`);
      });
      // (the text is TypeScript: the javascript grammar refuses it, and compares the states above alone)
      const parses = strictTree(ts[0]![0]!);
      if (parses && same === 0) tb.push('typing trace: no character before the first refused text was compared');
      // ... the counts are the same in every target, and in the parser that makes those rows on opening too (EmitOptions.openRows) both documents' are one.
      if ((traceReuse ??= both.join(' ')) !== both.join(' ')) tb.push(`typing trace: the strict and the total document reused ${both.join(' ')}, in the first target ${traceReuse}`);
      if (r.label === 'typescript' && parses) {
        const file = `${TMP}/open-rows-${c.grammar}.ts`;
        writeFileSync(file, emitParser(grammar, tsTarget, { recovery: true, openRows: true }));
        const lib = await import(file) as TsLib, strict = lib.createDoc(trace.init), total = lib.createTotalDoc(trace.init);
        let ok = true, n = 0;
        trace.batches.forEach((b, k) => {
          const edits = b.map(([start, end, text]) => ({ start, end, text })), was = ok;
          ok = strict.edit(edits) !== null;
          total.edit(edits);
          const s = (strict.align() as Align | null)?.reused, t = (total.align() as Align | null)?.reused;
          if (was && ok && (n++, s !== t)) tb.push(`typing trace, rows made on opening too, character ${k + 1}: the total document reused ${t} entries, the strict Doc ${s}`);
        });
        if (n === 0) tb.push('typing trace, rows made on opening too: no character was compared');
      }
      // the edit relexed to the end of input when its window holds every token from the edit on
      const toEnd = states.filter((st, k) => st.r >= st.t.filter((_, j) => j % 5 === 0).filter((off) => off >= trace.at + k).length).length;
      const rs = states.map((st) => st.r), n = states.map((st) => st.t.length / 5);
      const invalid = states.filter((st) => st.d.length > 0 || unknownChar(st)).length;
      console.log(`  ${c.grammar}/${r.label}: total document: ${kinds.length} edits (introduce / remove / inside each unterminated kind and an unknown character) and a ${states.length}-edit typing trace ≡ a fresh total lex${tb.length ? ` (${tb.length} MISMATCH)` : ''}; trace: tokens relexed per edit median ${median(rs)}, max ${Math.max(...rs)}, a fresh total lex ${median(n)} (median); ${toEnd}/${states.length} edits relex to the end of input; ${invalid} texts hold an unterminated token; tree and diagnostics ≡ parseTotal, ${vvu.length} edits that parse strictly before and after reuse the strict Doc's entries (median reused ${vvu.length ? median(vvu) : 0})`);
      for (const smp of tb.slice(0, 6)) console.log(`      ${smp}`);
      gate.failures += tb.length;
    }

    // The total document: a breaking edit after nodes its strict run adopts (ADOPT_BREAK).
    const adoptBreaks = ADOPT_BREAK[c.grammar];
    if (adoptBreaks) {
      const tb: string[] = [];
      const got = totalCheck(r, adoptBreaks, tb, (i, k) => `breaking edit after adopted nodes, session ${i}, batch ${k}`, slash);
      got.forEach((st, i) => {
        if (st.length !== 5) return;
        if (!strictTree(st[0]!) || !strictTree(st[4]!)) tb.push(`breaking edit, session ${i}: the text before the break or after its undoing does not parse strictly`);
        if (st[1]!.p === null || st[2]!.p === null || st[3]!.p === null) tb.push(`breaking edit, session ${i}: the edited text parses strictly (the row tests nothing)`);
      });
      totalStates.push({ label: r.label, kind: 'breaking edits after adopted nodes', states: got, name: (i) => `breaking edit, session ${i}` });
      console.log(`  ${c.grammar}/${r.label}: total document: ${adoptBreaks.length} sessions that break a text after nodes the strict run adopts, type on and undo the break: strict error, tree and diagnostics ≡ parseTotal${tb.length ? ` (${tb.length} MISMATCH)` : ''}`);
      for (const smp of tb.slice(0, 6)) console.log(`      ${smp}`);
      gate.failures += tb.length;
    }

    const levelEdits = LEVEL_EDITS[c.grammar];
    if (levelEdits) {
      const tb: string[] = [], texts = levelEdits.map((e) => applyEdits(e.init, e.batches)), fresh = r.batch(texts);
      const states = totalCheck(r, levelEdits, tb, (i) => `levels of a kept end, edit ${i}`, slash);
      r.editBatch(levelEdits.map((e) => JSON.stringify(e)), false).forEach((e, i) => {
        if (e.ok !== fresh[i]!.ok || e.cst !== fresh[i]!.cst) tb.push(`levels of a kept end, strict Doc, edit ${i}: ${e.ok ? 'accepted' : 'rejected'}, a fresh parse ${fresh[i]!.ok ? 'accepts' : 'rejects'}`);
      });
      const over = fresh.filter((f) => !f.ok).length;
      if (over === 0 || over === fresh.length) tb.push('levels of a kept end: the edits do not cross the nesting limit');
      totalStates.push({ label: r.label, kind: 'levels of a kept end', states, name: (i) => `edit ${i}` });
      console.log(`  ${c.grammar}/${r.label}: ${levelEdits.length} edits that put a row with a kept end deeper (${over} past the nesting limit), strict and total ≡ fresh${tb.length ? ` (${tb.length} MISMATCH)` : ''}`);
      for (const smp of tb.slice(0, 6)) console.log(`      ${smp}`);
      gate.failures += tb.length;
    }

    const wideEdits = WIDE_EDITS[c.grammar];
    if (wideEdits) {
      const fresh = r.batch(wideEdits.map((e) => applyEdits(e.init, e.batches)));
      const got = r.editBatch(wideEdits.map((e) => JSON.stringify({ init: e.init, batches: r.utf8Edits ? bytesOf(e.init, e.batches) : e.batches })), false);
      const bad = got.flatMap((e, i) => (e.ok === fresh[i]!.ok && e.cst === fresh[i]!.cst && e.align?.streamEq === true ? [] : [`${JSON.stringify(wideEdits[i])}: ${e.cst ?? 'no tree'} vs ${fresh[i]!.cst ?? 'no tree'}`]));
      console.log(`  ${c.grammar}/${r.label}: ${wideEdits.length} edits after characters beyond ASCII ≡ fresh${bad.length ? ` (${bad.length} MISMATCH)` : ''}`);
      for (const smp of bad.slice(0, 6)) console.log(`      ${smp.slice(0, 400)}`);
      gate.failures += bad.length;
    }

    // The total document: rows reused in a broken text (BROKEN_REUSE).
    const brokenReuse = BROKEN_REUSE[c.grammar];
    if (brokenReuse) {
      const tb: string[] = [];
      const got = totalCheck(r, brokenReuse, tb, (i, k) => `broken-text reuse, ${brokenReuse[i]!.name}, batch ${k}`, slash);
      let rows = 0;
      got.forEach((st, i) => {
        const b = brokenReuse[i]!;
        if (!st.some((q) => q.p !== null || q.g.length > 0)) tb.push(`broken-text reuse, ${b.name}: no state of the session is a broken text (the row tests nothing)`);
        // (pinned for the TypeScript, Rust and Go runners)
        const at = ['typescript', 'rust', 'go'].indexOf(r.label);
        if (b.reused === undefined || at < 0) return;
        const have = st.slice(1).reduce((n, q) => n + Math.max(0, q.u), 0);
        rows += have;
        const want = b.reused;
        if (have !== want) tb.push(`broken-text reuse, ${b.name}: the session reused ${have} rows, recorded ${want}`);
      });
      totalStates.push({ label: r.label, kind: 'broken-text reuse', states: got, name: (i) => `broken-text reuse, ${brokenReuse[i]!.name}` });
      console.log(`  ${c.grammar}/${r.label}: total document: ${brokenReuse.length} sessions through broken texts (one per way a row was once reused wrongly; a statement, a block, an element typed and deleted) ≡ parseTotal after every edit${['typescript', 'rust', 'go'].includes(r.label) ? `, ${rows} rows reused` : ''}${tb.length ? ` (${tb.length} MISMATCH)` : ''}`);
      for (const smp of tb.slice(0, 6)) console.log(`      ${smp}`);
      gate.failures += tb.length;
    }

    if (c.grammar === 'javascript') {
      let ok = 0;
      const rows = GOAL_EDIT_SESSIONS.filter((row) => row.only === undefined || row.only === c.grammar);
      for (const row of rows) {
        const final = applyEdits(row.init, row.batches);
        const edited = r.edit(JSON.stringify({ goal: row.goal, init: row.init, batches: row.batches }), false);
        const fresh = r.batch([final], row.goal)[0]!;
        const want = oracleOut(final, row.goal), none = oracleOut(final);
        // the row means something: the goal and no goal differ in the verdict
        if (want.ok === none.ok) { gate.failures++; console.log(`  ${c.grammar}/${r.label}: goal row "${row.name}" does not tell the goal from none (goal ok=${want.ok}, no goal ok=${none.ok})`); continue; }
        if (edited.ok === fresh.ok && (!edited.ok || edited.cst === fresh.cst) && edited.ok === want.ok && edited.align?.treeEq !== false) ok++;
        else { gate.failures++; console.log(`  ${c.grammar}/${r.label}: goal edit session "${row.name}" (${row.goal}, final=${JSON.stringify(final)}): edited ok=${edited.ok}, fresh in the goal ok=${fresh.ok}, oracle ok=${want.ok}`); }
      }
      console.log(`  ${c.grammar}/${r.label}: ${ok}/${rows.length} edit sessions in a goal ≡ a fresh parse in that goal`);
    }
    const editScenarios = EDIT_SCENARIOS[c.grammar];
    if (editScenarios) {
      let editOk = 0, alignOk = 0, fastOk = 0, coverage = 0;
      const runEdit = (json: string) => r.edit(json, false);
      const runFast = (json: string) => r.edit(json, true);
      for (const sc of editScenarios) {
        const final = applyEdits(sc.init, sc.batches);
        const payload = JSON.stringify({ init: sc.init, batches: sc.batches });
        const a = runEdit(payload);
        const b = r.run(final);
        if (a.ok === b.ok && (!a.ok || a.cst === b.cst) && a.ok === oracleOut(final).ok) editOk++;
        else {
          gate.failures++;
          console.log(`  ${c.grammar}/${r.label}: edit-session mismatch (final=${JSON.stringify(final)}) A ok=${a.ok} B ok=${b.ok}`);
        }
        const want = expectAlign(grammar, sc.init, sc.batches);
        if (a.align && a.align.oldN === want.oldN && a.align.newN === want.newN && a.align.prefix === want.prefix && a.align.suffix === want.suffix) {
          alignOk++;
          if (sc.large && want.prefix + want.suffix < want.oldN - 8) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: large-doc align too narrow prefix+suffix=${want.prefix + want.suffix} oldN=${want.oldN}`);
          }
          if (a.align.streamEq !== true) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: streamEq want=true got=${JSON.stringify(a.align.streamEq)}`);
          }
          if (a.align.treeEq !== true) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: treeEq want=true got=${JSON.stringify(a.align.treeEq)}`);
          }
          if (a.align.reused === undefined) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: reused field missing got=${JSON.stringify(a.align)}`);
          }
          const wantReused = sc.reused;
          if (wantReused !== undefined && a.align.reused !== wantReused) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: reused want=${wantReused} got=${JSON.stringify(a.align.reused)}`);
          }
          if (sc.minReused !== undefined && (a.align.reused === undefined || a.align.reused < sc.minReused)) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: reused want>=${sc.minReused} got=${JSON.stringify(a.align.reused)}`);
          }
          coverage += a.align.reused ?? 0;
          if (sc.maxReused !== undefined && (a.align.reused === undefined || a.align.reused > sc.maxReused)) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: reused want<=${sc.maxReused} got=${JSON.stringify(a.align.reused)}`);
          }
          if (sc.longSession) {
            for (let bi = 1; bi < sc.batches.length; bi++) {
              const prefixPayload = JSON.stringify({ init: sc.init, batches: sc.batches.slice(0, bi) });
              const p = runEdit(prefixPayload);
              if (p.align?.treeEq !== true) {
                gate.failures++;
                console.log(`  ${c.grammar}/${r.label}: longSession batch ${bi} treeEq want=true got=${JSON.stringify(p.align?.treeEq)}`);
              }
              const q = r.run(applyEdits(sc.init, sc.batches.slice(0, bi)));
              if (p.ok !== q.ok || (p.ok && p.cst !== q.cst)) {
                gate.failures++;
                console.log(`  ${c.grammar}/${r.label}: longSession batch ${bi}: ${p.ok ? 'a tree' : 'no tree'} where a fresh parse gives ${q.ok ? 'a tree' : 'none'}${p.ok && q.ok ? ', another one' : ''} (${JSON.stringify(sc.batches.slice(0, bi)).slice(0, 200)})`);
              }
            }
          }
          if (sc.maxRelexed !== undefined && (a.align.relexed === undefined || a.align.relexed > sc.maxRelexed)) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: relexed want<=${sc.maxRelexed} got=${JSON.stringify(a.align.relexed)}`);
          }
          if (sc.fullRelex && a.align.relexed !== want.newN) {
            gate.failures++;
            console.log(`  ${c.grammar}/${r.label}: fullRelex want relexed=${want.newN} got=${JSON.stringify(a.align.relexed)}`);
          }
        } else {
          gate.failures++;
          console.log(`  ${c.grammar}/${r.label}: token-align mismatch want=${JSON.stringify(want)} got=${JSON.stringify(a.align)}`);
        }
        const f = runFast(payload);
        const sixEq = !!(a.align && f.align
          && a.align.oldN === f.align.oldN && a.align.newN === f.align.newN
          && a.align.prefix === f.align.prefix && a.align.suffix === f.align.suffix
          && a.align.relexed === f.align.relexed && a.align.reused === f.align.reused);
        const noValidateKeys = f.align !== undefined && !('streamEq' in f.align) && !('treeEq' in f.align);
        const outEq = a.ok === f.ok && (!a.ok || a.cst === f.cst);
        if (sixEq && noValidateKeys && outEq) fastOk++;
        else {
          gate.failures++;
          console.log(`  ${c.grammar}/${r.label}: fast≢validated sixEq=${sixEq} noValidateKeys=${noValidateKeys} outEq=${outEq} validated=${JSON.stringify(a.align)} fast=${JSON.stringify(f.align)}`);
        }
      }
      console.log(`  ${c.grammar}/${r.label}: ${editOk}/${editScenarios.length} edit-sessions ≡ fresh`);
      console.log(`  ${c.grammar}/${r.label}: ${alignOk}/${editScenarios.length} token-alignments ≡ oracle`);
      console.log(`  ${c.grammar}/${r.label}: ${fastOk}/${editScenarios.length} fast ≡ validated`);
      // The rows the sessions above reused, in total: it may only rise (test/adopt-coverage.json).
      const have = ADOPT_COVERAGE[c.grammar]?.[r.label];
      if (RECORD_COVERAGE) (ADOPT_COVERAGE[c.grammar] ??= {})[r.label] = coverage;
      else if (have === undefined || coverage < have) {
        gate.failures++;
        console.log(`  ${c.grammar}/${r.label}: the edit sessions reused ${coverage} rows in total, recorded ${have ?? 'nothing'}: reuse was lost (or the sessions changed: ADOPT_COVERAGE_RECORD=1 records the target that ran)`);
      } else if (coverage > have) {
        gate.failures++;
        console.log(`  ${c.grammar}/${r.label}: the edit sessions reused ${coverage} rows in total, recorded ${have}: record the gain (ADOPT_COVERAGE_RECORD=1), so that losing it fails`);
      } else console.log(`  ${c.grammar}/${r.label}: ${coverage} rows reused over the edit sessions = the recorded total`);
    }
    if (c.grammar === 'calc') {
      // DEEP: a valid text whose TREE is deep (a left-nested chain of 100,000 operators, which the parse builds in a
      // loop) after a statement an edit lengthens: the document moves the deep subtree (shift), counts it (the reclaim
      // rule) and dumps it (the native runners' JSON, their validation). A walk over the finished tree that recursed on
      // the native stack crashes here (TS: a RangeError; Go: the runner's 4 MB stacks; Rust: the debug runner's 8 MB
      // main thread). One session, two seconds.
      const init = `let a=0;\nlet b=${'1+'.repeat(DEEP)}1;`, batches: EditBatch[] = [[[6, 7, '00']]];
      const bad = r.deepEdit(JSON.stringify({ init, batches }), applyEdits(init, batches));
      if (bad !== null) { gate.failures++; console.log(`  ${c.grammar}/${r.label}: a tree ${DEEP} deep, edited: ${bad}`); }
      else console.log(`  ${c.grammar}/${r.label}: a tree ${DEEP} deep, edited ≡ fresh`);
    }
  }
  for (const kind of new Set(totalStates.map((t) => t.kind))) {
    const [first, ...rest] = totalStates.filter((t) => t.kind === kind);
    for (const o of rest) {
      const cb: string[] = [];
      crossCheck(first!.states, o.states, `${c.grammar} ${first!.label} vs ${o.label}`, first!.name, cb);
      console.log(`  ${c.grammar}: total document, ${kind}: ${first!.label} ≡ ${o.label} on ${first!.states.length - cb.length}/${first!.states.length} sessions (states and windows)${cb.length ? `: ${cb.length} MISMATCH` : ''}`);
      for (const smp of cb.slice(0, 4)) console.log(`      ${smp}`);
      gate.failures += cb.length;
    }
  }
}

console.log(`  total document: ${treeless} edited states hold no tree, each where the total lex stops (an invalid escape in a template, an indent grammar's hard lexer error)`);
if (RECORD_COVERAGE) writeFileSync(COVERAGE_FILE, `${JSON.stringify(Object.fromEntries(Object.keys(ADOPT_COVERAGE).sort().map((g) => [g, ADOPT_COVERAGE[g]])), null, 1)}\n`);
finish('edited ≡ fresh (one-character edits, edit sessions)');
