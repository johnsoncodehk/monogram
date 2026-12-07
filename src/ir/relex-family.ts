// Relex / scanMeta algorithm family: the incremental token-stream algorithms of the
// portable Doc (fresh meta scan, windowed relex with resync + suffix adoption, edit
// application, stream equality) authored once and printed for each target through the
// `Lowering` it registers with `defineParserTarget`.
//
// Boundary: the lexer itself (`lex` / `lexFrom` / lexOne) is still emitted by each target
// module and is NOT part of this family. The family depends on it through exactly two
// calls — `lex(text)` and one `lexFrom(text, pos, ...state, out, 1)` step — whose state
// parameter order is `lexState(mode)` below; every target's lexFrom follows that order.
// A lexer error is a value (`LexErr`, below) each call returns beside its tokens: the family
// tests it right after the call, before it uses a token, and returns it to its caller.
//
// Offsets are in the target's native string units (whatever its lexer reports, e.g. UTF-16
// code units or UTF-8 bytes); the family only does arithmetic on them.
//
// The anchor rule. The windowed relex keeps the old tokens up to an anchor and lexes on from the
// anchor's end with the lexer state recovered from it; later it adopts the shifted old suffix
// from the first new token past the edit whose lexer state matches the old one's. A token is
// decided by everything its lexer read: its own match, and the failed attempts, at its start, of
// the candidates its dispatch arm tries before its own (a regex attempt that falls back to
// division reads to the end of its line). So a token may be kept only if nothing that decided it,
// or any token before it, read text at or after the edit start. A token is a valid restart
// anchor iff (i) it is at least one token before the last token that ends before the edit (every
// read within a token's end + 1 then stays before the edit); (ii) no token at or before it was
// decided by a read past its end + 1 that reaches the edit start: a failed attempt whose
// `readEnd` (src/ir/lex-family.ts, recomputed here on the old text at the token's start) passes
// the edit start, or its own match (`overRead` past end + 1, only where the unit at its end is in
// `overTrigger`) whose reads, through the units its pattern can go past, reach the edit start;
// (iii) no template hole is open after it (td == 0), since the template stack is not recorded.
// Clause (ii) checks only the tokens that start after z, the last unit before the edit that no
// such read can go past (`LookPlan.reach`): a read from an earlier token stops at z at the
// latest. That stays sound when an edit lengthens a run of such units backward across z (an
// insertion right after z): the anchor then ends at or before z, and every token that could read
// the edit is relexed. A resync token is past the edit, and the old tokens adopted after it read
// only the unchanged text after them, so resync needs only the lexer state to match. Nothing of
// this is recorded by the lexer: the lexers pay nothing for it.

import { type ParserIR, buildLexIdPlan, elementInertAt, elementTagAt, kidOf, lidOf, regionKids, tplEndKids } from './parser-ir.ts';
import { hardLexKinds } from './indent-family.ts';
import { type LookPlan, lexLookPlan } from './lex-family.ts';
import type { CSet } from '../grammar/lex-match-plan.ts';
import { type CharSet, type Expr, type Fn, type ListTy, type Lowering, type MetaFlag, type MetaInt, type RecordDecl, type Stmt, type TokInt, type Ty, printFns } from './algo-ir.ts';

// A lexer error: its kind (0 an unexpected character at off, 1 an identifier whose escapes spell
// no IdentifierName, s[off, end), 2 an unterminated template literal, 3 an invalid escape sequence
// in a template at off). Each target's lexer records it, and spells its message from it.
export const LEX_ERR: RecordDecl = { name: 'LexErr', fields: [{ name: 'kind', ty: 'int' }, { name: 'off', ty: 'int' }, { name: 'end', ty: 'int' }] };
const ERR: Ty = 'opt_LexErr';

export interface RelexMode {
  // Windowed relex (resync + suffix adoption); otherwise every edit re-lexes the whole text.
  window: boolean;
  newline: boolean;
  regex: boolean;
  template: boolean;
  // An element region: the template stack is the frame stack (it exists without a template
  // token too), and a token's depth also counts the lexer's element state (relexDepth).
  elements: boolean;
  // Raw-text elements: the lexer keeps each element frame's tagOpen token index (tagAt).
  raw: boolean;
  // The inert attribute's prefix ('' none): the lexer keeps where it next occurs (inertAt) and reads a tag for the
  // attribute only when it occurs at or after the tag's name; relexInertStart checks that decision at relex time.
  inert: string;
  // A root region: its frame stays at the bottom of the stack (the lexer pushes it on an empty one),
  // and a token's depth does not count it: the root's children are depth 0, as code outside frames.
  root: boolean;
  // The kinds of the region's own tokens: they carry no literal id (parser-ir.ts regionKids).
  regionKids: number[];
  // The tokens carry flags beyond nl (an indent grammar's Tok.fl): the meta keeps them, so the Doc's
  // tokens rebuilt from it (toksFromMeta) are the lexer's, and the alignment compares them.
  tokFl: boolean;
  kidNl: number;
  // The kinds of a template literal that ends at its closing delimiter (the whole literal and its
  // tail; none without templates): it reads nothing past its end, so it may anchor a relex at the
  // edit start.
  kidTpl: number[];
  lidLParen: number;
  // The lexer's reads past a token's end + 1 (anchor rule (ii)); token names resolved to kids.
  look: LookPlan;
  kidOf: (tok: string) => number;
  // The lexer error kinds a total lex does not continue past (indent-family.ts hardLexKinds).
  hard: number[];
  // A total lex's relex (the recovery module's total document, relexTotalMode): every step lexes
  // totally (an unterminated token is a token; an unknown character a token of no kind); only, in
  // indent mode, an error of INDENT_ERRORS (hardLexKinds) stops it. The functions are the strict ones'
  // with the suffix `Total`, printed beside them (emitRelexTotal).
  total?: boolean;
}

