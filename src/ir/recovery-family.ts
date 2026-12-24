// Recovery family: total parsing's diagnostics, authored once and printed for each target through
// its `Lowering` (emitted only with the emit option `{ recovery: true }`, docs/TARGETS.md "Errors
// and tokens").
//
// A diagnostic is a record of numbers (`Diag`): what kind of repair it reports, its span, and the
// literal / kind it names. ONE formatter (`diagMessage`) spells every target's message text, so
// the three targets give the same words for the same record.
//
// Total parsing (stage 3): a text the native parse rejects is parsed again by the interpreter of
// the parse plan (below) with repairs: a tree all the same, with `$missing` / `$error` nodes and
// one diagnostic per repair.
//
// Boundary: the engine (the target's builder parse: position, children list, builder, examined
// extent) is the target's, reached through the extern methods `en*`; this family decides every
// repair and how it is worded. No extern reads a node: a node is made through the builder's
// node / finish, so any builder (a CST, a shape's) takes the reserved rules like the grammar's.

import { type Expr, type Fn, type Lowering, type EngineField, type Num, type RecordDecl, type Stmt, printFns } from './algo-ir.ts';
import { SLASH_CONFLICT } from '../grammar/grammar-analysis.ts';
import { REJECT_END, rejectDeep } from './reject-family.ts';
import { RI_RB_LED, RB_EXTERNS_INTERP, REBIND_EXTERNS, rbBracketFn } from './rebind-family.ts';
import { type ArenaIdPlan, type LexIdPlan, type ParserIR, type RecoveryTables, DEPTH_QUANT, prattTakesBp, ruleIdOf, tplHoleRules } from './parser-ir.ts';
import { REC_S_SOME, REC_S_SHUT, REC_S_ENDED, REC_S_RETAG, REC_S_RECODE, REC_S_CUT, REC_S_KEPT, REC_RD, REC_N_TOK, REC_N_BRACKET, REC_N_SEQ, REC_N_CAPPED, REC_N_PREFIX, REC_S_LIT, REC_S_COMP, REC_S_TOK, REC_S_TPLTOK, REC_S_RULE, REC_S_RULEBP, REC_S_STAR, REC_S_OPT, REC_S_SEP, REC_S_ALTLIT, REC_S_ALT, REC_S_LOOK, REC_S_AHEAD, REC_S_AHEADCTX, REC_S_SEQ, REC_S_SAMELINE, REC_S_CTX, REC_S_SHARED, REC_S_WHEN, REC_S_MK, REC_S_MKTEST, REC_S_FLAG, REC_S_ADJ, REC_S_LONGEST, REC_S_FOLLOW, REC_S_GWHEN } from './parser-ir.ts';

// txtOff / txtEnd (txt: a grammar with the tag repairs, hasTagRepairs; no other grammar has the fields): where a
// missing diagnostic's expected text has a part that is source text, its range in the source (-1: none). Only a
// supplied end tag has one (riMkEnd): the start tag's name, so that the message spells the end tag as the grammar
// writes it for that element (`expected '</i>'`).
export const diagRecord = (txt: boolean): RecordDecl => ({
  name: 'Diag',
  fields: ['kind', 'off', 'end', 'relOff', 'relEnd', 'arg', ...(txt ? ['txtOff', 'txtEnd'] : [])].map((name) => ({ name, ty: 'int' as const })),
});
// The kinds of a diagnostic. One per repair: a literal (arg: its lid) or a token of a kind (arg:
// its kid) the parse supplied where it was missing, a zero-width `$missing` node; tokens the parse
// skipped, an `$error` node over them (arg: the end of its first token; at the end of input, off).
// The strict parse's error (stage 1, the interpreter's primary error): the entry rule failed at a
// token; it failed with no token left; it matched and a token is left over. A required operand of a
// Pratt rule the parse supplied, a zero-width `$missing` node (arg: the rule's id).
// The lexer's (a total lex): a token of a kind its closer never ended, delivered as that kind up to
// where its unterminated form ends (lex-family.ts openForm; arg: its kid); a character no token
// begins with, skipped (DK_UNEXPECTED over it).
// A template piece's invalid escape: the lexer's in a string-like token (arg: its kid); the repair
// that accepts a refused piece of a `cooked` template reference (riTplPiece; [q, q + 1) at its
// backslash q, arg: the template token's kid); the strict parse's error at the farthest piece a
// `cooked` reference refused (DK_TPLESC).
// The nesting limit (parser-ir.ts DepthPlan): the strict parse's error at the token where the first
// entry past the limit began; the repair of a scope whose attempts went past it, an `$error` over the
// tokens the totality fallback skipped (riSkip), as DK_SKIP's but worded for the limit (DK_DEEP).
// A slash two candidates read in two forms (trail.algo.ts lgConflict, a grammar with slash forms only): it stops the
// parse as the limit does and is the strict parse's error at that slash (DK_FORM; -1: under RK_WIN, and the other kinds
// keep their numbers in a grammar without slash forms). A scope whose attempts met one is skipped as any other.
// ONE number space: a diagnostic's kind and a repair-memory record's kind (RM_DIAGS layout below)
// are the same numbers. Every diagnostic kind is below RK_WIN; a record below RK_WIN is a repair,
// read back as the diagnostic of its own kind (repairDiag); the kinds from RK_WIN up are a passed
// lookahead's windows, dropped before the repairs are read (riWinDrop), never a diagnostic.
export const RECOVERY_KINDS = {
  DK_MISS_LIT: 0, DK_MISS_TOK: 1, DK_SKIP: 2, DK_UNEXPECTED: 3, DK_EOF: 4, DK_LEFTOVER: 5, DK_MISS_RULE: 6, DK_UNTERM: 7, DK_BADESC: 8, DK_TPLESC: 9, DK_DEEP: 10, DK_FORM: -1,
  RK_WIN: 11, RK_SET: 12, RK_SETCTX: 13,
} as const;
/** Whether a repair (kind, at, arg) names a token by its index in `at` (repairDiag reads it so: the skipped tokens up to arg - 1, or the
 * wrong name of an end tag, arg below 0); else `at` is a place in the text. As an expression of a target (eq, ne: its operators). */
export const repairAtToken = (kind: string, arg: string, eq = '==', ne = '!='): string => `(${kind} ${eq} ${RECOVERY_KINDS.DK_SKIP} || ${kind} ${eq} ${RECOVERY_KINDS.DK_DEEP}) && ${arg} ${ne} 0`;
export const { DK_MISS_LIT, DK_MISS_TOK, DK_SKIP, DK_UNEXPECTED, DK_EOF, DK_LEFTOVER, DK_MISS_RULE, DK_UNTERM, DK_BADESC, DK_TPLESC, DK_DEEP, DK_FORM, RK_WIN, RK_SET, RK_SETCTX } = RECOVERY_KINDS;
// Checked where every emission and gate loads this module: two kinds on one number, or a diagnostic
// kind at or above RK_WIN (its repair would be dropped as a window), fails all of them.
{
  const seen = new Map<number, string>();
  for (const [name, k] of Object.entries(RECOVERY_KINDS)) {
    if (seen.has(k)) throw new Error(`recovery-family.ts RECOVERY_KINDS: ${name} and ${seen.get(k)} share the number ${k}`);
    if (name.startsWith('DK_') && k >= RK_WIN) throw new Error(`recovery-family.ts RECOVERY_KINDS: the diagnostic kind ${name} (${k}) is not below RK_WIN (${RK_WIN})`);
    seen.set(k, name);
  }
}
// The best candidate of a longest match so far (riCand): where it ended, its node's offset, whether
// one won, the node's form, tail and capped flag, and where the repair memory stood when the
// match began (h0) and where the best's repairs end (hb); t0: the reuse table's length when the
// match began (the best's rows are from there).
const BEST: RecordDecl = {
  name: 'BestCand',
  fields: ['pos', 'off', 'won', 'form', 'tail', 'capped', 'h0', 'hb', 't0'].map((name) => ({ name, ty: name === 'tail' || name === 'capped' ? 'bool' as const : 'int' as const })),
};

const v = (name: string): Expr => ({ k: 'var', name });
const n = (k: number): Expr => ({ k: 'int', v: k });
const s = (t: string): Expr => ({ k: 'str', v: t });
const bin = (op: (Expr & { k: 'bin' })['op'], a: Expr, b: Expr): Expr => ({ k: 'bin', op, a, b });
const fld = (e: Expr, f: string): Expr => ({ k: 'field', e, f });
const tok = (i: Expr, f: 'off' | 'end'): Expr => ({ k: 'tokInt', t: { k: 'at', list: v('toks'), i }, f });
const tokId = (i: Expr, f: 'lid' | 'kid'): Expr => ({ k: 'tokInt', t: { k: 'at', list: v('toks'), i }, f });
const ret = (...es: Expr[]): Stmt => ({ k: 'return', es });
// A Diag of a grammar with (txt) or without the tag repairs' fields (diagRecord).
const diagOf = (txt: boolean) => (kind: Expr, off: Expr, end: Expr, relOff: Expr, relEnd: Expr, arg: Expr = n(0), txtOff: Expr = n(-1), txtEnd: Expr = n(-1)): Expr =>
  ({ k: 'mkRec', rec: 'Diag', fields: { kind, off, end, relOff, relEnd, arg, ...(txt ? { txtOff, txtEnd } : {}) } });

// The display names of `expected …` diagnostics: [rule id, label] of each rule that declares one
// (`rule(..., { label })`, RuleDecl.label) and [kid, label] of each token (`token(p, { label })`,
// TokenDecl.label).
export type DiagLabels = { rule: [number, string][]; tok: [number, string][] };
export function diagLabels(ir: ParserIR, ids: LexIdPlan, ar: ArenaIdPlan): DiagLabels {
  const byId = (names: string[], m: Record<string, string>) => Object.entries(m).flatMap(([name, label]): [number, string][] => { const i = names.indexOf(name); return i < 0 ? [] : [[i, label]]; });
  return { rule: byId(ar.ruleNames, ir.ruleLabels), tok: byId(ids.kids, ir.tokenLabels) };
}
const named = (labels: [number, string][]): Stmt[] => labels.map(([id, label]): Stmt => ({ k: 'if', c: bin('eq', fld(v('d'), 'arg'), n(id)), then: [ret(s(`expected ${label}`))] }));
// The message of a diagnostic of src. A missing rule or token is named by its label, else by its
// name (unquoted: a name is no text of the source); a missing literal by its text, quoted.
// A missing literal with a source part (txtOff >= 0: a supplied end tag, riMkEnd; arg the region's
// tagOpen): the end tag as the grammar writes it, tagOpen closeMarker name tagClose.
const diagMessageOf = (labels: DiagLabels, cooked: boolean, mk: MkIds | null, slash: number): Fn => ({
  name: 'diagMessage',
  doc: '',
  params: [{ name: 'src', ty: 'str' }, { name: 'd', ty: 'rec_Diag' }],
  ret: ['str'],
  body: [
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_MISS_LIT)), then: [
      ...(mk ? [{ k: 'if', c: bin('ge', fld(v('d'), 'txtOff'), n(0)), then: [ret({ k: 'cat', parts: mk.back < 0 ? [s("expected '"), { k: 'call', fn: 'litText', args: [fld(v('d'), 'arg')] }, { k: 'call', fn: 'litText', args: [n(mk.marker)] }, { k: 'substr', s: v('src'), a: fld(v('d'), 'txtOff'), b: fld(v('d'), 'txtEnd') }, { k: 'call', fn: 'litText', args: [n(mk.close)] }, s("'")] : [s(`expected '${mk.endTag[0]}`), { k: 'substr', s: v('src'), a: fld(v('d'), 'txtOff'), b: fld(v('d'), 'txtEnd') }, s(`${mk.endTag[1]}'`)] })] } as Stmt] : []),
      ret({ k: 'cat', parts: [s("expected '"), { k: 'call', fn: 'litText', args: [fld(v('d'), 'arg')] }, s("'")] }),
    ] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_MISS_TOK)), then: [...named(labels.tok), ret({ k: 'cat', parts: [s('expected '), { k: 'call', fn: 'kindText', args: [fld(v('d'), 'arg')] }] })] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_UNTERM)), then: [ret({ k: 'cat', parts: [s('unterminated '), { k: 'call', fn: 'kindText', args: [fld(v('d'), 'arg')] }] })] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_BADESC)), then: [ret({ k: 'cat', parts: [s('invalid escape in '), { k: 'call', fn: 'kindText', args: [fld(v('d'), 'arg')] }] })] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_MISS_RULE)), then: [
      ...named(labels.rule),
      ret({ k: 'cat', parts: [s('expected '), { k: 'call', fn: 'ruleText', args: [fld(v('d'), 'arg')] }] }),
    ] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_SKIP)), then: [
      { k: 'if', c: bin('eq', fld(v('d'), 'arg'), fld(v('d'), 'off')), then: [ret(s(REJECT_END))] },
      ret({ k: 'cat', parts: [s("unexpected '"), { k: 'substr', s: v('src'), a: fld(v('d'), 'off'), b: fld(v('d'), 'arg') }, s("'")] }),
    ] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_EOF)), then: [ret(s(REJECT_END))] },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_DEEP)), then: [ret(s(rejectDeep()))] },
    ...(slash < 0 ? [] : [{ k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_FORM)), then: [ret(s(SLASH_CONFLICT))] } as Stmt]),
    ...(cooked ? [{ k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_TPLESC)), then: [ret(s('invalid escape sequence in template'))] } as Stmt] : []),
    { k: 'let', name: 'text', ty: 'str', init: { k: 'cat', parts: [s("unexpected '"), { k: 'substr', s: v('src'), a: fld(v('d'), 'off'), b: fld(v('d'), 'end') }, s("'")] } },
    { k: 'if', c: bin('eq', fld(v('d'), 'kind'), n(DK_LEFTOVER)), then: [ret({ k: 'cat', parts: [v('text'), s(' after successful parse')] })] },
    ret(v('text')),
  ],
});

// The message of a diagnostic's related location (relOff >= 0).
const diagRelated: Fn = {
  name: 'diagRelated',
  doc: '',
  params: [],
  ret: ['str'],
  body: [ret(s('the parse reached this far'))],
};

// The primary error of a parse that rejected: the entry rule returned `entryOk` with the position
// at `pos` (of `toks`), having examined the tokens before `look` (one past the furthest token a
// read reached). The related location is the furthest examined token when it lies past pos (the
// interpreter's farthest hint, which counts only tokens a match advanced past: a guard's read of
// the token after the current one is examined, not advanced past, so the two can differ);
// otherwise none (-1). `cooked` (a grammar with a `cooked` template reference): tf, the farthest
// template piece such a reference refused (-1: none), and tq, the backslash it refused at: where
// nothing past that piece was examined, the error is the piece's, at the backslash (the
// interpreter's `invalid escape sequence in template`).
const rejectDiagOf = (cooked: boolean, txt: boolean, slash: number, diag = diagOf(txt)): Fn => ({
  name: 'rejectDiag',
  doc: '',
  params: [{ name: 'toks', ty: 'toks' }, { name: 'pos', ty: 'idx' }, { name: 'entryOk', ty: 'bool' }, { name: 'look', ty: 'idx' }, ...(cooked ? [{ name: 'tf', ty: 'int' as const }, { name: 'tq', ty: 'int' as const }] : []), { name: 'deep', ty: 'int' }, ...(slash < 0 ? [] : [{ name: 'conf', ty: 'int' as const }])],
  ret: ['rec_Diag'],
  body: [
    // `deep` is the token count where nothing follows: the first entry past the nesting limit began at the end of the
    // text (openers and nothing after them), or an undone demand put the slash of a conflict into the last token
    // (relexWin maps `deep` to the first token at or past the offset). The error is then after the last token.
    { k: 'if', c: bin('ge', v('deep'), { k: 'len', e: v('toks') }), then: [
      { k: 'let', name: 'last', ty: 'int', init: tok(bin('sub', { k: 'len', e: v('toks') }, n(1)), 'end') },
      ...(slash < 0 ? [] : [{ k: 'if', c: bin('eq', v('conf'), n(1)), then: [ret(diag(n(DK_FORM), v('last'), v('last'), n(-1), n(-1)))] } as Stmt]),
      ret(diag(n(DK_DEEP), v('last'), v('last'), n(-1), n(-1))),
    ] },
    // a slash read in two forms (conf 1, deep its token): the error is the slash's one character, whatever token holds it
    ...(slash < 0 ? [] : [{ k: 'if', c: bin('eq', v('conf'), n(1)), then: [ret(diag(n(DK_FORM), tok(v('deep'), 'off'), bin('add', tok(v('deep'), 'off'), n(1)), n(-1), n(-1)))] } as Stmt]),
    // past the nesting limit (deep: the token where the first entry past it began; -1: never)
    { k: 'if', c: bin('ge', v('deep'), n(0)), then: [ret(diag(n(DK_DEEP), tok(v('deep'), 'off'), tok(v('deep'), 'end'), n(-1), n(-1)))] },
    ...(cooked ? [{ k: 'if', c: bin('and', bin('ge', v('tf'), n(0)), bin('ge', bin('add', v('tf'), n(1)), v('look'))), then: [ret(diag(n(DK_TPLESC), v('tq'), bin('add', v('tq'), n(1)), n(-1), n(-1)))] } as Stmt] : []),
    { k: 'let', name: 'relOff', ty: 'int', init: n(-1) },
    { k: 'let', name: 'relEnd', ty: 'int', init: n(-1) },
    { k: 'if', c: bin('and', bin('gt', v('look'), bin('add', v('pos'), n(1))), bin('le', v('look'), { k: 'len', e: v('toks') })), then: [
      { k: 'set', name: 'relOff', e: tok(bin('sub', v('look'), n(1)), 'off') },
      { k: 'set', name: 'relEnd', e: tok(bin('sub', v('look'), n(1)), 'end') },
    ] },
    { k: 'if', c: bin('ge', v('pos'), { k: 'len', e: v('toks') }), then: [ret(diag(n(DK_EOF), n(0), n(0), v('relOff'), v('relEnd')))] },
    { k: 'let', name: 'kind', ty: 'int', init: n(DK_UNEXPECTED) },
    // A rule matches only when it consumes a token (longest match: interpreter.ts parseNonRec); the
    // reuse plan's entry shells return true for zero top-level entries.
    { k: 'if', c: bin('and', v('entryOk'), bin('gt', v('pos'), n(0))), then: [{ k: 'set', name: 'kind', e: n(DK_LEFTOVER) }] },
    ret(diag(v('kind'), tok(v('pos'), 'off'), tok(v('pos'), 'end'), v('relOff'), v('relEnd'))),
  ],
});


// ── The strict interpreter (stage 2) ──
// The parse plan's tables (parser-ir.ts recoveryTables, the int table `rt`) run over the
// target's engine. It parses as the native functions do: the same verdict, the same tree through
// the builder, the same leaves offered to it. A longest-match list's candidates are tried in
// declaration order where their guards admit the token (the native Dispatch / Commit only skip
// candidates that cannot win). `d`: how many more rule levels are interpreted; a rule reached
// with d = 0 is the native function (native-first). Lookahead bodies and template holes always
// run natively: no repair fires inside a probe. Every function is an engine method: the engine
// (the target's builder parse) is the state it reads and writes through the extern methods
// `en*`, each a call of what the target's native functions already do.

type Ty0 = 'int' | 'bool';
// Token i as the repair memory keeps it (slash: the text offset it begins at; else its index).
const off = (slash: number, i: Expr): Expr => (slash < 0 ? i : call('enOff', i));
const ext = (name: string, params: [string, Ty0][], ret: Ty0[] = []): Fn => ({ name, doc: '', params: params.map(([pn, ty]) => ({ name: pn, ty })), ret, body: [], extern: true, method: true });
// An extern that only reads the engine (another method's argument may call it).
const extR = (name: string, params: [string, Ty0][], ret: Ty0[]): Fn => ({ ...ext(name, params, ret), reads: true });
// The engine, as the interpreter sees it (each target prints these over its own parse state).
// ── The interpreter's engine: its state, and the parse it drives (`of: 'parse'`, algo-ir.ts Fn) ──
// Its own: the repair memory (RM_*), the marks taken (markFns), the open containers of the interpreted frames (their
// start-tag name tokens), the interpreted steps, the repair-memory records walked by a window scan (the scan counter),
// the offset of the node last finished. The parse's: every target keeps them under these names.
const own_ = (name: string, ty: EngineField['ty']): EngineField => ({ name, ty });
const its = (name: string, ty: EngineField['ty']): EngineField => ({ name, ty, of: 'parse' });
const ENGINE_FIELDS: EngineField[] = [
  own_('rm', 'ints'), own_('marks', 'ints'), own_('opens', 'ints'), own_('steps', 'int'), own_('scanned', 'int'), own_('finOff', 'int'),
  its('pos', 'idx'), its('toks', 'toks'), its('peekEnd', 'idx'), its('maxLook', 'idx'), its('bud', 'int'), its('room', 'int'), its('deepAt', 'int'), its('conf', 'int'),
  its('capped', 'bool'), its('form', 'byte'), its('tail', 'bool'), its('ctx', 'byte'), its('gw', 'byte'), its('mk', 'idx'), its('cutHit', 'bool'),
  its('slLo', 'idx'), its('slHi', 'idx'), its('rec', 'bool'), its('tn', 'idx'), its('rb', 'int'),
];
// A method of the parse the interpreter calls as the native functions do.
const pext = (name: string, params: [string, Num | 'bool'][], ret: (Num | 'bool')[] = [], reads = false): Fn =>
  ({ name, doc: '', params: params.map(([pn, ty]) => ({ name: pn, ty })), ret, body: [], extern: true, method: true, reads, of: 'parse' });
// The position moved back, the extent examined and its start (cursor.algo.ts); the next token in a token set, a word the
// context reserves, the token after it in a set; a composed '>' literal; the nesting limit's slow path (w levels entered
// past the budget) and its reset to a parse's start; a mark's four cells (rebind.algo.ts) and the
// parse put back to them.
const PARSE_EXTERNS: Fn[] = [
  pext('back', [['p', 'idx']]), pext('lookEnd', [], ['idx'], true), pext('lookReset', []),
  pext('ahead', [['set', 'idx'], ['is', 'bool']], ['bool']), pext('ctxWord', [], ['bool']), pext('secondIn', [['set', 'idx']], ['bool']), pext('matchComp', [['l', 'lid']], ['bool']),
  pext('deep', [['w', 'int']], ['bool']), pext('depReset', []),
  pext('rbMark', [], ['int', 'int', 'int', 'int']), pext('rbReset', [['q', 'int'], ['sb', 'int'], ['nb', 'int'], ['kb', 'int']]),
];
// The token at the position, a peek (it moves the extent examined): what `read` gives of it, `none` at the end of input.
const peekFn = (name: string, ty: Ty0, none: Expr, read: (t: Expr) => Expr, params: [string, Ty0][] = []): Fn => method(name, params, [ty], [
  setE('peekEnd', add(eng('pos'), n(1))),
  if_(ge(eng('pos'), { k: 'len', e: eng('toks') }), [ret(none)]),
  ret(read(cell('toks', eng('pos')))),
]);
const tokF = (t: Expr, f: 'off' | 'end' | 'kid' | 'lid' | 'fl'): Expr => ({ k: 'tokInt', t, f });
// A mark: the position and stack height, the repair memory's length (MK_RM), (rows) the reuse table's (MK_TN), (arena)
// the node arena's two, (slash) the log's of demands, last. A mark is named by its first cell's index.
const MK_RM = 2, MK_TN = 3;
const ARENA_CELLS = (arena: boolean): string[] => (arena ? ['nb', 'kb'] : ['_', '_']);
const markFns = (rows: boolean, slash: boolean, arena: boolean): Fn[] => {
  const nb = 3 + (rows ? 1 : 0), size = nb + (arena ? 2 : 0) + (slash ? 1 : 0), m = (k: number): Expr => cell('marks', k === 0 ? v('k') : add(v('k'), n(k)));
  return [
    method('enMark', [], ['int'], [
      { k: 'letCall', names: ['q', 'sb', ...ARENA_CELLS(arena)], call: call('rbMark') },
      pushE('marks', v('q'), v('sb'), RM_LEN, ...(rows ? [int(eng('tn'))] : []), ...(arena ? [v('nb'), v('kb')] : []), ...(slash ? [call('lgNow')] : [])),
      ret(sub(lenE('marks'), n(size))),
    ]),
    // Everything since mark k undone (the mark kept): the demands first, whose undoing re-lexes the text back. In a strict
    // run they stay for the attempt around to undo, as natively: the log is part of a kept failure's key (candmemo.algo.ts).
    method('enReset', [['k', 'int']], [], [
      ...(slash ? [if_(and(ne(rm(RM_REC), n(0)), gt(call('lgNow'), m(size - 1))), [run('undo', m(size - 1))])] : []),
      run('rbReset', m(0), m(1), ...(arena ? [m(nb), m(nb + 1)] : [n(0), n(0)])),
      rmCut(m(MK_RM)),
      ...(rows ? [setE('tn', m(MK_TN))] : []),
    ]),
    // Mark k dropped with every later one; mark k dropped alone (the later ones keep their order).
    method('enUnmark', [['k', 'int']], [], [cutE('marks', v('k'))]),
    method('enMarkDrop', [['k', 'int']], [], [
      let_('i', add(v('k'), n(size))),
      while_(lt(v('i'), lenE('marks')), [{ k: 'setAt', list: 'marks', i: sub(v('i'), n(size)), e: cell('marks', v('i')), eng: true }, inc('i')]),
      cutE('marks', sub(lenE('marks'), n(size))),
    ]),
  ];
};
// The reuse table under the interpreter: a document's recovering parse keeps rows (docs/REGIONS.md "Reuse in a broken
// text"), any other keeps none (rows null: a length of 0 and nothing done). Its length, and its length at mark k; rows
// mid.. moved down over rows lo..mid-1 (of slots a longest match dropped); a cut back to length t. A re-bind opens
// (enRb 1) / closes (-1): while one is open the native calls are the plain forms (no row made, none adopted: its marks hold
// no table length and its capped operand reads a cut stream).
// enIter: one iteration of the entry repetition from token p, natively in its recording form (the old row there adopted,
// else parsed and its row made): 1 it consumed, 0 it did not (nothing changed); -1 the engine records no rows (a one-shot
// total parse, or a grammar whose entry has no recording form: rows.iter): the interpreter runs the iteration natively
// itself (riIter).
export type RecRows = { iter: boolean } | null;
// Whether the entry repetition's iteration is one call leaving one slot (its recording form is then enIterSite's).
export const entryIterOne = (ir: ParserIR): boolean => { const eg = ir.sites?.entry ?? null; return eg !== null && eg.rules.length > 0 && eg.head === null; };
const rowFns = (rows: RecRows, rebind: boolean, slash: boolean, arena: boolean): Fn[] => {
  const m = (name: string, params: [string, Ty0][], ret_: Ty0[], body: Stmt[], none: Stmt[] = []): Fn => ({ ...method(name, rows ? params : params.map(([p, ty]) => [`_${p}`, ty]), ret_, rows ? body : none), reads: name === 'enTn' || name === 'enMarkTn' });
  return [
    m('enTn', [], ['int'], [ret(int(eng('tn')))], [ret(n(0))]),
    m('enMarkTn', [['k', 'int']], ['int'], [ret(cell('marks', add(v('k'), n(MK_TN))))], [ret(n(0))]),
    m('enRowsDown', [['lo', 'int'], ['mid', 'int']], [], [if_(eng('rec'), [run('rowsDown', v('lo'), v('mid'))])]),
    // (the re-bind's scan, rebind.algo.ts, cuts the repair memory and the table back itself)
    ...(rebind ? [{ ...method('enRmLen', [], ['int'], [ret(RM_LEN)]), reads: true }, method('enRmCut', [['h', 'int']], [], [rmCut(v('h'))]), m('enRb', [['d', 'int']], [], [setE('rb', add(eng('rb'), v('d')))]), m('enTnCut', [['t', 'int']], [], [setE('tn', v('t'))])] : []),
    ...(rows?.iter ? [m('enIter', [['p', 'int']], ['int'], [
      if_(not(eng('rec')), [ret(n(-1))]),
      { k: 'letCall', names: ['q', 'sb', ...ARENA_CELLS(arena)], call: call('rbMark') },
      let_('tn0', int(eng('tn'))),
      ...(slash ? [let_('lm', call('lgNow'))] : []),
      run('lookReset'),
      if_(and(call('enIterSite'), gt(POS, v('p'))), [ret(n(1))]),
      ...(slash ? [if_(gt(call('lgNow'), v('lm')), [run('undo', v('lm'))])] : []),
      run('rbReset', v('q'), v('sb'), ...(arena ? [v('nb'), v('kb')] : [n(0), n(0)])),
      setE('tn', v('tn0')),
      ret(n(0)),
    ]), ext('enIterSite', [], ['bool'])] : [method('enIter', [['_p', 'int']], ['int'], [ret(n(-1))])]),
    // After a matched iteration of a repetition whose body is one call of rule r (set: the tokens an iteration may begin
    // with, -1 none): the old rows of r's iterations from the position adopted as one block, each only while its look
    // ends more than 2 tokens before lim (riNat's keep test).
    rows ? ext('enRun', [['r', 'int'], ['set', 'int'], ['lim', 'int']]) : m('enRun', [['r', 'int'], ['set', 'int'], ['lim', 'int']], [], []),
    ...(rows ? [pext('rowsDown', [['lo', 'idx'], ['mid', 'idx']])] : []),
  ];
};
// The engine, as the interpreter sees it: what it does over the parse's state, and the externs each target prints.
const engineFns = (slash: boolean): Fn[] => [
  // The token at the position: its kid (-1 at the end of input), lid, whether a line break precedes it, and whether it
  // has a width (a total lex's zero-width tokens: a template tail that closes a hole open at the end of input, indent
  // mode's layout tokens).
  peekFn('enPeekKid', 'int', n(-1), (t) => tokF(t, 'kid')), peekFn('enPeekLid', 'int', n(-1), (t) => tokF(t, 'lid')),
  peekFn('enPeekNl', 'bool', fls, (t) => ({ k: 'tokNl', t })), peekFn('enPeekWide', 'bool', fls, (t) => gt(tokF(t, 'end'), tokF(t, 'off'))),
  // The examined extent reset to e.
  method('enLookSet', [['e', 'int']], [], [setE('maxLook', v('e')), setE('peekEnd', n(0))]),
  // The nesting limit (parser-ir.ts DepthPlan), the native functions' count: w levels entered (false: past the limit,
  // nothing entered, and every later entry fails until a reset: depReset, where an attempt, an iteration or a probe
  // starts from riTotal). Its fields: `bud` and `room`, the levels left before the slow path, and past it within the
  // limit (a memo entry's reach, riMemo, is measured by handing a rule the levels left in DEPTH_QUANT steps, as a
  // document's site does: target-ts.ts _site); `deepAt`, the token where the first entry past the limit began since the
  // reset (-1: none).
  method('enDepIn', [['w', 'int']], ['bool'], [setE('bud', sub(eng('bud'), v('w'))), ret(or(ge(eng('bud'), n(0)), call('deep', v('w'))))]),
  // A candidate tried from token `save`, its children from height c, won: its node replaces the list from height sb.
  method('enWin', [['r', 'int'], ['c', 'int'], ['save', 'int'], ['sb', 'int']], [], [
    let_('off', n(0)),
    if_(lt(v('save'), TOK_N), [set('off', tokF(cell('toks', v('save')), 'off'))]),
    run('enFin', v('r'), v('c'), v('off'), v('save')),
    if_(lt(v('sb'), v('c')), [run('enDrop', v('sb'), v('c'))]),
  ]),
  // A node of rule r with no children at the position (zero-width: at its token, or after the last token at the end of
  // input), appended to the list.
  method('enMiss', [['r', 'int']], [], [
    let_('off', n(0)),
    if_(lt(eng('pos'), { k: 'len', e: eng('toks') }), [set('off', tokF(cell('toks', eng('pos')), 'off'))], [if_(gt(eng('pos'), n(0)), [set('off', tokF(cell('toks', sub(eng('pos'), n(1))), 'end'))])]),
    let_('sh', call('enSh')),
    run('enFin', v('r'), v('sh'), v('off'), POS),
  ]),
  // The building matchers: a literal, a token kind.
  ext('enLit', [['l', 'int']], ['bool']), ext('enTok', [['k', 'int']], ['bool']),
  // Whether a token of literal id lid and kind kid is in token set `set` (the native `ahead` test's membership).
  extR('enInSet', [['set', 'int'], ['lid', 'int'], ['kid', 'int']], ['bool']),
  // The native functions: a lookahead body, a rule (its node appended), a Pratt rule at a binding
  // power (its node appended), a shared step, an interpolated template whose holes rule `hole` parses.
  ext('enLook', [['id', 'int']], ['bool']), ext('enRule', [['r', 'int']], ['bool']), ext('enBp', [['r', 'int'], ['bp', 'int']], ['bool']),
  ext('enShared', [['i', 'int']], ['bool']), ext('enTpl', [['hole', 'int']], ['bool']),
  // The children list's height; the children from height c to d dropped, those after them moved down to c (a candidate's
  // node over the best it beat; a suffix that beat the best so far: the native parser's StepLowering.longest).
  ext('enSh', [], ['int']), ext('enDrop', [['c', 'int'], ['d', 'int']]),
  // The children from height sb made the node of rule r, appended (`finOff`: its offset): off its offset when it has
  // none, tok its first token.
  ext('enFin', [['r', 'int'], ['sb', 'int'], ['off', 'int'], ['tok', 'int']]),
  // The binary operator at the position (a '>' composed with the tokens after it): its lid, and its
  // leaf over every token it spans. A prefix / postfix operator's leaf; the token's leaf of its kind.
  ext('enOpLid', [], ['int']), ext('enLeafOpN', []), ext('enLeafOp', []), ext('enLeafKid', []),
  // The lid of the text of the first leaf of the node at height sb (0: none).
  ext('enHeadLid', [['sb', 'int']], ['int']),
  ...PARSE_EXTERNS,
  ...(slash ? TRAIL_EXTERNS : []),
];
// A rule with RdRule.pick (parser-ir.ts markPicks): its pick function (-2: no pair live; else the
// winner of its candidates, -1 none, recognized natively), which enters a live frame that
// enPickOut leaves, so the kept ends serve the interpreted winner's own picks too.
const PICK_EXTERNS: Fn[] = [ext('enPick', [['r', 'int']], ['int']), ext('enPickOut', [])];
// The native dispatch by id behind enLook, enRule, enBp, enShared, enTpl and enPick: per extern, the plan's
// ids and what each calls (a lookahead's and a shared step's index, a rule's name). Every target
// spells a case list two ways, a switch and a table of its functions indexed by id (a hole where
// the plan has none), and prints the shorter (`shorterDispatch`).
export interface NativeCases { look: [number, number][]; rule: [number, string][]; bp: [number, string][]; shared: [number, number][]; tpl: [number, string][]; pick: [number, string][] }
export function nativeCases(ir: ParserIR, ar: ArenaIdPlan): NativeCases {
  const build = ir.rules.filter((r) => ir.forms.buildRules.includes(r.name));
  return {
    look: ir.lookaheads.map((_, i) => [i, i]),
    rule: build.map((r) => [ruleIdOf(ar, r.name), r.name]),
    bp: build.filter((r) => r.kind === 'pratt' && prattTakesBp(r, ir)).map((r) => [ruleIdOf(ar, r.name), r.name]),
    shared: ir.shared.flatMap((_, i): [number, number][] => (ir.forms.buildShared[i] ? [[i, i]] : [])),
    tpl: (ir.tpl ? tplHoleRules(ir) : []).map((h) => [ruleIdOf(ar, h), h]),
    pick: build.filter((r) => r.kind === 'rd' && r.pick !== undefined).map((r) => [ruleIdOf(ar, r.name), r.name]),
  };
}
// One case list printed by a target: `sw` spells it as a switch over the cases, `table` as a
// table of the functions `fn` names by id, as the dispatch's body and the table's declaration
// outside it (if the target declares one there); the shorter of the two whole. `table`
// undefined: the target has no table spelling for this list.
export function shorterDispatch<X>(cases: [number, X][], fn: (x: X) => string, sw: (cases: [number, string][]) => string, table?: (slots: (string | undefined)[]) => { body: string; decl?: string }): { body: string; decl: string } {
  const s = { body: sw(cases.map(([k, x]) => [k, fn(x)])), decl: '' };
  if (!table || cases.length === 0) return s;
  const slots: (string | undefined)[] = [];
  for (const [k, x] of cases) slots[k] = fn(x);
  const t = table(Array.from(slots));
  return t.body.length + (t.decl?.length ?? 0) < s.body.length ? { body: t.body, decl: t.decl ?? '' } : s;
}
// The text of a literal (by lid), the name of a token kind (by kid) and of a rule (by id): the
// words of a repair's message (each target prints them over its own tables).
const textExt = (name: string): Fn => ({ name, doc: '', params: [{ name: 'x', ty: 'int' }], ret: ['str'], body: [], extern: true });
export const TEXT_EXTERNS: Fn[] = [textExt('litText'), textExt('kindText'), textExt('ruleText')];
// The repair memory's layout: whether a total parse is recovering; the farthest token index a
// required literal / token / NUD failed at in this attempt (-1: none); where the innermost probe
// began (an optional, a repetition's element, an ordered branch: no repair before it consumed;
// -1: none); the position and depth of the interpreted frames entered there with nothing consumed
// (termination T2); the attempts made, and the most one scope took; the number of bars; the farthest kept extent
// (RM_KEPT: riKept); the scan base (the cells from
// RM_DIAGS that no window scan reads again: riWbAdv; 0 in a fresh memory); the steps an attempt may reach before it is given up
// (RM_LIM: 0 no limit, -1 given up: riFrame), the furthest token it was raised for (RM_FAR) and the winner of a measured longest match (RM_WIN: riDry); the repairs made in this parse, those
// undone included (RM_FIRED: it only rises; riFrame); the memory's length where the cut arm being run began (RM_CUTF:
// riNudArm, REC_S_CUT); the bars (strictly increasing, at most RM_MAX_BARS); then the
// repairs, three ints each (kind, token index, arg), among them the windows of the passed lookaheads
// (kinds from RK_WIN: RECOVERY_KINDS), dropped before the repairs are read (riWinDrop): a lookahead body's tokens
// (RK_WIN, lo, hi: riWin), a token-set test's one token (RK_SET, p, set * 2 + is; RK_SETCTX, p, that
// shifted left by the context bits, plus the context in force: riWinSet).
// In a grammar with slash forms (slash >= 0) a demand re-lexes the text ahead of the position, and undoing an
// attempt re-lexes it back (trail.algo.ts), so a token index past the position does not last. What the memory
// keeps of the text ahead is there a text OFFSET (enOff): the failures (RM_FAIL, RM_KEPT), the bars, a
// lookahead window's last token (in place of the end after it), an outcome's end where two are compared
// (riNat, riMeasure) and the look-back's `upto`; the memo's key holds the log's state (enGen). An index at or
// before the position stays what it was: no demand changes a token before the slash it is made at.
export const RM_REC = 0, RM_FAIL = 1, RM_PROBE = 2, RM_SP = 3, RM_SD = 4, RM_ATT = 5, RM_AMAX = 6, RM_NB = 7, RM_DEEP = 8, RM_KEPT = 9, RM_LOW = 10, RM_WB = 11, RM_FIRED = 12, RM_CUTF = 13, RM_GEN = 14, RM_KEEP = 15, RM_PASS = 16, RM_CHECK = 17, RM_LIM = 18, RM_WIN = 19, RM_FAR = 20, RM_BARS = 21, RM_MAX_BARS = 32, RM_ANS = RM_BARS + RM_MAX_BARS;
// The native answers (riNat): ANS_N slots of ANS_W cells, an answer in one of the ANS_WAYS slots from the hash of the call's rule, power and place. A native call cannot see the
// bars, so what it answered holds for every attempt of the parse; asked again, the statement, the class and its body around a damage each
// read all of the class before it at every attempt (vscode's voiceSessionController.ts with a `"` typed at the end of a class of 340,000
// characters: 102 parses of the file, 19 with the answers). Kept: an answer riNat undoes (the call failed, or a bar lies in what it
// read) that read ANS_MIN tokens or more; a cheaper one does not take the slot of one that still reaches the token.
// The cells: the rule and the power (0: empty), the token, the token list's length, the context word, the log's state (slash), the levels of the nesting
// limit it had, its examined extent, its outcome (riNat's).
export const ANS_N = 128, ANS_WAYS = 4, ANS_W = 8, ANS_MIN = 16, RM_DIAGS = RM_ANS + ANS_N * ANS_W;
// A top-level entry that ran out of its RM_MAX_BARS bars is given up, and what follows is read from inside the construct it was: the methods
// of a class, as statements. Each of them would fail once more and run out of its bars too, so each gets RM_AFTER_BARS, until
// RM_CLEAN entries in a row matched without an attempt (riTotal). (A class of 30 short methods with `foo(` typed in it: 0.22 s, with this 0.06 s.)
const RM_AFTER_BARS = 1, RM_CLEAN = 2;
// riNat's outcome: the native call failed, or matched and was kept; otherwise (>= 0) it matched, ending
// at that token, and was undone (interpret the frame).
export const NAT_FAILED = -1, NAT_KEPT = -2;
// (riMemo's argument: the native call is not made yet, the kept outcome is looked up before it)
const NAT_ASK = -3;
// RM_PASS: what an attempt does with what it matches. A build makes the nodes; a measure only decides (RM_KEEP: riAttempts); a picked
// build measures every choice first and builds only what stays (riDry): its work does not grow with what a build undoes.
const PASS_BUILD = 0, PASS_MEASURE = 1, PASS_PICK = 2;
// The markup container's tests (parser-ir.ts MK_OPS): the index of `more`.
const MK_MORE = 1;
// A markup grammar's engine: its element-name register's test op (MK_OPS) at the position, as the native step does.
// Recovering, the open containers of the interpreted frames (the tag repairs, below): the index of each one's start-tag name token (the
// engine's `opens`, a stack from the outermost: mkPush / mkPop around a container's steps); enMkIs: whether
// the name tokens at indexes a and b name the same element (the register's `same` test on two tokens).
const MARKUP_EXTERNS: Fn[] = [ext('enMk', [['op', 'int']], ['bool']), extR('enMkIs', [['a', 'int'], ['b', 'int']], ['bool'])];
// The region's delimiters and name kinds (lids / kids) the tag repairs read; null: no markup container.
// back: a region entered from code, whose element names are a rule's tokens (ContainerPlan.back): the kid of the token
// before an end tag's name; -1: a root region. The tag repairs that move the tags (a) to (c), and the open containers
// they read, are a root region's: here the lexer has already said which element each end tag ends (it counts them).
// endTag: what stands before and after the name in an end tag (a closeTag's closeMarker need be no literal of the grammar).
export type MkIds = { open: number; close: number; marker: number; names: number[]; back: number; endTag: [string, string] };
// Whether the grammar has a markup container, so that a supplied or wrong end tag is named: its Diag has txtOff / txtEnd.
export const hasTagRepairs = (ir: ParserIR): boolean => ir.container !== null && ir.elements !== null;
export function mkIdsOf(ir: ParserIR, ids: LexIdPlan): MkIds | null {
  if (ir.container === null || ir.elements === null) return null;
  return { open: ids.lids.indexOf(ir.elements.tagOpen), close: ids.lids.indexOf(ir.elements.tagClose), marker: ids.lids.indexOf(ir.elements.closeMarker), names: ir.container.nameKinds.map((k) => ids.kids.indexOf(k)), back: ir.container.back === null ? -1 : ids.kids.indexOf(ir.container.back.close), endTag: [ir.elements.tagOpen + ir.elements.closeMarker, ir.elements.tagClose] };
}
// A plan with groups sharing a prefix (RecoveryTables.shares): the children from height c to d
// dropped, those after them moved down to c (a suffix that beat the best so far: the native
// parser's StepLowering.longest).