export function relexMode(ir: ParserIR): RelexMode {
  // An indent grammar's lexer is whole-text (indent-family.ts): no window either.
  const window = !ir.indent && ((!ir.regexCtx && !ir.tpl) || !ir.newlineCfg);
  const ids = buildLexIdPlan(ir);
  const newline = window && !!ir.newlineCfg;
  const regex = window && !!ir.regexCtx;
  // a root region's word goes in the meta's pd and fd (metaOf): they must be idle
  if (window && ir.elements?.root && (newline || regex)) throw new Error('portable: a root region with a regex context or a newline config: the relex meta has no room for the root word');
  return {
    window,
    newline,
    regex,
    template: window && !!ir.tpl,
    elements: window && !!ir.elements,
    raw: window && !!ir.elements && elementTagAt(ir.elements),
    inert: window && !!ir.elements && elementInertAt(ir.elements) ? ir.elements.root!.inert!.prefix : '',
    root: window && !!ir.elements?.root,
    regionKids: regionKids(ir, ids),
    tokFl: !!ir.indent,
    kidNl: newline ? kidOf(ids, ir.newlineCfg!.token) : -1,
    kidTpl: tplEndKids(ir, ids),
    lidLParen: regex ? lidOf(ids, '(') : -1,
    // lexLookPlan asks relexMode only for `window`: resolved lazily, after this returns.
    get look() { return lexLookPlan(ir); },
    kidOf: (tok) => kidOf(ids, tok),
    hard: hardLexKinds(!!ir.indent),
  };
}
// A family function's name in the mode: a total relex's functions carry the suffix `Total`.
const nm = (m: RelexMode, name: string): string => (m.total ? `${name}Total` : name);
const looks = (m: RelexMode): boolean => m.look.arms.length > 0 || m.look.over.length > 0;

// Meta records lexer state per token only when some state field feeds the meta.
const perToken = (m: RelexMode): boolean => m.newline || m.regex || m.template || m.elements;
// The lexer keeps a frame stack (template holes, and element frames).
const frames = (m: RelexMode): boolean => m.template || m.elements;

// ---- expression / statement shorthands ----
type Ex = Expr | string;
const x = (e: Ex): Expr => (typeof e === 'string' ? { k: 'var', name: e } : e);
const I = (v: number): Expr => ({ k: 'int', v });
const T: Expr = { k: 'bool', v: true };
const F: Expr = { k: 'bool', v: false };
const S = (v: string): Expr => ({ k: 'str', v });
const bin = (op: Extract<Expr, { k: 'bin' }>['op']) => (a: Ex, b: Ex): Expr => ({ k: 'bin', op, a: x(a), b: x(b) });
const add = bin('add'), sub = bin('sub'), shr = bin('shr'), shl = bin('shl');
const lt = bin('lt'), le = bin('le'), gt = bin('gt'), ge = bin('ge'), eq = bin('eq'), ne = bin('ne');
const and = (...es: Ex[]): Expr => es.map(x).reduce((a, b) => ({ k: 'bin', op: 'and', a, b }));
const len = (e: Ex): Expr => ({ k: 'len', e: x(e) });
const at = (list: Ex, i: Ex): Expr => ({ k: 'at', list: x(list), i: x(i) });
const last = (list: Ex): Expr => at(list, sub(len(list), I(1)));
const mi = (m: Ex, f: MetaInt): Expr => ({ k: 'metaInt', m: x(m), f });
const mf = (m: Ex, f: MetaFlag): Expr => ({ k: 'metaFlag', m: x(m), f });
const ti = (t: Ex, f: TokInt): Expr => ({ k: 'tokInt', t: x(t), f });
const tnl = (t: Ex): Expr => ({ k: 'tokNl', t: x(t) });
const mtext = (text: Ex, m: Ex): Expr => ({ k: 'metaText', text: x(text), m: x(m) });
const call = (fn: string, ...args: Ex[]): Expr & { k: 'call' } => ({ k: 'call', fn, args: args.map(x) });
const newList = (ty: ListTy, cap?: Ex): Expr => ({ k: 'newList', ty, cap: cap === undefined ? undefined : x(cap) });

const let_ = (name: string, ty: Ty, init: Ex): Stmt => ({ k: 'let', name, ty, init: x(init) });
const set = (name: string, e: Ex): Stmt => ({ k: 'set', name, e: x(e) });
const if_ = (c: Ex, then: Stmt[], els?: Stmt[]): Stmt => ({ k: 'if', c: x(c), then, else: els });
const while_ = (c: Ex, body: Stmt[]): Stmt => ({ k: 'while', c: x(c), body });
const for_ = (v: string, from: Ex, to: Ex, body: Stmt[]): Stmt => ({ k: 'for', v, from: x(from), to: x(to), body });
const push = (list: string, e: Ex): Stmt => ({ k: 'push', list, e: x(e) });
const ret = (...es: Ex[]): Stmt => ({ k: 'return', es: es.map(x) });
const NO_ERR: Expr = { k: 'none', rec: 'LexErr' };
const failed = (v: string): Expr => ({ k: 'isSome', e: x(v) });
const BREAK: Stmt = { k: 'break' };

// ---- lexer state: the lexFrom contract, in parameter order ----
interface StateField { name: string; ty: Ty; init: Expr }

export function lexState(m: RelexMode): StateField[] {
  const f: StateField[] = [{ name: 'pendingNl', ty: 'bool', init: F }];
  if (m.newline) f.push({ name: 'flowDepth', ty: 'depth', init: I(0) });
  if (m.regex) {
    f.push(
      { name: 'prevLid', ty: 'lid', init: I(0) },
      { name: 'prevKid', ty: 'lid', init: I(0) },
      { name: 'bpLid', ty: 'lid', init: I(0) },
      { name: 'hasPrev', ty: 'bool', init: F },
      { name: 'hasPrev2', ty: 'bool', init: F },
      { name: 'parenHead', ty: 'bools', init: newList('bools') },
      { name: 'lastClose', ty: 'bool', init: F },
      { name: 'lastBang', ty: 'bool', init: F },
    );
  }
  if (frames(m)) f.push({ name: 'templateStack', ty: 'depths', init: newList('depths') });
  if (m.elements) {
    // The token just lexed ended an element (a value for the regex test); the type-argument
    // depth in the current tag; the furthest a lookahead read (the tokens before it record
    // deeper); where a kept type-parameter signature ends (no element begins before it).
    f.push(
      { name: 'elEnded', ty: 'bool', init: F },
      { name: 'tagAngle', ty: 'int', init: I(0) },
      { name: 'laEnd', ty: 'int', init: I(0) },
      { name: 'specUntil', ty: 'int', init: I(0) },
    );
    if (m.raw) f.push({ name: 'tagAt', ty: 'depths', init: newList('depths') });
    // where the inert prefix next occurs: -1 not searched (a relex searches again from where it starts)
    if (m.inert) f.push({ name: 'inertAt', ty: 'int', init: I(-1) });
  }
  return f;
}

const stateLets = (m: RelexMode): Stmt[] => lexState(m).map((f) => let_(f.name, f.ty, f.init));
const lexStep = (m: RelexMode, text: string, pos: string, out: string): Stmt =>
  ({ k: 'lexStep', text: x(text), pos, out, state: lexState(m).map((f) => f.name), err: 'err', ...(m.total ? { total: true } : {}) });