const T = (i: Expr): Expr => ({ k: 'tab', t: 'rt', i });
// The trailer of the plan's table ([2 + N] holds its index): the rule ids of `$error`, `$missing`
// and the entry rule; the top-level element (-1: the scope is the whole input); the FIRST
// signature of a top-level entry (-1: unknown).
const TR = (k: number): Expr => bin('add', T(bin('add', n(2), T(n(0)))), n(k));
const add = (a: Expr, b: Expr): Expr => bin('add', a, b);
const sub = (a: Expr, b: Expr): Expr => bin('sub', a, b);
const eq = (a: Expr, b: Expr): Expr => bin('eq', a, b);
const ne = (a: Expr, b: Expr): Expr => bin('ne', a, b);
const lt = (a: Expr, b: Expr): Expr => bin('lt', a, b);
const ge = (a: Expr, b: Expr): Expr => bin('ge', a, b);
const le = (a: Expr, b: Expr): Expr => bin('le', a, b);
const gt = (a: Expr, b: Expr): Expr => bin('gt', a, b);
const and = (...es: Expr[]): Expr => es.reduce((x, y) => bin('and', x, y));
const or = (...es: Expr[]): Expr => es.reduce((x, y) => bin('or', x, y));
const not = (e: Expr): Expr => ({ k: 'not', e });
const call = (fn: string, ...args: Expr[]): Expr & { k: 'call' } => ({ k: 'call', fn, args });
const run = (fn: string, ...args: Expr[]): Stmt => ({ k: 'run', call: call(fn, ...args) });
const let_ = (name: string, init: Expr, ty: Ty0 = 'int'): Stmt => ({ k: 'let', name, ty, init });
const set = (name: string, e: Expr): Stmt => ({ k: 'set', name, e });
const if_ = (c: Expr, then: Stmt[], els?: Stmt[]): Stmt => (els ? { k: 'if', c, then, else: els } : { k: 'if', c, then });
const while_ = (c: Expr, body: Stmt[]): Stmt => ({ k: 'while', c, body });
const brk: Stmt = { k: 'break' };
const tru: Expr = { k: 'bool', v: true }, fls: Expr = { k: 'bool', v: false };
// The engine's fields (engineFields): read, read as an int, written, one more.
const eng = (f: string): Expr => ({ k: 'eng', f });
const int = (e: Expr): Expr => ({ k: 'toInt', e });
const setE = (f: string, e: Expr): Stmt => ({ k: 'setEng', f, e });
const bump = (f: string): Stmt => setE(f, add(eng(f), n(1)));
const cell = (list: string, i: Expr): Expr => ({ k: 'at', list: eng(list), i });
const lenE = (list: string): Expr => int({ k: 'len', e: eng(list) });
const pushE = (list: string, e: Expr, ...more: Expr[]): Stmt => ({ k: 'push', list, e, ...(more.length ? { more } : {}), eng: true });
const cutE = (list: string, to: Expr): Stmt => ({ k: 'truncate', list, n: to, eng: true });
const POS = int(eng('pos')), TOK_N = lenE('toks'), TN = call('enTn'), LOOK_END = int(call('lookEnd'));
// Whether the word in field f passes a test: (word & mask) === val.
const wordIs = (f: string, mask: Expr, val: Expr): Expr => eq(bin('band', int(eng(f)), mask), val);
// The context word (word & keep) | set.
const setWord = (keep: Expr, bits: Expr): Stmt => setE('ctx', bin('bor', bin('band', int(eng('ctx')), keep), bits));
// The node flags and the context word kept in locals, and put back.
const saveSt: Stmt[] = [let_('stC', eng('capped'), 'bool'), let_('stF', int(eng('form'))), let_('stT', eng('tail'), 'bool'), let_('stX', int(eng('ctx')))];
const putSt: Stmt[] = [setE('capped', v('stC')), setE('form', v('stF')), setE('tail', v('stT')), setE('ctx', v('stX'))];
// The repair memory's cells (RM_*), and the open containers of the interpreted frames.
const RM_LEN = lenE('rm'), rmAt = (i: Expr): Expr => cell('rm', i), rmPush = (...e: [Expr, ...Expr[]]): Stmt => pushE('rm', ...e), rmCut = (to: Expr): Stmt => cutE('rm', to);
const rmSet = (i: Expr, e: Expr): Stmt => ({ k: 'setAt', list: 'rm', i, e, eng: true });
const MK_N = lenE('opens'), mkAt = (i: Expr): Expr => cell('opens', i), mkPush = (e: Expr): Stmt => pushE('opens', e), mkPop = cutE('opens', sub(MK_N, n(1)));
// Table cell base + k, and whether it holds 1.
const at = (base: Expr, k: number): Expr => T(k === 0 ? base : add(base, n(k)));
// The record a reference cell refers to (-1: none); the table holds references relative to their cell.
const R = (c: Expr): Expr => call('riRef', c);
const atR = (base: Expr, k: number): Expr => R(k === 0 ? base : add(base, n(k)));
const isT = (base: Expr, k: number): Expr => eq(at(base, k), n(1));
const inc = (name: string, k: Expr = n(1)): Stmt => set(name, add(v(name), k));
const le0 = (name: string): Expr => bin('le', v(name), n(0));
const method = (name: string, params: [string, Ty0][], ret: Ty0[], body: Stmt[]): Fn => ({ name, doc: '', params: params.map(([pn, ty]) => ({ name: pn, ty })), ret, body, method: true });

// Whether the token at the position is in FIRST signature f ([nLits lid* nKinds kid*]).
const riSig = method('riSig', [['f', 'int']], ['bool'], [
  let_('kid', call('enPeekKid')),
  if_(lt(v('kid'), n(0)), [ret(fls)]),
  let_('lid', call('enPeekLid')),
  ret(or(call('riIn', v('f'), v('lid')), call('riIn', add(add(v('f'), n(1)), T(v('f'))), v('kid')))),
]);
// The record the reference in cell c refers to (-1: none).
const riRef: Fn = { ...method('riRef', [['c', 'int']], ['int'], [
  let_('x', T(v('c'))),
  if_(lt(v('x'), n(0)), [ret(n(-1))]),
  ret(sub(v('c'), v('x'))),
]), reads: true };
// Whether x is in the list l ([n x*]).
const riIn = method('riIn', [['l', 'int'], ['x', 'int']], ['bool'], [
  let_('i', n(0)),
  while_(lt(v('i'), T(v('l'))), [if_(eq(T(add(add(v('l'), n(1)), v('i'))), v('x')), [ret(tru)]), inc('i')]),
  ret(fls),
]);
// Where Guard g refuses (-1: no guard): 0 it admits the token at the position, 1 it refuses the
// token at the position, 2 the token after (a test of the second token, the first passing: the
// body's attempt would have matched the first token and failed at the second, so the failure is
// there). A guard that tests anything refuses at the end of input, as the native candidate frame
// does. Recovering, its tests of the token after (second, pairs: FIRST facts, which only skip a
// candidate that cannot match) are waived where a repair can fire at that token (riNear): `if =>a)`
// tries the if statement, whose '(' is missing there. The first token's tests come first, so a
// guard refusing both refuses the token at the position.
const riGuardIn = method('riGuardIn', [['g', 'int']], ['int'], [
  if_(lt(v('g'), n(0)), [ret(n(0))]),
  if_(lt(call('enPeekKid'), n(0)), [ret(n(1))]),
  if_(and(ge(at(v('g'), 0), n(0)), not(call('ahead', at(v('g'), 0), tru))), [ret(n(1))]),
  let_('nl', at(v('g'), 2)),
  let_('i', n(0)),
  while_(lt(v('i'), v('nl')), [
    let_('x', add(add(v('g'), n(3)), add(add(v('i'), v('i')), v('i')))),
    let_('hit', or(call('ahead', at(v('x'), 0), tru), and(isT(v('x'), 2), call('ctxWord'))), 'bool'),
    if_(ne(v('hit'), isT(v('x'), 1)), [ret(n(1))]),
    inc('i'),
  ]),
  let_('pb', add(add(v('g'), n(3)), add(add(v('nl'), v('nl')), v('nl')))),
  let_('np', T(v('pb'))),
  let_('fs', R(add(add(v('pb'), n(1)), add(v('np'), v('np'))))),
  if_(and(ge(v('fs'), n(0)), not(call('riSig', v('fs')))), [ret(n(1))]),
  let_('w', call('riNear', add(POS, n(1))), 'bool'),
  if_(and(ge(at(v('g'), 1), n(0)), not(v('w')), not(call('secondIn', at(v('g'), 1)))), [ret(n(2))]),
  set('i', n(0)),
  while_(lt(v('i'), v('np')), [
    let_('x', add(add(v('pb'), n(1)), add(v('i'), v('i')))),
    if_(and(not(v('w')), call('ahead', at(v('x'), 0), tru), not(call('secondIn', at(v('x'), 1)))), [ret(n(2))]),
    inc('i'),
  ]),
  ret(n(0)),
]);
// Guard g refuses: a failure where it refused (see guarded).
const riGuard = method('riGuard', [['g', 'int']], ['bool'], [
  let_('r', call('riGuardIn', v('g'))),
  if_(eq(v('r'), n(0)), [ret(tru)]),
  run('riFail', sub(add(POS, v('r')), n(1))),
  ret(fls),
]);
// A rule (by id), interpreted with d levels left, or native at d = 0. Recovering, native first (riNat:
// most calls end there, and the memo costs them nothing), then its frame is the memo's (riMemo): a
// failure kept in this attempt under the key of the state now is read back, not run again.
const riRuleOf = (across: boolean): Fn => method('riRule', [['r', 'int'], ['d', 'int']], ['bool'], [
  if_(le0('d'), [ret(call('enRule', v('r')))]),
  if_(ne(rmAt(n(RM_REC)), n(0)), [
    ...(across ? [if_(ne(rmAt(n(RM_KEEP)), n(0)), [ret(call('riMemo', v('r'), n(-1), v('d'), n(NAT_ASK)))])] : []),
    let_('nat', call('riNat', v('r'), n(-1))),
    if_(eq(v('nat'), n(NAT_KEPT)), [ret(tru)]),
    ret(call('riMemo', v('r'), n(-1), v('d'), v('nat'))),
  ]),
  ret(call('riRuleIn', v('r'), v('d'))),
]);
// Rule r's interpreted frame (riRuleIn after its native call, whose outcome is nat: riNat).
const riRuleFrOf = (whole: boolean): Fn => method('riRuleFr', [['r', 'int'], ['d', 'int'], ['nat', 'int']], ['bool'], [
  ret(call('riFrame', v('r'), T(add(n(2), v('r'))), n(0), sub(v('d'), n(1)), n(-1), v('nat'), ...own0(whole))),
]);
const riRuleInOf = (whole: boolean, name: string): Fn => method(name, [['r', 'int'], ['d', 'int']], ['bool'], [
  if_(le0('d'), [ret(call('enRule', v('r')))]),
  let_('nat', call('riNat', v('r'), n(-1))),
  if_(eq(v('nat'), n(NAT_KEPT)), [ret(tru)]),
  ret(call('riFrame', v('r'), T(add(n(2), v('r'))), n(0), sub(v('d'), n(1)), n(-1), v('nat'), ...own0(whole))),
]);
// Which frame owns an extra token before its first token (the `$error` the frame's repair makes
// there), in a plan whose scope is the whole input (`whole`; elsewhere the parameter is not printed):
// own 0, a frame with a caller: the token is a SIBLING before the frame's node, held by the caller's
// node, which is the better tree (the stray token is not part of the construct that follows it);
// own 1, the scope's entry: a root has no sibling, so the entry's node holds it as its first child;
// own 2, the entry's frame after that token (each candidate begins with it again: riRdIn).
const ownP = (whole: boolean): [string, Ty0][] => (whole ? [['own', 'int']] : []);
const own0 = (whole: boolean): Expr[] => (whole ? [n(0)] : []);
// Mark k undone (the position, the list, the builder and the repair memory as they were) and dropped.
const riUndo = method('riUndo', [['k', 'int']], [], [run('enReset', v('k')), run('enUnmark', v('k'))]);
const undo = (k: string): Stmt => run('riUndo', v(k));
// A best candidate won (won: its code, above 0): it ended at pos, its node at off with form, tail and capped flag.
const riBestSet = method('riBestSet', [['pos', 'int'], ['off', 'int'], ['won', 'int'], ['form', 'int'], ['tail', 'bool'], ['capped', 'bool']], [], [
  { k: 'setField', name: 'best', f: 'pos', e: v('pos') },
  { k: 'setField', name: 'best', f: 'off', e: v('off') },
  { k: 'setField', name: 'best', f: 'won', e: v('won') },
  { k: 'setField', name: 'best', f: 'form', e: v('form') },
  { k: 'setField', name: 'best', f: 'tail', e: v('tail') },
  { k: 'setField', name: 'best', f: 'capped', e: v('capped') },
]);
riBestSet.params.push({ name: 'best', ty: 'rec_BestCand', ref: true });
const newBest = (pos: Expr): Expr =>({ k: 'mkRec', rec: 'BestCand', fields: { pos, off: n(0), won: n(0), form: n(0), tail: fls, capped: fls, h0: RM_LEN, hb: RM_LEN, t0: TN } });
// The position after a longest match: where its best candidate ended (each candidate went back to save).
const wonPos: Stmt[] = [if_(gt(fld(v('best'), 'won'), n(0)), [setE('pos', fld(v('best'), 'pos'))])];
// A candidate of rule r's longest match tried from token `save` (the list from height sb), its
// children from height c, under mark k, that matched (ok): when it ends past the best so far its
// node replaces the list from sb and it is the best (with the node's form, tail and capped flag),
// else it is undone. The position goes back to save either way. A repaired candidate (stage 3)
// competes by its end too; at an equal end the one with fewer repairs wins (never in a strict
// parse, which has none). The repairs of a best it beat are dropped from the repair memory (the
// best's are [h0, hb), this candidate's from hb), and so are its rows of the reuse table (from t0
// to the table's length at mark k: the winner's rows move down over them, as its slots do).
// slash (RecoveryTables.slash >= 0): the trail's hooks (trail.algo.ts) on the candidate as the native one
// carries them: lgm, the log's length when it began (riSl; -1: it carries none), compared (won) where it
// matched, and at its end undone unless taken (ended), the position put back.
const riCandOf = (slash: number): Fn => { const f = method('riCand', [['r', 'int'], ['sb', 'int'], ['save', 'int'], ['c', 'int'], ['k', 'int'], ['ok', 'bool'], ['form', 'int'], ['tail', 'bool'], ['capped', 'bool'], ...(slash < 0 ? [] : [['lgm', 'int'] as [string, Ty0]]), ['w', 'int']], [], [
  let_('x', fld(v('best'), 'hb')),
  let_('win', fls, 'bool'),
  if_(v('ok'), [
    let_('e', POS),
    let_('rn', call('riRepN', v('x'), RM_LEN)),
    let_('rb', call('riRepN', fld(v('best'), 'h0'), v('x'))),
    let_('lb', call('riRepLast', fld(v('best'), 'h0'), v('x'))),
    // (a tie of end and repairs: the candidate whose zero-width repair lies later, at the failure that
    // placed the bar rather than before it, wins: `<aA>` at the end of input takes the end tag the
    // failure asks for, not a self-closing `/` before the `>`; otherwise the earlier-declared one)
    set('win', or(gt(v('e'), fld(v('best'), 'pos')), and(eq(v('e'), fld(v('best'), 'pos')), gt(fld(v('best'), 'won'), n(0)), or(lt(v('rn'), v('rb')), and(eq(v('rn'), v('rb')), ge(v('lb'), n(0)), gt(call('riRepLast', v('x'), RM_LEN), v('lb'))))))),
    // (two candidates that read one slash in two forms: a conflict, which stops the parse as the nesting limit does
    // (trail.algo.ts lgConflict). In a scope being repaired (a bar) at least one of them may hold a repair, so the
    // text is not read two ways: the parse goes on, the earlier candidate kept)
    ...(slash < 0 ? [] : [if_(ge(v('lgm'), n(0)), [
      let_('dp', eng('deepAt')), let_('bd', eng('bud')), let_('ro', eng('room')),
      set('win', call('won', v('win'), fld(v('best'), 'pos'), v('lgm'))),
      if_(and(lt(v('dp'), n(0)), ge(eng('deepAt'), n(0)), gt(rm(RM_NB), n(0))), [run('depReset'), setE('bud', v('bd')), setE('room', v('ro'))]),
    ])]),
  ]),
  if_(v('win'), [
    run('enRowsDown', fld(v('best'), 't0'), call('enMarkTn', v('k'))),
    run('enUnmark', v('k')),
    run('enWin', v('r'), v('c'), v('save'), v('sb')),
    if_(gt(v('x'), fld(v('best'), 'h0')), [run('riRmDrop', fld(v('best'), 'h0'), v('x'))]),
    { k: 'setField', name: 'best', f: 'hb', e: RM_LEN },
    let_('o', eng('finOff')),
    run('riBestSet', POS, v('o'), v('w'), v('form'), v('tail'), v('capped'), v('best')),
  ], [undo('k')]),
  ...(slash < 0 ? [] : [if_(and(ge(v('lgm'), n(0)), not(v('win'))), [run('ended', v('lgm'))])]),
  run('back', v('save')),
]);
f.params.push({ name: 'best', ty: 'rec_BestCand', ref: true });
return f; };
// The hooked candidates (RecoveryTables.slash): rule r's record in the hooks' table, or -1 (it reaches no read of a slash form).
const riSlAOf = (slash: number): Fn => ({ ...method('riSlA', [['r', 'int']], ['int'], [
  let_('h', R(TR(slash))),
  ret(R(add(add(add(v('h'), n(2)), T(add(v('h'), n(1)))), v('r')))),
]), reads: true });
// Rule r's candidate j (-1: none) carries the hooks: the log's length (its mark), else -1.
const riSl = method('riSl', [['r', 'int'], ['j', 'int']], ['int'], [
  let_('a', call('riSlA', v('r'))),
  if_(or(lt(v('a'), n(0)), lt(v('j'), n(0))), [ret(n(-1))]),
  if_(eq(T(add(add(v('a'), n(2)), v('j'))), n(0)), [ret(n(-1))]),
  ret(call('lgNow')),
]);
// Rule r's NUD at a slash literal lid: the regex token demanded there (trail.algo.ts demand), as the native NUD's entry does.
const riSlNudOf = (slash: number): Fn => method('riSlNud', [['r', 'int'], ['lid', 'int']], ['bool'], [
  let_('a', call('riSlA', v('r'))),
  if_(or(lt(v('a'), n(0)), eq(T(v('a')), n(0))), [ret(fls)]),
  let_('h', R(TR(slash))),
  let_('i', n(0)),
  let_('hit', fls, 'bool'),
  while_(lt(v('i'), T(add(v('h'), n(1)))), [if_(eq(T(add(add(v('h'), n(2)), v('i'))), v('lid')), [set('hit', tru)]), inc('i')]),
  if_(not(v('hit')), [ret(fls)]),
  ret(call('demand', n(1))),
]);
// Rule r's LED loop at the regex token (kid): division demanded there, as the native loop's top does.
const riSlLedOf = (slash: number): Fn => method('riSlLed', [['r', 'int'], ['kid', 'int']], ['bool'], [
  let_('a', call('riSlA', v('r'))),
  if_(or(lt(v('a'), n(0)), eq(at(v('a'), 1), n(0)), ne(v('kid'), T(R(TR(slash))))), [ret(fls)]),
  ret(call('demand', n(0))),
]);
const TRAIL_EXTERNS: Fn[] = [
  pext('lgNow', [], ['int'], true),
  pext('won', [['b', 'bool'], ['best', 'idx'], ['t', 'int']], ['bool']),
  pext('ended', [['t', 'int']]),
  pext('undo', [['t', 'int']]),
  pext('demand', [['rx', 'int']], ['bool']),
  pext('retag', [['sig', 'lid'], ['open', 'lid']], ['bool']),
  pext('recode', [['text', 'int'], ['open', 'lid'], ['close', 'lid']], ['bool']),
  pext('lookMap', [['m', 'int'], ['e', 'int']], ['int']),
  // The text offset token i begins at (past the last: a value above every offset; before the first: -1; a re-bind's cut list is read
  // whole), and the first token that begins at or after offset o. The state of the log of demands (0: empty): two
  // equal states hold the same demands, so the token stream is the same.
  pext('enOff', [['i', 'int']], ['int'], true),
  pext('enAt', [['o', 'int']], ['int'], true),
  pext('enGen', [], ['int'], true),
];
const slFns = (slash: number): Fn[] => (slash < 0 ? [] : [riSlAOf(slash), riSl, riSlNudOf(slash), riSlLedOf(slash)]);
// A candidate's mark (riSl) taken where it begins: `lgm`, and the argument riCand takes.
const slMk = (slash: number, j: Expr): Stmt[] => (slash < 0 ? [] : [let_('lgm', call('riSl', v('r'), j))]);
const slArg = (slash: number): Expr[] => (slash < 0 ? [] : [v('lgm')]);
// An rd record's alternative i: its cells (guard, list, key) from rec + 3 + 3i (parser-ir.ts recoveryTables).
const alt3 = (i: Expr): Expr => add(add(i, i), i);
// The token a frame's candidates read, as keys (tl = 2 lid, tk = 2 kid + 1; -2 / -1 with no token: every
// candidate reads the token at the frame's position, riCand going back to it), and whether a key
// refusal was recorded there (rf).
const keyLocals: Stmt[] = [let_('tl', call('enPeekLid')), set('tl', add(v('tl'), v('tl'))), let_('tk', call('enPeekKid')), set('tk', add(add(v('tk'), v('tk')), n(1))), let_('rf', fls, 'bool')];
// A run measured: the extent read before it put aside in `lk`, and the run's own, `x`, taken and the larger of the two set. A demand
// in the run leaves another token list, so in a grammar with slash forms the one put aside is held (trail.algo.ts HELD EXTENTS).
const lookAside = (slash: number, lk = 'lk'): Stmt[] => [let_(lk, LOOK_END), ...(slash < 0 ? [] : [let_('lm', call('lgNow'))]), run('enLookSet', n(0))];
const lookFold = (slash: number, lk = 'lk', x = 'x'): Stmt[] => [let_(x, LOOK_END), ...(slash < 0 ? [] : [if_(gt(call('lgNow'), v('lm')), [set(lk, call('lookMap', v('lm'), v(lk)))])]), if_(gt(v(lk), v(x)), [run('enLookSet', v(lk))])];
// Whether an alternative's key ky (2 lid, 2 kid + 1; -1 none) is one the token lacks: then its guard
// refuses the token (riGuardIn returns 1: a first-token test fails), so the frame does not run it.
const keyOut = (ky: Expr): Expr => and(ge(ky, n(0)), ne(ky, v('tl')), ne(ky, v('tk')));
// That refusal's failure at the frame's position p, recorded once per frame: RM_FAIL only rises inside a
// frame (a nested run that clears it restores the maximum: riMemo, riFrameIn), so a second is a no-op.
const riKeyFail = (p: Expr): Stmt[] => [if_(not(v('rf')), [run('riFail', p), set('rf', tru)])];
// Steps run as a probe (an optional, a repetition's element, an ordered branch, an element after a
// separator): no repair fires in them before they consumed a token (RM_PROBE: where the innermost
// began). `pr` names the local that keeps the outer probe.
const probe = (pr: string, body: Stmt[]): Stmt[] => [
  let_(pr, rmAt(n(RM_PROBE))), rmSet(n(RM_PROBE), POS), ...body, rmSet(n(RM_PROBE), v(pr)),
];
// An rd rule (record rec). The single and the predictive forms take their one admitted
// alternative's match (an empty one too); a longest-match list keeps a candidate only when it
// ends past the best so far (an earlier-declared one wins a tie).
// (The single and predictive forms' best starts below save, so their one match wins even empty.)
// With own 2 (whole plans: ownP) the token at save is extra and every candidate begins with it, an
// `$error` node pushed again under the candidate's mark (a longest match keeps its best's node on
// the list while the next candidate runs, so a node over one pushed once would lose it to a later
// winner); the frame's own first token is s = save + 1, where the guards read and failures are kept.
// `emptyEntry` (RecoveryTables.emptyEntry): the entry's record ends with its empty alternative
// (RdRule.emptyAlt), which it takes alone when there is no token at all, as the native rule does
// (parser-ir.ts ruleShell): a longest match never keeps a candidate that advances nothing.
// `picks` (RecoveryTables.picks): strict (not recovering, where a repair could change the winner),
// a record with predictive 2 tries only the candidate its pick function chose (enPick; -2: every
// candidate, as any other), so the interpreted frames build the winners the native ones build.
// (a frame the scope's entry owns, own 1 / 2, and the entry's empty alternative taken alone: as before)
const measureAt = (whole: boolean, emptyEntry: boolean): Stmt[] => {
  const conds = [...(whole ? [eq(v('own'), n(0))] : []), ...(emptyEntry ? [not(v('e0'))] : [])];
  const s = set('pk', call('riMeasure', v('rec'), v('d')));
  return conds.length ? [if_(and(...conds), [s])] : [s];
};
// `shares` (RecoveryTables.shares, -1: none): the trailer cell of the groups whose alternatives a..b
// are tried as ONE candidate, P once and then the longest of their suffixes (REC_S_LONGEST), as the
// native parser prints them (parser-ir.ts AltShare). Only where the frame is strict: no bar at or
// after its first token, so no repair fires and no window is kept anywhere in it (a repair at p needs
// a bar in [p, p + 2]), and every candidate is tried (no pick chose one). A repair inside P is not the
// same for every member in general: a member that won so far keeps its windows live while the next
// one runs, and they refuse repairs (riWinOk); so a frame where a repair can fire tries each member
// whole, as before.
// (a single or predictive frame, `one`: its native form has no candidate, so none carries the hooks)
const slMkRd = (slash: number): Stmt[] => (slash < 0 ? [] : [let_('lgm', n(-1)), if_(not(v('one')), [set('lgm', call('riSl', v('r'), v('i')))])]);
const riRdInOf = (whole: boolean, emptyEntry: boolean, picks: boolean, measure: boolean, shares: number, slash: number, across: boolean): Fn => {
  // The scope's entry (own 1, 2) whose candidate matched and left tokens: nothing after it can take
  // them (a root has no sibling, and no step of the entry runs there), so where a repair fires (a bar
  // near: the attempt before failed there, riUnitOf) the tokens left are extra, one `$error` node of
  // them all (riSkip with no element), the candidate's last child, as the extra token before its first
  // token is its first. Only when the attempt recorded no failure past them (riTailOk): a failure
  // farther on is where the next bar goes, a repair inside the tokens left (`a: (b`: the missing ')').
  // The candidate's steps: alternative a's, or (shares) lst, a group's where riRdIn's loop set it.
  const lst = shares < 0 ? atR(v('a'), 1) : v('lst');
  const tail: Stmt[] = whole ? [if_(and(v('ok'), ge(v('own'), n(1)), call('riTailOk')), [run('riSkip', n(-1), n(-1))])] : [];
  // (the empty alternative taken alone is unguarded, as the native rule's SINGLE form)
  // A candidate whose key the token lacks (keyOut) is one its guard refuses at the token: its failure
  // there is recorded once (riKeyFail), its guard not run.
  const cand: Stmt = if_(emptyEntry ? and(not(v('e0')), keyOut(at(v('a'), 2))) : keyOut(at(v('a'), 2)), riKeyFail(v('save')), [if_(emptyEntry ? or(v('e0'), call('riGuard', atR(v('a'), 0))) : call('riGuard', atR(v('a'), 0)), [
    let_('c', call('enSh')),
    let_('k', call('enMark')),
    ...slMkRd(slash),
    let_('ok', call('riList', lst, v('d')), 'bool'),
    ...tail,
    run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), v('ok'), n(0), fls, fls, ...slArg(slash), add(v('i'), n(1)), v('best')),
    if_(v('one'), [brk]),
  ])]);
  const candOwn: Stmt[] = [
    let_('c', call('enSh')),
    let_('k', call('enMark')),
    ...slMkRd(slash),
    let_('adm', fls, 'bool'),
    let_('ok', fls, 'bool'),
    if_(call('riErrTok', v('save')), [if_(call('riGuard', atR(v('a'), 0)), [set('adm', tru), set('ok', call('riList', lst, v('d'))), ...tail])]),
    run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), v('ok'), n(0), fls, fls, ...slArg(slash), add(v('i'), n(1)), v('best')),
    if_(and(v('one'), v('adm')), [brk]),
  ];
  const s0 = whole ? v('s') : v('save');
  // The route's retry: a frame with a caller after the `$error` it pushed (a sibling); the entry
  // (own 1) as own 2, which pushes it inside each candidate, under the probe the token after it begins.
  const retry: Stmt[] = [
    let_('k', call('enMark')),
    if_(call('riErrTok', v('save')), [
      ...probe('pr', [let_('ok', call('riRdIn', v('r'), v('rec'), v('d'), ...own0(whole)), 'bool')]),
      if_(v('ok'), [run('enUnmark', v('k')), ...(across ? [rmSet(n(RM_WIN), n(WON_REPAIR))] : []), ret(tru)]),
    ]),
    undo('k'),
  ];
  const retryOwn: Stmt[] = [
    let_('pr', rmAt(n(RM_PROBE))), rmSet(n(RM_PROBE), add(v('save'), n(1))),
    let_('ok', call('riRdIn', v('r'), v('rec'), v('d'), n(2)), 'bool'),
    rmSet(n(RM_PROBE), v('pr')),
    if_(v('ok'), [...(across ? [rmSet(n(RM_WIN), n(WON_REPAIR))] : []), ret(tru)]),
  ];
  return method('riRdIn', [['r', 'int'], ['rec', 'int'], ['d', 'int'], ...ownP(whole)], ['bool'], [
    let_('na', at(v('rec'), 2)),
    let_('one', or(measure ? eq(low2(at(v('rec'), 1)), n(1)) : isT(v('rec'), 1), eq(v('na'), n(1))), 'bool'),
    ...onlyLets(across, whole, DRY_RD, n(0), not(v('one')), ret(fls)),
    let_('save', POS),
    let_('sb', call('enSh')),
    ...(whole ? [let_('s', v('save')), if_(eq(v('own'), n(2)), [set('s', add(v('save'), n(1)))])] : []),
    { k: 'let', name: 'best', ty: 'rec_BestCand', init: newBest(s0) },
    if_(v('one'), [{ k: 'setField', name: 'best', f: 'pos', e: sub(s0, n(1)) }]),
    ...keyLocals,
    let_('i', n(0)),
    ...(emptyEntry ? [let_('e0', and(eq(v('r'), T(TR(2))), eq(v('save'), n(0)), lt(call('enPeekKid'), n(0))), 'bool'), if_(v('e0'), [
      set('i', T(add(add(v('rec'), n(3)), alt3(v('na'))))), set('na', add(v('i'), n(1))), { k: 'setField', name: 'best', f: 'pos', e: sub(s0, n(1)) },
    ])] : []),
    ...(picks && !measure ? [let_('pk', n(-2)), if_(and(eq(at(v('rec'), 1), n(2)), eq(rm(RM_REC), n(0))), [set('pk', call('enPick', v('r')))])] : []),
    // Recovering, a marked frame of a caller's (own 0): measured, then its winner built (riMeasure).
    ...(measure ? [let_('pk', n(-2)), if_(eq(low2(at(v('rec'), 1)), n(2)), [
      if_(eq(rm(RM_REC), n(0)), [set('pk', call('enPick', v('r')))], [
        ...measureAt(whole, emptyEntry),
      ]),
    ])] : []),
    // (the groups: sh, the frame strict and every candidate tried; gs, the groups' record)
    ...(shares < 0 ? [] : [
      let_('sh', not(call('riBarIn', v('save'), n(INF))), 'bool'),
      ...(picks ? [set('sh', and(v('sh'), lt(v('pk'), n(-1))))] : []),
      let_('gs', R(TR(shares))),
    ]),
    while_(and(lt(v('i'), v('na')), ...runs(across, add(v('i'), n(1)))), [
      let_('a', add(add(v('rec'), n(3)), alt3(v('i')))),
      // The candidate's steps, and the last alternative it stands for (a group's: its suffixes').
      ...(shares < 0 ? [] : [let_('lst', atR(v('a'), 1)), let_('last', v('i')), if_(v('sh'), [
        let_('j', n(0)),
        while_(lt(v('j'), T(v('gs'))), [
          let_('x', add(add(v('gs'), n(1)), bin('shl', v('j'), n(2)))),
          if_(and(eq(T(v('x')), v('r')), eq(at(v('x'), 1), v('i'))), [set('lst', atR(v('x'), 3)), set('last', at(v('x'), 2))]),
          inc('j'),
        ]),
      ])]),
      ...(picks ? [if_(or(lt(v('pk'), n(-1)), eq(v('i'), v('pk'))), whole ? [if_(eq(v('own'), n(2)), candOwn, [cand])] : [cand])] : whole ? [if_(eq(v('own'), n(2)), candOwn, [cand])] : [cand]),
      shares < 0 ? inc('i') : set('i', add(v('last'), n(1))),
    ]),
    ...onlyEnd(across),
    ...(picks ? [if_(measure ? and(eq(rm(RM_REC), n(0)), gt(v('pk'), n(-2))) : gt(v('pk'), n(-2)), [run('enPickOut')])] : []),
    // Recovering, a rule no candidate matched where a repair fires (riRep) may follow an extra token:
    // the token becomes an `$error` node and the rule is tried after it, as a probe (no repair at its
    // first token), as a missing literal's is (riMiss) and a missing operand's (the NUD repairs).
    if_(eq(fld(v('best'), 'won'), n(0)), [
      if_(and(call('riRep', s0), ge(call('enPeekKid'), n(0))), whole ? [if_(eq(v('own'), n(1)), retryOwn, retry)] : retry),
      run('riFail', s0),
    ]),
    ...wonPos,
    ...wonSet(across),
    ret(gt(fld(v('best'), 'won'), n(0))),
  ]);
};
// The failure memo (candmemo.algo.ts; parser-ir.ts planFailMemo): an attempt's steps under their site (REC_S_KEPT: its
// id, whether they are a cut candidate's arm, the steps), as the
// native building form runs the site: a failure kept for the run fails at once with its extent folded,
// so the interpreted frames take the native frames' hits and offer the builder the same leaves (one
// store: an interpreted frame and a native one in one state read one record).
// Only in a strict run: recovering, a repair can change what an attempt does (RM_REC).
const keptOp = (cuts: boolean, slash: boolean): Stmt => op(REC_S_KEPT, [
  setE('steps', sub(eng('steps'), n(1))),   // (no step of the grammar)
  if_(ne(rm(RM_REC), n(0)), [ret(call('riList', S3R, v('d')))]),
  let_('ks', POS),
  let_('km', slash ? call('lgNow') : n(0)),
  let_('ml', call('cfmIn', S1)),
  if_(lt(v('ml'), n(0)), [ret(fls)]),
  let_('ok', call('riList', S3R, v('d')), 'bool'),
  ...(cuts ? [if_(eq(S2, n(1)), [ret(call('cfmEndCut', S1, v('ks'), v('km'), v('ml'), v('ok')))])] : []),
  ret(call('cfmEnd', S1, v('ks'), v('km'), v('ml'), v('ok'))),
]);
const CFM_EXTERNS = (cuts: boolean): Fn[] => [pext('cfmIn', [['k', 'int']], ['int']), ...['cfmEnd', ...(cuts ? ['cfmEndCut'] : [])].map((f) => pext(f, [['k', 'int'], ['s', 'int'], ['m', 'int'], ['ml', 'int'], ['ok', 'bool']], ['bool']))];
// refuted (a grammar with slash forms and follow steps): the bracket check of the list's `follow` step refuses the
// candidate on the tokens as they are, and it runs only because a slash token inside the brackets may read in another
// form (cursor.algo.ts follow). Where a step after it fails with those tokens unchanged (the log's state g0: the
// check's refusal holds), the candidate could not match there, whatever its steps reached: the failures they
// recorded (RM_FAIL, RM_KEPT) are put back, as where the check refuses it without running it. A bar must not
// depend on a slash that is read no other way.
const riListOf = (refuted: boolean): Fn => method('riList', [['l', 'int'], ['d', 'int']], ['bool'], [
  let_('nn', T(v('l'))),
  let_('i', n(0)),
  ...(!refuted ? [while_(lt(v('i'), v('nn')), [if_(not(call('riStep', R(add(add(v('l'), n(1)), v('i'))), v('d'))), [ret(fls)]), inc('i')])] : [
    let_('g0', n(-1)),
    let_('f0', n(0)),
    let_('n0', n(0)),
    while_(lt(v('i'), v('nn')), [
      let_('s', R(add(add(v('l'), n(1)), v('i')))),
      if_(not(call('riStep', v('s'), v('d'))), [
        if_(eq(call('enGen'), v('g0')), [rmSet(n(RM_FAIL), v('f0')), rmSet(n(RM_KEPT), v('n0'))]),
        ret(fls),
      ]),
      if_(and(and(eq(T(v('s')), n(REC_S_FOLLOW)), ne(rm(RM_REC), n(0))), and(not(call('riBarIn', POS, n(INF))), not(call('enFollowLex', S1, S2, S3)))), [
        set('g0', call('enGen')),
        set('f0', rm(RM_FAIL)),
        set('n0', rm(RM_KEPT)),
      ]),
      inc('i'),
    ]),
  ]),
  ret(tru),
]);
// A picked build (PASS_PICK) runs a thing that may be undone, a try's body, a longest match, a led, an operand, as a measure first (riDry:
// its rules' outcomes are read back from the memo), then for real only when it matched. A build that undid what it had
// built made its inner matches again with every reading above them: twice per two siblings in `<div className=>` before a list of elements.
// The measure is undone. Matched, the operator state is put back too, for the real run; failed, it stays as a failed run leaves it.
// w: DRY_*, the thing, its arguments a, b, c. RM_WIN: the winner's code (best.won) of the longest match measured last.
const DRY_STEP = 0, DRY_LIST = 1, DRY_RB = 2, DRY_OPERAND = 3, DRY_RD = 4, DRY_NUD = 5;
const riDryOf = (whole: boolean, rebind: boolean): Fn => method('riDry', [['w', 'int'], ['a', 'int'], ['b', 'int'], ['c', 'int'], ['d', 'int'], ...ownP(whole)], ['bool'], [
  let_('k', call('enMark')),
  ...saveSt,
  rmSet(n(RM_PASS), n(PASS_MEASURE)),
  let_('ok', fls, 'bool'),
  if_(eq(v('w'), n(DRY_STEP)), [set('ok', call('riStep', v('a'), v('d')))]),
  if_(eq(v('w'), n(DRY_LIST)), [set('ok', call('riList', v('a'), v('d')))]),
  ...(rebind ? [if_(eq(v('w'), n(DRY_RB)), [set('ok', rbLed(v('a')))])] : []),
  if_(eq(v('w'), n(DRY_OPERAND)), [set('ok', call('riOperand', v('a'), v('b'), v('c'), v('d')))]),
  if_(eq(v('w'), n(DRY_RD)), [set('ok', call('riRdIn', v('a'), v('b'), v('d'), ...ownA(whole)))]),
  if_(eq(v('w'), n(DRY_NUD)), [{ k: 'letCall', names: ['ok1', '_'], call: call('riNud', v('a'), v('b'), v('c'), v('d'), ...ownA(whole)) }, set('ok', v('ok1'))]),
  rmSet(n(RM_PASS), n(PASS_PICK)),
  undo('k'),
  if_(v('ok'), putSt),
  ret(v('ok')),
]);
// A led with a re-bind at record x: its connector, then its match and its re-bind as one walk.
const rbLed = (x: Expr): Expr => and(call('riRbStep', x, n(0), v('d')), call('riRbLed', x, at(x, 9), v('d')));
// The run e, measured first in a picked build (across: a grammar without outcomes kept across attempts has none).
const picked = (across: boolean, whole: boolean, w: number, a: Expr, b: Expr, c: Expr, e: Expr): Expr => (across ? and(or(ne(rm(RM_PASS), n(PASS_PICK)), call('riDry', n(w), a, b, c, v('d'), ...own0(whole))), e) : e);
// A longest match in a picked build: measured (failed: so does it), then its winner's code in `only`, else -1. The
// candidates before the winner run again as measures: the windows, repairs and slash demands they leave are what the winner started from.
// The ones after it do not run. The code: the order a candidate is tried in, above 0 (best.won); WON_REPAIR where none matched and a
// repair made the match, after every candidate.
const WON_REPAIR = 1 << 20;
const onlyLets = (across: boolean, whole: boolean, w: number, c: Expr, cond: Expr | null, fail: Stmt): Stmt[] => (across ? [
  let_('only', n(-1)),
  if_(and(...(cond === null ? [] : [cond]), eq(rm(RM_PASS), n(PASS_PICK))), [
    if_(not(call('riDry', n(w), v('r'), v('rec'), c, v('d'), ...ownA(whole))), [fail]),
    set('only', rm(RM_WIN)),
    rmSet(n(RM_PASS), n(PASS_MEASURE)),
  ]),
] : []);
const onlyEnd = (across: boolean): Stmt[] => (across ? [if_(ge(v('only'), n(0)), [rmSet(n(RM_PASS), n(PASS_PICK))])] : []);
const wonSet = (across: boolean): Stmt[] => (across ? [rmSet(n(RM_WIN), fld(v('best'), 'won'))] : []);
// Whether the candidate of code w runs where `only` won, the winner for real (-1, every one runs: runs). Asked in the loop's condition: the
// codes rise, so the first one past the winner ends it.
const riOnly = method('riOnly', [['only', 'int'], ['w', 'int']], ['bool'], [
  if_(eq(v('w'), v('only')), [rmSet(n(RM_PASS), n(PASS_PICK))]),
  ret(bin('le', v('w'), v('only'))),
]);
const runs = (across: boolean, w: Expr): Expr[] => (across ? [or(lt(v('only'), n(0)), call('riOnly', v('only'), w))] : []);
// An attempt undone when it fails (a repetition body, an optional, an ordered branch, an element
// after a separator): step x (lst: step list x) with d levels, run as a probe when pb.
const riTryOf = (across: boolean, whole: boolean): Fn => method('riTry', [['x', 'int'], ['d', 'int'], ['lst', 'bool'], ['pb', 'bool']], ['bool'], [
  let_('pr', rmAt(n(RM_PROBE))),
  if_(v('pb'), [rmSet(n(RM_PROBE), POS)]),
  let_('k', call('enMark')),
  let_('ok', fls, 'bool'),
  if_(v('lst'), [set('ok', picked(across, whole, DRY_LIST, v('x'), n(0), n(0), call('riList', v('x'), v('d'))))], [set('ok', picked(across, whole, DRY_STEP, v('x'), n(0), n(0), call('riStep', v('x'), v('d'))))]),
  if_(v('ok'), [run('enUnmark', v('k'))], [undo('k')]),
  rmSet(n(RM_PROBE), v('pr')),
  ret(v('ok')),
]);
const op = (k: number, body: Stmt[]): Stmt => if_(eq(v('op'), n(k)), body);
// A counted call site of the nesting limit (parser-ir.ts DepthPlan; flag: the record's cell saying so)
// as the native call site counts it: the level entered (past the limit: the call is not made, name
// is false), the call's result in name, the level left.
const lvCall = (flag: Expr, name: string, c: Expr): Stmt[] => [
  let_(name, fls, 'bool'),
  if_(or(not(flag), call('enDepIn', n(1))), [set(name, c), if_(flag, [setE('bud', add(eng('bud'), n(1)))])]),
];
const S1 = at(v('s'), 1), S2 = at(v('s'), 2), S3 = at(v('s'), 3), S1R = atR(v('s'), 1), S2R = atR(v('s'), 2), S3R = atR(v('s'), 3), S4R = atR(v('s'), 4);
// A body guard that refuses: a failure at the position, as the body's attempt would have been (a
// plan with more guards records the same failures: the bars do not depend on the plan).
const guarded = (body: Stmt[]): Stmt => if_(and(ge(S1, n(0)), not(call('ahead', S1, tru))), [run('riFail', POS), ...body]);
// An indent grammar's engine: whether the token at the position carries token flag f (indent-family.ts TOK_*).
const INDENT_EXTERNS: Fn[] = [peekFn('enPeekFl', 'bool', fls, (t) => ne(bin('band', int(tokF(t, 'fl')), v('f')), n(0)), [['f', 'int']])];
// The cursor's `adjacent` test (cursor.algo.ts), for a plan with an `adjacent` step (hasAdjacentSteps).
const ADJ_EXTERNS: Fn[] = [pext('adjacent', [], ['bool'])];
// The cursor's bracket check (cursor.algo.ts `follow`, `closesBefore`), for a plan with follow steps
// or bounded NUD arms (parser-ir.ts BRACKET CHECK): the interpreted frame refuses the candidates
// and skips the arms the native one does, so both offer the builder the same leaves.
const FOLLOW_EXTERNS: Fn[] = [pext('follow', [['open', 'lid'], ['close', 'lid'], ['set', 'int']], ['bool'])];
// (the same check with no regard to a slash inside the brackets, riListOf: slashIn's stretch set to the whole stream, so
// it finds none, and closed again)
const FOLLOW_LEX = method('enFollowLex', [['open', 'int'], ['close', 'int'], ['set', 'int']], ['bool'], [
  setE('slLo', n(0)), setE('slHi', n(1 << 30)),
  let_('ok', call('follow', v('open'), v('close'), v('set')), 'bool'),
  setE('slHi', n(0)),
  ret(v('ok')),
]);
const CLOSES_EXTERNS: Fn[] = [pext('closesBefore', [['open', 'lid'], ['close', 'lid'], ['end', 'idx']], ['bool'])];
// A call of a TAG RULE (cell 2: every alternative begins with the region's tagOpen) at a tagOpen, while recovering with
// a bar placed (the tag repairs (a) and (c), riMkTagOk / riMkEndOk; (b) is the container's, riMkEnd). The attempt's farthest failure is set aside (`tf`) so the call's own can be read after
// it; the call is under a mark (`kt`), its repairs counted from `th`. The tag as one `$error` (riMkTagOk, riMkTagDo)
// is the other reading of the tokens there, in the element's place: it stands where the call failed with its failure
// inside the tag, and where the call matched with two repairs or more (the skip is one) without ending past the tag,
// once the call's farthest failure has its bar (no later attempt reaches further into the tag; before that, the next
// attempt's bar may repair what it failed at: `<a (e)= ="1">` keeps its element with `$error(=)`, `<a "x" b "y">` its
// with two): the two compete by their end, then by fewer repairs, as a longest match's candidates do (riCand). An end tag of an
// open container is neither reading: the call fails (the list it stands in ends, and the container's end tag follows).
const tagCall = (mk: MkIds): Stmt[] => [
  let_('pt', POS),
  let_('tg', and(eq(S2, n(1)), gt(v('d'), n(0)), ne(rm(RM_REC), n(0)), gt(rm(RM_NB), n(0)), eq(call('enPeekLid'), n(mk.open))), 'bool'),
  if_(not(v('tg')), [...lvCall(isT(v('s'), 3), 'o1', call('riRule', S1, v('d'))), ret(v('o1'))]),
  // An end tag (tagOpen, closeMarker) begins no element: with a bar in it, it is skipped or ends the list, untried.
  if_(call('riMkIsEnd', v('pt')), [
    let_('t0', call('riMkEndOk', v('pt'))),
    if_(eq(v('t0'), n(1)), [run('riMkTagDo', v('pt')), ret(tru)]),
    if_(eq(v('t0'), n(2)), [ret(fls)]),
  ]),
  let_('tf', rm(RM_FAIL)),
  let_('th', RM_LEN),
  rmSet(n(RM_FAIL), n(-1)),
  let_('kt', call('enMark')),
  ...lvCall(isT(v('s'), 3), 'ok', call('riRule', S1, v('d'))),
  let_('fe', rm(RM_FAIL)),
  let_('ee', n(-1)),
  let_('lb', rmAt(add(n(RM_BARS - 1), rm(RM_NB)))),
  let_('lt', or(bin('le', v('fe'), v('lb')), call('riMkLast', v('pt'))), 'bool'),
  if_(and(v('ok'), ge(call('riRepN', v('th'), RM_LEN), n(2))), [set('ee', POS)]),
  let_('tc', n(0)),
  if_(and(v('lt'), or(ge(v('ee'), n(0)), and(not(v('ok')), gt(v('fe'), v('pt'))))), [set('tc', call('riMkTagOk', v('pt'), v('fe'), v('ee')))]),
  if_(gt(v('tc'), n(0)), [run('enReset', v('kt'))]),
  run('enUnmark', v('kt')),
  if_(gt(v('tf'), rm(RM_FAIL)), [rmSet(n(RM_FAIL), v('tf'))]),
  if_(eq(v('tc'), n(1)), [run('riMkTagDo', v('pt')), ret(tru)]),
  if_(eq(v('tc'), n(2)), [ret(fls)]),
  ret(v('ok')),
];
// RecoveryTables.ended: the table has lists that say what ends them.
type EndedLists = NonNullable<RecoveryTables['ended']>;
const riStepOf = (mk: MkIds | null, flags: boolean, adjacent: boolean, shares: boolean, follow: boolean, cuts: boolean, goalWhen: boolean, kept: boolean, slash: boolean, recode: boolean, ended: EndedLists | null, some: boolean): Fn => method('riStep', [['s', 'int'], ['d', 'int']], ['bool'], [
  bump('steps'),
  let_('op', T(v('s'))),
  // (REC_S_LIT, REC_S_COMP, REC_S_TOK: riMatch)
  if_(bin('le', v('op'), n(REC_S_TOK)), [ret(or(call('riMatch', v('op'), S1), call('riMiss', v('op'), S1)))]),
  op(REC_S_TPLTOK, [if_(call('enTok', S1), [ret(tru)]), ...lvCall(isT(v('s'), 3), 'ok', call('enTpl', S2)), ret(v('ok'))]),
  op(REC_S_RULE, mk !== null && mk.back < 0 ? tagCall(mk) : [...lvCall(isT(v('s'), 3), 'ok', call('riRule', S1, v('d'))), ret(v('ok'))]),
  op(REC_S_RULEBP, [...lvCall(isT(v('s'), 3), 'ok', call('riOperand', S1, T(add(n(2), S1)), S2, v('d'))), ret(v('ok'))]),
  // A repetition stops at a body that matches nothing (an interpreted loop drops a zero-width
  // iteration: termination T1); the native loop never meets one on input it accepts.
  // Recovering, an element that fails where a repair fires (riRep) may follow an extra token: the
  // token becomes an `$error` node and the element is tried after it (the extra token in a list).
  // A body that is one rule call (d > 0: each call goes through riNat's keep test), after an
  // iteration that matched: the engine may take the old rows of the iterations that follow as one
  // block (enRun), every row of it one riNat would keep (no bar in [its start, its look + 2]: the
  // rows follow one another, so one comparison each against the least bar from the position).
  if_(ended ? or(eq(v('op'), n(REC_S_STAR)), eq(v('op'), n(REC_S_ENDED))) : eq(v('op'), n(REC_S_STAR)), [
    ...(ended ? [let_('r0', RM_LEN)] : []),
    while_(tru, [
      let_('p0', POS),
      let_('ok', fls, 'bool'),
      if_(and(ge(S1, n(0)), not(call('ahead', S1, tru))), [run('riFail', v('p0'))], [
        set('ok', call('riTry', S2R, v('d'), fls, tru)),
        if_(and(v('ok'), gt(v('d'), n(0))), [
          let_('rs', S2R),
          if_(eq(T(v('rs')), n(REC_S_RULE)), [
            let_('rr', at(v('rs'), 1)),
            let_('rg', S1),
            let_('rl', call('riBarMin', POS)),
            // (the block's examined extent, measured as riNat measures a frame's, is a failure past
            // the block's end as the kept frames' are: riKept; a row's own that does not reach past
            // the block's end lies at or before it, where the next iteration fails or goes on)
            // (rows adopted, nothing parsed: no demand)
            ...lookAside(-1, 'rk'),
            run('enRun', v('rr'), v('rg'), v('rl')),
            ...lookFold(-1, 'rk', 'rx'),
            run('riKept', v('rx')),
          ]),
        ]),
      ]),
      if_(and(not(v('ok')), ge(call('enPeekKid'), n(0)), call('riRep', v('p0'))), [
        let_('ke', call('enMark')),
        if_(call('riErrTok', v('p0')), [set('ok', call('riTry', S2R, v('d'), fls, tru))]),
        ...(ended ? [if_(and(not(v('ok')), eq(v('op'), n(REC_S_ENDED))), [run('enReset', v('ke')), if_(lt(call('riRepN', v('r0'), RM_LEN), n(LIST_RUNS)), [set('ok', call('riRun', v('s')))])])] : []),
        if_(v('ok'), [run('enUnmark', v('ke'))], [undo('ke')]),
      ]),
      if_(or(not(v('ok')), eq(POS, v('p0'))), [brk]),
    ]),
    ret(tru),
  ]),
  ...(ended && ended.marker >= 0 ? [op(REC_S_SHUT, [if_(not(call('riStep', S1R, v('d'))), [ret(fls)]), if_(not(call('riShut')), [ret(tru)]), run('riFail', POS), ret(fls)])] : []),
  op(REC_S_OPT, [guarded([ret(tru)]), ret(or(call('riTry', S2R, v('d'), tru, tru), tru))]),
  // elem (delim elem)*: a trailing delimiter stays matched. Recovering, where the delimiter is not
  // there and a repair fires (riRep): the token there is extra when the delimiter follows it (an
  // `$error` node), else the delimiter is missing (a `$missing` node) before an element that
  // consumes; a repaired delimiter whose element fails is undone with it.
  op(REC_S_SEP, [
    guarded([ret(tru)]),
    let_('el', S2R),
    if_(not(call('riTry', v('el'), v('d'), fls, tru)), [ret(tru)]),
    while_(tru, [
      let_('pd', POS),
      let_('km', call('enMark')),
      let_('dl', call('enLit', S3), 'bool'),
      let_('rp', fls, 'bool'),
      if_(and(not(v('dl')), ge(call('enPeekKid'), n(0)), call('riRep', v('pd'))), [
        set('rp', tru),
        if_(call('riErrTok', v('pd')), [set('dl', call('enLit', S3))]),
        if_(not(v('dl')), [
          run('enReset', v('km')),
          if_(call('riSupLit', v('pd'), S3), [run('riRepNode', T(TR(1)), n(DK_MISS_LIT), S3), set('dl', tru)]),
        ]),
      ]),
      if_(not(v('dl')), [run('enUnmark', v('km')), brk]),
      // (a failed element is undone by riTry; a repaired delimiter with it)
      let_('ok2', call('riTry', v('el'), v('d'), fls, tru), 'bool'),
      if_(or(not(v('ok2')), and(v('rp'), bin('le', POS, v('pd')))), [
        if_(v('rp'), [run('enReset', v('km'))]),
        run('enUnmark', v('km')), brk,
      ]),
      run('enUnmark', v('km')),
    ]),
    ret(tru),
  ]),
  op(REC_S_ALTLIT, [
    let_('i', n(0)),
    while_(lt(v('i'), S1), [if_(call('enLit', T(add(add(v('s'), n(2)), v('i')))), [ret(tru)]), inc('i')]),
    run('riFail', POS),
    ret(fls),
  ]),
  // An ordered choice: the first branch its FIRST signature admits (-1: any) that matches; a
  // predictive one only the first it admits.
  op(REC_S_ALT, [
    let_('i', n(0)),
    while_(lt(v('i'), S2), [
      let_('a', add(add(v('s'), n(3)), add(v('i'), v('i')))),
      let_('f', atR(v('a'), 0)),
      let_('adm', or(lt(v('f'), n(0)), call('riSig', v('f'))), 'bool'),
      if_(not(v('adm')), [run('riFail', POS)]),
      if_(v('adm'), [
        if_(call('riTry', atR(v('a'), 1), v('d'), tru, tru), [ret(tru)]),
        if_(eq(S1, n(1)), [brk]),
      ]),
      inc('i'),
    ]),
    // Recovering, where no branch matched and a repair fires (riRep): the branches the token did not
    // admit (their FIRST signature refused it), in order, each required (no probe: its repairs fire
    // at its first token), the first that matches (a statement's `asi()` supplies its ';'). A branch
    // that was tried had its repairs after its first token already; trying it again would repeat
    // its work at every nesting level (the cost grows with the depth: `A<B<C<D<E<const const, x>`).
    let_('pa', POS),
    if_(call('riRep', v('pa')), [
      set('i', n(0)),
      while_(lt(v('i'), S2), [
        let_('a2', add(add(v('s'), n(3)), add(v('i'), v('i')))),
        let_('f2', atR(v('a2'), 0)),
        if_(and(ge(v('f2'), n(0)), not(call('riSig', v('f2')))), [
          if_(call('riTry', atR(v('a2'), 1), v('d'), tru, fls), [ret(tru)]),
        ]),
        inc('i'),
      ]),
    ]),
    run('riFail', v('pa')),
    ret(fls),
  ]),
  // A lookahead that passed leaves the window of the tokens it read (riWin): its body's examined
  // extent (as riNat measures a native frame's); a token-set test the test itself (riWinSet), so a
  // repair at its token is refused only where it would flip the verdict.
  op(REC_S_LOOK, [
    let_('lo', POS),
    ...lookAside(slash ? 0 : -1),
    let_('ok', eq(call('enLook', S1), eq(S2, n(1))), 'bool'),
    ...lookFold(slash ? 0 : -1),
    if_(v('ok'), [run('riWin', v('lo'), v('x'))]),
    ret(v('ok')),
  ]),
  op(REC_S_AHEAD, [
    let_('ok', call('ahead', S1, eq(S2, n(1))), 'bool'),
    if_(v('ok'), [run('riWinSet', POS, n(RK_SET), add(add(S1, S1), S2))]),
    ret(v('ok')),
  ]),
  op(REC_S_AHEADCTX, [
    let_('ok', fls, 'bool'),
    if_(eq(S2, n(1)), [set('ok', or(call('ahead', S1, tru), call('ctxWord')))], [set('ok', and(call('ahead', S1, fls), not(call('ctxWord'))))]),
    if_(v('ok'), [let_('ca', call('riCtxArg', add(add(S1, S1), S2))), run('riWinSet', POS, n(RK_SETCTX), v('ca'))]),
    ret(v('ok')),
  ]),
  op(REC_S_SEQ, [ret(call('riList', S1R, v('d')))]),
  // (an x, and x* after one that took a token: after one that took none it would be the same x again, twice at each level of a nest)
  ...(some ? [op(REC_S_SOME, [let_('p0', POS), if_(not(call('riStep', S1R, v('d'))), [ret(fls)]), ret(or(eq(POS, v('p0')), call('riStep', S2R, v('d'))))])] : []),
  // (the `sameLine` step, or a lookahead whose body is that step alone: a token follows on the same line; S1 1, or 0
  // for the negated lookahead. A gap test: a token supplied here sits after the same gap, so it leaves no window)
  op(REC_S_SAMELINE, [ret(eq(and(ge(call('enPeekKid'), n(0)), not(call('enPeekNl'))), eq(S1, n(1))))]),
  // (the `sameLine` step with a token flag: a token follows that does not carry it; S2 the polarity, as above)
  ...(flags ? [op(REC_S_FLAG, [ret(eq(and(ge(call('enPeekKid'), n(0)), not(call('enPeekFl', S1))), eq(S2, n(1))))])] : []),
  // (the `adjacent` step: the next token begins where the one before it ended)
  ...(adjacent ? [op(REC_S_ADJ, [ret(call('adjacent'))])] : []),
  // (the `follow` step: the token after the matching close begins what the candidate needs there,
  // its reads in the look extent. Only where the frame is strict from the position on: a bar at or
  // after it lets a repair change the tokens the check reads, the close it finds or the one after,
  // `(a) b` repaired to `(a) => b`, so the candidate runs, as it did before the check.)
  ...(follow ? [op(REC_S_FOLLOW, [ret(or(call('riBarIn', POS, n(INF)), call('follow', S1, S2, S3)))])] : []),
  // (a commit point, PrattRule.nudCut: true; its test, S1, sets the engine's cut flag where it holds. The
  // test's windows are dropped: a commit point does not narrow the arm's language (where its test fails
  // the arm goes on), so a repair inside the tokens it read leaves a text the arm still derives: `() {}`,
  // the arrow supplies its `=>` before the `{` the test read)
  // (after a type-parameter list, the `recode` step, after a start tag the `retag` step: true)
  ...(recode ? [op(REC_S_RECODE, [ret(call('recode', S1, S2, S3))]), op(REC_S_RETAG, [ret(call('retag', S1, S2))])] : []),
  ...(cuts ? [op(REC_S_CUT, [
    let_('wl', RM_LEN),
    let_('fr', eq(call('riRepN', rm(RM_CUTF), v('wl')), n(0)), 'bool'),
    if_(and(call('riStep', S1R, v('d')), v('fr')), [setE('cutHit', tru)]),
    rmCut(v('wl')),
    ret(tru),
  ])] : []),
  // A `when` test: the context word in force passes (word & mask) === val (wordIs).
  op(REC_S_WHEN, [ret(wordIs('ctx', S1, S2))]),
  ...(goalWhen ? [op(REC_S_GWHEN, [ret(wordIs('gw', S1, S2))])] : []),
  ...(kept ? [keptOp(cuts, slash)] : []),
  // A `ctx` body: in the word (word & keep) | set (setWord), the one in force put back after.
  op(REC_S_CTX, [
    let_('c0', int(eng('ctx'))),
    setWord(S1, S2),
    let_('ok', call('riList', S3R, v('d')), 'bool'),
    setE('ctx', v('c0')),
    ret(v('ok')),
  ]),
  // A shared step: the native function at d = 0 (where it is printed in building form), else its body.
  op(REC_S_SHARED, [
    if_(and(le0('d'), eq(S2, n(1))), [ret(call('enShared', S1))]),
    ret(call('riStep', S3R, v('d'))),
  ]),
  // The longest of a group's suffixes (RecoveryTables.shares; only in a strict frame: riRdIn), each
  // tried from the position: the one ending farthest keeps its children (the earliest on a tie, an
  // empty match too), one that beats it is moved down over them (enDrop; its rows of the reuse
  // table over theirs, which are from the table's length at the step's start), any other is undone;
  // the position is left at the winner's end. None matched: false.
  ...(shares ? [op(REC_S_LONGEST, [
    let_('gp', POS),
    let_('gc', call('enSh')),
    let_('gt', TN),
    let_('ge', n(-1)),
    let_('gj', n(0)),
    while_(lt(v('gj'), S1), [
      let_('gh', call('enSh')),
      let_('gk', call('enMark')),
      let_('gok', call('riList', R(add(add(v('s'), n(2)), v('gj'))), v('d')), 'bool'),
      if_(and(v('gok'), gt(POS, v('ge'))), [
        if_(ne(v('gh'), v('gc')), [run('enRowsDown', v('gt'), call('enMarkTn', v('gk'))), run('enDrop', v('gc'), v('gh'))]),
        run('enUnmark', v('gk')),
        set('ge', POS),
      ], [undo('gk')]),
      run('back', v('gp')),
      inc('gj'),
    ]),
    if_(lt(v('ge'), n(0)), [ret(fls)]),
    setE('pos', v('ge')),
    ret(tru),
  ])] : []),
  ...(mk !== null && mk.back >= 0 ? [
    // The container of a region entered from code. Its end tag's steps are the last S2: closeTag, name, the name's
    // test, tagClose. Recovering, what an end tag lacks is ONE repair (riEndName): the whole of it where neither the
    // token here nor the one after is a closeTag, else its name, missing or not the start tag's, and with it the tagClose
    // when that is not next (`<a></b`: two repairs there tie with the reading `<a/> > b`, which loses the element). The
    // end tag stays this element's, as the lexer counted it. The name's rule may not begin with a repair (RM_PROBE): the name of the next line's function is not it.
    op(REC_S_MK, [
      let_('m0', int(eng('mk'))),
      let_('l', S1R),
      let_('nn', T(v('l'))),
      let_('nh', sub(v('nn'), S2)),
      let_('i', n(0)),
      let_('b', POS),
      let_('c', n(0)),
      let_('k', n(-1)),
      let_('ok', tru, 'bool'),
      while_(and(v('ok'), lt(v('i'), v('nn'))), [
        let_('p', POS),
        let_('at', sub(v('i'), v('nh'))),
        if_(and(and(eq(v('at'), n(0)), ne(rm(RM_REC), n(0))), and(call('riNear', v('p')), and(ne(call('enPeekKid'), n(mk.back)), ne(call('riMkKid', add(v('p'), n(1))), n(mk.back))))), [
          set('ok', call('riEndName', v('p'), n(0))),
          set('i', v('nn')),
        ], [
          let_('pr', rm(RM_PROBE)),
          if_(eq(v('at'), n(1)), [set('b', v('p')), set('c', call('enSh')), set('k', call('enMark')), rmSet(n(RM_PROBE), v('p'))]),
          let_('h', RM_LEN),
          set('ok', call('riStep', R(add(add(v('l'), n(1)), v('i'))), v('d'))),
          if_(eq(v('at'), n(1)), [
            // (a name with a repair in it, `</a.>`: its tokens as they stand are a wrong name)
            if_(and(v('ok'), gt(call('riRepN', v('h'), RM_LEN), n(0))), [
              let_('q', POS),
              undo('k'),
              while_(lt(POS, v('q')), [run('enLeafKid')]),
              set('ok', fls),
            ], [run('enUnmark', v('k'))]),
            rmSet(n(RM_PROBE), v('pr')),
          ]),
          inc('i'),
          if_(and(not(v('ok')), or(eq(v('at'), n(1)), eq(v('at'), n(2)))), [
            set('ok', call('riEndName', v('b'), v('c'))),
            if_(eq(v('at'), n(1)), [inc('i')]),
            if_(ne(call('enPeekLid'), n(mk.close)), [set('i', v('nn'))]),
          ]),
        ]),
      ]),
      setE('mk', v('m0')),
      ret(v('ok')),
    ]),
    op(REC_S_MKTEST, [ret(call('enMk', S1))]),
  ] : mk ? [
    // A markup container's steps: the element-name register put back after, as REC_S_CTX does the word.
    // Recovering, the container is on the open-container stack while its steps run (its `open` test
    // sets the register to the token before the position: the same index), and its last S2 steps (the end tag) that
    // fail are undone and may be supplied (riMkEnd).
    op(REC_S_MK, [
      let_('m0', int(eng('mk'))),
      if_(or(eq(S2, n(0)), eq(rm(RM_REC), n(0))), [
        let_('ok0', call('riList', S1R, v('d')), 'bool'),
        setE('mk', v('m0')),
        ret(v('ok0')),
      ]),
      let_('l', S1R),
      let_('nh', sub(T(v('l')), S2)),
      let_('nn', T(v('l'))),
      let_('i', n(0)),
      let_('ok', tru, 'bool'),
      mkPush(sub(POS, n(1))),
      while_(and(v('ok'), lt(v('i'), v('nh'))), [set('ok', call('riStep', R(add(add(v('l'), n(1)), v('i'))), v('d'))), inc('i')]),
      if_(v('ok'), [
        let_('pc', POS),
        let_('kc', call('enMark')),
        while_(and(v('ok'), lt(v('i'), v('nn'))), [set('ok', call('riStep', R(add(add(v('l'), n(1)), v('i'))), v('d'))), inc('i')]),
        if_(v('ok'), [run('enUnmark', v('kc'))], [undo('kc'), set('ok', call('riMkEnd', v('pc')))]),
      ]),
      mkPop,
      setE('mk', v('m0')),
      ret(v('ok')),
    ]),
    // A test of the register; `more` read the token at the position and the one after (a start tag's
    // name): passed, it leaves that window (riWin), as a lookahead body does.
    op(REC_S_MKTEST, [
      let_('p', POS),
      let_('ok', call('enMk', S1), 'bool'),
      if_(and(v('ok'), eq(S1, n(MK_MORE))), [run('riWin', v('p'), add(v('p'), n(2)))]),
      ret(v('ok')),
    ]),
  ] : []),
  ret(fls),
]);