// A total step's error that is no stop (an unterminated token, an unknown character, an identifier's
// invalid escape: each is a token, its diagnostic derived from the tokens by lexDiags) is dropped,
// so `err` holds only the one a total lex stops at.
const softErr = (m: RelexMode): Stmt[] => (m.total
  ? [if_(and(failed('err'), ...m.hard.map((k) => ne({ k: 'field', e: { k: 'unwrap', e: x('err') }, f: 'kind' }, I(k)))), [set('err', NO_ERR)])]
  : []);
// The tokens one step pushed, list[before, len). A total step at the end of input pushes the last
// token and then a zero-width tail per template hole still open, each tail popping one: the lexer
// state after the step is the last tail's, and a token's template depth is that plus the tails
// after it (`rem`, counted down as they pass: metaOf), the depth right after it, as one step per
// token would record. `each` runs per token, `t` its tok local.
function stepToks(m: RelexMode, list: string, each: Stmt[]): Stmt[] {
  if (!m.total) return [let_('t', 'tok', last(list)), ...each];
  const zeroTail = (t: Ex): Expr => and(eq(ti(t, 'off'), ti(t, 'end')), eq(ti(t, 'kid'), I(m.kidTpl[1]!)));
  if (!m.kidTpl.length) return [for_('k', 'before', len(list), [let_('t', 'tok', at(list, 'k')), ...each])];
  return [
    let_('rem', 'int', I(0)),
    for_('k', 'before', len(list), [if_(zeroTail(at(list, 'k')), [set('rem', add('rem', I(1)))])]),
    for_('k', 'before', len(list), [
      let_('t', 'tok', at(list, 'k')),
      if_(zeroTail('t'), [set('rem', sub('rem', I(1)))]),
      ...each,
    ]),
  ];
}
// The template depth right after the step's token t (a total step counts the tails after t).
const depthNow = (m: RelexMode): Expr => (m.total && m.kidTpl.length ? add(len('templateStack'), 'rem') : m.root ? call('relexRootDepth', 'templateStack') : len('templateStack'));

// A root region's word (the root frame, templateStack[0]) in the meta: its high 16 bits in pd and its low 16 in fd, both
// idle in a root region (no regex context, no newline: relexMode refuses one with either). relexRootDepth makes a token a
// restart point only where the word fits (below 2^31), so the anchor's word is restored whole (restoreFromAnchor).
const rootWord = (): Expr => at('templateStack', I(0));
const wordLo = (w: Ex): Expr => sub(w, shl(shr(w, I(16)), I(16)));

// Meta for a freshly lexed token: the token plus the lexer state right after it.
function metaOf(m: RelexMode, t: string): Expr {
  return {
    k: 'mkMeta',
    off: ti(t, 'off'), end: ti(t, 'end'), kid: ti(t, 'kid'), nl: tnl(t),
    fd: m.newline ? x('flowDepth') : m.root ? wordLo(rootWord()) : I(0),
    pd: m.regex ? len('parenHead') : m.root ? shr(rootWord(), I(16)) : I(0),
    lc: m.regex ? x('lastClose') : F,
    lb: m.regex ? x('lastBang') : F,
    hd: m.regex ? and(eq(ti(t, 'lid'), I(m.lidLParen)), gt(len('parenHead'), I(0)), last('parenHead')) : F,
    td: m.elements ? tdOf(t, depthNow(m)) : m.template ? depthNow(m) : I(0),
    ...(m.tokFl ? { fl: ti(t, 'fl'), l0: eq(ti(t, 'lid'), I(0)) } : {}),
  };
}

// A token's depth under element regions, by the lexer state right after it (relexDepth).
const tdOf = (t: Ex, n: Expr = len('templateStack')): Expr => call('relexDepth', n, 'elEnded', ti(t, 'off'), 'laEnd');
const relexDepthFn = (): Fn => ({
  name: 'relexDepth',
  doc: 'A token\'s depth: the frames open after it, one more when it ended an element (the next token\'s lexing reads that),\nand one more when it starts before the end of a lookahead read (an edit there can change how it was lexed); saturates at 255.',
  params: [{ name: 'n', ty: 'int' }, { name: 'ended', ty: 'bool' }, { name: 'off', ty: 'int' }, { name: 'la', ty: 'int' }],
  ret: ['int'],
  body: [
    let_('d', 'int', 'n'),
    if_('ended', [set('d', add('d', I(1)))]),
    if_(lt('off', 'la'), [set('d', add('d', I(1)))]),
    if_(gt('d', I(255)), [set('d', I(255))]),
    ret('d'),
  ],
});

// A root region's frames open: the stack less the root frame, which counts only while it holds a
// tag's state (bits 2-4: a tag's sub-state, its name position). In the root's children the token is at depth 0
// whatever else the word holds (an element count, inert state): the meta records the word (rootWord) and an anchor
// restores it. A word of 31 bits or more is not recorded whole: it counts as a depth.
const rootDepthFn = (): Fn => ({
  name: 'relexRootDepth',
  doc: 'The frames open in a root region: the stack less the root frame unless it holds a tag\'s state.',
  params: [{ name: 'stack', ty: 'depths' }],
  ret: ['int'],
  body: [
    let_('w', 'int', at('stack', I(0))),
    if_(and(eq(sub(shr('w', I(2)), shl(shr('w', I(5)), I(3))), I(0)), lt(shr('w', I(16)), I(32768))), [ret(sub(len('stack'), I(1)))]),
    ret(len('stack')),
  ],
});

// Lexer state at the resume point, recovered from the anchor token `anchor` = oldToks[rb].
function restoreFromAnchor(m: RelexMode): Stmt[] {
  const s: Stmt[] = [set('scanOff', mi('anchor', 'end'))];
  if (m.newline) s.push(set('flowDepth', mi('anchor', 'fd')), set('pendingNl', eq(mi('anchor', 'kid'), I(m.kidNl))));
  if (m.regex) {
    // a token's literal id from its text: none for a region token (regionKids)
    const lidOfTok = (name: string, t: Expr): Stmt[] => m.regionKids.length
      ? [if_(or(...m.regionKids.map((k) => eq(mi(t, 'kid'), I(k)))), [set(name, I(0))], [set(name, { k: 'lidOf', s: mtext('oldText', t) })])]
      : [set(name, { k: 'lidOf', s: mtext('oldText', t) })];
    s.push(
      ...lidOfTok('prevLid', x('anchor')),
      set('prevKid', mi('anchor', 'kid')),
      set('hasPrev', T),
      if_(ge('rb', I(1)), [
        ...lidOfTok('bpLid', at('oldToks', sub('rb', I(1)))),
        set('hasPrev2', T),
      ]),
      set('lastClose', mf('anchor', 'lc')),
      set('lastBang', mf('anchor', 'lb')),
      set('parenHead', call('reconstructParens', 'oldToks', 'oldText', 'rb')),
    );
  }
  // Template depth is not restorable from meta: the anchor search only accepts td == 0. A root region's one frame
  // is: its word (the lexer pushes the root frame itself only on an empty stack).
  if (m.root) s.push(let_('rootHi', 'int', mi('anchor', 'pd')), push('templateStack', add(shl('rootHi', I(16)), mi('anchor', 'fd'))), ...(m.raw ? [push('tagAt', I(-1))] : []));
  return s;
}