// ── Pratt rules (record rec: parser-ir.ts recoveryTables, pratt) ──
// The cells of a Pratt record: its header, then sections at offsets the header holds.
// P_LV_*: 1 when that implicit call is a counted site of the nesting limit (PrattRule.lv); a binary
// operator's right operand: its row's cell 5 (PrattOpTables' lv).
const P_NUD_HOLE = 1, P_POST_HOLE = 2, P_POST_SAMELINE = 3, P_LV_PRE = 4, P_LV_NUDTPL = 5, P_LV_POSTTPL = 6, P_NUD_KEEP = 7, P_NUD_SET = 8, P_ARMS = 9, P_PRE = 10, P_BIN = 11, P_POST = 12, P_LED = 13, P_POST_TOK = 14;
// P_CUT: a seventh section, only in a grammar with a commit point (PrattRule.nudCut): nCut (arm row)*: a cut
// arm's index among the arms and its row's offset in P_ARMS, in the arms' order.
const P_CUT = 15;
const sec = (k: number): Expr => add(v('rec'), at(v('rec'), k));
// The operand of an operator: the rule again at binding power bp, interpreted or native.
const operand = (bp: Expr): Expr => ({ k: 'call', fn: 'riOperand', args: [v('r'), v('rec'), bp, v('d')] });
const riOperandOf = (whole: boolean, across: boolean): Fn => method('riOperand', [['r', 'int'], ['rec', 'int'], ['bp', 'int'], ['d', 'int']], ['bool'], [
  if_(le0('d'), [ret(call('enBp', v('r'), v('bp')))]),
  ...(across ? [if_(ne(rm(RM_KEEP), n(0)), [ret(call('riMemo', v('r'), v('bp'), v('d'), n(NAT_ASK)))])] : []),
  let_('nat', call('riNat', v('r'), v('bp'))),
  if_(eq(v('nat'), n(NAT_KEPT)), [ret(tru)]),
  ret(call('riFrame', v('r'), v('rec'), v('bp'), sub(v('d'), n(1)), v('bp'), v('nat'), ...own0(whole))),
]);
// The entry of an operator table (tables[i] = [n (lid field*)*], `w` ints each) for lid, or -1.
const riOp = method('riOp', [['tb', 'int'], ['w', 'int'], ['lid', 'int']], ['int'], [
  let_('i', n(0)),
  let_('x', add(v('tb'), n(1))),
  while_(lt(v('i'), T(v('tb'))), [if_(eq(T(v('x')), v('lid')), [ret(v('x'))]), inc('x', v('w')), inc('i')]),
  ret(n(-1)),
]);
// A NUD arm tried from `save` (its children from height c, mark k): riCand.
// word: the match runs in the word (word & keep) | set, the one in force put back after (a NUD
// template arm: PrattRule.nudTplCtx, the record's P_NUD_KEEP / P_NUD_SET). lv: the match is a counted
// call site of the nesting limit (lvCall).
const tplWord: [Expr, Expr] = [at(v('rec'), P_NUD_KEEP), at(v('rec'), P_NUD_SET)];
const nudCand = (slash: number, code: Expr, ok: Expr, lv: Expr, word: [Expr, Expr]): Stmt[] => [
  let_('c', call('enSh')),
  let_('k', call('enMark')),
  ...slMk(slash, v('i')),
  let_('c0', int(eng('ctx'))), setWord(word[0], word[1]),
  ...lvCall(lv, 'ok', ok),
  setE('ctx', v('c0')),
  run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), v('ok'), n(0), fls, fls, ...slArg(slash), code, v('best')),
];
// The codes of a NUD's candidates (best.won), in the order they run: the cut arms tried before the loop, then the arms (a token arm's
// interpolated template begins with another token than the arm: one code): below 65,536 cut arms and 983,040 arms a rule, the codes stay in
// that order and under WON_REPAIR.
const NUD_LOOP = 1 << 16;
const armCode = (i: Expr): Expr => add(i, n(NUD_LOOP));
// The NUD: every arm a candidate of a longest match. It returns whether one matched and the
// offset of its node, and leaves the node's capped flag, form and tail in the engine.
// When no arm matches (the operand a Pratt rule requires is not there) and a repair fires (riRep),
// the operand is repaired (stage 3, the NUD repairs): the token at the position is extra (an
// `$error` node over it, then the NUD from the token after, as a probe: no repair at its first
// token) when that matches, else the operand is supplied, a zero-width `$missing` node and its
// repair record `expected <rule>`, a target (form 0, so an operator that requires one takes it).
// The one that matches ends farther, so the order is the longest match's.
// The window reaches back one token (a bar at the token before: the operator): a native-first
// operand that dropped its operator (`price * ;` matches `price`) records its failure at the
// operator, not at the operand.
// cappedSeq: the grammar has a capped prefix operator (cappedPrefix), lowered to a sequence arm with a
// cap: each REC_N_SEQ entry then carries one more cell, the cap (-1: none). unaryNud: the grammar has a
// prefix-shaped NUD arm (PrattRule.nudSeqForm): each REC_N_BRACKET and REC_N_SEQ entry then ends in one
// more cell, the node's form. Absent, the code and the tables are as before.
// ── Cooked templates (a `cooked` reference: PrattRule.nudTplCooked) ──
// A REC_N_TOK row's template cell: 0 no template, 1 a template (its interpolated form too), and with
// a `cooked` reference TPL_COOKED_ALL (every piece checked) or TPL_COOKED_SUB (an interpolated
// template's pieces). A piece without a cooked value fails the match in every attempt (the native
// matchers: the farthest one is the strict error, rejectDiag), and a repair accepts it near a bar:
// the record DK_BADESC at its backslash (repairDiag: [q, q + 1), `invalid escape in <the template
// token>`), kept in the repair memory, so an undo, a dropped attempt or the measure memo drops it
// with the derivation that made it.
export const TPL_COOKED_ALL = 2, TPL_COOKED_SUB = 3;
// The kids the walk over an interpolated template's tokens reads: the template token, head, middle, tail.
export type TplCooked = { tok: number; head: number; middle: number; tail: number };
const COOKED_EXTERNS: Fn[] = [
  // The cooked matcher of an interpolated template whose holes rule `hole` parses (its node appended).
  ext('enTplCk', [['hole', 'int']], ['bool']),
  // The template piece at the position: the offset of its first backslash that begins no escape, or -1.
  extR('enTplEsc', [], ['int']),
];
// The template piece at token p (the position) has a cooked value, or a repair accepts it there:
// a bar at p, or at the token before it (the operator, as the NUD's own repair reads it), else the
// failure is recorded. Unlike a repair that supplies or skips a token, accepting the piece changes
// no token the parse consumes, so it fires at a probe's first token too (`[\`\\u\`]`, `f(\`\\u\`)`).
const riTplNear = method('riTplNear', [['p', 'int']], ['bool'], [
  if_(call('riBarIn', sub(v('p'), n(1)), add(v('p'), n(2))), [ret(tru)]),
  run('riFail', v('p')),
  ret(fls),
]);
const riTplPieceOf = (c: TplCooked): Fn => method('riTplPiece', [['p', 'int']], ['bool'], [
  let_('q', call('enTplEsc')),
  if_(lt(v('q'), n(0)), [ret(tru)]),
  if_(call('riTplNear', v('p')), [rmPush(n(DK_BADESC), v('q'), n(c.tok)), fired, ret(tru)]),
  ret(fls),
]);
// The NUD's interpolated template from token p, its holes rule `hole`, its row's template cell `mode`:
// matched natively (cooked or not); a cooked one that fails is, near a bar, matched as a plain one
// (its holes still parsed as they are) with a repair per piece of its own (not of a template in a
// hole: the head, then each middle and tail at depth 0) that has no cooked value.
const riTplOf = (c: TplCooked): Fn => method('riTpl', [['hole', 'int'], ['p', 'int'], ['mode', 'int']], ['bool'], [
  if_(eq(v('mode'), n(1)), [ret(call('enTpl', v('hole')))]),
  let_('k', call('enMark')),
  if_(call('enTplCk', v('hole')), [run('enUnmark', v('k')), ret(tru)]),
  run('enReset', v('k')), run('enUnmark', v('k')),
  if_(or(not(call('riTplNear', v('p'))), not(call('enTpl', v('hole')))), [ret(fls)]),
  let_('e', POS),
  let_('i', v('p')),
  let_('dep', n(0)),
  while_(lt(v('i'), v('e')), [
    setE('pos', v('i')),
    let_('kid', call('enPeekKid')),
    let_('own', eq(v('i'), v('p')), 'bool'),
    if_(and(eq(v('kid'), n(c.head)), gt(v('i'), v('p'))), [inc('dep')]),
    if_(and(or(eq(v('kid'), n(c.middle)), eq(v('kid'), n(c.tail))), eq(v('dep'), n(0))), [set('own', tru)]),
    if_(and(eq(v('kid'), n(c.tail)), gt(v('dep'), n(0))), [set('dep', sub(v('dep'), n(1)))]),
    if_(v('own'), [
      let_('q', call('enTplEsc')),
      if_(ge(v('q'), n(0)), [rmPush(n(DK_BADESC), v('q'), n(c.tok)), fired]),
    ]),
    inc('i'),
  ]),
  setE('pos', v('e')),
  ret(tru),
]);
// The engine's capped flag, form and tail as f0, f1, f2.
const ST_LETS = [let_('f0', eng('capped'), 'bool'), let_('f1', int(eng('form'))), let_('f2', eng('tail'), 'bool')];
// own (whole plans: ownP) 1: the scope's entry, whose node holds the extra token's `$error`: the
// NUD after it and the `$error` become one node of the rule over both (as a continuation's node holds
// its left operand: enFinLed), so the entry leaves one node.
// A bracket, sequence or capped arm of a NUD record (riNud), its row at x and its index i (the failure memo's key): its guard,
// then its run as a candidate (riCand). With cuts, pre: a cut arm run before the arms' loop, the
// engine's cut flag cleared before the run and read after (the one found put back); the result is
// whether it was set (the arm is the choice).
const riNudArmOf = (cappedSeq: boolean, unaryNud: boolean, bounded: boolean, cuts: boolean, slash: number): Fn => {
  const f = method('riNudArm', [['r', 'int'], ['x', 'int'], ...(slash < 0 ? [] : [['i', 'int'] as [string, Ty0]]), ['minBp', 'int'], ['d', 'int'], ['lid', 'int'], ['save', 'int'], ['sb', 'int'], ...(cuts ? [['pre', 'bool'] as [string, Ty0]] : []), ['code', 'int']], ['bool'], [
    let_('tag', T(v('x'))),
    // A bracket arm (its first literal), a sequence arm (its guard; with cappedSeq its cap) or a
    // capped arm (its cap and guard): its steps from the cell after; the bracket and sequence
    // arms' node takes the tail they close and the capped flag their trailing operand left
    // (fromTail), and with unaryNud the form in the entry's last cell; the capped arm's node is capped.
    // A bounded bracket arm (its close literal in cell 5, after the other arms) is skipped where
    // the best so far ends past one past its close, as the native walk skips it (PrattLowering.reachable);
    // only where the frame is strict from the arm's start (a repair can move where it ends).
    // (the row's width, for the form in its last cell)
    ...(unaryNud ? [
      let_('w', n(5)),
      if_(eq(v('tag'), n(REC_N_BRACKET)), [set('w', n(6))]),
      if_(eq(v('tag'), n(REC_N_CAPPED)), [set('w', n(4))]),
      ...(cappedSeq ? [if_(eq(v('tag'), n(REC_N_SEQ)), [set('w', n(6))])] : []),
      if_(ne(v('tag'), n(REC_N_CAPPED)), [inc('w', n(1))]),
    ] : []),
    let_('hit', (or(
      and(eq(v('tag'), n(REC_N_BRACKET)), eq(v('lid'), at(v('x'), 1)),
        ...(bounded ? [or(lt(at(v('x'), 5), n(0)), call('riBarIn', v('save'), n(INF)), le(fld(v('best'), 'pos'), add(v('save'), n(1))), not(call('closesBefore', at(v('x'), 1), at(v('x'), 5), fld(v('best'), 'pos'))))] : [])),
      and(eq(v('tag'), n(REC_N_SEQ)), ...(cappedSeq ? [or(lt(at(v('x'), 5), n(0)), lt(v('minBp'), at(v('x'), 5)))] : []), call('riGuard', atR(v('x'), 1))),
      and(eq(v('tag'), n(REC_N_CAPPED)), lt(v('minBp'), at(v('x'), 3)), call('riGuard', atR(v('x'), 1))),
    )), 'bool'),
    if_(v('hit'), [
      let_('c', call('enSh')),
      let_('k', call('enMark')),
      ...slMk(slash, v('i')),
      // (with the memory's length when it began: a cut it reaches past a repair of its own that it keeps commits
      // nothing, as the strict parse does not reach it there)
      ...(cuts ? [let_('cfl', fls, 'bool'), let_('cf0', n(0)), if_(v('pre'), [set('cfl', eng('cutHit')), setE('cutHit', fls), set('cf0', rm(RM_CUTF)), rmSet(n(RM_CUTF), RM_LEN)])] : []),
      let_('ok', call('riList', atR(v('x'), 2), v('d')), 'bool'),
      ...(cuts ? [let_('chit', fls, 'bool'), if_(v('pre'), [set('chit', eng('cutHit')), setE('cutHit', v('cfl')), rmSet(n(RM_CUTF), v('cf0'))])] : []),
      let_('tl', fls, 'bool'),
      let_('cp', tru, 'bool'),
      let_('pf', n(0)),
      if_(ne(v('tag'), n(REC_N_CAPPED)), [
        set('tl', isT(v('x'), 3)),
        set('cp', and(isT(v('x'), 4), eng('capped'))),
        ...(unaryNud ? [set('pf', T(add(v('x'), sub(v('w'), n(1)))))] : []),
      ]),
      run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), v('ok'), v('pf'), v('tl'), v('cp'), ...slArg(slash), v('code'), v('best')),
      ...(cuts ? [ret(v('chit'))] : []),
    ]),
    ret(fls),
  ]);
  f.params.push({ name: 'best', ty: 'rec_BestCand', ref: true });
  return f;
};
// cuts: the grammar has a commit point (PrattRule.nudCut; the record's P_CUT section: per cut arm, in
// the arms' order, its index and its row's offset in P_ARMS). Before the arms, each cut arm that is a
// candidate (its cap and guard) runs first, as the native frame runs it (first at its keys), with the
// engine's cut flag cleared (`cutHit`) and read after (the one found put back): set, the arm is
// the choice, the only candidate (its failure the NUD's, its repairs made inside it); clear, it is an
// ordinary candidate, and the arms' loop skips it (`cy`: the next cut cell).
const riNudOf = (cappedSeq: boolean, unaryNud: boolean, whole: boolean, cooked: TplCooked | null, cuts: boolean, preCaps: boolean, slash: number, across: boolean): Fn => method('riNud', [['r', 'int'], ['rec', 'int'], ['minBp', 'int'], ['d', 'int'], ...ownP(whole)], ['bool', 'int'], [
  ...onlyLets(across, whole, DRY_NUD, v('minBp'), null, ret(fls, n(0))),
  setE('capped', fls),
  let_('kid', call('enPeekKid')),
  let_('lid', call('enPeekLid')),
  // (a slash literal where the NUD takes the regex token: demanded, then read again)
  ...(slash < 0 ? [] : [if_(call('riSlNud', v('r'), v('lid')), [set('kid', call('enPeekKid')), set('lid', call('enPeekLid'))])]),
  let_('save', POS), let_('sb', call('enSh')),
  { k: 'let', name: 'best', ty: 'rec_BestCand', init: newBest(v('save')) },
  ...(cuts ? [
    let_('cut', fls, 'bool'),
    let_('cy', add(sec(P_CUT), n(1))),
    let_('ci', n(0)),
    while_(and(not(v('cut')), ge(v('kid'), n(0)), lt(v('ci'), T(sec(P_CUT))), ...runs(across, add(v('ci'), n(1)))), [
      if_(call('riNudArm', v('r'), add(sec(P_ARMS), at(v('cy'), 1)), ...(slash < 0 ? [] : [at(v('cy'), 0)]), v('minBp'), v('d'), v('lid'), v('save'), v('sb'), tru, add(v('ci'), n(1)), v('best')), [set('cut', tru)]),
      inc('cy', n(2)),
      inc('ci'),
    ]),
    set('cy', add(sec(P_CUT), n(1))),
    set('ci', n(0)),
  ] : []),
  let_('x', add(sec(P_ARMS), n(1))),
  let_('i', n(0)),
  // (no arm at the end of input; none after a cut arm that is the choice)
  while_(and(...(cuts ? [not(v('cut'))] : []), ge(v('kid'), n(0)), lt(v('i'), T(sec(P_ARMS))), ...runs(across, armCode(v('i')))), [
    let_('tag', T(v('x'))),
    if_(eq(v('tag'), n(REC_N_TOK)), [
      // A token arm's leaf is offered only when its one-token match would win.
      if_(and(eq(v('kid'), at(v('x'), 1)), gt(add(v('save'), n(1)), fld(v('best'), 'pos'))), cooked === null ? [
        let_('c', call('enSh')),
        let_('k', call('enMark')),
        run('enLeafKid'),
        run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), tru, n(0), fls, fls, ...(slash < 0 ? [] : [n(-1)]), armCode(v('i')), v('best')),
      ] : [
        // A `cooked` reference's whole template (TPL_COOKED_ALL): its piece must have a cooked value,
        // or be repaired (riTplPiece), the repair recorded under the candidate's mark.
        let_('c', call('enSh')),
        let_('k', call('enMark')),
        let_('lv', or(ne(at(v('x'), 2), n(TPL_COOKED_ALL)), call('riTplPiece', v('save'))), 'bool'),
        if_(v('lv'), [run('enLeafKid')]),
        run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), v('lv'), n(0), fls, fls, ...(slash < 0 ? [] : [n(-1)]), armCode(v('i')), v('best')),
      ]),
      // An interpolated template: matched in the word the record holds for it (PrattRule.nudTplCtx), the
      // one in force put back after, as REC_S_CTX does.
      ...(cooked === null
        ? [if_(and(isT(v('x'), 2), eq(v('kid'), T(n(1)))), nudCand(slash, armCode(v('i')), call('enTpl', at(v('rec'), P_NUD_HOLE)), isT(v('rec'), P_LV_NUDTPL), tplWord))]
        : [if_(and(ge(at(v('x'), 2), n(1)), eq(v('kid'), T(n(1)))), nudCand(slash, armCode(v('i')), call('riTpl', at(v('rec'), P_NUD_HOLE), v('save'), at(v('x'), 2)), isT(v('rec'), P_LV_NUDTPL), tplWord))]),
      inc('x', n(3)),
    ], [
      if_(eq(v('tag'), n(REC_N_PREFIX)), [
        // A prefix row: lid, rbp, target, form, and the gate (mask, val: a gated operator is one only
        // where the word passes; mask 0 for every other operator); with preCaps its level cap (-1:
        // none), an operand only while minBp is below it (grammar-analysis levelCaps).
        let_('p', call('riOp', sec(P_PRE), n(preCaps ? 7 : 6), v('lid'))),
        if_(and(ge(v('p'), n(0)), wordIs('ctx', at(v('p'), 4), at(v('p'), 5)), ...(preCaps ? [or(lt(at(v('p'), 6), n(0)), lt(v('minBp'), at(v('p'), 6)))] : [])), [
          let_('c', call('enSh')),
          let_('k', call('enMark')),
          ...slMk(slash, v('i')),
          run('enLeafOp'),
          ...lvCall(isT(v('rec'), P_LV_PRE), 'ok', operand(at(v('p'), 1))),
          // An operand that is not the target the operator requires fails the whole Pratt call.
          if_(and(v('ok'), isT(v('p'), 2), ne(int(eng('form')), n(0))), [
            undo('k'), ...(slash < 0 ? [] : [if_(ge(v('lgm'), n(0)), [run('ended', v('lgm'))])]), setE('capped', fls), ret(fls, n(0)),
          ]),
          let_('pf', at(v('p'), 3)),
          run('riCand', v('r'), v('sb'), v('save'), v('c'), v('k'), v('ok'), v('pf'), tru, fls, ...slArg(slash), armCode(v('i')), v('best')),
        ]),
        inc('x', n(1)),
      ], [
        ...(cuts ? [
          // (a cut arm ran before the loop: parser-ir.ts recoveryTables lists the cut arms in this order)
          let_('sk', fls, 'bool'),
          if_(and(lt(v('ci'), T(sec(P_CUT))), eq(at(v('cy'), 0), v('i'))), [set('sk', tru), inc('cy', n(2)), inc('ci')]),
        ] : []),
        // (the row's width: riNudArm reads its cells)
        let_('w', n(5)),
        if_(eq(v('tag'), n(REC_N_BRACKET)), [set('w', n(6))]),
        if_(eq(v('tag'), n(REC_N_CAPPED)), [set('w', n(4))]),
        ...(cappedSeq ? [if_(eq(v('tag'), n(REC_N_SEQ)), [set('w', n(6))])] : []),
        ...(unaryNud ? [if_(ne(v('tag'), n(REC_N_CAPPED)), [inc('w', n(1))])] : []),
        // (its result, whether a cut was reached, read only before the loop)
        if_(and(...(cuts ? [not(v('sk'))] : []), call('riNudArm', v('r'), v('x'), ...(slash < 0 ? [] : [v('i')]), v('minBp'), v('d'), v('lid'), v('save'), v('sb'), ...(cuts ? [fls] : []), armCode(v('i')), v('best'))), []),
        inc('x', v('w')),
      ]),
    ]),
    inc('i'),
  ]),
  ...onlyEnd(across),
  if_(and(eq(fld(v('best'), 'won'), n(0)), or(call('riNear', sub(v('save'), n(1))), call('riRep', v('save')))), [
    if_(ge(v('kid'), n(0)), [
      let_('ke', call('enMark')),
      let_('sk', call('riErrTok', v('save')), 'bool'),
      let_('eo', eng('finOff')),
      // (not across a line break: a token that ends its line ends an unfinished construct, `x = ;`)
      let_('oke', fls, 'bool'),
      if_(and(v('sk'), not(call('enPeekNl'))), [
        ...probe('pr', [{ k: 'letCall', names: ['ok3', '_'], call: call('riNud', v('r'), v('rec'), v('minBp'), v('d'), ...own0(whole)) }]),
        set('oke', v('ok3')),
      ]),
      if_(v('oke'), [
        run('enUnmark', v('ke')),
        ...ST_LETS,
        ...(whole ? [if_(eq(v('own'), n(1)), [run('enFin', v('r'), v('sb'), v('eo'), v('save'))])] : []),
        run('riBestSet', POS, v('eo'), n(WON_REPAIR), v('f1'), v('f2'), v('f0'), v('best')),
      ], [undo('ke')]),
    ]),
    // A supplied operand's first token is not known here, so none is supplied inside a window.
    if_(and(eq(fld(v('best'), 'won'), n(0)), call('riInWin', v('save'))), [run('riFail', v('save'))]),
    if_(and(eq(fld(v('best'), 'won'), n(0)), not(call('riInWin', v('save')))), [
      run('riRepNode', T(TR(1)), n(DK_MISS_RULE), v('r')),
      let_('mo', eng('finOff')),
      run('riBestSet', fld(v('best'), 'pos'), v('mo'), n(WON_REPAIR), n(0), fls, fls, v('best')),
    ]),
  ]),
  // A sub-parse may leave the capped flag set: only a capped arm that won makes this node capped.
  setE('capped', fld(v('best'), 'capped')), setE('form', fld(v('best'), 'form')), setE('tail', fld(v('best'), 'tail')),
  ...wonPos,
  ...wonSet(across),
  ret(gt(fld(v('best'), 'won'), n(0)), fld(v('best'), 'off')),
]);
// The Pratt loop at minimum binding power minBp: the NUD, then continuations (mixfix leds,
// postfix tokens and templates, postfix and binary operators) while one binds. The left operand
// is the node at height sb.
const ledOk = (x: Expr): Expr => and(
  not(and(isT(x, 4), v('tc'))),
  or(lt(at(x, 2), n(0)), gt(at(x, 2), v('minBp'))),
  not(and(isT(x, 3), v('nl'))),
  or(lt(at(x, 8), n(0)), not(call('riIn', atR(x, 8), v('head')))),
  wordIs('ctx', at(x, 10), at(x, 11)),   // a gated led (PrattRule.ledWhen; mask 0: none)
);
// `progRead`: a later test of this iteration reads `prog` (the binary arm is the last: it does not set it).
const finLed = (form: Expr, progRead = true): Stmt[] => [
  run('enFin', v('r'), v('sb'), v('leftOff'), v('start')), set('leftOff', eng('finOff')), set('fm', form), ...(progRead ? [set('prog', tru)] : []),
];
// The led at record x matched: its node; capped by its trailing operand (capsFromTail), it returns
// at once, still capped (PrattLowering.ledArm); else the tail closes when the led closes it.
const ledWon: Stmt[] = [
  ...finLed(at(v('x'), 7)),
  if_(and(isT(v('x'), 6), eng('capped')), [setE('form', v('fm')), ret(tru)]),
  if_(isT(v('x'), 5), [set('tc', tru)]),
];
// `rebind`: the grammar has a re-bind (rebind-family.ts): a led that has one runs riRbLed.
// opAt: the grammar has an operandsAt operator (parser-ir.ts hasOperandsAt): a binary row's cell 6 is
// operandsAt (neither operand may have FORM_SKIP) and cell 7 the node's form (FORM_SKIP for a skipped
// operator, else FORM_NOT_TARGET; PrattLowering.binary).
// loops: parser-ir.ts endsLoops.
// (slash: a rule that reaches a read of a slash form puts the log back when its NUD fails, and demands
// division at the regex token where its LED loop reads: riSlLed)
const riBpOf = (rebind: boolean, whole: boolean, opAt: boolean, slash: number, across: boolean, loops: boolean, ledList = picked(across, whole, DRY_LIST, atR(v('x'), 1), n(0), n(0), call('riList', atR(v('x'), 1), v('d')))): Fn => method('riBpIn', [['r', 'int'], ['rec', 'int'], ['minBp', 'int'], ['d', 'int'], ...ownP(whole)], ['bool'], [
  let_('start', POS),
  let_('sb', call('enSh')),
  ...(slash < 0 ? [] : [let_('lm', call('lgNow'))]),
  { k: 'letCall', names: ['ok', 'leftOff'], call: call('riNud', v('r'), v('rec'), v('minBp'), v('d'), ...(whole ? [v('own')] : [])) },
  if_(not(v('ok')), [...(slash < 0 ? [] : [if_(and(ge(call('riSlA', v('r')), n(0)), gt(call('lgNow'), v('lm'))), [run('undo', v('lm'))])]), ret(fls)]),
  let_('fm', int(eng('form'))),
  if_(eng('capped'), [ret(tru)]),
  let_('tc', eng('tail'), 'bool'),
  // What the led tests read of the engine: the left operand's first leaf. The loop puts nodes around it and never changes it, and a
  // target may have to walk down to it: once per turn is the square of a chain's length.
  let_('head', call('enHeadLid', v('sb'))),
  while_(tru, [
    let_('kid', call('enPeekKid')),
    if_(lt(v('kid'), n(0)), [brk]),
    ...(slash < 0 ? [] : [if_(call('riSlLed', v('r'), v('kid')), [set('kid', call('enPeekKid'))])]),
    let_('lid', call('enPeekLid')),
    let_('nl', call('enPeekNl'), 'bool'),
    let_('prog', fls, 'bool'),
    let_('j', n(0)),
    let_('x', add(sec(P_LED), n(1))),
    while_(and(lt(v('j'), T(sec(P_LED))), not(v('prog'))), [
      if_(and(eq(at(v('x'), 0), v('lid')), ledOk(v('x'))), [
        let_('k', call('enMark')),
        // A led with a re-bind (at(x, 9): its L2) runs its connector, then its match and its re-bind as one walk (riRbLed).
        let_('won', fls, 'bool'),
        ...(rebind ? [if_(ge(at(v('x'), 9), n(0)), [set('won', picked(across, whole, DRY_RB, v('x'), n(0), n(0), rbLed(v('x'))))], [set('won', ledList)])]
          : [set('won', ledList)]),
        if_(v('won'), [run('enUnmark', v('k'))], [undo('k')]),
        if_(v('won'), ledWon),
      ]),
      inc('x', n(12)),
      inc('j'),
    ]),
    if_(and(not(v('prog')), not(v('tc')), call('riIn', sec(P_POST_TOK), v('kid'))), [run('enLeafKid'), ...finLed(n(0))]),
    if_(and(not(v('prog')), not(v('tc')), ge(at(v('rec'), P_POST_HOLE), n(0)), eq(v('kid'), T(n(1)))), [
      ...lvCall(isT(v('rec'), P_LV_POSTTPL), 'okt', call('enTpl', at(v('rec'), P_POST_HOLE))),
      if_(v('okt'), finLed(n(0))),
    ]),
    if_(not(v('prog')), [
      let_('q', call('riOp', sec(P_POST), n(3), v('lid'))),
      if_(and(ge(v('q'), n(0)), not(v('tc')), gt(at(v('q'), 1), v('minBp')), or(not(isT(v('rec'), P_POST_SAMELINE)), not(v('nl')))), [
        if_(and(isT(v('q'), 2), ne(v('fm'), n(0))), [ret(fls)]),
        run('enLeafOp'), ...finLed(n(1)), set('tc', tru),
      ]),
    ]),
    if_(not(v('prog')), [
      let_('opl', call('enOpLid')),
      let_('b', call('riOp', sec(P_BIN), n(opAt ? 8 : 6), v('opl'))),
      if_(or(lt(v('b'), n(0)), bin('le', at(v('b'), 1), v('minBp'))), [brk]),
      if_(or(and(isT(v('b'), 3), ne(v('fm'), n(0))), and(isT(v('b'), 4), eq(v('fm'), n(2))), ...(opAt ? [and(isT(v('b'), 6), eq(v('fm'), n(3)))] : [])), [ret(fls)]),
      // (a mark, not a cut: an operand that fails may have recorded repairs, which go with it)
      let_('kb', call('enMark')),
      run('enLeafOpN'),
      ...lvCall(isT(v('b'), 5), 'okr', picked(across, whole, DRY_OPERAND, v('r'), v('rec'), at(v('b'), 2), operand(at(v('b'), 2)))),
      // (the native loop's `once`, parser-ir.ts binaryForms: in a strict run the loops around end here too)
      if_(not(v('okr')), [undo('kb'), ...(loops ? [if_(and(and(eq(rm(RM_REC), n(0)), not(isT(v('b'), 3))), and(not(isT(v('b'), 4)), and(...(opAt ? [not(isT(v('b'), 6))] : []), lt(call('riOp', sec(P_POST), n(3), v('opl')), n(0))))), [
        setE('capped', tru), setE('form', v('fm')), ret(tru),
      ])] : []), brk]),
      // an operandsAt operator's right operand of FORM_SKIP fails the call at the operator
      ...(opAt ? [if_(and(isT(v('b'), 6), eq(int(eng('form')), n(3))), [undo('kb'), ret(fls)])] : []),
      run('enUnmark', v('kb')),
      ...finLed(opAt ? at(v('b'), 7) : n(1), false),
      // A capped right operand caps this node: it returns at once, still capped (PrattLowering.binary).
      if_(eng('capped'), [setE('form', opAt ? v('fm') : n(1)), ret(tru)]),
      set('tc', tru),
    ]),
  ]),
  // The scope's entry (own 1, 2) with tokens left: where a repair fires they are extra, one `$error`
  // node of them all, and the entry's node holds it as its last child (riRdInOf's tail).
  ...(whole ? [if_(and(ge(v('own'), n(1)), call('riTailOk')), [run('riSkip', n(-1), n(-1)), run('enFin', v('r'), v('sb'), v('leftOff'), v('start'))])] : []),
  // A sub-parse's capped flag is not this node's (PrattLowering.bpClose).
  setE('capped', fls),
  setE('form', v('fm')),
  ret(tru),
]);