// ---- functions ----

function toMetaFn(tokFl: boolean): Fn {
  const zero: RelexMode = { window: false, newline: false, regex: false, template: false, elements: false, raw: false, inert: '', root: false, regionKids: [], tokFl, kidNl: -1, kidTpl: [], lidLParen: -1, look: { arms: [], over: [], reach: [] }, kidOf: () => -1, hard: [] };
  return {
    name: 'toMeta',
    doc: 'Stateless meta for tokens of a lexer whose meta carries no lexer state.',
    params: [{ name: 'toks', ty: 'toks' }],
    ret: ['metas'],
    body: [
      let_('meta', 'metas', newList('metas', len('toks'))),
      for_('i', I(0), len('toks'), [let_('t', 'tok', at('toks', 'i')), push('meta', metaOf(zero, 't'))]),
      ret('meta'),
    ],
  };
}

function scanMetaToksFn(m: RelexMode): Fn {
  const doc = m.total ? 'Fresh total lex of src: (meta, tokens, the error it stops at or none).' : 'Fresh lex of src: (meta, tokens).';
  if (!perToken(m)) {
    return {
      name: nm(m, 'scanMetaToks'), doc, params: [{ name: 'src', ty: 'str' }], ret: ['metas', 'toks', ERR],
      body: [{ k: 'lexAll', text: x('src'), out: 'toks', err: 'err', ...(m.total ? { total: true } : {}) }, ...softErr(m), ret(call('toMeta', 'toks'), 'toks', 'err')],
    };
  }
  return {
    name: nm(m, 'scanMetaToks'),
    doc: `${doc} One lexFrom step per token so each meta records the lexer state after it.\nBoth lists grow as tokens are pushed: their length is known only once the scan ends.`,
    params: [{ name: 'src', ty: 'str' }],
    ret: ['metas', 'toks', ERR],
    body: [
      let_('toks', 'toks', newList('toks')),
      let_('meta', 'metas', newList('metas')),
      let_('pos', 'int', I(0)),
      let_('err', ERR, NO_ERR),
      ...stateLets(m),
      while_(lt('pos', len('src')), [
        let_('before', 'int', len('toks')),
        lexStep(m, 'src', 'pos', 'toks'),
        ...softErr(m),
        if_(failed('err'), [ret('meta', 'toks', 'err')]),
        if_(eq(len('toks'), 'before'), [BREAK]),
        ...stepToks(m, 'toks', [push('meta', metaOf(m, 't'))]),
      ]),
      ret('meta', 'toks', 'err'),
    ],
  };
}

const scanMetaFn = (m: RelexMode): Fn => ({
  name: nm(m, 'scanMeta'),
  doc: 'Fresh meta stream of src, and the lexer error (none when src lexes).',
  params: [{ name: 'src', ty: 'str' }],
  ret: ['metas', ERR],
  body: [{ k: 'letCall', names: ['meta', '_', 'err'], call: call(nm(m, 'scanMetaToks'), 'src') }, ret('meta', 'err')],
});

const checkStreamEqFn = (m: RelexMode): Fn => ({
  name: nm(m, 'checkStreamEq'),
  doc: 'A document\'s meta and tokens == a fresh scan\'s (every field of both, plus token text).',
  params: [{ name: 'text', ty: 'str' }, { name: 'meta', ty: 'metas' }, { name: 'tk', ty: 'toks' }],
  ret: ['bool'],
  body: [
    { k: 'letCall', names: ['fresh', 'freshTk', 'err'], call: call(nm(m, 'scanMetaToks'), 'text') },
    if_(failed('err'), [ret(F)]),
    if_(or(ne(len('fresh'), len('meta')), ne(len('freshTk'), len('tk'))), [ret(F)]),
    for_('i', I(0), len('fresh'), [
      let_('f', 'meta', at('fresh', 'i')),
      let_('g', 'meta', at('meta', 'i')),
      if_({ k: 'not', e: { k: 'metaEq', a: x('f'), b: x('g') } }, [ret(F)]),
      if_(ne(mtext('text', 'f'), mtext('text', 'g')), [ret(F)]),
    ]),
    for_('i', I(0), len('freshTk'), [
      if_({ k: 'not', e: { k: 'tokEq', a: at('freshTk', 'i'), b: at('tk', 'i') } }, [ret(F)]),
    ]),
    ret(T),
  ],
});

// THE rule of a well-formed edit, for every document of every target: start and end are positions
// of the text the edit applies to (each edit of a list against the text the previous one left) and
// start <= end. A position is an integer 0 <= p <= len(text) in the target's offset unit that is
// not strictly inside a character (`editPos`, the target's: its string encoding's). A malformed
// edit is rejected (`editReject`, the target's: TS throws a RangeError, Go and Rust panic) before
// the document changes: the documents assign their new state only after every edit applied.
const editRangeFn = (): Fn => ({
  name: 'editRange',
  doc: 'The edit\'s range in text, which it must be a range of (editReject otherwise).',
  params: [{ name: 'text', ty: 'str' }, { name: 'e', ty: 'edit' }],
  ret: ['int', 'int'],
  body: [
    let_('start', 'int', { k: 'editInt', e: x('e'), f: 'start' }),
    let_('end', 'int', { k: 'editInt', e: x('e'), f: 'end' }),
    if_({ k: 'not', e: and(le('start', 'end'), call('editPos', 'text', 'start'), call('editPos', 'text', 'end')) }, [{ k: 'run', call: call('editReject', 'start', 'end', len('text')) }]),
    ret('start', 'end'),
  ],
});
// The target's own routines of the rule above (printed with each target's documents).
const editExterns = (): Fn[] => [
  { name: 'editPos', doc: '', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['bool'], body: [], extern: true },
  { name: 'editReject', doc: '', params: [{ name: 'start', ty: 'int' }, { name: 'end', ty: 'int' }, { name: 'n', ty: 'int' }], ret: [], body: [], extern: true },
];