// ── Recovery (stage 3): bars, repairs, attempts and the total parse ──
// A total parse runs where the native parse rejected (recovery-1/DESIGN.md, recovery-5/NOTES.md).
// Its scope is one top-level entry (the reuse plan's: the entry rule's repetition element) or, for
// a grammar without one, the whole input. Attempt 0 is the strict parse of the scope; attempt k
// runs with the bars 1..k, bar k the farthest token a required literal / token / NUD failed at in
// attempt k-1 (strictly increasing, at most RM_MAX_BARS). A repair fires only near a bar (a bar in
// [pos, pos + 2]) and never in a probe before it consumed: a required literal or token that is not
// there is supplied, a zero-width `$missing` node and its repair record. Every decision is a
// function of the position and the bars, so the result is deterministic and the same in every
// target. When no attempt succeeds, the scope's tokens up to the next one that can begin an entry
// (at least one) become one `$error` node, and the next entry is parsed.
// Native-first: an interpreted frame runs the native function first and keeps its result when it
// matched and no bar lies in [start, x + 2], x its examined extent (no repair could fire in it: the
// interpreted frame would be strict there, and strict ≡ native); otherwise it is undone and
// interpreted. A frame that failed is interpreted, so a failure's position is known.
const INF = 1 << 30;
/** The rule frames the recovery interpreter runs below a scope's start: its calls past them run
 *  natively (riRule at d = 0), so the native stack, not the interpreter's (several times larger per
 *  level), holds deep text. A failure deeper than this below the scope's start is repaired at the
 *  frame this deep (the native rule there fails whole). parseInterpreted's depth is the same bound
 *  for the gates. Why 125 (measured over every recovery gate's inputs and the edit fuzz, the
 *  interpreter unbounded; the landing of land/engine-depth-limit): the only inputs that run more than
 *  83 frames are the nesting-limit cases past DEPTH_LIMIT (parser-ir.ts), whose result is the
 *  nesting diagnostic by design; every other input stays at or below 83 (html, 40 unclosed elements),
 *  the edit fuzz at or below 44, so 125 = 1.5 x 83. The interpreted frames share the stack with the
 *  native levels: DEPTH_LIMIT is measured with these 125 frames on it. */