const applyEditsFn = (): Fn => ({
  name: 'applyEdits',
  doc: 'Text after applying edits in order (each against the previous result).',
  params: [{ name: 'text', ty: 'str' }, { name: 'edits', ty: 'edits' }],
  ret: ['str'],
  body: [
    let_('out', 'str', { k: 'own', e: x('text') }),
    { k: 'forEach', v: 'e', list: x('edits'), body: [
      { k: 'letCall', names: ['start', 'end'], call: call('editRange', 'out', 'e') },
      set('out', { k: 'splice', s: x('out'), a: x('start'), b: x('end'), ins: { k: 'editText', e: x('e') } }),
    ] },
    ret('out'),
  ],
});

const findTokAtOffKindFn = (): Fn => ({
  name: 'findTokAtOffKind',
  doc: 'Index of the first token at offset off with kind kid (tokens sorted by off), or -1.',
  params: [{ name: 'toks', ty: 'metas' }, { name: 'off', ty: 'int' }, { name: 'kid', ty: 'int' }],
  ret: ['int'],
  body: [
    let_('lo', 'int', I(0)),
    let_('hi', 'int', len('toks')),
    while_(lt('lo', 'hi'), [
      let_('mid', 'int', shr(add('lo', 'hi'), I(1))),
      if_(lt(mi(at('toks', 'mid'), 'off'), 'off'), [set('lo', add('mid', I(1)))], [set('hi', 'mid')]),
    ]),
    while_(and(lt('lo', len('toks')), eq(mi(at('toks', 'lo'), 'off'), 'off')), [
      if_(eq(mi(at('toks', 'lo'), 'kid'), 'kid'), [ret('lo')]),
      set('lo', add('lo', I(1))),
    ]),
    ret(I(-1)),
  ],
});

const reconstructParensFn = (): Fn => ({
  name: 'reconstructParens',
  doc: 'Open-paren head flags in effect after toks[b], rebuilt from pd/hd of earlier "(" tokens.',
  params: [{ name: 'toks', ty: 'metas' }, { name: 'text', ty: 'str' }, { name: 'b', ty: 'int' }],
  ret: ['bools'],
  body: [
    let_('need', 'int', I(0)),
    if_(ge('b', I(0)), [set('need', mi(at('toks', 'b'), 'pd'))]),
    let_('out', 'bools', { k: 'falses', n: x('need') }),
    let_('i', 'int', 'b'),
    while_(and(ge('i', I(0)), gt('need', I(0))), [
      let_('t', 'meta', at('toks', 'i')),
      if_(and(eq(mtext('text', 't'), S('(')), eq(mi('t', 'pd'), 'need')), [
        { k: 'setAt', list: 'out', i: sub('need', I(1)), e: mf('t', 'hd') },
        set('need', sub('need', I(1))),
      ]),
      set('i', sub('i', I(1))),
    ]),
    ret('out'),
  ],
});

const parenStacksEqFn = (): Fn => ({
  name: 'parenStacksEq',
  doc: 'Element-wise equality of two paren head stacks.',
  params: [{ name: 'a', ty: 'bools' }, { name: 'b', ty: 'bools' }],
  ret: ['bool'],
  body: [
    if_(ne(len('a'), len('b')), [ret(F)]),
    for_('i', I(0), len('a'), [if_(ne(at('a', 'i'), at('b', 'i')), [ret(F)])]),
    ret(T),
  ],
});

// ---- anchor rule (ii): reads past a token's end + 1 ----

const code = (s: Ex, i: Ex): Expr => ({ k: 'code', s: x(s), i: x(i) });
const or = (...es: Ex[]): Expr => es.map(x).reduce((a, b) => ({ k: 'bin', op: 'or', a, b }));
// Whether code unit c may be one of the units of `set`: its ASCII members compared, and any unit
// beyond ASCII taken as one when the set has a member beyond ASCII (a UTF-8 target's units of one
// character are all >= 128, a UTF-16 target's too), so the test errs only towards membership.
function inUnits(c: Ex, set: CSet): Expr {
  const ascii = set.filter(([a]) => a <= 127).map(([a, b]): [number, number] => [Math.max(0, a), Math.min(127, b)]);
  const tests: Expr[] = ascii.map(([a, b]) => (a === b ? eq(c, I(a)) : and(ge(c, I(a)), le(c, I(b)))));
  if (set.some(([, b]) => b >= 128)) tests.push(ge(c, I(128)));
  return tests.length ? or(...tests) : F;
}

// The tables of the unit sets the reads test (relexOverEnd, relexInReach): one per distinct set of
// ASCII units, a unit beyond ASCII a member when the set has one (as inUnits). A set of at most two
// ranges stays a comparison: its table would be the longer spelling.
class UnitSets {
  sets: CharSet[] = [];
  private byKey = new Map<string, string>();
  test(c: Ex, set: CSet): Expr {
    const ascii = set.filter(([a]) => a <= 127).map(([a, b]): [number, number] => [Math.max(0, a), Math.min(127, b)]);
    if (ascii.length <= 2) return inUnits(c, set);
    const key = JSON.stringify(ascii);
    let name = this.byKey.get(key);
    if (!name) {
      name = `relexUnits${this.sets.length}`;
      this.byKey.set(key, name);
      this.sets.push({ name, ranges: ascii, cold: true });
    }
    const t: Expr = { k: 'inSet', set: name, c: x(c) };
    return set.some(([, b]) => b >= 128) ? or(t, ge(c, I(128))) : t;
  }
}

// Sorted units as ranges of consecutive ones.
const unitRuns = (us: number[]): CSet => {
  const out: [number, number][] = [];
  for (const b of [...us].sort((p, q) => p - q)) {
    const last = out[out.length - 1];
    if (last && last[1] + 1 === b) last[1] = b; else out.push([b, b]);
  }
  return out;
};

const readsBeforeFn = (m: RelexMode): Fn => {
  const body: Stmt[] = m.look.arms.length ? [let_('r', 'int', I(0)), if_(ge('off', len('text')), [ret('r')]), let_('u', 'int', code('text', 'off'))] : [let_('r', 'int', I(0))];
  m.look.arms.forEach((arm, ai) => {
    const steps: Stmt[] = [];
    arm.cands.forEach((c, k) => {
      if (c.tok !== null) steps.push(if_(eq('kid', I(m.kidOf(c.tok))), [ret('r')]));
      if (c.readEnd) steps.push(let_(`e${ai}_${k}`, 'int', call(c.readEnd, 'text', 'off')), if_(gt(`e${ai}_${k}`, 'r'), [set('r', `e${ai}_${k}`)]));
    });
    const test = arm.units === null ? ge('u', I(128)) : inUnits('u', unitRuns(arm.units));
    body.push(if_(test, [...steps, ret('r')]));
  });
  body.push(ret('r'));
  return {
    name: 'relexReadsBefore',
    doc: 'Where the failed attempts that decided the token of kind kid at off read to (exclusive): the attempts its dispatch arm makes\nbefore its own candidate that can read past its end + 1; 0 when none.',
    params: [{ name: 'text', ty: 'str' }, { name: 'off', ty: 'int' }, { name: 'kid', ty: 'int' }],
    ret: ['int'],
    body,
  };
};

const overEndFn = (m: RelexMode, u: UnitSets): Fn => ({
  name: 'relexOverEnd',
  doc: 'Where the match of the token of kind kid that ends at e read to (exclusive), when it can be past e + 1: through the units\nits pattern can pass, from a unit its match can read further at; 0 otherwise.',
  params: [{ name: 'text', ty: 'str' }, { name: 'e', ty: 'int' }, { name: 'kid', ty: 'int' }],
  ret: ['int'],
  body: [
    if_(ge('e', len('text')), [ret(I(0))]),
    let_('c', 'int', code('text', 'e')),
    ...m.look.over.map((o) => if_(and(eq('kid', I(m.kidOf(o.tok))), u.test('c', o.trig)), [
      let_('q', 'int', 'e'),
      while_(lt('q', len('text')), [
        let_('u', 'int', code('text', 'q')),
        if_({ k: 'not', e: u.test('u', o.examined) }, [BREAK]),
        set('q', add('q', I(1))),
      ]),
      ret(add('q', I(1))),
    ])),
    ret(I(0)),
  ],
});

const inReachFn = (m: RelexMode, u: UnitSets): Fn => ({
  name: 'relexInReach',
  doc: 'Whether a read past a token\'s end + 1 can pass code unit c.',
  params: [{ name: 'c', ty: 'int' }],
  ret: ['bool'],
  body: [ret(u.test('c', m.look.reach))],
});

// The inert attribute (RelexMode.inert): the lexer reads an open tag for it only when its prefix P occurs at or after the
// tag's name, and a tag it does not read records no read end. So a kept tag's choice depends on the whole text after it:
// whether P occurs there. Text before r0 = start - |P| + 1 is common to both texts, and so is every occurrence starting at
// or after the edit's end (shifted); the choice of a tag before the edit flips only when an occurrence starting in
// [r0, end) of the old text and one starting in [r0, editEnd) of the new one are not both present or both absent, and no
// occurrence follows the edit; the tags it flips are those after the last occurrence starting before r0. The edit is
// then taken as starting there (the text before it is common: an earlier start only relexes more), so every flipped tag
// is lexed again: its tokens and its read end are a fresh scan's. The unbounded searches run only on a flip.
function inertStartFn(m: RelexMode): Fn {
  const P = m.inert, has = (s: string, i: Ex): Expr => ({ k: 'hasAt', s: x(s), i: x(i), lit: P });
  return {
    name: 'relexInertStart',
    doc: 'Where the anchor search takes the edit [start, end) (newText: [start, editEnd)) to start: start, or earlier when it\nflips whether the inert prefix occurs after the tags before it.',
    params: [{ name: 'oldText', ty: 'str' }, { name: 'newText', ty: 'str' }, { name: 'start', ty: 'int' }, { name: 'end', ty: 'int' }, { name: 'editEnd', ty: 'int' }],
    ret: ['int'],
    body: [
      let_('r0', 'int', sub('start', I(P.length - 1))),
      if_(lt('r0', I(0)), [set('r0', I(0))]),
      let_('was', 'bool', F),
      for_('i', 'r0', 'end', [if_(has('oldText', 'i'), [set('was', T), BREAK])]),
      let_('now', 'bool', F),
      for_('i', 'r0', 'editEnd', [if_(has('newText', 'i'), [set('now', T), BREAK])]),
      if_(eq('was', 'now'), [ret('start')]),
      for_('i', 'end', len('oldText'), [if_(has('oldText', 'i'), [ret('start')])]),
      let_('l', 'int', sub('r0', I(1))),
      while_(and(ge('l', I(0)), { k: 'not', e: has('oldText', 'l') }), [set('l', sub('l', I(1)))]),
      if_(lt('l', I(0)), [ret(I(0))]),
      ret('l'),
    ],
  };
}