export const RI_LEVELS = 125;
const rm = (i: number): Expr => rmAt(n(i));
// A repair was made (RM_FIRED rises).
const fired: Stmt = rmSet(n(RM_FIRED), add(rm(RM_FIRED), n(1)));
// Cells [a, b) of the repair memory removed (the cells after them moved down).
const riRmDrop = method('riRmDrop', [['a', 'int'], ['b', 'int']], [], [
  let_('ln', RM_LEN),
  let_('i', v('b')),
  while_(lt(v('i'), v('ln')), [rmSet(sub(add(v('a'), v('i')), v('b')), rmAt(v('i'))), inc('i')]),
  rmCut(sub(v('ln'), sub(v('b'), v('a')))),
]);
// Whether a bar lies in [lo, hi].
const riBarInOf = (slash: number): Fn => method('riBarIn', [['lo', 'int'], ['hi', 'int']], ['bool'], [
  let_('nb', rm(RM_NB)),
  ...(slash < 0 ? [] : [if_(eq(v('nb'), n(0)), [ret(fls)]), let_('lx', off(slash, v('lo'))), let_('hx', off(slash, v('hi')))]),
  let_('i', n(0)),
  while_(lt(v('i'), v('nb')), [
    let_('b', rmAt(add(n(RM_BARS), v('i')))),
    if_(and(ge(v('b'), v(slash < 0 ? 'lo' : 'lx')), bin('le', v('b'), v(slash < 0 ? 'hi' : 'hx'))), [ret(tru)]),
    inc('i'),
  ]),
  ret(fls),
]);
// The least bar at or after token p (INF: none). slash: a bar is an offset, one at the end of the text the largest
// (enOff), past INF: m is -1 until a bar is found.
const riBarMinOf = (slash: number): Fn => method('riBarMin', [['p', 'int']], ['int'], [
  let_('nb', rm(RM_NB)),
  ...(slash < 0 ? [] : [if_(eq(v('nb'), n(0)), [ret(n(INF))]), let_('px', off(slash, v('p')))]),
  let_('m', n(slash < 0 ? INF : -1)),
  let_('i', n(0)),
  while_(lt(v('i'), v('nb')), [
    let_('b', rmAt(add(n(RM_BARS), v('i')))),
    if_(and(ge(v('b'), v(slash < 0 ? 'p' : 'px')), slash < 0 ? lt(v('b'), v('m')) : or(lt(v('m'), n(0)), lt(v('b'), v('m')))), [set('m', v('b'))]),
    inc('i'),
  ]),
  ...(slash < 0 ? [ret(v('m'))] : [if_(lt(v('m'), n(0)), [ret(n(INF))]), ret(call('enAt', v('m')))]),
]);
// A required match failed at token p: the attempt's farthest failure.
// (slash: riFailO takes the failure as the memory keeps it, an offset.)
const failMax = (name: string): Fn => method(name, [['p', 'int']], [], [if_(gt(v('p'), rm(RM_FAIL)), [rmSet(n(RM_FAIL), v('p'))])]);
const riFailFns = (slash: number): Fn[] => (slash < 0 ? [failMax('riFail')] : [method('riFail', [['p', 'int']], [], [run('riFailO', off(slash, v('p')))]), failMax('riFailO')]);
const failKept = (slash: number, e: Expr): Stmt => run(slash < 0 ? 'riFail' : 'riFailO', e);
// The match of step op (REC_S_LIT / COMP: a literal, lid x; REC_S_TOK: a token of kind x).
const riMatch = method('riMatch', [['op', 'int'], ['x', 'int']], ['bool'], [
  if_(eq(v('op'), n(REC_S_LIT)), [ret(call('enLit', v('x')))]),
  if_(eq(v('op'), n(REC_S_COMP)), [ret(call('matchComp', v('x')))]),
  ret(call('enTok', v('x'))),
]);
// Whether a repair fires at token p (where a required item failed): a bar is near (in [p, p + 2])
// and no probe is still unconsumed there; else the failure is recorded.
// Each repair then keeps the passed lookaheads' verdicts (riErrTok, riSupLit, riWinOk): a repair
// that changed the tokens one judged would leave a repaired text it did not pass on.
const riRep = method('riRep', [['p', 'int']], ['bool'], [
  if_(call('riNear', v('p')), [ret(tru)]),
  run('riFail', v('p')),
  ret(fls),
]);
// A passed lookahead read the tokens [lo, hi): its window, kept in the repair memory, so it lives as
// long as the derivation that passed it and is undone with it. Only one a repair could reach is kept
// (a repair at p needs a bar in [p, p + 2]).
const riWinOf = (slash: number): Fn => method('riWin', [['lo', 'int'], ['hi', 'int']], [], [
  if_(call('riBarIn', v('lo'), add(v('hi'), n(1))), [
    ...(slash < 0 ? [] : [let_('last', n(-1)), if_(gt(v('hi'), v('lo')), [set('last', off(slash, sub(v('hi'), n(1))))])]),
    rmPush(n(RK_WIN), v('lo'), v(slash < 0 ? 'hi' : 'last')),
  ]),
]);
// A passed token-set test at token p (kind RK_SET / RK_SETCTX, arg as the layout says): its window,
// kept as riWin's is.
const riWinSet = method('riWinSet', [['p', 'int'], ['kind', 'int'], ['arg', 'int']], [], [
  if_(call('riBarIn', v('p'), add(v('p'), n(2))), [rmPush(v('kind'), v('p'), v('arg'))]),
]);
// An `aheadCtx` window's arg: set * 2 + is (s2), shifted left by the context bits, plus the context in
// force (its low bits: the words' bits; riSetPass reads them back).
const riCtxArg = method('riCtxArg', [['s2', 'int']], ['int'], [
  let_('nb', T(TR(7))),
  let_('cx', int(eng('ctx'))),
  ret(add(bin('shl', v('s2'), v('nb')), sub(v('cx'), bin('shl', bin('shr', v('cx'), v('nb')), v('nb'))))),
]);
// Whether the lookahead window of cell i ends past token p (its end after p; slash: its last token at or after p).
const winPast = (slash: number, i: Expr, p: Expr): Expr => (slash < 0 ? gt(rmAt(add(i, n(2))), p) : ge(rmAt(add(i, n(2))), off(slash, p)));
// Whether window cell i covers token p.
const riCoversOf = (slash: number): Fn => method('riCovers', [['i', 'int'], ['p', 'int']], ['bool'], [
  let_('lo', rmAt(add(v('i'), n(1)))),
  if_(eq(rmAt(v('i')), n(RK_WIN)), [ret(and(bin('le', v('lo'), v('p')), slash < 0 ? lt(v('p'), rmAt(add(v('i'), n(2)))) : winPast(slash, v('i'), v('p'))))]),
  ret(eq(v('lo'), v('p'))),
]);
// Whether token p lies in a live window.
const riInWin = method('riInWin', [['p', 'int']], ['bool'], [
  let_('i', add(n(RM_DIAGS), rm(RM_WB))),
  while_(lt(add(v('i'), n(2)), RM_LEN), [
    bump('scanned'),
    if_(and(ge(rmAt(v('i')), n(RK_WIN)), call('riCovers', v('i'), v('p'))), [ret(tru)]),
    inc('i', n(3)),
  ]),
  ret(fls),
]);
// Whether the token-set test of window cell i passes on a token (lid, kid; kid < 0: the end of
// input, where only a negative test passes), as the native `ahead` / `aheadCtx` test would.
const riSetPass = method('riSetPass', [['i', 'int'], ['lid', 'int'], ['kid', 'int']], ['bool'], [
  let_('arg', rmAt(add(v('i'), n(2)))),
  let_('wc', eq(rmAt(v('i')), n(RK_SETCTX)), 'bool'),
  let_('nb', n(0)),
  if_(v('wc'), [set('nb', T(TR(7)))]),
  let_('s2', bin('shr', v('arg'), v('nb'))),
  let_('st', bin('shr', v('s2'), n(1))),
  let_('want', eq(sub(v('s2'), add(v('st'), v('st'))), n(1)), 'bool'),
  if_(lt(v('kid'), n(0)), [ret(not(v('want')))]),
  let_('mem', call('enInSet', v('st'), v('lid'), v('kid')), 'bool'),
  if_(not(v('wc')), [ret(eq(v('mem'), v('want')))]),
  // aheadCtx: whether the context in force at the test (the arg's low bits) reserves the word.
  let_('cx', sub(v('arg'), bin('shl', v('s2'), v('nb')))),
  let_('cw', fls, 'bool'),
  let_('l', R(TR(6))),
  let_('j', n(0)),
  while_(lt(v('j'), T(v('l'))), [
    let_('x', add(add(v('l'), n(1)), add(v('j'), v('j')))),
    let_('b', T(v('x'))),
    if_(and(eq(at(v('x'), 1), v('lid')), eq(sub(bin('shr', v('cx'), v('b')), bin('shl', bin('shr', v('cx'), add(v('b'), n(1))), n(1))), n(1))), [set('cw', tru)]),
    inc('j'),
  ]),
  if_(v('want'), [ret(or(v('mem'), v('cw')))]),
  ret(and(not(v('mem')), not(v('cw')))),
]);
// Whether a token (lid, kid) at p, the one a test at p would read in the repaired text, keeps every
// live window: no lookahead body's covers p (its body is not run again), and each token-set test at
// p passes on it.
const riWinOk = method('riWinOk', [['p', 'int'], ['lid', 'int'], ['kid', 'int']], ['bool'], [
  let_('i', add(n(RM_DIAGS), rm(RM_WB))),
  while_(lt(add(v('i'), n(2)), RM_LEN), [
    bump('scanned'),
    let_('kd', rmAt(v('i'))),
    if_(and(eq(v('kd'), n(RK_WIN)), call('riCovers', v('i'), v('p'))), [ret(fls)]),
    if_(and(gt(v('kd'), n(RK_WIN)), eq(rmAt(add(v('i'), n(1))), v('p')), not(call('riSetPass', v('i'), v('lid'), v('kid')))), [ret(fls)]),
    inc('i', n(3)),
  ]),
  ret(tru),
]);
// Whether literal l (lid) may be supplied at p: every token its text can lex as keeps the windows
// (else a failure at p, as riRep records one).
const riSupLit = method('riSupLit', [['p', 'int'], ['l', 'int']], ['bool'], [
  let_('f', R(add(add(R(TR(5)), n(1)), v('l')))),
  let_('j', n(0)),
  while_(lt(v('j'), T(v('f'))), [
    let_('x', add(add(v('f'), n(1)), add(v('j'), v('j')))),
    if_(not(call('riWinOk', v('p'), T(v('x')), at(v('x'), 1))), [run('riFail', v('p')), ret(fls)]),
    inc('j'),
  ]),
  ret(tru),
]);
// The repairs in cells [a, b) (the windows not counted).
const riRepN = method('riRepN', [['a', 'int'], ['b', 'int']], ['int'], [
  let_('c', n(0)),
  let_('i', v('a')),
  while_(lt(v('i'), v('b')), [if_(lt(rmAt(v('i')), n(RK_WIN)), [inc('c')]), inc('i', n(3))]),
  ret(v('c')),
]);
// The text offset of the last zero-width repair (a supplied literal, token or operand: its node's
// offset) in repair-memory cells [a, b); -1: none (a skip records tokens, not an offset).
const riRepLast = method('riRepLast', [['a', 'int'], ['b', 'int']], ['int'], [
  let_('m', n(-1)),
  let_('i', v('a')),
  while_(lt(v('i'), v('b')), [
    let_('kd', rmAt(v('i'))),
    if_(and(lt(v('kd'), n(RK_WIN)), ne(v('kd'), n(DK_SKIP)), gt(rmAt(add(v('i'), n(1))), v('m'))), [set('m', rmAt(add(v('i'), n(1))))]),
    inc('i', n(3)),
  ]),
  ret(v('m')),
]);
// The windows dropped from the repair memory (the repairs keep their order).
const riWinDrop = method('riWinDrop', [], [], [
  let_('j', n(RM_DIAGS)),
  let_('i', n(RM_DIAGS)),
  while_(lt(v('i'), RM_LEN), [
    if_(lt(rmAt(v('i')), n(RK_WIN)), [
      rmSet(v('j'), rmAt(v('i'))), rmSet(add(v('j'), n(1)), rmAt(add(v('i'), n(1)))), rmSet(add(v('j'), n(2)), rmAt(add(v('i'), n(2)))),
      inc('j', n(3)),
    ]),
    inc('i', n(3)),
  ]),
  rmCut(v('j')),
]);
// Whether the scope's entry, stopped here with tokens left, takes them as one trailing `$error`
// (riRdInOf's tail, riBpIn's): a repair fires here (riNear) and the attempt recorded no failure where
// the next attempt would place a bar (past here and past the last bar: riAttempts). Such a failure
// lies inside the tokens left, where a closer repair may be (`a: (b`: ')' missing at the end, not
// `(b` extra): the attempt fails instead and the next one repairs there; when that one stops here
// again (its failure at a bar already), the tokens left are extra.
const riTailOkOf = (slash: number): Fn => method('riTailOk', [], ['bool'], [
  let_('p', POS),
  let_('f', rm(RM_FAIL)),
  let_('nb', rm(RM_NB)),
  ret(and(ge(call('enPeekKid'), n(0)), call('riNear', v('p')), or(bin('le', v('f'), off(slash, v('p'))), and(gt(v('nb'), n(0)), bin('le', v('f'), rmAt(add(n(RM_BARS - 1), v('nb')))))))),
]);
// Whether a repair can fire at token p (riRep, nothing recorded).
const riNear = method('riNear', [['p', 'int']], ['bool'], [
  let_('pr', rm(RM_PROBE)),
  ret(and(or(lt(v('pr'), n(0)), gt(v('p'), v('pr'))), call('riBarIn', v('p'), add(v('p'), n(2))))),
]);
// The token at the position, extra: an `$error` node over its leaf (the tokens from p), and its
// repair, when it keeps the live windows: a token-set test at p then reads the token after (riWinOk)
// and is kept at that token (a window there). False: it does not (a failure at p; the caller undoes it).
// A zero-width token is never the extra one: no text can be taken out for it, so the repaired text
// would be the rejected one (the totality fallback keeps such tokens: every token is a leaf).
const skipNode: Stmt[] = [
  run('riErrNode', v('c'), v('p'), n(DK_SKIP)),
  let_('nl', call('enPeekLid')),
  let_('nk', call('enPeekKid')),
  if_(not(call('riWinOk', v('p'), v('nl'), v('nk'))), [run('riFail', v('p')), ret(fls)]),
];
// (a table with REC_S_ENDED takes tokens out in two places)
const riSkipped = method('riSkipped', [['c', 'int'], ['p', 'int']], ['bool'], [...skipNode, ret(tru)]);
const skipped: Stmt[] = [if_(not(call('riSkipped', v('c'), v('p'))), [ret(fls)])];
const riErrTokOf = (relex: boolean, ended: boolean): Fn => method('riErrTok', [['p', 'int']], ['bool'], [
  if_(not(call('enPeekWide')), [run('riFail', v('p')), ret(fls)]),
  // (a literal whose text changes how the text around it lexes: riLexOk)
  ...(relex ? [let_('xl', call('enPeekLid')), if_(not(call('riLexOk', v('xl'), v('p'), n(1))), [run('riFail', v('p')), ret(fls)])] : []),
  let_('c', call('enSh')),
  run('enLeafKid'),
  ...(ended ? skipped : skipNode),
  let_('ln', RM_LEN),
  let_('i', add(n(RM_DIAGS), rm(RM_WB))),
  while_(lt(add(v('i'), n(2)), v('ln')), [
    bump('scanned'),
    // (each different window once, not each copy: what an outcome leaves is a function of the set the memo's key holds)
    if_(and(gt(rmAt(v('i')), n(RK_WIN)), eq(rmAt(add(v('i'), n(1))), v('p')), not(call('riWinDup', v('i')))), [run('riWinSet', add(v('p'), n(1)), rmAt(v('i')), rmAt(add(v('i'), n(2))))]),
    inc('i', n(3)),
  ]),
  ret(tru),
]);
// The repairs in a list after which riRun is not tried in it: one that needs more is no such list (the text behind an open quote in a
// tag, read as attributes), and each repair is one more attempt at the whole scope.
const LIST_RUNS = 5;
// A list that says what ends it (REC_S_ENDED, step s) holds at the position a token that begins no element, and one extra token does
// not explain it: the tokens up to the next element (it parses strictly, as in riSkip's probe) or to the list's end are extra, ONE `$error`
// node. Whether the list goes on. Where a token no list holds comes first the end is missing: that is another repair's. A token over
// several lines (enPeekLines) is no typed one: behind an open quote the text up to the next quote is read as one, and what follows is no list.
const riRunOf = (slash: number, marker: number): Fn => method('riRun', [['s', 'int']], ['bool'], [
  let_('p', POS),
  ...(marker < 0 ? [] : [let_('m', eq(call('enPeekLid'), n(marker)), 'bool')]),
  let_('c', call('enSh')),
  let_('el', not(call('enPeekWide')), 'bool'),
  while_(and(not(v('el')), not(call('riSig', S3R)), ...(marker < 0 ? [] : [not(call('riShut'))])), [
    if_(or(or(lt(call('enPeekKid'), n(0)), call('riSig', S4R)), call('enPeekLines')), [ret(fls)]),
    run('enLeafKid'),
    if_(call('ahead', S1, tru), [
      let_('q', POS),
      let_('k', call('enMark')),
      ...lookAside(slash),
      set('el', and(call('riStep', S2R, n(0)), gt(POS, v('q')))),
      undo('k'),
      ...lookFold(slash),
    ]),
  ]),
  if_(eq(POS, v('p')), [ret(fls)]),
  // (a closeMarker, one token, the tagClose: that token is extra in the self-closing end, a repair for the arm that has one)
  ...(marker >= 0 ? [if_(and(v('m'), and(eq(POS, add(v('p'), n(2))), call('riSig', S3R))), [ret(fls)])] : []),
  ...skipped,
  ret(tru),
]);
// Whether a self-closing tag's end stands at the position, a closeMarker and the tagClose: a list of attributes ends there, though a
// closeMarker alone is a misfit in it.
const riShutOf = (e: EndedLists): Fn => method('riShut', [], ['bool'], [
  if_(ne(call('enPeekLid'), n(e.marker)), [ret(fls)]),
  let_('q', POS),
  setE('pos', add(v('q'), n(1))),
  let_('c', e.touch ? and(eq(call('enPeekLid'), n(e.close)), call('adjacent')) : eq(call('enPeekLid'), n(e.close)), 'bool'),
  let_('x', LOOK_END),
  setE('pos', v('q')),
  run('enLookSet', v('x')),
  ret(v('c')),
]);
// An `$error` node over the leaves from height c, the tokens from p to the position, and its repair.
const riErrNode = method('riErrNode', [['c', 'int'], ['p', 'int'], ['kind', 'int']], [], [
  run('enFin', T(TR(0)), v('c'), n(0), v('p')),
  rmPush(v('kind'), v('p'), POS), fired,
]);
// A zero-width node of rule r at the position, and its repair (kind, the node's offset, arg). The
// offset is the node's, not a token index: at the end of a capped operand's tokens (a re-bind's
// cap) it lies after the cap's last token, which the token after it would not say.
const riRepNode = method('riRepNode', [['r', 'int'], ['kind', 'int'], ['arg', 'int']], [], [
  run('enMiss', v('r')),
  let_('o', eng('finOff')),
  rmPush(v('kind'), v('o'), v('arg')), fired,
]);
// Whether literal l may be supplied at token p (take 0), or taken out as the extra token at p (take
// 1), as a text edit that lexes to the stream the repair claims (parser-ir.ts recoveryTables, cells
// 9 to 12): the key indicator (cell 9) not where the token with a width before p changes kind (a
// kind of cell 11 when it is supplied, of cell 12 when it is taken out); a literal that changes the
// lexer's state for what follows (cell 10) only where no token after it has a width.
const riLexOk = method('riLexOk', [['l', 'int'], ['p', 'int'], ['take', 'int']], ['bool'], [
  if_(call('riIn', R(TR(9)), v('l')), [
    let_('k', call('riKidBefore', v('p'))),
    ret(not(call('riIn', R(add(TR(11), v('take'))), v('k')))),
  ]),
  if_(not(call('riIn', R(TR(10)), v('l'))), [ret(tru)]),
  ret(not(call('riWideFrom', add(v('p'), v('take'))))),
]);
// The kind of the last token with a width before index p (-1: none). Those tokens were read already.
const riKidBefore = method('riKidBefore', [['p', 'int']], ['int'], [
  let_('save', POS),
  let_('le', LOOK_END),
  let_('i', sub(v('p'), n(1))),
  let_('k', n(-1)),
  while_(and(lt(v('k'), n(0)), ge(v('i'), n(0))), [
    setE('pos', v('i')),
    if_(call('enPeekWide'), [set('k', call('enPeekKid'))]),
    set('i', sub(v('i'), n(1))),
  ]),
  setE('pos', v('save')),
  run('enLookSet', v('le')),
  ret(v('k')),
]);
// Whether a token from index q on has a width. It reads the tokens up to the first one with a width
// (or the end), so the lookahead mark takes them in (an edit there changes this answer).
const riWideFrom = method('riWideFrom', [['q', 'int']], ['bool'], [
  let_('save', POS),
  let_('le', LOOK_END),
  let_('w', fls, 'bool'),
  setE('pos', v('q')),
  while_(and(not(v('w')), ge(call('enPeekKid'), n(0))), [
    if_(call('enPeekWide'), [set('w', tru)], [let_('nx', add(POS, n(1))), setE('pos', v('nx'))]),
  ]),
  let_('e', LOOK_END),
  setE('pos', v('save')),
  if_(gt(v('le'), v('e')), [set('e', v('le'))]),
  run('enLookSet', v('e')),
  ret(v('w')),
]);
// A required literal or token (step op, x its lid / kid) is not at the position. When a repair
// fires it is repaired: when it is the token after, the token at the position is extra (an `$error`
// node over it, then the match); else it is supplied (a `$missing` node). Otherwise a failure.
const riMissOf = (stateKinds: boolean, relex: boolean): Fn => method('riMiss', [['op', 'int'], ['x', 'int']], ['bool'], [
  let_('p', POS),
  if_(not(call('riRep', v('p'))), [ret(fls)]),
  if_(ge(call('enPeekKid'), n(0)), [
    let_('k', call('enMark')),
    if_(and(call('riErrTok', v('p')), call('riMatch', v('op'), v('x'))), [run('enUnmark', v('k')), ret(tru)]),
    undo('k'),
  ]),
  // (a kind its lexer gives by its state is never supplied: parser-ir.ts recoveryTables)
  ...(stateKinds ? [if_(and(eq(v('op'), n(REC_S_TOK)), call('riIn', R(TR(8)), v('x'))), [run('riFail', v('p')), ret(fls)])] : []),
  // (nor a literal whose text changes how the text around it lexes, where it would: riLexOk)
  ...(relex ? [if_(and(eq(v('op'), n(REC_S_LIT)), not(call('riLexOk', v('x'), v('p'), n(0)))), [run('riFail', v('p')), ret(fls)])] : []),
  let_('kind', n(DK_MISS_LIT)),
  if_(eq(v('op'), n(REC_S_TOK)), [
    // (a supplied token of a kind is no literal: lid 0, as the sample P10 writes for it)
    if_(not(call('riWinOk', v('p'), n(0), v('x'))), [run('riFail', v('p')), ret(fls)]),
    set('kind', n(DK_MISS_TOK)),
  ], [if_(not(call('riSupLit', v('p'), v('x'))), [ret(fls)])]),
  run('riRepNode', T(TR(1)), v('kind'), v('x')),
  ret(tru),
]);
// ── Repairs scoped by a tag, in a grammar with a markup container (ContainerPlan) ──
// While recovering: (a) a tag that does not parse is one `$error` in its element's place (inside an element: the
// content rule's node over it; at the top level, where children are not wrapped, a bare `$error`); (b) a container
// whose end tag is missing ends at the end of input or at an end tag naming an open ancestor, the end tag supplied as
// ONE `$missing` with one diagnostic `expected '</name>'` (a missing literal whose text has a source part: Diag
// txtOff / txtEnd); (c) an end tag naming no open container is (a)'s `$error`, never read as an element.
// The index of the name token of an end tag at token p (tagOpen, closeMarker, a name kind), else -1. It reads the
// three tokens, so the lookahead mark takes them in.
const riMkNameOf = (mk: MkIds): Fn => method('riMkName', [['p', 'int']], ['int'], [
  let_('save', POS),
  let_('le', LOOK_END),
  let_('q', n(-1)),
  setE('pos', v('p')),
  if_(eq(call('enPeekLid'), n(mk.open)), [
    setE('pos', add(v('p'), n(1))),
    if_(eq(call('enPeekLid'), n(mk.marker)), [
      setE('pos', add(v('p'), n(2))),
      let_('kd', call('enPeekKid')),
      if_(mk.names.map((k) => eq(v('kd'), n(k))).reduce((a, b) => or(a, b)), [set('q', add(v('p'), n(2)))]),
    ]),
  ]),
  let_('e', LOOK_END),
  setE('pos', v('save')),
  if_(gt(v('le'), v('e')), [set('e', v('le'))]),
  run('enLookSet', v('e')),
  ret(v('q')),
]);
// Whether the token after token p is the closeMarker (p a tagOpen: an end tag begins there).
const riMkIsEndOf = (mk: MkIds): Fn => method('riMkIsEnd', [['p', 'int']], ['bool'], [
  let_('save', POS),
  let_('le', LOOK_END),
  setE('pos', add(v('p'), n(1))),
  let_('r', eq(call('enPeekLid'), n(mk.marker)), 'bool'),
  let_('e', LOOK_END),
  setE('pos', v('save')),
  if_(gt(v('le'), v('e')), [set('e', v('le'))]),
  run('enLookSet', v('e')),
  ret(v('r')),
]);
// Whether the name token at index q names an open container: one of the stack's entries but its innermost `skip`.
const riMkOpenIs = method('riMkOpenIs', [['q', 'int'], ['skip', 'int']], ['bool'], [
  let_('i', sub(sub(MK_N, n(1)), v('skip'))),
  while_(ge(v('i'), n(0)), [
    if_(call('enMkIs', mkAt(v('i')), v('q')), [ret(tru)]),
    set('i', sub(v('i'), n(1))),
  ]),
  ret(fls),
]);
// A container's end tag failed at token pc (its steps undone). Where a repair fires there (riNear, or pc after the
// first bar: riMkPast), at the end of input or at an end tag that names an open ancestor, the end tag is supplied: one
// zero-width `$missing` node, its repair a missing literal (DK_MISS_LIT) whose arg is -1 - q, q the index of the
// container's start-tag name token (repairDiag reads it back as tagOpen and the name's range), and the container ends.
const riMkEnd = method('riMkEnd', [['pc', 'int']], ['bool'], [
  // (where a probe forbids repairs, riNear's rule, it forbids this one too)
  let_('pr', rm(RM_PROBE)),
  if_(not(or(call('riNear', v('pc')), and(call('riMkPast', v('pc')), or(lt(v('pr'), n(0)), gt(v('pc'), v('pr')))))), [ret(fls)]),
  if_(ge(call('enPeekKid'), n(0)), [
    let_('q', call('riMkName', v('pc'))),
    if_(or(lt(v('q'), n(0)), not(call('riMkOpenIs', v('q'), n(1)))), [ret(fls)]),
  ]),
  run('riRepNode', T(TR(1)), n(DK_MISS_LIT), sub(n(-1), mkAt(sub(MK_N, n(1))))),
  ret(tru),
]);
// The extent of the tag whose tagOpen is at token p0: its tokens up to the first tagClose (taken in), else up to the
// next tagOpen or the end of input. x * 2 + cl: x the index where it ends (the tagClose's, cl 1; else of what stands
// after the tag, cl 0). It reads those tokens, so the lookahead mark takes them in.
const riMkExtOf = (mk: MkIds): Fn => method('riMkExt', [['p0', 'int']], ['int'], [
  let_('save', POS),
  let_('le', LOOK_END),
  let_('x', add(v('p0'), n(1))),
  setE('pos', v('x')),
  while_(and(ge(call('enPeekKid'), n(0)), ne(call('enPeekLid'), n(mk.close)), ne(call('enPeekLid'), n(mk.open))), [inc('x'), setE('pos', v('x'))]),
  let_('cl', n(0)),
  if_(and(ge(call('enPeekKid'), n(0)), eq(call('enPeekLid'), n(mk.close))), [set('cl', n(1))]),
  let_('e', LOOK_END),
  setE('pos', v('save')),
  if_(gt(v('le'), v('e')), [set('e', v('le'))]),
  run('enLookSet', v('e')),
  ret(add(add(v('x'), v('x')), v('cl'))),
]);
// Whether token p lies after the attempt's first bar (bars rise: the first is the least), where the tag repairs (b) and
// (c) fire without a bar of their own: each is decided by the open containers alone (an end tag that names none of them
// is no element and no end tag; a container met by the end of input or an ancestor's end tag cannot end otherwise), so
// one attempt makes every such repair after the first damage. A bar per repair would cost one whole-scope attempt per
// damaged tag (34 stray end tags: 33 attempts, steps quadratic in the damages); this bounds the attempts they take.
// At or before the first bar each still needs a bar of its own (a token repair at that bar is tried first: the end tag
// `</script` at the end of input gets its `>`, it is not skipped).
const riMkPastOf = (slash: number): Fn => method('riMkPast', [['p', 'int']], ['bool'], [
  ret(and(gt(rm(RM_NB), n(0)), lt(rm(RM_BARS), off(slash, v('p'))))),
]);
// An end tag's name, the tokens from b to the position (its nodes from height c), is not its start tag's, or there is none (a region entered from
// code: MkIds.back).
// Where a repair fires (riNear, or after the first bar, as riMkEnd: nothing else can be read there) it is one `$error`
// over the name, whose node stays inside it. Its record is a skip at the name's last token whose arg is -1 - the start
// tag's name's last token (no other skip's arg is negative; repairDiag reads both names back from them): `expected
// '</a>'` at the name. No token there (the whole end tag or its name is missing, REC_S_MK): one `$missing` with the same words.
// The kind of the token at p (p after the position; -1: the end of input). It is read, so the lookahead mark takes it in.
const riMkKid = method('riMkKid', [['p', 'int']], ['int'], [
  let_('save', POS),
  let_('le', LOOK_END),
  setE('pos', v('p')),
  let_('k', call('enPeekKid')),
  let_('e', LOOK_END),
  setE('pos', v('save')),
  if_(gt(v('le'), v('e')), [set('e', v('le'))]),
  run('enLookSet', v('e')),
  ret(v('k')),
]);
const riEndName = method('riEndName', [['b', 'int'], ['c', 'int']], ['bool'], [
  let_('p', POS),
  let_('pr', rm(RM_PROBE)),
  if_(or(eq(rm(RM_REC), n(0)), not(or(call('riNear', v('p')), and(call('riMkPast', v('p')), or(lt(v('pr'), n(0)), gt(v('p'), v('pr'))))))), [run('riFail', v('p')), ret(fls)]),
  if_(eq(v('b'), v('p')), [run('riRepNode', T(TR(1)), n(DK_MISS_LIT), sub(n(-1), int(eng('mk')))), ret(tru)]),
  run('enFin', T(TR(0)), v('c'), n(0), v('b')),
  rmPush(n(DK_SKIP), sub(v('p'), n(1)), sub(n(-1), int(eng('mk')))), fired,
  ret(tru),
]);
// The attempt cap reached (the last attempt: RM_MAX_BARS bars) and p after the first bar: rule (a) fires there without a
// bar of its own, as (b) and (c) do after the first bar (riMkPast). More malformed tags than bars then end in a tree
// with each tag one `$error`, at one attempt's cost, where the attempts would end in the totality fallback.
const riMkLast = method('riMkLast', [['p', 'int']], ['bool'], [
  ret(and(eq(rm(RM_NB), n(RM_MAX_BARS)), call('riMkPast', v('p')))),
]);
// An end tag at token p0 where an element is called (rule (c)): 1 it is one `$error` in the element's place (it names
// no open container), 2 the call fails (it names one: the list ends and that container's end tag follows), 0 neither
// (before the first bar: the strict reading).
const riMkEndOk = method('riMkEndOk', [['p0', 'int']], ['int'], [
  let_('x', bin('shr', call('riMkExt', v('p0')), n(1))),
  if_(not(or(call('riMkPast', v('p0')), call('riBarIn', add(v('p0'), n(1)), v('x')))), [ret(n(0))]),
  let_('q', call('riMkName', v('p0'))),
  if_(and(ge(v('q'), n(0)), call('riMkOpenIs', v('q'), n(0))), [ret(n(2))]),
  ret(n(1)),
]);
// Whether the tag at token p0 is taken as one `$error` in place of a repetition's element or an
// tag rule's call there: 1 yes, 0 no, 2 no and the tag is an end tag of an open container (no element).
// The try failed with its farthest failure fe (ee < 0): yes when the failure lies in the tag (fe <= x: the tag itself
// does not parse). The try matched and ended at ee: yes when it did not end past the tag. Both: only where a bar lies
// in (p0, x] (a failure inside the tag; a bar at p0 is where an enclosing list stopped). The probe rule does not
// apply: the tagOpen is there, so the optional or repeated thing the call stands in is there too.
const riMkTagOk = method('riMkTagOk', [['p0', 'int'], ['fe', 'int'], ['ee', 'int']], ['int'], [
  let_('xe', call('riMkExt', v('p0'))),
  let_('x', bin('shr', v('xe'), n(1))),
  if_(lt(v('ee'), n(0)), [if_(gt(v('fe'), v('x')), [ret(n(0))])], [if_(gt(v('ee'), sub(v('xe'), v('x'))), [ret(n(0))])]),
  if_(not(or(call('riBarIn', add(v('p0'), n(1)), v('x')), call('riMkLast', v('p0')))), [ret(n(0))]),
  let_('q', call('riMkName', v('p0'))),
  if_(and(ge(v('q'), n(0)), call('riMkOpenIs', v('q'), n(0))), [ret(n(2))]),
  ret(n(1)),
]);
// The tag at token p0 (the position) as one `$error` node (its repair as a skipped token's).
const riMkTagDo = method('riMkTagDo', [['p0', 'int']], [], [
  let_('xe', call('riMkExt', v('p0'))),
  let_('x', bin('shr', v('xe'), n(1))),
  let_('c', call('enSh')),
  while_(lt(POS, sub(v('xe'), v('x'))), [run('enLeafKid')]),
  run('riErrNode', v('c'), v('p0'), n(DK_SKIP)),
  ret(),
]);
// Native-first (recovering only): rule r (bp < 0) or Pratt rule r at bp, natively; kept when it
// matched and no bar lies in its window (NAT_KEPT), else undone: interpret it, the native outcome
// (where its match ended, or NAT_FAILED; NAT_FAILED also where the parse is not recovering) the frame's (riFrame).
// A kept frame that examined tokens past where it ended (x - 1 > its end) tried a longer match that
// failed inside the native code (`f(a, b`: the frame matched `f`, its call failed at the end of
// input): its farthest examined token is a failure of the attempt (riKept), as an interpreted frame
// would have recorded where its longer match failed. So the next attempt's bar lies where the strict
// parse failed, inside this frame's window: the frame is interpreted there and repaired at that
// token, not cut short where its caller failed after it (`f` + `;` before the `(`).
const riKeptOf = (slash: number): Fn => method('riKept', [['x', 'int']], [], [
  if_(and(gt(sub(v('x'), n(1)), POS), gt(off(slash, sub(v('x'), n(1))), rm(RM_KEPT))), [rmSet(n(RM_KEPT), off(slash, sub(v('x'), n(1))))]),
]);
// The native call of rule r (bp < 0) or Pratt rule r at bp: ok, and x, one past the farthest token it
// examined (the examined extent before it is kept: the larger of the two).
const natCall = (slash: number): Stmt[] => [
  ...lookAside(slash),
  let_('ok', fls, 'bool'),
  if_(lt(v('bp'), n(0)), [set('ok', call('enRule', v('r')))], [set('ok', call('enBp', v('r'), v('bp')))]),
  ...lookFold(slash),
];
const ansAt = (i: number): Expr => rmAt(add(v('h'), n(i)));
const ANS_NEED = [v('c'), v('start'), TOK_N, v('cx'), v('g')];
// The limit raised for the tokens up to p, further than the attempt has been.
const farTo = (p: Expr): Stmt[] => [rmSet(n(RM_LIM), add(rm(RM_LIM), bin('shl', sub(p, rm(RM_FAR)), n(TOKEN_STEPS)))), rmSet(n(RM_FAR), p)];
const riNatOf = (slash: number, across: boolean, dry: boolean, verify: boolean): Fn => method('riNat', [['r', 'int'], ['bp', 'int']], ['int'], [
  if_(eq(rm(RM_REC), n(0)), [ret(n(NAT_FAILED))]),
  let_('start', POS),
  ...(across ? [
    // (the answer asked for again: the levels left are the least it was given with, so it stays inside the limit again)
    let_('cx', int(eng('ctx'))),
    let_('g', slash < 0 ? n(0) : call('enGen')),
    let_('lv', add(eng('bud'), eng('room'))),
    let_('c', add(bin('shl', v('r'), n(12)), add(v('bp'), n(2)))),
    let_('i', add(add(bin('shl', v('start'), n(2)), v('c')), bin('shl', v('r'), n(4)))),
    let_('z', add(v('i'), n(ANS_WAYS))),
    // (h: the call's slot; w: the first slot of its ways whose answer ends before the token, so nobody asks for it)
    let_('h', n(0)),
    let_('w', n(-1)),
    let_('old', fls, 'bool'),
    while_(and(not(v('old')), lt(v('i'), v('z'))), [
      set('h', add(n(RM_ANS), bin('shl', bin('band', v('i'), n(ANS_N - 1)), n(3)))),
      set('old', and(...ANS_NEED.map((x, i) => eq(ansAt(i), x)), bin('le', ansAt(5), v('lv')), or(lt(ansAt(7), n(0)), call('riBarIn', v('start'), add(ansAt(6), n(2)))))),
      if_(and(lt(v('w'), n(0)), lt(ansAt(6), v('start'))), [set('w', v('h'))]),
      inc('i'),
    ]),
    ...(verify ? [if_(v('old'), [run('enMoHit', v('h'))])] : [if_(v('old'), [if_(gt(ansAt(6), LOOK_END), [run('enLookSet', ansAt(6))]), ret(ansAt(7))])]),
    if_(verify ? and(not(v('old')), ge(v('w'), n(0))) : ge(v('w'), n(0)), [set('h', v('w'))]),
  ] : []),
  let_('k', call('enMark')),
  // The engine's flags as the native call found them, put back when it is undone, so the interpreted frame starts where the native one did.
  ...saveSt,
  ...natCall(slash),
  // (a list's elements are read here alone: no frame of theirs tells how far it went)
  ...(dry ? [if_(and(gt(rm(RM_LIM), n(0)), gt(v('x'), rm(RM_FAR))), farTo(v('x')))] : []),
  if_(and(v('ok'), not(call('riBarIn', v('start'), add(v('x'), n(2))))), [...(across && verify ? [if_(v('old'), [run('enMoBad')])] : []), run('riKept', v('x')), run('enUnmark', v('k')), ret(n(NAT_KEPT))]),
  let_('e', off(slash, POS)),
  if_(not(v('ok')), [set('e', n(NAT_FAILED))]),
  ...(across ? [
    ...(verify ? [if_(and(v('old'), or(ne(ansAt(6), v('x')), ne(ansAt(7), v('e')))), [run('enMoBad')])] : []),
    // (slash: a call that made a demand answered on another token list)
    let_('dear', sub(v('x'), v('start'))),
    if_(and(ge(v('dear'), n(ANS_MIN)), lt(eng('deepAt'), n(0)), ...(slash < 0 ? [] : [eq(call('enGen'), v('g'))]), or(lt(ansAt(6), v('start')), ge(v('dear'), sub(ansAt(6), ansAt(1))))), [
      ...[...ANS_NEED, v('lv'), v('x'), v('e')].map((x, i) => rmSet(add(v('h'), n(i)), x)),
      ...(verify ? [if_(v('ok'), [run('enMoKind', v('h'), n(KIND_ANS + 1))], [run('enMoKind', v('h'), n(KIND_ANS))])] : []),
    ]),
  ] : []),
  undo('k'),
  ...putSt,
  ret(v('e')),
]);
// The native call again, kept whatever its window (riFrame's strict outcome). What it read past its
// end is a window (riWin), as a passed lookahead's is: a repair there would change the tokens its
// match was decided on (`{ static export type⏎x = 1 }` in TypeScript: the member matched `static
// export type` because `x` follows; a `,` supplied before `x` makes that member no parse).
const riNatKeepOf = (slash: number): Fn => method('riNatKeep', [['r', 'int'], ['bp', 'int']], ['bool'], [
  ...natCall(slash),
  if_(v('ok'), [run('riKept', v('x')), run('riWin', POS, v('x'))]),
  ret(v('ok')),
]);
// Termination T2 (recovering only): the interpreted rd / Pratt frames entered at one position with
// nothing consumed are at most 2N + 2 deep (a strict parse never re-enters a rule there with the
// same state, so a deeper chain is a repair's recursion).
// An interpreted frame of rule r (record rec: an rd rule, or a Pratt rule at minBp), whose native
// call (rule r natively, or at bp nb >= 0) had the outcome nat (riNat).
// A recovering frame that keeps no repair has the strict outcome, which is the native one: it
// matches where the native call matched, ending where it ended. Where no repair was made while it
// ran, the interpretation is the strict parse (every choice in it was decided by strict outcomes).
// Where repairs were made and none is kept, a dropped one (in a candidate that lost, or a
// continuation that failed after it) may have decided a choice the strict parse decides otherwise:
// then, where its outcome is not the native one (matched or not, or another end), the frame is
// undone and the native call is its outcome (riNatKeep; a failure where it failed). `foo⏎(a) => a;`: in the attempt barred at `=>` the call's argument took `a )` with
// `)` skipped, the call then failed at `;`, the Pratt loop ended at `foo`, and ASI before `(` ended
// the statement there: a parse of the rejected text with no repair, a reading no strict parse has.
const ownA = (whole: boolean): Expr[] => (whole ? [v('own')] : []);
const frameOf = (whole: boolean): Expr => ({ k: 'call', fn: 'riFrameIn', args: [v('r'), v('rec'), v('minBp'), v('d'), ...ownA(whole)] });
const riFrameInOf = (whole: boolean): Fn => method('riFrameIn', [['r', 'int'], ['rec', 'int'], ['minBp', 'int'], ['d', 'int'], ...ownP(whole)], ['bool'], [
  if_(eq(T(v('rec')), n(REC_RD)), [ret(call('riRdIn', v('r'), v('rec'), v('d'), ...ownA(whole)))]),
  ret(call('riBpIn', v('r'), v('rec'), v('minBp'), v('d'), ...ownA(whole))),
]);
const riFrameOf = (whole: boolean, slash: number, across: boolean): Fn => { const frame = frameOf(whole); return method('riFrame', [['r', 'int'], ['rec', 'int'], ['minBp', 'int'], ['d', 'int'], ['nb', 'int'], ['nat', 'int'], ...ownP(whole)], ['bool'], [
  if_(eq(rm(RM_REC), n(0)), [ret(frame)]),
  // (an attempt past its steps is given up, riAttempts: by the nesting limit's way out, and no frame runs any more)
  // (KEEP_STEPS. A long flat list takes its steps honestly: the limit rises with the furthest token)
  ...(across ? [if_(ne(rm(RM_LIM), n(0)), [
    if_(gt(POS, rm(RM_FAR)), farTo(POS)),
    if_(gt(int(eng('steps')), rm(RM_LIM)), [
      if_(gt(rm(RM_LIM), n(0)), [rmSet(n(RM_LIM), n(-1)), rmSet(n(RM_FAR), n(INF)), setE('bud', n(0)), setE('room', n(0)), if_(call('enDepIn', n(1)), [])]),
      ret(fls),
    ]),
  ])] : []),
  // the least d a frame entered (RM_LOW: riMemo, where a run's interpreted frames reached RI_LEVELS)
  if_(lt(v('d'), rm(RM_LOW)), [rmSet(n(RM_LOW), v('d'))]),
  let_('p', POS),
  let_('sp', rm(RM_SP)),
  let_('sd', rm(RM_SD)),
  let_('nd', n(1)),
  if_(eq(v('sp'), v('p')), [set('nd', add(v('sd'), n(1)))]),
  if_(gt(v('nd'), add(add(T(n(0)), T(n(0))), n(2))), [ret(fls)]),
  rmSet(n(RM_SP), v('p')), rmSet(n(RM_SD), v('nd')),
  ...saveSt,
  let_('len0', RM_LEN),
  let_('f0', rm(RM_FIRED)),
  let_('k', call('enMark')),
  let_('ok', frame, 'bool'),
  rmSet(n(RM_SP), v('sp')), rmSet(n(RM_SD), v('sd')),
  // (where it ends where the native call did, its tree is kept: the verdict and the extent are the strict ones)
  let_('diff', fls, 'bool'),
  if_(v('ok'), [set('diff', or(lt(v('nat'), n(0)), ne(off(slash, POS), v('nat'))))], [set('diff', ge(v('nat'), n(0)))]),
  if_(and(v('diff'), ne(rm(RM_FIRED), v('f0')), eq(call('riRepN', v('len0'), RM_LEN), n(0))), [
    undo('k'),
    ...putSt,
    set('ok', fls),
    if_(ge(v('nat'), n(0)), [set('ok', call('riNatKeep', v('r'), v('nb')))]),
  ], [run('enUnmark', v('k'))]),
  ret(v('ok')),
]); };
// One attempt at the scope from the position: top-level elements el, each consuming, until the
// position passes upto (one element when upto is the position), or the entry rule over the whole
// input (el < 0).
// whole: the plan has no top-level element (every scope is the whole input), where an entry rule
// that matched short of the end leaves a failure at the token it left: the bar the next attempt
// repairs at (the native entry that stopped there recorded none, so without it no attempt repairs).
const riUnitOf = (whole: boolean, slash: number): Fn => method('riUnit', [['el', 'int'], ['upto', 'int']], ['bool'], [
  if_(lt(v('el'), n(0)), whole ? [
    // The entry rule as riRule takes it (native first, then its frame), the frame the scope's entry (own 1).
    let_('e', T(TR(2))),
    let_('nat', call('riNat', v('e'), n(-1))),
    let_('ok', eq(v('nat'), n(NAT_KEPT)), 'bool'),
    if_(not(v('ok')), [set('ok', call('riFrame', v('e'), T(add(n(2), v('e'))), n(0), n(RI_LEVELS - 1), n(-1), v('nat'), n(1)))]),
    if_(and(v('ok'), ge(call('enPeekKid'), n(0))), [run('riFail', POS), ret(fls)]),
    ret(v('ok')),
  ] : [ret(and(call('riRule', T(TR(2)), n(RI_LEVELS)), lt(call('enPeekKid'), n(0))))]),
  while_(tru, [
    let_('p0', POS),
    if_(not(call('riStep', v('el'), n(RI_LEVELS))), [ret(fls)]),
    let_('p1', POS),
    if_(bin('le', v('p1'), v('p0')), [ret(fls)]),
    if_(gt(off(slash, v('p1')), v('upto')), [ret(tru)]),
  ]),
]);
// The attempts at one scope: attempt 0 strict, each next one with one more bar; whether one matched
// (its nodes and repairs kept; a failed one undone). cap: the bars it places at most.
// From KEEP_AT bars on a scope's attempts keep their outcomes, matches too, and across attempts. In a damaged method body
// (`{` typed before `a( p ) { b; } ...`) the next method is reached by three routes, in the inserted arrow's body, in the
// block after the call and beside that block, and each interpreted every later method again: the work of one attempt doubled per
// method (12 methods and an unfinished call: 1,485,183 steps, kept 16,032). A scope with fewer bars doubles at most 2^4 times and keeps
// failures alone, as before: keeping from two bars on made scopes of 3 to 8 attempts 28 to 38 % dearer (counted, javascript).
// MO_MAX: the memo's most cells where an attempt begins; MO_BIG: a memo past it is given back, not cut, where it starts again
// and at the parse's end (Box3.js with one `{` typed: 176,630 cells).
// A scope whose attempt takes more than KEEP_STEPS interpreted steps keeps them as well: the attempt is given up and run again so, and
// so is a build that takes more, as a picked one (PASS_PICK). No tree depends on it: an attempt gives the same with outcomes kept or not. Few bars
// do not bound an attempt's work (`(a=` 16 times, 2 bars: 3,473,382 steps, kept 3,061); the limit is far above what an attempt at a real
// text takes, since what was done up to it is done again. It grows by 8 (1 << TOKEN_STEPS) with each token the attempt gets past: a list of
// thousands of numbers takes two or three steps a token and nothing twice, and kept (a picked build walks it once per choice around it) six times as many.
const KEEP_AT = 8, KEEP_STEPS = 4096, TOKEN_STEPS = 3, MO_MAX = 1 << 18;
// The memo's generation: a count of its own, so that no two sets of outcomes ever have one number (an attempt's number is given back where it is given up).
const nextGen: Stmt = rmSet(n(RM_GEN), add(rm(RM_GEN), n(1)));
const nextAtt: Stmt[] = [
  rmSet(n(RM_ATT), add(rm(RM_ATT), n(1))),
  if_(gt(sub(rm(RM_ATT), v('a0')), rm(RM_AMAX)), [rmSet(n(RM_AMAX), sub(rm(RM_ATT), v('a0')))]),
  // (the memo holds this attempt's outcomes, or, kept across attempts, those since the last top-level entry matched; past MO_MAX cells it starts again)
  if_(or(eq(rm(RM_KEEP), n(0)), gt(call('enMoLen'), n(MO_MAX))), [nextGen]),
];
const riAttemptsOf = (slash: number, across: boolean, dry: boolean, verify: boolean, deep = (x: Stmt): Stmt[] => (slash < 0 ? [x] : [if_(eq(eng('conf'), n(0)), [x])])): Fn => { const keepOn: Stmt[] = [rmSet(n(RM_KEEP), n(1)), nextGen, set('ps', n(PASS_MEASURE))]; const failed: Stmt[] = [
    if_(ge(eng('deepAt'), n(0)), [...deep(rmSet(n(RM_DEEP), eng('deepAt'))), brk]),
    let_('g', rm(RM_FAIL)),
    let_('f', v('g')),
    if_(and(v('kx'), lt(v('kb'), n(0)), gt(rm(RM_KEPT), v('f'))), [set('f', rm(RM_KEPT))]),
    let_('nb', rm(RM_NB)),
    if_(or(lt(v('f'), n(0)), ge(v('nb'), v('cap')), and(gt(v('nb'), n(0)), bin('le', v('f'), rmAt(add(n(RM_BARS - 1), v('nb')))))), [
      // The attempts stopped (no failure past the last bar). Where a bar was placed from a kept
      // extent, they go back to the first such bar and place the ordinary failure of its attempt
      // there, with kept extents placing no bar from then on: the bars that follow are the ones
      // ordinary failures alone place, so a scope matches wherever it matched without kept extents.
      if_(lt(v('kb'), n(0)), [brk]),
      set('nb', v('kb')), set('f', v('kg')), set('kx', fls), set('kb', n(-1)),
      if_(or(lt(v('f'), n(0)), and(gt(v('nb'), n(0)), bin('le', v('f'), rmAt(add(n(RM_BARS - 1), v('nb')))))), [brk]),
    ], [
      if_(and(lt(v('kb'), n(0)), gt(v('f'), v('g'))), [set('kb', v('nb')), set('kg', v('g'))]),
    ]),
    rmSet(add(n(RM_BARS), v('nb')), v('f')),
    rmSet(n(RM_NB), add(v('nb'), n(1))),
  ]; return method('riAttempts', [['el', 'int'], ['upto', 'int'], ['cap', 'int']], ['bool'], [
  rmSet(n(RM_NB), n(0)),
  let_('a0', rm(RM_ATT)),
  // (kx: kept extents place bars; kb, kg: the first bar placed from one, and the attempt's own failure)
  // One kept bar per chain: once a bar was placed from a kept extent (kb >= 0), the bars after it are the ordinary
  // failures'. A kept extent past that bar is a native frame further on that matched short, not the failure the
  // bar answers: placing it too made a block missing its `}` take in the next copy of the text at every attempt,
  // a chain of up to RM_MAX_BARS attempts over the whole rest (`g(() => { x; );` repeated: 34 attempts per scope).
  let_('kx', tru, 'bool'),
  let_('kb', n(-1)),
  let_('kg', n(-1)),
  // (ps: the pass that runs next)
  ...(across ? [let_('ps', n(PASS_BUILD)), if_(ne(rm(RM_KEEP), n(0)), [set('ps', n(PASS_MEASURE))])] : []),
  while_(tru, [
    ...(across ? [
      // From the attempt with KEEP_AT bars on the outcomes are kept across attempts, and an attempt only decides (RM_PASS): its
      // matches are read back without their nodes, and the attempt that matches is run once more, to build.
      // (the outcomes of the attempts before were kept without their bars: the memo starts again)
      if_(and(ge(rm(RM_NB), n(KEEP_AT)), eq(rm(RM_KEEP), n(0))), keepOn),
      rmSet(n(RM_PASS), v('ps')),
      ...(dry ? [rmSet(n(RM_LIM), n(0)), if_(eq(v('ps'), n(PASS_BUILD)), [rmSet(n(RM_LIM), add(int(eng('steps')), n(KEEP_STEPS))), rmSet(n(RM_FAR), POS)])] : []),
    ] : []),
    rmSet(n(RM_FAIL), n(-1)), rmSet(n(RM_KEPT), n(-1)), rmSet(n(RM_PROBE), n(-1)), rmSet(n(RM_SP), n(-1)), rmSet(n(RM_SD), n(0)),
    ...(across ? [if_(or(eq(rm(RM_KEEP), n(0)), eq(v('ps'), n(PASS_MEASURE))), nextAtt)] : nextAtt),
    let_('k', call('enMark')),
    run('depReset'),
    // (an attempt that went past the nesting limit failed, whatever it matched, and the scope's
    // attempts end: a bar repairs no depth; its fallback's `$error` says so, RM_DEEP)
    let_('ok', and(call('riUnit', v('el'), v('upto')), lt(eng('deepAt'), n(0)), ...(dry ? [ge(rm(RM_LIM), n(0))] : [])), 'bool'),
    if_(across ? and(v('ok'), ne(v('ps'), n(PASS_MEASURE))) : v('ok'), [run('enUnmark', v('k')), ret(tru)]),
    ...(across && verify ? [if_(and(ne(rm(RM_KEEP), n(0)), ne(v('ps'), n(PASS_MEASURE)), ...(dry ? [ge(rm(RM_LIM), n(0))] : [])), [run('enMoBad')])] : []),
    undo('k'),
    // (given up, not failed: the same bars again)
    ...(dry ? [if_(lt(rm(RM_LIM), n(0)), [if_(eq(rm(RM_KEEP), n(0)), [rmSet(n(RM_ATT), sub(rm(RM_ATT), n(1))), ...keepOn], [set('ps', n(PASS_PICK))])])] : []),
    ...(across ? [if_(v('ok'), [set('ps', n(PASS_BUILD))]), if_(and(not(v('ok')), ...(dry ? [ge(rm(RM_LIM), n(0))] : [])), failed)] : failed),
  ]),
  ret(fls),
]); };
// The totality fallback: the token at the position and the ones after it up to the next where a
// top-level entry el parses strictly (one that can begin one: FIRST signature sync, -1 unknown;
// el < 0: every token left) become one `$error` node and its repair. At the end of input: an
// `$error` node with no children.
// The scope's attempts went past the nesting limit (RM_DEEP): the node's repair is DK_DEEP; each
// probe is a strict parse of its own (the count reset), and one that went past the limit matched nothing.
// Probes past the limit are not repeated over the same text: a probe that went past the limit at token d (its
// first entry past the limit began there) is followed by the next probe after d; in a DEEP node, a probe that
// failed is followed by the next one at the last token it examined (the token its failure looked at may begin an
// element). A probe from every token of a 100,000-level
// operator ladder descended ~3,000 tokens to the limit (~1,600x a normal parse's work per token), and near the
// innermost level each one that fails walks the rest of the nesting (deepslow NOTES.md); now every probe starts
// on tokens no earlier one examined, so the skip is linear in its tokens.
// Invariant: the node begins at the position (for DEEP, the first token of the scope whose attempts went past the
// limit) and ends at a probed token where el parses strictly within the limit. Only text past the limit changes:
// elsewhere no probe goes past it and a SKIP node probes every token as before.
const riSkipOf = (slash: number): Fn => method('riSkip', [['el', 'int'], ['sync', 'int']], [], [
  let_('p0', POS),
  let_('c', call('enSh')),
  let_('kind', n(DK_SKIP)),
  if_(ge(rm(RM_DEEP), n(0)), [set('kind', n(DK_DEEP)), rmSet(n(RM_DEEP), n(-1))]),
  if_(lt(call('enPeekKid'), n(0)), [run('riRepNode', T(TR(0)), n(DK_SKIP), n(0)), ret()]),
  run('enLeafKid'),
  while_(ge(call('enPeekKid'), n(0)), [
    let_('e', n(-1)),
    if_(and(ge(v('el'), n(0)), or(lt(v('sync'), n(0)), call('riSig', v('sync')))), [
      let_('p1', POS),
      let_('k', call('enMark')),
      ...lookAside(slash),
      run('depReset'),
      let_('ok', call('riStep', v('el'), n(0)), 'bool'),
      let_('p2', POS),
      // (undone first: the extent is then an index of the tokens the skip goes on with)
      undo('k'),
      ...lookFold(slash),
      set('e', eng('deepAt')),
      if_(and(v('ok'), gt(v('p2'), v('p1')), lt(v('e'), n(0))), [brk]),
      // (x: one past the last token examined; one that looked at the end of input examined the last token)
      if_(gt(v('x'), TOK_N), [set('x', TOK_N)]),
      if_(and(eq(v('kind'), n(DK_DEEP)), gt(sub(v('x'), n(2)), v('e'))), [set('e', sub(v('x'), n(2)))]),
    ]),
    run('enLeafKid'),
    while_(and(le(POS, v('e')), ge(call('enPeekKid'), n(0))), [run('enLeafKid')]),
  ]),
  run('riErrNode', v('c'), v('p0'), v('kind')),
]);
// The total parse from the first token: the entry rule's node over every top-level entry (each
// parsed by its attempts, or skipped), or over the whole input; its repairs in the repair memory
// from RM_DIAGS. Look-back: an entry whose attempts all fail may follow one that ended early (an
// optional part of it failed where the error is: `try {} catch (e) { … finally {}`), so before the
// fallback the attempts run again from the previous entry's start (kept by the mark kp), over the
// entries up to past the failing one; if those fail too, the previous entry is parsed again as it
// was (riIter, else its attempts) and the fallback skips from the failing one.
// An entry is first tried as ONE native iteration (riIter): in a document's parse in its recording
// form (enIter: it adopts the entry's old row or makes its row), elsewhere the element el natively
// (riStep at depth 0, as riSkip's probe; its steps not counted, as enIter counts none). That is
// attempt 0 of riAttempts when it matches (no bar: no repair fires, every frame of the strict
// interpreter keeps its native match, riNat), counted as one attempt; when it does not, riAttempts
// runs as it would have. Without it a total parse interpreted every entry of a rejected text (a file
// of `x;` statements and one stray `}`: about 84 calls per token in javascript and 137 in typescript,
// a strict parse 17.5 and 15: strayclose NOTES.md).
// (k: the mark riTotal took before it; an iteration that matched nothing, or went past the nesting
// limit whatever it consumed, is undone to k)
const riIter = method('riIter', [['el', 'int'], ['p', 'int'], ['k', 'int']], ['bool'], [
  run('depReset'),
  let_('r', call('enIter', v('p'))),
  if_(lt(v('r'), n(0)), [
    let_('st', int(eng('steps'))),
    let_('ok', and(call('riStep', v('el'), n(0)), gt(POS, v('p'))), 'bool'),
    setE('steps', v('st')),
    if_(not(v('ok')), [run('enReset', v('k')), ret(fls)]),
    set('r', n(1)),
  ]),
  if_(eq(v('r'), n(0)), [ret(fls)]),
  if_(ge(eng('deepAt'), n(0)), [run('enReset', v('k')), ret(fls)]),
  rmSet(n(RM_ATT), add(rm(RM_ATT), n(1))),
  ret(tru),
]);
// The scan base (RM_WB: the records from RM_DIAGS that no window scan reads again, counted in cells): top-level entry p
// committed, whose attempts began with the repair memory at length l. Every later read of a record is at a token at or
// after p (the next entries start after it; the look-back re-parses from p at the earliest), and every later cut is to
// a length at or after l (the look-back resets to p's mark). So a record below l that no test at a token q >= p reads
// is dead for the rest of the parse: a repair (kind < RK_WIN), a lookahead window ending at or before p, a token-set
// test at a token before p. The base passes the dead records from where it is, up to the first one still live (the
// readers keep their order): every window scan (riInWin, riWinOk, riErrTok, riMoFind, riMoKeep) starts there, and walks
// the records of the entries a read can still reach instead of every repair of the parse so far
// (scanbase NOTES.md "Argument").
const riWbAdvOf = (slash: number): Fn => method('riWbAdv', [['p', 'int'], ['l', 'int']], [], [
  let_('i', add(n(RM_DIAGS), rm(RM_WB))),
  while_(lt(v('i'), v('l')), [
    bump('scanned'),
    let_('kd', rmAt(v('i'))),
    if_(eq(v('kd'), n(RK_WIN)), [if_(winPast(slash, v('i'), v('p')), [brk])]),
    if_(gt(v('kd'), n(RK_WIN)), [if_(ge(rmAt(add(v('i'), n(1))), v('p')), [brk])]),
    inc('i', n(3)),
  ]),
  rmSet(n(RM_WB), sub(v('i'), n(RM_DIAGS))),
]);
const riTotalOf = (slash: number, across: boolean, dry: boolean, verify: boolean): Fn => method('riTotal', [], [], [
  rmSet(n(RM_REC), n(1)),
  rmSet(n(RM_ATT), n(0)),
  ...(across ? [rmSet(n(RM_KEEP), n(0)), rmSet(n(RM_PASS), n(PASS_BUILD)), ...(dry ? [rmSet(n(RM_LIM), n(0))] : [])] : []),
  ...(verify ? [rmSet(n(RM_CHECK), n(0))] : []),
  rmSet(n(RM_DEEP), n(-1)),
  let_('entry', T(TR(2))),
  let_('el', R(TR(3))),
  let_('sync', R(TR(4))),
  let_('sb', call('enSh')),
  if_(lt(v('el'), n(0)), [
    if_(not(call('riAttempts', n(-1), n(0), n(RM_MAX_BARS))), [run('riSkip', n(-1), n(-1)), run('enWin', v('entry'), v('sb'), n(0), v('sb'))]),
  ], [
    let_('pp', n(-1)),
    // (cap: the bars the next scope's attempts place at most; run: the entries in a row that matched without one)
    let_('cap', n(RM_MAX_BARS)),
    let_('run', n(0)),
    while_(ge(call('enPeekKid'), n(0)), [
      let_('p', POS),
      let_('k', call('enMark')),
      rmSet(n(RM_DEEP), n(-1)),
      let_('l', RM_LEN),
      let_('it', call('riIter', v('el'), v('p'), v('k')), 'bool'),
      if_(v('it'), [inc('run'), if_(ge(v('run'), n(RM_CLEAN)), [set('cap', n(RM_MAX_BARS))])], [set('run', n(0))]),
      if_(or(v('it'), call('riAttempts', v('el'), off(slash, v('p')), v('cap'))), [
        if_(ge(v('pp'), n(0)), [run('enMarkDrop', n(0))]),
        set('pp', v('p')),
        run('riWbAdv', v('p'), v('l')),
        ...(across ? [rmSet(n(RM_KEEP), n(0))] : []),
      ], [
        run('enUnmark', v('k')),
        if_(ge(rm(RM_NB), v('cap')), [set('cap', n(RM_AFTER_BARS))]),
        let_('ok', fls, 'bool'),
        if_(ge(v('pp'), n(0)), [
          // (up: the reset to the unit before undoes the demands that unit made, and p is an index of the tokens with them)
          let_('up', off(slash, v('p'))),
          run('enReset', n(0)),
          set('ok', call('riAttempts', v('el'), v('up'), v('cap'))),
          // (it matched before, so it matches again: natively when attempt 0 matched it, riIter)
          if_(not(v('ok')), [setE('pos', v('pp')), if_(not(call('riIter', v('el'), v('pp'), n(0))), [if_(not(call('riAttempts', v('el'), off(slash, v('pp')), n(RM_MAX_BARS))), [])])]),
          run('enUnmark', n(0)),
        ]),
        if_(not(v('ok')), [run('riSkip', v('el'), v('sync'))]),
        set('pp', n(-1)),
      ]),
    ]),
    if_(ge(v('pp'), n(0)), [run('enUnmark', n(0))]),
    run('enWin', v('entry'), v('sb'), n(0), v('sb')),
  ]),
  run('riWinDrop'),
  if_(gt(call('enMoLen'), n(MO_BIG)), [run('enMoFree')]),
  rmSet(n(RM_REC), n(0)),
]);
// A repair's diagnostic (kind, t, arg as riErrNode / riRepNode recorded them): a skip spans its
// tokens [t, arg); a zero-width repair (a missing literal, token or operand; a skip at the end of
// input, arg 0: a skip ends past its first token) is at its node's offset t. arg is an int, not an index: a supplied
// end tag records -1 - q there (riMkEnd).
const repairDiagOf = (cooked: boolean, mk: MkIds | null, diag = diagOf(mk !== null)): Fn => ({
  name: 'repairDiag',
  doc: '',
  params: [{ name: 'toks', ty: 'toks' }, { name: 'kind', ty: 'int' }, { name: 't', ty: 'idx' }, { name: 'arg', ty: 'int' }],
  ret: ['rec_Diag'],
  body: [
    // A supplied end tag (riMkEnd): a missing literal whose arg is -1 - q, q the index of the start tag's name token:
    // the diagnostic names the region's tagOpen and the name's range (txtOff / txtEnd).
    // (a name of several tokens: from the token after the tag's opener, or after a closeMarker skipped there: `</a>` where
    // an element is due reads as `<a>`; a skip with such an arg: a wrong name, t its last token, at its range: riEndName)
    ...(mk !== null && mk.back >= 0 ? [if_(and(or(eq(v('kind'), n(DK_MISS_LIT)), eq(v('kind'), n(DK_SKIP))), lt(v('arg'), n(0))), [
      { k: 'let', name: 'q', ty: 'idx', init: sub(n(-1), v('arg')) }, { k: 'let', name: 'a', ty: 'idx', init: v('q') },
      while_(mk.marker < 0 ? ne(tokId(sub(v('a'), n(1)), 'lid'), n(mk.open)) : and(ne(tokId(sub(v('a'), n(1)), 'lid'), n(mk.open)), ne(tokId(sub(v('a'), n(1)), 'lid'), n(mk.marker))), [set('a', sub(v('a'), n(1)))]),
      let_('o', v('t')), let_('e', v('t')),
      if_(eq(v('kind'), n(DK_SKIP)), [
        { k: 'let', name: 'z', ty: 'idx', init: v('t') },
        while_(ne(tokId(sub(v('z'), n(1)), 'kid'), n(mk.back)), [set('z', sub(v('z'), n(1)))]),
        set('o', tok(v('z'), 'off')), set('e', tok(v('t'), 'end')),
      ]),
      ret(diag(n(DK_MISS_LIT), v('o'), v('e'), n(-1), n(-1), n(mk.open), tok(v('a'), 'off'), tok(v('q'), 'end'))),
    ])] : []),
    if_(or(eq(v('kind'), n(DK_SKIP)), eq(v('kind'), n(DK_DEEP))), [
      if_(gt(v('arg'), n(0)), [
        // Named by the first token with a width, the skip's or after it (a zero-width token has no
        // text to show); with none, the tokens end there: the end-of-input wording (arg = off).
        { k: 'let', name: 'i', ty: 'idx', init: v('t') },
        while_(and(lt(v('i'), { k: 'len', e: v('toks') }), bin('le', tok(v('i'), 'end'), tok(v('i'), 'off'))), [inc('i')]),
        let_('a', tok(v('t'), 'off')),
        if_(lt(v('i'), { k: 'len', e: v('toks') }), [set('a', tok(v('i'), 'end'))]),
        ret(diag(v('kind'), tok(v('t'), 'off'), tok(sub(v('arg'), n(1)), 'end'), n(-1), n(-1), v('a'))),
      ]),
      ret(diag(v('kind'), v('t'), v('t'), n(-1), n(-1), v('t'))),
    ]),
    // A template piece's invalid escape (riTplPiece, riTpl): t is the backslash's offset.
    ...(cooked ? [if_(eq(v('kind'), n(DK_BADESC)), [ret(diag(v('kind'), v('t'), add(v('t'), n(1)), n(-1), n(-1), v('arg')))])] : []),
    ...(mk !== null && mk.back < 0 ? [if_(and(eq(v('kind'), n(DK_MISS_LIT)), lt(v('arg'), n(0))), [ret(diag(v('kind'), v('t'), v('t'), n(-1), n(-1), n(mk.open), tok(sub(n(-1), v('arg')), 'off'), tok(sub(n(-1), v('arg')), 'end')))])] : []),
    ret(diag(v('kind'), v('t'), v('t'), n(-1), n(-1), v('arg'))),
  ],
});