function windowRelexStepFn(m: RelexMode): Fn {
  // the edit start the anchor search reads: an inert decision the edit flips moves it back (relexInertStart)
  const ST = m.inert ? 'from' : 'start';
  const anchorSearch: Stmt[] = [
    // the last token that ends before the edit start (token ends never decrease: a binary search)
    let_('lo', 'int', I(0)),
    let_('hi', 'int', len('oldToks')),
    while_(lt('lo', 'hi'), [
      let_('mid', 'int', shr(add('lo', 'hi'), I(1))),
      if_(lt(mi(at('oldToks', 'mid'), 'end'), ST), [set('lo', add('mid', I(1)))], [set('hi', 'mid')]),
    ]),
    let_('maxIdx', 'int', sub('lo', I(1))),
    let_('rb', 'int', I(-1)),
    if_(ge('maxIdx', I(0)), [set('rb', sub('maxIdx', I(1)))]),
  ];
  if (frames(m)) {
    anchorSearch.push(
      { k: 'comment', text: 'Template depth cannot be restored from meta: resume only after a td == 0 token, one that ends before the edit.' },
      if_(ge('rb', I(0)), [
        let_('rb0', 'int', 'rb'),
        set('rb', I(-1)),
        for_('i', 'rb0', len('oldToks'), [
          // a token ending at the edit start was decided by reading the unit there (its end + 1),
          // unless it is a template piece (it ends at its delimiter)
          if_(gt(mi(at('oldToks', 'i'), 'end'), ST), [BREAK]),
          // (in a total lex a piece ending at the end of input may be unterminated, or a zero-width
          // tail: it read to the end, so it anchors no edit there)
          ...(m.kidTpl.length && m.total
            ? [if_(and(eq(mi(at('oldToks', 'i'), 'end'), ST), or(ge(ST, len('oldText')), and(...m.kidTpl.map((k) => ne(mi(at('oldToks', 'i'), 'kid'), I(k)))))), [BREAK])]
            : m.kidTpl.length
            ? [if_(and(eq(mi(at('oldToks', 'i'), 'end'), ST), ...m.kidTpl.map((k) => ne(mi(at('oldToks', 'i'), 'kid'), I(k)))), [BREAK])]
            : [if_(eq(mi(at('oldToks', 'i'), 'end'), ST), [BREAK])]),
          if_(eq(mi(at('oldToks', 'i'), 'td'), I(0)), [set('rb', 'i'), BREAK]),
        ]),
        // A root region: none of those is at depth 0 (a tag's tokens are, its text after it is):
        // the anchor is the last one before them at depth 0 (the walk back below).
        ...(m.root ? [if_(lt('rb', I(0)), [
          set('rb', 'rb0'),
          while_(and(ge('rb', I(0)), ne(mi(at('oldToks', 'rb'), 'td'), I(0))), [set('rb', sub('rb', I(1)))]),
        ])] : []),
      ]),
    );
  }
  if (looks(m)) {
    anchorSearch.push(
      { k: 'comment', text: 'Anchor rule (ii): no token at or before the anchor read the edit; only tokens after z can.' },
      let_('z', 'int', sub(ST, I(1))),
      while_(and(ge('z', I(0)), call('relexInReach', code('oldText', 'z'))), [set('z', sub('z', I(1)))]),
      let_('w', 'int', 'rb'),
      while_(and(ge('w', I(0)), gt(mi(at('oldToks', 'w'), 'off'), 'z')), [
        let_('wt', 'meta', at('oldToks', 'w')),
        // relexOverEnd exists only for a mode with a token whose match can read past its end + 1
        // ... and relexReadsBefore only for one with a noted failed attempt (a dispatch arm of the look plan)
        if_(m.look.arms.length === 0 ? gt(call('relexOverEnd', 'oldText', mi('wt', 'end'), mi('wt', 'kid')), ST) : m.look.over.length ? or(
          gt(call('relexReadsBefore', 'oldText', mi('wt', 'off'), mi('wt', 'kid')), ST),
          gt(call('relexOverEnd', 'oldText', mi('wt', 'end'), mi('wt', 'kid')), ST),
        ) : gt(call('relexReadsBefore', 'oldText', mi('wt', 'off'), mi('wt', 'kid')), ST), [set('rb', sub('w', I(1)))]),
        set('w', sub('w', I(1))),
      ]),
    );
    if (frames(m)) {
      anchorSearch.push(
        { k: 'comment', text: 'Back to a td == 0 token at or before it.' },
        while_(and(ge('rb', I(0)), ne(mi(at('oldToks', 'rb'), 'td'), I(0))), [set('rb', sub('rb', I(1)))]),
      );
    }
  }

  // Old token o at the shifted offset is interchangeable with t when its lexical identity and
  // the lexer state after it match; then the rest of the old stream is adopted shifted.
  const same: Expr[] = [
    eq(mi('o', 'kid'), ti('t', 'kid')),
    eq(mi('o', 'end'), sub(ti('t', 'end'), 'delta')),
    eq(mf('o', 'nl'), tnl('t')),
    eq(mtext('oldText', 'o'), { k: 'substr', s: x('newText'), a: ti('t', 'off'), b: ti('t', 'end') }),
  ];
  if (m.newline) same.push(eq(mi('o', 'fd'), 'flowDepth'));
  if (m.root) same.push(eq(mi('o', 'fd'), wordLo(rootWord())), eq(mi('o', 'pd'), shr(rootWord(), I(16))));
  if (m.elements) same.push(eq(mi('o', 'td'), I(0)), eq(tdOf('t', depthNow(m)), I(0)));
  else if (m.template) same.push(eq(mi('o', 'td'), I(0)), eq(depthNow(m), I(0)));
  const pre: Stmt[] = [];
  if (m.regex) {
    same.push(eq(mi('o', 'pd'), len('parenHead')), eq(mf('o', 'lc'), 'lastClose'), eq(mf('o', 'lb'), 'lastBang'));
    pre.push(
      let_('newPrev', 'str', S('')),
      if_(gt(len('out'), I(1)), [set('newPrev', mtext('newText', at('out', sub(len('out'), I(2)))))]),
      let_('oldPrev', 'str', S('')),
      if_(ge('oIdx', I(1)), [set('oldPrev', mtext('oldText', at('oldToks', sub('oIdx', I(1)))))]),
    );
    same.push(eq('newPrev', 'oldPrev'));
  }
  const adopt: Stmt[] = [
    for_('j', add('oIdx', I(1)), len('oldToks'), [
      push('out', { k: 'shiftMeta', m: at('oldToks', 'j'), delta: x('delta') }),
      push('outT', { k: 'shiftTok', t: at('oldTk', 'j'), delta: x('delta') }),
    ]),
    ret('out', 'outT', 'relexed', NO_ERR),
  ];
  const onCandidate: Stmt[] = m.regex
    ? [if_(and(...same), [let_('oldStack', 'bools', call('reconstructParens', 'oldToks', 'oldText', 'oIdx')), if_(call('parenStacksEq', 'oldStack', 'parenHead'), adopt)])]
    : [if_(and(...same), adopt)];

  return {
    name: nm(m, 'windowRelexStep'),
    doc: 'One edit: keep tokens before the anchor, relex from the anchor with restored lexer state,\n' +
      'and adopt the shifted old suffix at the first token past the edit whose state matches.\n' +
      'The tokens (oldTk, one per meta) go the same way: kept, the lexer\'s own, shifted.\nReturns (new meta, new tokens, tokens relexed, the lexer error or none).',
    params: [
      { name: 'oldText', ty: 'str' }, { name: 'oldToks', ty: 'metas' }, { name: 'oldTk', ty: 'toks' }, { name: 'newText', ty: 'str' },
      { name: 'start', ty: 'int' }, { name: 'end', ty: 'int' }, { name: 'ins', ty: 'str' },
    ],
    ret: ['metas', 'toks', 'int', ERR],
    body: [
      let_('delta', 'int', sub(len('ins'), sub('end', 'start'))),
      let_('editEnd', 'int', add('start', len('ins'))),
      ...(m.inert ? [let_('from', 'int', call('relexInertStart', 'oldText', 'newText', 'start', 'end', 'editEnd'))] : []),
      ...anchorSearch,
      { k: 'comment', text: 'Growth estimate: old length plus the len/2 token density of the inserted text.' },
      let_('out', 'metas', { k: 'prefix', list: x('oldToks'), n: add('rb', I(1)), estimate: add(add(len('oldToks'), shr(len('ins'), I(1))), I(2)) }),
      let_('outT', 'toks', { k: 'prefix', list: x('oldTk'), n: add('rb', I(1)), estimate: add(add(len('oldTk'), shr(len('ins'), I(1))), I(2)) }),
      let_('scanOff', 'int', I(0)),
      ...stateLets(m),
      if_(ge('rb', I(0)), [let_('anchor', 'meta', at('oldToks', 'rb')), ...restoreFromAnchor(m)]),
      let_('scratch', 'toks', newList('toks')),
      let_('relexed', 'int', I(0)),
      let_('err', ERR, NO_ERR),
      while_(lt('scanOff', len('newText')), [
        let_('before', 'int', len('scratch')),
        lexStep(m, 'newText', 'scanOff', 'scratch'),
        ...softErr(m),
        if_(failed('err'), [ret('out', 'outT', 'relexed', 'err')]),
        if_(eq(len('scratch'), 'before'), [BREAK]),
        ...stepToks(m, 'scratch', [
          push('out', metaOf(m, 't')),
          push('outT', 't'),
          set('relexed', add('relexed', I(1))),
          if_(ge(ti('t', 'off'), 'editEnd'), [
            let_('oIdx', 'int', call('findTokAtOffKind', 'oldToks', sub(ti('t', 'off'), 'delta'), ti('t', 'kid'))),
            if_(ge('oIdx', I(0)), [let_('o', 'meta', at('oldToks', 'oIdx')), ...pre, ...onCandidate]),
          ]),
        ]),
      ]),
      ret('out', 'outT', 'relexed', 'err'),
    ],
  };
}

/** The arguments of a relexEdits call: the old tokens only in a mode with a windowed relex (the one that reads them). */
export const relexEditsArgs = (ir: ParserIR, text: string, toks: string, tk: string, edits: string): string[] => (relexMode(ir).window ? [text, toks, tk, edits] : [text, edits]);

export const RELEX_EDITS = 'relexEdits';
/** The total document's relexEdits (emitRelexTotal); its call takes relexEditsArgs's arguments. */
export const RELEX_EDITS_TOTAL = 'relexEditsTotal';
function relexEditsFn(m: RelexMode): Fn {
  const doc = 'Apply edits to (text, meta, tokens): returns (new text, new meta, new tokens, tokens relexed, the lexer error or none).\nThe tokens are the lexer\'s, one per meta: a document keeps both. With a lexer error the three are unspecified.';
  const params = [{ name: 'text', ty: 'str' as Ty }, { name: 'toks', ty: 'metas' as Ty }, { name: 'tk', ty: 'toks' as Ty }, { name: 'edits', ty: 'edits' as Ty }];
  if (!m.window) {
    // the old tokens are not read: the call passes none (relexEditsArgs)
    params.splice(1, 2);
    return {
      name: nm(m, RELEX_EDITS), doc: `${doc}\nThis lexer mode has no windowed relex: the whole text is re-lexed.`, params, ret: ['str', 'metas', 'toks', 'int', ERR],
      body: [
        let_('next', 'str', call('applyEdits', 'text', 'edits')),
        { k: 'letCall', names: ['meta', 'fresh', 'err'], call: call(nm(m, 'scanMetaToks'), 'next') },
        let_('n', 'int', len('meta')),
        ret('next', 'meta', 'fresh', 'n', 'err'),
      ],
    };
  }
  return {
    name: nm(m, RELEX_EDITS), doc, params, ret: ['str', 'metas', 'toks', 'int', ERR],
    body: [
      let_('curText', 'str', { k: 'own', e: x('text') }),
      let_('curToks', 'metas', { k: 'own', e: x('toks') }),
      let_('curTk', 'toks', { k: 'own', e: x('tk') }),
      let_('relexed', 'int', I(0)),
      { k: 'forEach', v: 'e', list: x('edits'), body: [
        { k: 'letCall', names: ['start', 'end'], call: call('editRange', 'curText', 'e') },
        let_('ins', 'str', { k: 'editText', e: x('e') }),
        let_('next', 'str', { k: 'splice', s: x('curText'), a: x('start'), b: x('end'), ins: x('ins') }),
        { k: 'letCall', names: ['stepToks', 'stepTk', 'stepRelexed', 'err'], call: call(nm(m, 'windowRelexStep'), 'curText', 'curToks', 'curTk', 'next', 'start', 'end', 'ins') },
        if_(failed('err'), [ret('next', 'stepToks', 'stepTk', 'relexed', 'err')]),
        set('curText', 'next'),
        set('curToks', 'stepToks'),
        set('curTk', 'stepTk'),
        set('relexed', add('relexed', 'stepRelexed')),
      ] },
      ret('curText', 'curToks', 'curTk', 'relexed', NO_ERR),
    ],
  };
}

export function relexFamilyFns(m: RelexMode): Fn[] {
  return relexFamily(m).fns;
}

// The family's functions and the unit tables they test (printed with them).
export function relexFamily(m: RelexMode): { fns: Fn[]; sets: CharSet[] } {
  const fns: Fn[] = [];
  const u = new UnitSets();
  if (!perToken(m)) fns.push(toMetaFn(m.tokFl));
  if (m.elements) fns.push(relexDepthFn());
  if (m.root) fns.push(rootDepthFn());
  fns.push(scanMetaToksFn(m), scanMetaFn(m), checkStreamEqFn(m), ...editExterns(), editRangeFn(), applyEditsFn());
  if (m.window) {
    fns.push(findTokAtOffKindFn());
    if (m.regex) fns.push(reconstructParensFn(), parenStacksEqFn());
    if (looks(m)) {
      // The read-end routines are the lex-scan family's, printed with the scanners.
      for (const name of new Set(m.look.arms.flatMap((a) => a.cands.flatMap((c) => (c.readEnd ? [c.readEnd] : []))))) {
        fns.push({ name, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'], body: [], extern: true });
      }
      fns.push(...(m.look.arms.length ? [readsBeforeFn(m)] : []), ...(m.look.over.length ? [overEndFn(m, u)] : []), inReachFn(m, u));
    }
    if (m.inert) fns.push(inertStartFn(m));
    fns.push(windowRelexStepFn(m));
  }
  fns.push(relexEditsFn(m));
  return { fns, sets: u.sets };
}

export function emitRelexFamily(ir: ParserIR, lowering: Lowering): string {
  const { fns, sets } = relexFamily(relexMode(ir));
  return printFns(lowering, fns, sets, [LEX_ERR]);
}

// The total relex's own functions: the ones whose lexing differs. The helpers they call (edit
// ranges, the anchor rule's reads, paren stacks) are the strict family's.
export function relexTotalFns(m: RelexMode): Fn[] {
  const t: RelexMode = { ...m, total: true };
  return [scanMetaToksFn(t), scanMetaFn(t), checkStreamEqFn(t), ...(t.window ? [windowRelexStepFn(t)] : []), relexEditsFn(t)];
}
/** The total relex (the recovery module's total document), printed after the strict family (emitRelexFamily), whose helpers it calls. */
export function emitRelexTotal(ir: ParserIR, lowering: Lowering): string {
  const strict = relexFamily(relexMode(ir));
  const own = relexTotalFns(relexMode(ir));
  return printFns(lowering, [...strict.fns, ...own], strict.sets, [LEX_ERR], [], (f) => own.includes(f), false);
}