// ── The memo of interpreted rule entries (recovering) ──
// An attempt re-enters one rule at one position many times (a statement at a damaged copy's start is
// reached by every route through the copies before it: the work doubled per copy). While recovering
// every interpreted rule entry (riRule, d > 0) is riMemo's: a FAILURE that left the parse as it found
// it (position, children, repair memory, reuse table) is kept under the key of the state it ran in,
// and the same key met again in the attempt reads the failure back instead of running the rule.
// Measure, then build (RecoveryTables.measure): a longest match whose two candidates both enter one
// rule N at one position (RdRule.pick, a pair of grammar-analysis.ts reenteredSites) interprets N
// twice, and N holds the same frame again: on a repair's path the steps double per nesting level
// (yaml's `[ [ [ x` with the closers missing). The strict run asks the native pick (enPick); a
// recovering run cannot (a repair can change the winner), so, where at least two candidates' guards
// admit the token, it MEASURES: each admitted candidate interpreted under a mark and undone, keeping
// where it ended and how many repairs it made; the winner is the one riCand keeps (the farthest end,
// then fewer repairs, then the one declared first); then it BUILDS: the winner alone, interpreted for
// real, so its tree and repairs are an interpretation's and only the choice rests on the measurement.
// Inside a measure pass (nothing it builds is kept) a rule of ParserIR.memo keeps EVERY outcome, a
// match too, read back only inside a measure pass. From KEEP_AT bars on (riAttempts) an attempt is such a pass too: it
// only decides, every rule and Pratt operand keeps every outcome with the bars it read, for the attempts after it as
// well, and the attempt that matches is run once more to build.
// The memo, an int list of the engine's (enMo*; cut, not made again, per parse): MO_ATT the generation (RM_GEN) it
// holds outcomes of (another one: the entries are cut, riMoAtt), MO_DEPTH the measure passes open, MO_LOG the log2 of
// its number of heads, then the heads (two cells each: the attempt that wrote it and its chain's first entry; a head of
// another attempt is empty), then the entries (riMoKeep). An attempt keeps tens of entries (javascript,
// 32 copies of `if (x { y(); }`: at most 2,733 cells), so 64 heads keep the chains short.
const MO_ATT = 0, MO_DEPTH = 1, MO_LOG = 2, MO_HEADS = 3, MO_LOG1 = 6, MO_LOG2 = 10, MO_BIG = 4096;
// An entry's cells: the next entry of its chain; the key's scalars (riMemo); the number of open
// containers (markup) and of open windows; the containers, then the windows (three cells each); then
// the outcome (MO_* from the outcome's start).
const ME_NEXT = 0, ME_R = 1, ME_P = 2, ME_TN = 3, ME_PROBE = 4, ME_SD = 5, ME_CTX = 6, ME_MK = 7, ME_NS = 8, ME_NW = 9, ME_BP = 10, ME_KEY = 11;
// The outcome: 1 matched (kept in a measure pass only), 0 failed and left the parse as it found it, 2
// failed otherwise (a measure pass only); where it ended; its farthest failure; its examined extent
// (from 0); the context word and the element-name register it left; MO_REACH: the levels of the
// nesting limit the run reached below the rule's entry (an upper bound, in DEPTH_QUANT steps: riMemo;
// the entry is read back only where that many levels are left); the number of its repair-memory
// cells; its farthest kept extent (riKept: RM_KEPT from nothing); its repair-memory cells.
// MO_FLOOR: how far its interpreted frames went below the entry (RI_LEVELS): 0, none was entered (a
// native match: it holds at any d); u >= 1, the frames
// below it, when none reached d = 0 (the entry is read back at any d > u: interpreted the same), else
// -d (a frame at d = 0 ran its calls natively: read back only at the same d).
const MO_OK = 0, MO_END = 1, MO_FAIL = 2, MO_LOOK = 3, MO_CTX = 4, MO_MK = 5, MO_REACH = 6, MO_FLOOR = 7, MO_NC = 8, MO_KEPT = 9, MO_ST = 10, MO_FIRED = 11, MO_NBAR = 12, MO_BARF = 13, MO_CELLS = 14;
const mo = (i: Expr): Expr => call('enMo', i);
const moPush = (x: Expr): Stmt => run('enMoSet', call('enMoLen'), x);
// The low two bits of a record's predictive cell (4 more: a rule of ParserIR.memo).
const low2 = (c: Expr): Expr => sub(c, bin('shl', bin('shr', c, n(2)), n(2)));
// The outcome's first cell of entry e.
const outAt = (e: Expr): Expr => add(add(add(e, n(ME_KEY)), mo(add(e, n(ME_NS)))), add(add(mo(add(e, n(ME_NW))), mo(add(e, n(ME_NW)))), mo(add(e, n(ME_NW)))));
// The engine's memo list: its cell i, set (i at the length: one more cell), its length, cut back to
// n; the token list's length (a re-bind's capped operand reads a shorter one: rebind-family.ts).
const MEMO_EXTERNS: Fn[] = [extR('enMo', [['i', 'int']], ['int']), ext('enMoSet', [['i', 'int'], ['v', 'int']]), extR('enMoLen', [], ['int']), ext('enMoCut', [['n', 'int']]), ext('enMoFree', [])];
// The verifying emission's (EmitOptions.recovery 'verify'): a kept outcome that its rule,
// interpreted again, does not give (throws / panics).
// enMoKind: an outcome of kind k (MEMO_KINDS) was stored at i (an entry of the memo, or an answer's slot); enMoHit: the one at i was read back. A kind that is
// stored and never read back is a fault no comparison can find (the gate counts them): a native match was stored under a key nothing looked up.
const VERIFY_EXTERNS: Fn[] = [ext('enMoBad', []), ext('enMoKind', [['i', 'int'], ['k', 'int']]), ext('enMoHit', [['i', 'int']])];
// A memo outcome's kind: MO_OK's 0..2, and 3 more where no frame was entered, 6 where one reached d = 0; an answer's: failed, undone at a bar.
export const KIND_ANS = 9, MEMO_KINDS = ['failed', 'matched', 'failed after a move', 'failed, no frame', 'matched, no frame', 'failed after a move, no frame', 'failed, at one level', 'matched, at one level', 'failed after a move, at one level', 'native: failed', 'native: matched, a bar in it'];
// The memo holds this attempt's outcomes: its heads made at the parse's first use, its entries cut
// when the attempt changed.
const riMoAtt = method('riMoAtt', [], [], [
  let_('att', rm(RM_GEN)),
  // (kept across attempts, the entries are many more: more heads)
  let_('lg', n(MO_LOG1)),
  if_(ne(rm(RM_KEEP), n(0)), [set('lg', n(MO_LOG2))]),
  if_(and(gt(call('enMoLen'), n(0)), or(lt(mo(n(MO_LOG)), v('lg')), and(ne(mo(n(MO_ATT)), v('att')), gt(call('enMoLen'), n(MO_BIG))))), [run('enMoFree')]),
  if_(eq(call('enMoLen'), n(0)), [
    moPush(v('att')), moPush(n(0)), moPush(v('lg')),
    let_('i', n(0)),
    while_(lt(v('i'), bin('shl', n(2), v('lg'))), [moPush(n(-1)), inc('i')]),
    ret(),
  ]),
  if_(ne(mo(n(MO_ATT)), v('att')), [
    run('enMoSet', n(MO_ATT), v('att')), run('enMoSet', n(MO_DEPTH), n(0)),
    run('enMoCut', add(n(MO_HEADS), bin('shl', n(2), mo(n(MO_LOG))))),
  ]),
]);
// A measure pass opens.
const riMoOpen = method('riMoOpen', [], [], [
  run('riMoAtt'),
  run('enMoSet', n(MO_DEPTH), add(mo(n(MO_DEPTH)), n(1))),
]);
// The head cell of rule r's entries at token p: (2p + 65r) mod MO_NB, two cells each.
// (across: x, the rest of the key's scalars that tell entries of one rule and place apart (headX))
const riMoHeadOf = (across: boolean): Fn => ({ ...method('riMoHead', [['p', 'int'], ['r', 'int'], ...(across ? [['x', 'int'] as [string, Ty0]] : [])], ['int'], [
  let_('h', add(add(v('p'), v('p')), add(bin('shl', v('r'), n(6)), v('r')))),
  ...(across ? [set('h', add(v('h'), v('x')))] : []),
  let_('b', sub(v('h'), bin('shl', bin('shr', v('h'), mo(n(MO_LOG))), mo(n(MO_LOG))))),
  ret(add(n(MO_HEADS), add(v('b'), v('b')))),
]), reads: true });
// Kept across attempts, one rule at one place has dozens of entries, and a lookup that finds none compares them all: what the lookup
// knows goes into the head. The context word, the demand and the operand's power or word; and, for an outcome that holds at one level
// only (MO_FLOOR < 0), the level: such entries have a chain of their own, which riMoFind walks second. (An unfinished tag in a TSX
// file of 970 tokens: 23,455 lookups in vain compared 37 entries each, 30.3 M operations; with the head 18.8 M, without the memo 19.8 M.)
const headX = add(add(bin('shl', v('cx'), n(3)), bin('shl', v('cx'), n(7))), add(add(bin('shl', v('sd'), n(4)), bin('shl', v('pr'), n(8))), add(bin('shl', v('bp'), n(2)), bin('shl', v('bp'), n(5)))));
// (an odd factor, 137: the heads are a power of two)
const levelX = (d: Expr): Expr => add(add(add(bin('shl', d, n(7)), bin('shl', d, n(3))), d), n(77));
// Rule record rec's frame at the position, recovering and marked (predictive 2): the index of its
// winner, measured (-1: none matched), or -2 when fewer than two candidates' guards admit the token
// (the frame tries them as before).
const riMeasureOf = (slash: number): Fn => method('riMeasure', [['rec', 'int'], ['d', 'int']], ['int'], [
  let_('na', at(v('rec'), 2)),
  let_('adm', n(0)),
  ...keyLocals,
  let_('i', n(0)),
  while_(lt(v('i'), v('na')), [
    let_('a0', add(add(v('rec'), n(3)), alt3(v('i')))),
    if_(and(not(keyOut(at(v('a0'), 2))), eq(call('riGuardIn', atR(v('a0'), 0)), n(0))), [inc('adm')]),
    inc('i'),
  ]),
  if_(lt(v('adm'), n(2)), [ret(n(-2))]),
  run('riMoOpen'),
  let_('save', POS),
  let_('h0', RM_LEN),
  let_('bi', n(-1)),
  let_('be', off(slash, v('save'))),
  let_('bn', n(0)),
  set('i', n(0)),
  while_(lt(v('i'), v('na')), [
    let_('a', add(add(v('rec'), n(3)), alt3(v('i')))),
    // (riGuard records where a guard refused, as the frame's candidate does; a key the token lacks, once)
    if_(keyOut(at(v('a'), 2)), riKeyFail(v('save')), [if_(call('riGuard', atR(v('a'), 0)), [
      let_('k', call('enMark')),
      if_(call('riList', atR(v('a'), 1), v('d')), [
        let_('e', off(slash, POS)),
        let_('nr', call('riRepN', v('h0'), RM_LEN)),
        // (riCand's rule)
        if_(or(gt(v('e'), v('be')), and(eq(v('e'), v('be')), ge(v('bi'), n(0)), lt(v('nr'), v('bn')))), [set('bi', v('i')), set('be', v('e')), set('bn', v('nr'))]),
      ]),
      undo('k'),
    ])]),
    inc('i'),
  ]),
  run('enMoSet', n(MO_DEPTH), sub(mo(n(MO_DEPTH)), n(1))),
  ret(v('bi')),
]);
// Whether repair-memory cell i is a window open at token p: one a read inside a rule entered at p can
// meet (riWinOk, riSupLit and riErrTok read the windows at a token at or after the rule's start).
const riMoWinOf = (slash: number): Fn => method('riMoWin', [['i', 'int'], ['p', 'int']], ['bool'], [
  let_('kd', rmAt(v('i'))),
  if_(eq(v('kd'), n(RK_WIN)), [ret(winPast(slash, v('i'), v('p')))]),
  ret(and(gt(v('kd'), n(RK_WIN)), ge(rmAt(add(v('i'), n(1))), v('p')))),
]);
// The window at repair-memory cell i equals the one whose cell x (0..2) is c(x).
const winEq = (c: (x: number) => Expr): Expr => and(eq(c(0), rmAt(v('i'))), eq(c(1), rmAt(add(v('i'), n(1)))), eq(c(2), rmAt(add(v('i'), n(2)))));
// Whether the window at cell i stands in the memory before i already.
const riWinDup = method('riWinDup', [['i', 'int']], ['bool'], [
  let_('w', add(n(RM_DIAGS), rm(RM_WB))),
  while_(lt(v('w'), v('i')), [bump('scanned'), if_(winEq((x) => rmAt(add(v('w'), n(x)))), [ret(tru)]), inc('w', n(3))]),
  ret(fls),
]);
// The key of rule r entered at token p (riMemo computes its scalars) is every input of the rule's
// interpretation that it does not set itself (recmemo NOTES.md "Key derivation"):
//   r, p       the record, and the position every peek, match, guard and native call reads from;
//   tn         the token list's length (a re-bind's capped operand reads a shorter list);
//   probe      RM_PROBE as riNear reads it: every token it is asked about is at p - 1 or later (the
//              NUD's own repair reads the token before it), so a probe before p - 1 is one value;
//   sd         RM_SD when RM_SP is p (riFrame's termination T2 counts the frames entered at p), else 0;
//   ctx        the context word (`ctx`): wordIs, ctxWord, riGuardIn, riCtxArg, the native calls;
//   mk         (slash) the state of the log of demands, which the token stream is a function of;
//              (markup) the element-name register (`mk`) and the open containers (riMkOpenIs,
//              riMkEnd read them all);
//   attempt    RM_ATT (the memo holds one attempt's: riMoAtt): its bars, read by riBarIn;
//   windows    the repair memory's windows open at p (riMoWin): riWinOk, riSupLit, riInWin
//              and riErrTok read windows at tokens from p on, and riErrTok copies each different token-set window once. As a set (riWinDup): a window
//              only refuses, so the order they were left in and how often each was say nothing. Compared as lists, two readings of the text
//              before p never met in one key though they leave the same windows, and the work doubled with them (`(a:` nested: 81 states, 11 sets);
// Not keys: d (read only as d <= 0, where a call runs natively: an entry carries how far its frames
// went, MO_FLOOR, and is read back only at a d where they go the same: riMoFloorOk); the repairs and windows not open at p (no read inside the
// rule reaches them: riRepN and riRmDrop start at the rule's own frames' cells); RM_FAIL (only
// riTailOk reads it, in the scope's entry, own >= 1, never a frame riRule enters); the capped flag,
// form and tail (each read follows the write of a Pratt call inside the rule, and after a failure no
// caller reads them before they are written again); the examined extent (every read of it is
// relative: riNat, the lookahead step, riKidBefore and riWideFrom set it and take the maximum back).
// `any`: an entry kept inside a measure pass (a match, or a failure that moved the parse) is read back
// only inside one; a failure that left the parse as it found it, anywhere in the attempt.
// What is read of the state an operand that matched leaves beside its node (ok; a Pratt rule), as one int fg: capped, and its form where it
// was entered at a power (bp >= 0). The rest is read by nobody: a node's tail, and the form of an arm that ends in a rule, are the
// table's; no other rule caps an arm (parser-ir.ts endsInOperand); a failed operand's state goes with it. That rest differs from call to
// call (a native call that reads its own memo does not set it), so it is neither kept nor compared.
const prattWord = (ok: Expr): Stmt[] => [
  let_('fg', n(0)),
  if_(and(ok, ne(T(T(add(n(2), v('r')))), n(REC_RD))), [
    if_(ge(v('bp'), n(0)), [set('fg', add(int(eng('form')), int(eng('form'))))]),
    if_(eng('capped'), [inc('fg')]),
  ]),
];
const keyPs: [string, Ty0][] = [['r', 'int'], ['p', 'int'], ['tn', 'int'], ['pr', 'int'], ['sd', 'int'], ['cx', 'int'], ['mk', 'int'], ['bp', 'int']];
const keyArgs = keyPs.map(([k]) => v(k));
// A lookup's chains (e: the entry it is at): the one of its head, and, kept across attempts, the one of the outcomes that hold at level d only.
const riMoChains = (across: boolean, walk: Stmt[]): Stmt[] => (across ? [
  let_('ln', RM_LEN),
  let_('t', n(0)),
  while_(lt(v('t'), n(2)), [
    let_('x', headX),
    if_(gt(v('t'), n(0)), [set('x', add(v('x'), levelX(v('d'))))]),
    let_('hc', call('riMoHead', v('p'), v('r'), v('x'))),
    let_('e', n(-1)),
    if_(eq(mo(v('hc')), rm(RM_GEN)), [set('e', mo(add(v('hc'), n(1))))]),
    ...walk,
    inc('t'),
    if_(eq(rm(RM_KEEP), n(0)), [set('t', n(2))]),
  ]),
] : [
  let_('hc', call('riMoHead', v('p'), v('r'))),
  if_(ne(mo(v('hc')), rm(RM_GEN)), [ret(n(-1))]),
  let_('ln', RM_LEN),
  let_('e', mo(add(v('hc'), n(1)))),
  ...walk,
]);
const riMoFindOf = (markup: boolean, across: boolean): Fn => method('riMoFind', [...keyPs, ['any', 'bool'], ['d', 'int']], ['int'], [
  ...riMoChains(across, [while_(ge(v('e'), n(0)), [
    if_(and(eq(mo(add(v('e'), n(ME_R))), v('r')), eq(mo(add(v('e'), n(ME_P))), v('p')), eq(mo(add(v('e'), n(ME_TN))), v('tn')), eq(mo(add(v('e'), n(ME_PROBE))), v('pr')),
      eq(mo(add(v('e'), n(ME_SD))), v('sd')), eq(mo(add(v('e'), n(ME_CTX))), v('cx')), eq(mo(add(v('e'), n(ME_MK))), v('mk')), eq(mo(add(v('e'), n(ME_BP))), v('bp')), or(v('any'), eq(mo(outAt(v('e'))), n(0))),
      bin('le', mo(add(outAt(v('e')), n(MO_REACH))), add(eng('bud'), eng('room'))),
      call('riMoFloorOk', mo(add(outAt(v('e')), n(MO_FLOOR))), v('d'))), [
      let_('ns', mo(add(v('e'), n(ME_NS)))),
      let_('same', across ? or(eq(rm(RM_KEEP), n(0)), call('riMoBarsSame', v('e'), v('p'))) : tru, 'bool'),
      ...(markup ? [
        set('same', across ? and(v('same'), eq(v('ns'), MK_N)) : eq(v('ns'), MK_N)),
        let_('q', n(0)),
        while_(and(v('same'), lt(v('q'), v('ns'))), [set('same', eq(mo(add(add(v('e'), n(ME_KEY)), v('q'))), mkAt(v('q')))), inc('q')]),
      ] : []),
      let_('nw', mo(add(v('e'), n(ME_NW)))),
      let_('j', n(0)),
      let_('i', add(n(RM_DIAGS), rm(RM_WB))),
      while_(and(v('same'), lt(add(v('i'), n(2)), v('ln'))), [
        bump('scanned'),
        if_(call('riMoWin', v('i'), v('p')), [
          let_('w', add(add(v('e'), n(ME_KEY)), v('ns'))),
          let_('u', add(v('w'), add(add(v('nw'), v('nw')), v('nw')))),
          while_(and(lt(v('w'), v('u')), not(winEq((x) => mo(add(v('w'), n(x)))))), [bump('scanned'), inc('w', n(3))]),
          set('same', lt(v('w'), v('u'))),
          if_(and(v('same'), not(call('riWinDup', v('i')))), [inc('j')]),
        ]),
        inc('i', n(3)),
      ]),
      if_(and(v('same'), eq(v('j'), v('nw'))), [ret(v('e'))]),
    ]),
    set('e', mo(add(v('e'), n(ME_NEXT)))),
  ])]),
  ret(n(-1)),
]);
// Whether an entry whose frames went fl below it (MO_FLOOR) is read back at d: interpreted the same.
const riMoFloorOk = method('riMoFloorOk', [['fl', 'int'], ['d', 'int']], ['bool'], [
  if_(lt(v('fl'), n(0)), [ret(eq(v('d'), sub(n(0), v('fl'))))]),
  ret(gt(v('d'), v('fl'))),
]);
// Rule r entered at p under the key's scalars gave outcome st (MO_OK), ending at the position, with
// the farthest failure f, the examined extent lk and the kept extent kf (from nothing), its repairs and windows the
// cells from len0: kept, first in its chain.
const riMoKeepOf = (markup: boolean, across: boolean): Fn => method('riMoKeep', [...keyPs, ['len0', 'int'], ['st', 'int'], ['f', 'int'], ['lk', 'int'], ['h', 'int'], ['fl', 'int'], ['kf', 'int'], ['fd', 'int']], [], [
  let_('e', call('enMoLen')),
  ...(across ? [let_('x', headX), if_(and(ne(rm(RM_KEEP), n(0)), lt(v('fl'), n(0))), [set('x', add(v('x'), levelX(sub(n(0), v('fl')))))])] : []),
  let_('hc', call('riMoHead', v('p'), v('r'), ...(across ? [v('x')] : []))),
  let_('nx', n(-1)),
  if_(eq(mo(v('hc')), rm(RM_GEN)), [set('nx', mo(add(v('hc'), n(1))))]),
  let_('ns', n(0)),
  ...(markup ? [set('ns', MK_N)] : []),
  moPush(v('nx')), moPush(v('r')), moPush(v('p')), moPush(v('tn')), moPush(v('pr')), moPush(v('sd')), moPush(v('cx')), moPush(v('mk')), moPush(v('ns')), moPush(n(0)), moPush(v('bp')),
  ...(markup ? [let_('q', n(0)), while_(lt(v('q'), v('ns')), [moPush(mkAt(v('q'))), inc('q')])] : []),
  let_('nw', n(0)),
  let_('i', add(n(RM_DIAGS), rm(RM_WB))),
  while_(lt(add(v('i'), n(2)), v('len0')), [
    bump('scanned'),
    if_(and(call('riMoWin', v('i'), v('p')), not(call('riWinDup', v('i')))), [moPush(rmAt(v('i'))), moPush(rmAt(add(v('i'), n(1)))), moPush(rmAt(add(v('i'), n(2)))), inc('nw')]),
    inc('i', n(3)),
  ]),
  run('enMoSet', add(v('e'), n(ME_NW)), v('nw')),
  let_('cx1', int(eng('ctx'))),
  let_('mk1', markup ? int(eng('mk')) : n(0)),
  moPush(v('st')), moPush(POS), moPush(v('f')), moPush(v('lk')), moPush(v('cx1')), moPush(v('mk1')), moPush(v('h')), moPush(v('fl')),
  let_('ln', RM_LEN),
  moPush(sub(v('ln'), v('len0'))),
  moPush(v('kf')),
  ...prattWord(eq(v('st'), n(1))),
  moPush(v('fg')), moPush(v('fd')), moPush(n(0)), moPush(n(0)),
  set('i', v('len0')),
  while_(lt(v('i'), v('ln')), [moPush(rmAt(v('i'))), inc('i')]),
  ...(across ? [if_(ne(rm(RM_KEEP), n(0)), [run('riMoBarsKeep', v('e'), v('p'))])] : []),
  run('enMoSet', v('hc'), rm(RM_GEN)),
  run('enMoSet', add(v('hc'), n(1)), v('e')),
]);
// Entry e's outcome read back: the position where the rule ended (a match), its farthest failure and
// examined extent (maxima, as riFail and the engine keep them), the context word and register it
// left, its repairs and windows; whether it matched.
const riMoReplayOf = (markup: boolean, slash: number, across: boolean): Fn => method('riMoReplay', [['e', 'int'], ['d', 'int']], ['bool'], [
  let_('o', outAt(v('e'))),
  let_('fl', mo(add(v('o'), n(MO_FLOOR)))),
  let_('lw', n(0)),
  if_(ge(v('fl'), n(0)), [set('lw', sub(v('d'), v('fl')))]),
  if_(lt(v('lw'), rm(RM_LOW)), [rmSet(n(RM_LOW), v('lw'))]),
  let_('ok', eq(mo(add(v('o'), n(MO_OK))), n(1)), 'bool'),
  if_(v('ok'), [
    // (one leaf stands for the node the match made: what a frame reads of its children is their first leaf, riMemo)
    ...(across ? [if_(eq(rm(RM_PASS), n(PASS_MEASURE)), [run('enLeafKid')])] : []),
    setE('pos', mo(add(v('o'), n(MO_END)))),
  ]),
  // (a failure leaves the Pratt word of what ran in it too, and an arm after it may read it)
  ...(across ? [if_(ne(rm(RM_KEEP), n(0)), [
    let_('fg', mo(add(v('o'), n(MO_ST)))),
    setE('form', bin('shr', v('fg'), n(1))),
    setE('capped', ne(v('fg'), add(int(eng('form')), int(eng('form'))))),
  ])] : []),
  failKept(slash, mo(add(v('o'), n(MO_FAIL)))),
  if_(gt(mo(add(v('o'), n(MO_LOOK))), LOOK_END), [run('enLookSet', mo(add(v('o'), n(MO_LOOK))))]),
  setE('ctx', mo(add(v('o'), n(MO_CTX)))),
  ...(markup ? [setE('mk', mo(add(v('o'), n(MO_MK))))] : []),
  let_('kp', mo(add(v('o'), n(MO_KEPT)))),
  if_(gt(v('kp'), rm(RM_KEPT)), [rmSet(n(RM_KEPT), v('kp'))]),
  let_('nc', mo(add(v('o'), n(MO_NC)))),
  let_('i', n(0)),
  while_(lt(v('i'), v('nc')), [rmPush(mo(add(add(v('o'), n(MO_CELLS)), v('i')))), inc('i')]),
  // a replayed repair is one made here (riFrame reads RM_FIRED)
  if_(or(ne(mo(add(v('o'), n(MO_FIRED))), n(0)), gt(call('riRepN', sub(RM_LEN, v('nc')), RM_LEN), n(0))), [fired]),
  ret(v('ok')),
]);
// (in a grammar that keeps no outcomes across attempts there is only the rule's frame)
const moRun = (across: boolean): Expr => (across ? call('riMoRun', v('r'), v('bp'), v('d'), v('nat')) : call('riRuleFr', v('r'), v('d'), v('nat')));
// Rule r while recovering (d > 0): its kept outcome under the key of the state now, or it is
// interpreted (riRuleIn) and a failure that left the parse as it found it kept (inside a measure
// pass, a rule of ParserIR.memo: every outcome). Its farthest failure and examined extent are its
// own while it runs (from nothing), then the maxima again.
const riMemoOf = (verify: boolean, markup: boolean, measure: boolean, slash: number, across: boolean): Fn => method('riMemo', [['r', 'int'], ['bp', 'int'], ['d', 'int'], ['nat', 'int']], ['bool'], [
  let_('p', POS),
  run('riMoAtt'),
  let_('msr', fls, 'bool'),
  ...(measure ? [let_('rec', T(add(n(2), v('r')))), set('msr', and(eq(T(v('rec')), n(REC_RD)), ge(at(v('rec'), 1), n(4)), gt(mo(n(MO_DEPTH)), n(0))))] : []),
  ...(across ? [if_(eq(rm(RM_PASS), n(PASS_MEASURE)), [set('msr', tru)])] : []),
  let_('tn', TOK_N),
  let_('pr', rm(RM_PROBE)),
  if_(ge(v('pr'), sub(v('p'), n(1))), [set('pr', add(sub(v('pr'), v('p')), n(2)))], [set('pr', n(0))]),
  let_('sd', n(0)),
  if_(eq(rm(RM_SP), v('p')), [set('sd', rm(RM_SD))]),
  let_('cx', int(eng('ctx'))),
  // (slash: the log's state, in the register's place: no grammar has both, recoveryFamilyFns)
  let_('mk', markup ? int(eng('mk')) : slash < 0 ? n(0) : call('enGen')),
  let_('e', call('riMoFind', ...keyArgs, v('msr'), v('d'))),
  if_(ge(v('e'), n(0)), [...(verify ? [run('enMoHit', v('e')), if_(eq(rm(RM_CHECK), n(0)), [run('riMoCheck', v('r'), v('bp'), v('d'), v('e'), v('nat'))])] : []), ret(call('riMoReplay', v('e'), v('d')))]),
  let_('len0', RM_LEN),
  let_('sh0', call('enSh')),
  let_('tb0', TN),
  let_('f0', rm(RM_FAIL)),
  let_('n0', rm(RM_KEPT)),
  rmSet(n(RM_FAIL), n(-1)),
  rmSet(n(RM_KEPT), n(-1)),
  ...lookAside(slash),
  // The nesting limit: the run gets the levels left, rr, handed out DEPTH_QUANT at a time (the
  // engine's slow path), so the budget it ends with, h, bounds the levels it reached; then the budget
  // is what it was (or h, the levels handed out). A run that went past the limit is not kept.
  let_('b0', eng('bud')),
  let_('rr', add(v('b0'), eng('room'))),
  let_('dk', lt(eng('deepAt'), n(0)), 'bool'),
  if_(v('dk'), [let_('nb', v('rr')), if_(gt(v('nb'), n(DEPTH_QUANT)), [set('nb', n(DEPTH_QUANT))]), setE('bud', v('nb')), setE('room', sub(v('rr'), v('nb')))]),
  let_('lw0', rm(RM_LOW)),
  rmSet(n(RM_LOW), v('d')),
  let_('fd', rm(RM_FIRED)),
  let_('ok', moRun(across), 'bool'),
  if_(eq(v('fd'), rm(RM_FIRED)), [set('fd', n(0))], [set('fd', n(1))]),
  // RI_LEVELS: the frames the run went below the entry (MO_FLOOR), then the least d again
  let_('lw', rm(RM_LOW)),
  let_('fl', sub(v('d'), v('lw'))),
  if_(le0('lw'), [set('fl', sub(n(0), v('d')))]),
  if_(lt(v('lw0'), v('lw')), [rmSet(n(RM_LOW), v('lw0'))]),
  let_('h', eng('bud')),
  if_(lt(eng('deepAt'), n(0)), [let_('nb2', v('b0')), if_(gt(v('h'), v('nb2')), [set('nb2', v('h'))]), setE('bud', v('nb2')), setE('room', sub(v('rr'), v('nb2')))], [set('dk', fls)]),
  let_('f', rm(RM_FAIL)),
  let_('kf', rm(RM_KEPT)),
  failKept(slash, v('f0')),
  if_(gt(v('n0'), rm(RM_KEPT)), [rmSet(n(RM_KEPT), v('n0'))]),
  ...lookFold(slash),
  let_('st', n(2)),
  if_(v('ok'), [set('st', n(1))], [
    if_(and(eq(POS, v('p')), eq(call('enSh'), v('sh0')), eq(RM_LEN, v('len0')), eq(TN, v('tb0'))), [set('st', n(0))]),
  ]),
  // (slash: a match that kept a demand is not kept: read back, it would not make the demand again)
  ...(slash < 0 ? [] : [if_(and(ne(v('st'), n(0)), ne(call('enGen'), v('mk'))), [set('dk', fls)])]),
  // (a match that a leaf of the token at p could not stand for: one that advances nothing, or whose first leaf is another)
  ...(across ? [if_(and(v('ok'), eq(rm(RM_PASS), n(PASS_MEASURE))), [
    let_('e1', POS),
    let_('hd', call('enHeadLid', v('sh0'))),
    let_('x1', LOOK_END),
    setE('pos', v('p')),
    if_(or(eq(v('e1'), v('p')), ne(v('hd'), call('enPeekLid'))), [set('dk', fls)]),
    setE('pos', v('e1')),
    run('enLookSet', v('x1')),
  ])] : []),
  if_(and(v('dk'), or(v('msr'), eq(v('st'), n(0)))), [...(verify ? [let_('mkd', v('st')), if_(eq(v('lw'), v('d')), [set('mkd', add(v('st'), n(3)))]), if_(le0('lw'), [set('mkd', add(v('st'), n(6)))]), run('enMoKind', call('enMoLen'), v('mkd'))] : []), run('riMoKeep', ...keyArgs, v('len0'), v('st'), v('f'), v('x'), v('h'), v('fl'), v('kf'), v('fd'))]),
  ret(v('ok')),
]);
// The run riMemo keeps the outcome of: rule r's frame after its native call (bp < 0), or Pratt rule r at bp; nat NAT_ASK: with the native call.
const riMoRunOf = (whole: boolean): Fn => method('riMoRun', [['r', 'int'], ['bp', 'int'], ['d', 'int'], ['nat', 'int']], ['bool'], [
  if_(eq(v('nat'), n(NAT_ASK)), [set('nat', call('riNat', v('r'), v('bp'))), if_(eq(v('nat'), n(NAT_KEPT)), [ret(tru)])]),
  if_(ge(v('bp'), n(0)), [ret(call('riFrame', v('r'), T(add(n(2), v('r'))), v('bp'), sub(v('d'), n(1)), v('bp'), v('nat'), ...own0(whole)))]),
  ret(call('riRuleFr', v('r'), v('d'), v('nat'))),
]);
// Kept across attempts (RM_KEEP): what an outcome's run read of the bars. They are read at the tokens it examined (riNear, riNat, riWin: from the token
// before p to two past the examined extent), and as two facts of the rest: whether the first bar lies before them
// (riMkPast), whether one lies after them (a step that asks for any bar at or after a token of the run).
const barWin = (slash: number): Stmt[] => [
  let_('o', outAt(v('e'))),
  let_('lo', off(slash, sub(v('p'), n(1)))),
  let_('hi', off(slash, add(mo(add(v('o'), n(MO_LOOK))), n(2)))),
  let_('nb', rm(RM_NB)),
  let_('fg', n(0)),
  if_(gt(v('nb'), n(0)), [set('fg', n(1)), if_(lt(rm(RM_BARS), v('lo')), [set('fg', n(3))]), if_(gt(rmAt(add(n(RM_BARS - 1), v('nb'))), v('hi')), [set('fg', add(v('fg'), n(4)))])]),
];
const riMoBarsKeepOf = (slash: number): Fn => method('riMoBarsKeep', [['e', 'int'], ['p', 'int']], [], [
  ...barWin(slash),
  let_('c', n(0)),
  let_('i', n(0)),
  while_(lt(v('i'), v('nb')), [
    let_('b', rmAt(add(n(RM_BARS), v('i')))),
    if_(and(ge(v('b'), v('lo')), le(v('b'), v('hi'))), [moPush(v('b')), inc('c')]),
    inc('i'),
  ]),
  run('enMoSet', add(v('o'), n(MO_NBAR)), v('c')),
  run('enMoSet', add(v('o'), n(MO_BARF)), v('fg')),
]);
const riMoBarsSameOf = (slash: number): Fn => method('riMoBarsSame', [['e', 'int'], ['p', 'int']], ['bool'], [
  ...barWin(slash),
  if_(ne(mo(add(v('o'), n(MO_BARF))), v('fg')), [ret(fls)]),
  let_('w', add(add(v('o'), n(MO_CELLS)), mo(add(v('o'), n(MO_NC))))),
  let_('c', n(0)),
  let_('i', n(0)),
  while_(lt(v('i'), v('nb')), [
    let_('b', rmAt(add(n(RM_BARS), v('i')))),
    if_(and(ge(v('b'), v('lo')), le(v('b'), v('hi'))), [
      if_(or(ge(v('c'), mo(add(v('o'), n(MO_NBAR)))), ne(mo(add(v('w'), v('c'))), v('b'))), [ret(fls)]),
      inc('c'),
    ]),
    inc('i'),
  ]),
  ret(eq(v('c'), mo(add(v('o'), n(MO_NBAR))))),
]);
// (verify) Entry e, found for rule r at the position: the rule interpreted again under a mark gives
// the same outcome (else enMoBad), and is undone.
const riMoCheckOf = (markup: boolean, across: boolean, dry: boolean): Fn => method('riMoCheck', [['r', 'int'], ['bp', 'int'], ['d', 'int'], ['e', 'int'], ['nat', 'int']], [], [
  // (the outcomes read back inside this run are not checked again: each was where it was read)
  rmSet(n(RM_CHECK), n(1)),
  let_('p', POS),
  let_('sh0', call('enSh')),
  let_('cx0', int(eng('ctx'))),
  ...(markup ? [let_('mk0', int(eng('mk')))] : []),
  let_('lk', LOOK_END),
  let_('k', call('enMark')),
  let_('f0', rm(RM_FAIL)),
  let_('n0', rm(RM_KEPT)),
  rmSet(n(RM_FAIL), n(-1)),
  rmSet(n(RM_KEPT), n(-1)),
  run('enLookSet', n(0)),
  let_('len0', RM_LEN),
  let_('oi', n(0)),
  let_('lw0', rm(RM_LOW)),
  let_('fd', rm(RM_FIRED)),
  // (a check is not given up: its steps are not the attempt's)
  ...(dry ? [let_('lim', rm(RM_LIM)), let_('st0', int(eng('steps'))), rmSet(n(RM_LIM), n(0))] : []),
  if_(moRun(across), [set('oi', n(1))]),
  ...(dry ? [rmSet(n(RM_LIM), v('lim')), setE('steps', v('st0'))] : []),
  if_(eq(v('fd'), rm(RM_FIRED)), [set('fd', n(0))], [set('fd', n(1))]),
  rmSet(n(RM_LOW), v('lw0')),
  let_('o', outAt(v('e'))),
  let_('st', mo(add(v('o'), n(MO_OK)))),
  let_('o1', n(0)),
  if_(eq(v('st'), n(1)), [set('o1', n(1))]),
  let_('nc', mo(add(v('o'), n(MO_NC)))),
  let_('bad', or(ne(v('oi'), v('o1')), ne(rm(RM_FAIL), mo(add(v('o'), n(MO_FAIL)))), ne(LOOK_END, mo(add(v('o'), n(MO_LOOK)))), ne(int(eng('ctx')), mo(add(v('o'), n(MO_CTX)))), ne(rm(RM_KEPT), mo(add(v('o'), n(MO_KEPT)))), ne(sub(RM_LEN, v('len0')), v('nc'))), 'bool'),
  ...(markup ? [if_(ne(int(eng('mk')), mo(add(v('o'), n(MO_MK)))), [set('bad', tru)])] : []),
  if_(ne(v('fd'), mo(add(v('o'), n(MO_FIRED)))), [set('bad', tru)]),
  if_(and(eq(v('st'), n(1)), ne(POS, mo(add(v('o'), n(MO_END))))), [set('bad', tru)]),
  ...prattWord(eq(v('oi'), n(1))),
  if_(and(ne(rm(RM_KEEP), n(0)), ne(v('fg'), mo(add(v('o'), n(MO_ST))))), [set('bad', tru)]),
  if_(and(eq(v('st'), n(0)), or(ne(POS, v('p')), ne(call('enSh'), v('sh0')))), [set('bad', tru)]),
  let_('i', n(0)),
  while_(and(not(v('bad')), lt(v('i'), v('nc'))), [set('bad', ne(rmAt(add(v('len0'), v('i'))), mo(add(add(v('o'), n(MO_CELLS)), v('i'))))), inc('i')]),
  if_(v('bad'), [run('enMoBad')]),
  rmSet(n(RM_CHECK), n(0)),
  rmSet(n(RM_FAIL), v('f0')),
  rmSet(n(RM_KEPT), v('n0')),
  undo('k'),
  run('enLookSet', v('lk')),
  setE('ctx', v('cx0')),
  ...(markup ? [setE('mk', v('mk0'))] : []),
]);

// Step k of the led at record x for the re-bind (rebind-family.ts): 0 the connector, 1 the operand,
// 2 L2, 3 the rest.
const riRbStep = method('riRbStep', [['x', 'int'], ['k', 'int'], ['d', 'int']], ['bool'], [
  let_('l', atR(v('x'), 1)),
  if_(lt(v('k'), n(3)), [ret(call('riStep', R(add(add(v('l'), n(1)), v('k'))), v('d')))]),
  let_('i', n(3)),
  while_(lt(v('i'), T(v('l'))), [if_(not(call('riStep', R(add(add(v('l'), n(1)), v('i'))), v('d'))), [ret(fls)]), inc('i')]),
  ret(tru),
]);

// `rebind`: the grammar has a re-bind (the interpreter's then calls the engine's rbBracket and
// marks, printed with the native forms).
// `measure` (RecoveryTables.measure): measure, then build, with its memo; `verify`: every kept outcome
// read back is interpreted again and compared (the gates' emission: EmitOptions.recovery 'verify').
export function recoveryFamilyFns(rebind: boolean, ids?: LexIdPlan, cappedSeq = false, labels: DiagLabels = { rule: [], tok: [] }, unaryNud = false, markup: MkIds | null = null, whole = false, emptyEntry = false, stateKinds = false, flags = false, picks = false, measure = false, verify = false, cooked: TplCooked | null = null, adjacent = false, shares = -1, follow = false, bounded = false, kept = false, cuts = false, preCaps = false, opAt = false, goalWhen = false, slash = -1, rows: RecRows = null, recode = false, ended: EndedLists | null = null, arena = true, nests = true, some = false, loops = false): Fn[] {
  // (the tag repairs keep token indices ahead of the position; an indent grammar's total lex can stop)
  const root = markup !== null && markup.back < 0 ? markup : null;
  // Outcomes kept across attempts (RM_KEEP): not in a grammar with a root region, whose tag repairs read the last bar and the attempt cap.
  const across = root === null;
  // A measured build, and the limit that asks for one (KEEP_STEPS, PASS_PICK): only where a rule can stand inside itself (rulesNest).
  const dry = across && nests;
  if (slash >= 0 && (root !== null || flags)) throw new Error('recovery: a grammar with slash forms and a root region\'s markup container or indentation is not supported');
  return [rejectDiagOf(cooked !== null, markup !== null, slash), repairDiagOf(cooked !== null, markup), diagMessageOf(labels, cooked !== null, markup, slash), diagRelated, riRef, riSig, riIn, riGuard, riGuardIn, riRuleOf(across), riRuleInOf(whole, 'riRuleIn'), riRuleFrOf(whole), ...(measure ? [riMoOpen, riMeasureOf(slash)] : []), riMoAtt, riMoHeadOf(across), riMoWinOf(slash), riWinDup, riMoFloorOk, riMoFindOf(root !== null, across), riMoKeepOf(root !== null, across), riMoReplayOf(root !== null, slash, across), ...(across ? [riMoRunOf(whole), riMoBarsKeepOf(slash), riMoBarsSameOf(slash)] : []), riMemoOf(verify, root !== null, measure, slash, across), ...(verify ? [riMoCheckOf(root !== null, across, dry)] : []), riUndo, riBestSet, ...(dry ? [riDryOf(whole, rebind), riOnly] : []), riTryOf(dry, whole), riCandOf(slash), ...slFns(slash), riFrameOf(whole, slash, dry), riFrameInOf(whole), riRdInOf(whole, emptyEntry, picks, measure, shares, slash, dry), riListOf(slash >= 0 && follow), ...(kept ? CFM_EXTERNS(cuts) : []), riStepOf(markup, flags, adjacent, shares >= 0, follow, cuts, goalWhen, kept, slash >= 0, recode, ended, some), ...(root ? [riMkNameOf(root), riMkIsEndOf(root), riMkOpenIs, riMkPastOf(slash), riMkLast, riMkEndOk, riMkEnd, riMkExtOf(root), riMkTagOk, riMkTagDo] : markup ? [riMkPastOf(slash), riEndName, riMkKid] : []), riOperandOf(whole, across), riOp, riNudArmOf(cappedSeq, unaryNud, bounded, cuts, slash), riNudOf(cappedSeq, unaryNud, whole, cooked, cuts, preCaps, slash, dry), ...(cooked ? [riTplNear, riTplPieceOf(cooked), riTplOf(cooked), ...COOKED_EXTERNS] : []), riBpOf(rebind, whole, opAt, slash, dry, loops),
    riRmDrop, riBarInOf(slash), riBarMinOf(slash), ...riFailFns(slash), riMatch, riRep, riWinOf(slash), riWinSet, riCtxArg, riCoversOf(slash), riInWin, riSetPass, riWinOk, riSupLit, riRepN, riRepLast, riWinDrop, riNear, ...(whole ? [riTailOkOf(slash)] : []), riErrNode, ...(ended ? [riRunOf(slash, ended.marker), ...(ended.marker >= 0 ? [riShutOf(ended)] : []), riSkipped, extR('enPeekLines', [], ['bool'])] : []), riRepNode, riMissOf(stateKinds, flags), riKeptOf(slash), riNatOf(slash, across, dry, verify), riNatKeepOf(slash), riUnitOf(whole, slash), riAttemptsOf(slash, across, dry, verify), riSkipOf(slash), riIter, riWbAdvOf(slash), riTotalOf(slash, across, dry, verify), riErrTokOf(flags, ended !== null), ...(flags ? [riLexOk, riKidBefore, riWideFrom] : []), ...engineFns(slash >= 0), ...markFns(rows !== null, slash >= 0, arena), ...rowFns(rows, rebind, slash >= 0, arena), ...(markup ? MARKUP_EXTERNS.slice(0, root ? 2 : 1) : []), ...(flags ? INDENT_EXTERNS : []), ...(adjacent ? ADJ_EXTERNS : []), ...(follow ? FOLLOW_EXTERNS : []), ...(slash >= 0 && follow ? [FOLLOW_LEX] : []), ...(bounded ? CLOSES_EXTERNS : []), ...(picks ? PICK_EXTERNS : []), ...MEMO_EXTERNS, ...(verify ? VERIFY_EXTERNS : []), ...TEXT_EXTERNS,
    ...(rebind ? [riRbStep, ...RI_RB_LED(slash >= 0), rbBracketFn(ids!), ...REBIND_EXTERNS(slash >= 0).filter((f) => f.name !== 'rbMark' && f.name !== 'rbReset').map((f): Fn => ({ ...f, of: 'parse' })), ...RB_EXTERNS_INTERP] : [])];
}

// The family for a grammar: the functions, the record Diag and the plan's int table `rt`.
// `methods`: print only the engine methods (true), only the free functions (false), or all.
// rbBracket is the native forms' (printed with them).
export function emitRecoveryFamily(L: Lowering, rt: number[], methods: boolean | undefined, rebind: boolean, ids: LexIdPlan, cappedSeq = false, labels: DiagLabels = { rule: [], tok: [] }, unaryNud = false, markup: MkIds | null = null, whole = false, emptyEntry = false, stateKinds = false, flags = false, picks = false, measure = false, verify = false, cooked: TplCooked | null = null, adjacent = false, shares = -1, follow = false, bounded = false, kept = false, cuts = false, preCaps = false, opAt = false, goalWhen = false, slash = -1, rows: RecRows = null, recode = false, ended: EndedLists | null = null, nests = true, some = false, loops = false): string {
  return printFns({ ...L, inferLocals: true }, recoveryFamilyFns(rebind, ids, cappedSeq, labels, unaryNud, markup, whole, emptyEntry, stateKinds, flags, picks, measure, verify, cooked, adjacent, shares, follow, bounded, kept, cuts, preCaps, opAt, goalWhen, slash, rows, recode, ended, !L.noArena, nests, some, loops), [], [diagRecord(markup !== null), BEST], [{ name: 'rt', data: rt }], (f) => f.name !== 'rbBracket' && (methods === undefined || (f.method === true) === methods), methods !== true, ENGINE_FIELDS);
}
