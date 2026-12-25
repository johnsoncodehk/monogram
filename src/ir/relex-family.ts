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
// this is recorded by the lexer: the lexers pay nothing for it. Clause (ii) is asked of the tokens whose
// read passes their next token's end + 1, which a document keeps (relexLookSplice), not of every token.

import { EL_INERT, EL_ROOT_FRAME, lexReadsGoal, type ParserIR, VALUE_FN, buildLexIdPlan, hasSlashSkips, elementInertAt, elementTagAt, hasAdjacentSteps, kidOf, lexTokFirstBytes, lidOf, regionKids, tplEndKids, tplPieceKids } from './parser-ir.ts';
import { IND_AT, IND_AT_HEAD, IND_FROM, IND_LINE, IND_META, IND_NEXT, IND_TAIL, type IndentRelex, hardLexKinds, indentRelexFns, indentRelexPlan } from './indent-family.ts';
import { E_CUT, E_FULL, E_LONG, TEXT_BYTES, rejectFn } from './reject-family.ts';
import { EL_CUT_AT_FN, EL_CUT_FN, EL_RAW_FN, LEX_CUT_TAG_FN, LEX_FLAGGED_FN, LEX_FLAGS_FN, QUOTE_END_FN, cutEnds, hasCut, quoteToks, rawKinds, type LookPlan, lexLookPlan } from './lex-family.ts';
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
  // Its inert elements: the lexer holds a second word inside one (inertRoot), and the meta both (relexRootWord).
  inertRoot: boolean;
  // An indent grammar's restart plan (indent-family.ts indentRelexPlan): its window has a step of its own (indentRelexStepFn).
  indent: IndentRelex | null;
  // The kinds of the region's own tokens: they carry no literal id (parser-ir.ts regionKids).
  regionKids: number[];
  // The tokens carry flags beyond nl (an indent grammar's Tok.fl): the meta keeps them, and the
  // alignment compares them.
  tokFl: boolean;
  // The grammar has an `adjacent` step: the parse of a token reads the gap before it, and the alignment compares it.
  adjacent: boolean;
  kidNl: number;
  // The kinds of a template literal that ends at its closing delimiter (the whole literal and its
  // tail; none without templates): it reads nothing past its end, so it may anchor a relex at the
  // edit start.
  kidTpl: number[];
  lidLParen: number;
  // What a token's lexing reads of the paren stack and of the last `)` and postfix-or-prefix operator (relexCarry): `)`, those
  // operators, and the units a token begins with that is read by whether an operand precedes it (a regex, a tag, a directive).
  // `heads`: a directive's head ends at an opener at the depth it began at.
  carry: { rparen: number; postfix: number[]; units: number[]; heads: boolean };
  // The lexer's reads past a token's end + 1 (anchor rule (ii)); token names resolved to kids. A total
  // relex's (total) is the total lexer's: lookTotal (lex-family.ts lexLookPlan(ir, true)).
  look: LookPlan;
  lookTotal: LookPlan;
  // The token the lexer tries only where no value stands before it (a regex), or none.
  rxTok: string | null;
  kidOf: (tok: string) => number;
  // The lexer error kinds a total lex does not continue past (indent-family.ts hardLexKinds).
  hard: number[];
  // The most tokens a text may have (Lowering.leafToks): a lex or an edit that ends with more is the error E_FULL.
  leafToks?: number;
  // Lowering.stepsElements.
  stepsElements?: true;
  // The lexer records its slash tokens (parser-ir.ts hasSlashSkips): scanMetaToks returns their list beside the tokens, so
  // a document's first bracket check does not make it by a loop over every token (2.6% of opening a 22,000-token text);
  // a window's step passes the lexer none (its tokens are not the stream's).
  slash?: boolean;
  // The lexer reads the goal the text is parsed in (ParserIR.gates): every function that lexes takes its goal word, last.
  goal?: boolean;
  // The lexer has slash forms a parse demands: the step also runs over an unchanged text (trail.algo.ts relexWin).
  again?: boolean;
  /** A total lex ends a raw body at an unfinished close tag (lex-family.ts hasCut). */
  cuts?: boolean;
  /** ... in a region entered from code, where the body may be cut to nothing (relexCutBody). */
  cutNone?: boolean;
  // The step takes the log of the parse that calls it (a slash demanded in another form: the text's lexing in the forms of the
  // log, trail.algo.ts relexWin), as the target's lexer does (Lowering.logParam); the document's relex passes none.
  log?: boolean;
  // The kinds of a template's pieces, and an element's names (relexHeld): the tokens whose text the parser reads. kinds: a name's (none: a name is a
  // rule's tokens); the literal before a start tag's name and the token kind before an end tag's;
  // seps: the literals a name may stand behind in a tag.
  tplKids: number[];
  names: { kinds: number[]; open: string; close: number; seps: string[] } | null;
  // A total lex's relex (the recovery module's total document, relexTotalMode): every step lexes
  // totally (an unterminated token is a token; an unknown character a token of no kind); only, in
  // indent mode, an error of INDENT_ERRORS (hardLexKinds) stops it. The functions are the strict ones'
  // with the suffix `Total`, printed beside them (emitRelexTotal).
  total?: boolean;
  // ... and each step tells whether its edit left the tokens as the parse reads them (relexHeld), where it is asked to (`stay`).
  stays?: boolean;
  // A document keeps its tokens and its tree while its text does not lex (relexHolds).
  hold: boolean;
  // ... and parses the tokens before the error (slash forms: the parse may demand another reading of what the lexer stopped at): a
  // strict step that stops gives them, as how many of the old tokens it kept and the tokens it lexed after those.
  stop: boolean;
}

/** Whether an edit relexes a window of the text (docs/REGIONS.md "Relex"), not all of it. */
export const relexWindow = (ir: ParserIR): boolean => (ir.indent ? indentRelexPlan(ir) !== null : (!ir.regexCtx && !ir.tpl) || !ir.newlineCfg);
export function relexMode(ir: ParserIR, leafToks?: number, stepsElements?: true): RelexMode {
  const indent = indentRelexPlan(ir);
  const window = relexWindow(ir);
  const ids = buildLexIdPlan(ir);
  const newline = window && !!ir.newlineCfg;
  const regex = window && !!ir.regexCtx;
  // a root region's word goes in the meta's pd and fd (metaOf): they must be idle
  if (window && ir.elements?.root && (newline || regex)) throw new Error('portable: a root region with a regex context or a newline config: the relex meta has no room for the root word');
  return {
    window,
    hold: window,
    stop: window && ir.slash !== undefined,
    newline,
    regex,
    ...(window && hasSlashSkips(ir) ? { slash: true } : {}),
    ...(lexReadsGoal(ir) ? { goal: true } : {}),
    ...(window && ir.slash !== undefined ? { again: true } : {}),
    ...(hasCut(ir) ? { cuts: true, ...(cutEnds(ir) ? {} : { cutNone: true }) } : {}),
    template: window && !ir.indent && !!ir.tpl,   // (an indent grammar's holes: indent-family.ts IndentRelex.holes)
    elements: window && !!ir.elements,
    raw: window && !!ir.elements && elementTagAt(ir.elements),
    inert: window && !!ir.elements && elementInertAt(ir.elements) ? ir.elements.root!.inert!.prefix : '',
    root: window && !!ir.elements?.root,
    inertRoot: window && !!ir.elements?.root?.inert,
    indent,
    regionKids: regionKids(ir, ids),
    tokFl: !!ir.indent,
    adjacent: hasAdjacentSteps(ir),
    kidNl: newline ? kidOf(ids, ir.newlineCfg!.token) : -1,
    kidTpl: tplEndKids(ir, ids),
    tplKids: tplPieceKids(ir, ids),
    names: ir.container && ir.elements ? { kinds: ir.container.nameKinds.map((k) => kidOf(ids, k)), open: ir.elements.tagOpen, close: ir.elements.closeTag ? kidOf(ids, ir.elements.closeTag) : -1, seps: [...ir.container.nameLits, ...(ir.elements.closeTag ? [] : [ir.elements.closeMarker])] } : null,
    lidLParen: regex ? lidOf(ids, '(') : -1,
    carry: regex ? {
      rparen: lidOf(ids, ')'), postfix: ir.regexCtx!.postfixAfterValue.map((p) => lidOf(ids, p)),
      units: [...new Set([
        ...lexTokFirstBytes(ir.tokens.find((t) => t.name === ir.regexCtx!.regexToken)!)!.bytes,
        ...(ir.elements ? [ir.elements.tagOpen, ...(ir.elements.directives?.open ?? []).map((d) => d.lit)].map((s) => s.charCodeAt(0)) : []),
      ])],
      heads: !!ir.elements?.directives?.open.length,
    } : { rparen: -1, postfix: [], units: [], heads: false },
    // lexLookPlan asks relexMode only for `window`: resolved lazily, after this returns.
    get look() { return lexLookPlan(ir); },
    get lookTotal() { return lexLookPlan(ir, true); },
    kidOf: (tok) => kidOf(ids, tok),
    rxTok: regex ? ir.regexCtx!.regexToken : null,
    hard: hardLexKinds(!!ir.indent, leafToks !== undefined),
    ...(leafToks !== undefined ? { leafToks } : {}),
    ...(stepsElements ? { stepsElements } : {}),
  };
}
// A family function's name in the mode: a total relex's functions carry the suffix `Total`.
const nm = (m: RelexMode, name: string): string => (m.total ? `${name}Total` : name);
const looks = (m: RelexMode): boolean => m.look.arms.length > 0 || m.look.over.length > 0;

// Meta records lexer state per token only when some state field feeds the meta.
const perToken = (m: RelexMode): boolean => m.newline || m.regex || m.template || m.elements;
// Whether the lexer records the metas itself (lexStep `metas`): a step for each token of a text carried the lexer's whole state out and in again.
// Not where the grammar has elements inside code (JSX) and the target asks for a step (Lowering.stepsElements, Go): that lexer is one
// large function, and as a type-parameterised one, which is how Go keeps the test out of the plain parse, it costs the plain parse 1.4 to
// 1.5% more instructions before it records anything (measured 2026-12). Opening such a document would take 12 to 15% fewer. Asked
// again when Go compiles such a function as it does a plain one, or when that lexer no longer holds its whole loop in one function.
const records = (m: RelexMode): boolean => perToken(m) && !m.indent && !(m.stepsElements && m.elements && !m.root);
// The lexer keeps a frame stack (template holes, and element frames).
const frames = (m: RelexMode): boolean => m.template || m.elements;

// ---- expression / statement shorthands ----
type Ex = Expr | string;
const x = (e: Ex): Expr => (typeof e === 'string' ? { k: 'var', name: e } : e);
const I = (v: number): Expr => ({ k: 'int', v });
const litLen = (lit: string, plus = 0): Expr => ({ k: 'litLen', lit, plus });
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
const ttext = (text: Ex, t: Ex): Expr => ({ k: 'tokText', text: x(text), t: x(t) });
const call = (fn: string, ...args: Ex[]): Expr & { k: 'call' } => ({ k: 'call', fn, args: args.map(x) });
const newList = (ty: ListTy, cap?: Ex, text?: string): Expr => ({ k: 'newList', ty, cap: cap === undefined ? undefined : x(cap), ...(text === undefined ? {} : { text: x(text) }) });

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
    // deeper).
    f.push(
      { name: 'elEnded', ty: 'bool', init: F },
      { name: 'tagAngle', ty: 'int', init: I(0) },
      { name: 'laEnd', ty: 'int', init: I(0) },
    );
    if (m.raw) f.push({ name: 'tagAt', ty: 'depths', init: newList('depths') });
    // where the inert prefix next occurs: -1 not searched (a relex searches again from where it starts)
    if (m.inert) f.push({ name: 'inertAt', ty: 'int', init: I(-1) });
    // the root word outside the inert element the lexer is in: -1 in none (parser-ir.ts EL_INERT)
    if (m.inertRoot) f.push({ name: 'inertRoot', ty: 'int', init: I(-1) });
  }
  return f;
}

export const stateLets = (m: RelexMode): Stmt[] => lexState(m).map((f) => let_(f.name, f.ty, f.init));
// The goal word a text is lexed in: the parameter, and the argument that passes it on (RelexMode.goal).
export const goalPar = (m: RelexMode): Fn['params'] => (m.goal ? [{ name: 'gw', ty: 'int' }] : []);
const goalArg = (m: RelexMode): string[] => (m.goal ? ['gw'] : []);
export const lexStep = (m: RelexMode, text: string, pos: string, out: string, sl?: string, log?: string, metas?: string): Stmt =>
  ({ k: 'lexStep', text: x(text), pos, out, state: lexState(m).map((f) => f.name), err: 'err', ...(m.total ? { total: true } : {}), ...(m.slash ? { slash: true, ...(sl ? { sl } : {}) } : {}), ...(log ? { log } : {}), ...(records(m) ? { records: true, ...(metas ? { metas } : {}) } : {}), ...(m.goal ? { goal: x('gw') } : {}) });
// A total step's error that is no stop (an unterminated token, an unknown character, an identifier's
// invalid escape: each is a token, its diagnostic derived from the tokens by lexDiags) is dropped,
// so `err` holds only the one a total lex stops at.
export const softErr = (m: RelexMode): Stmt[] => (m.total
  ? [if_(and(failed('err'), ...m.hard.map((k) => ne({ k: 'field', e: { k: 'unwrap', e: x('err') }, f: 'kind' }, I(k)))), [set('err', NO_ERR)])]
  : []);
// The tokens one step pushed, list[before, len). A total step at the end of input pushes the last
// token and then a zero-width tail per template hole still open, each tail popping one: the lexer
// state after the step is the last tail's, and a token's template depth is that plus the tails
// after it (`rem`, counted down as they pass: metaOf), the depth right after it, as one step per
// token would record. `each` runs per token, `t` its tok local (reads: each asks it).
function stepToks(m: RelexMode, list: string, reads: boolean, each: Stmt[]): Stmt[] {
  const tok = (e: Expr): Stmt[] => (reads ? [let_('t', 'tok', e)] : []);
  if (!m.total) return [...tok(last(list)), ...each];
  const zeroTail = (t: Ex): Expr => and(eq(ti(t, 'off'), ti(t, 'end')), eq(ti(t, 'kid'), I(m.kidTpl[1]!)));
  if (!m.kidTpl.length) return [for_(reads ? 'k' : '_k', 'before', len(list), [...tok(at(list, 'k')), ...each])];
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
const depthNow = (m: RelexMode): Expr => (m.total && m.kidTpl.length ? add(len('templateStack'), 'rem') : m.root ? call('relexRootDepth', 'templateStack', ...(m.inertRoot ? ['inertRoot'] : [])) : len('templateStack'));

// A root region's word (the root frame, templateStack[0]) in the meta: its high 16 bits in pd and its low 16 in fd, both
// idle in a root region (no regex context, no newline: relexMode refuses one with either). relexRootDepth makes a token a
// restart point only where the word fits (below 2^31), so the anchor's word is restored whole (restoreFromAnchor).
const rootWord = (m: RelexMode): Expr => (m.inertRoot ? call(ROOT_WORD, 'templateStack', 'inertRoot') : at('templateStack', I(0)));
const wordLo = (w: Ex): Expr => sub(w, shl(shr(w, I(16)), I(16)));

// Meta for a freshly lexed token: the lexer state right after it. What the token is stays in the token list beside the metas alone
// (`tk` where a function takes both: meta i is token i's).
function metaOf(m: RelexMode, t: string): Expr {
  return {
    k: 'mkMeta',
    fd: m.newline ? x('flowDepth') : m.root ? wordLo(rootWord(m)) : I(0),
    pd: m.regex ? len('parenHead') : m.root ? shr(rootWord(m), I(16)) : I(0),
    lc: m.regex ? x('lastClose') : F,
    lb: m.regex ? x('lastBang') : F,
    hd: m.regex ? and(eq(ti(t, 'lid'), I(m.lidLParen)), gt(len('parenHead'), I(0)), last('parenHead')) : F,
    td: m.elements ? tdOf(t, depthNow(m)) : m.template ? call('relexFrames', depthNow(m)) : I(0),
  };
}

// Which of its fields a meta uses, for the targets that pack them in one number. There are three cases, because a grammar with a newline
// config and a regex context or templates has no window (relexMode) and a root region with a regex context or a newline config is refused.
//   brackets  lc, lb, hd; pd, the open parens; td, 3 bits (FRAMES_MAX)
//   flow      fd, the open flow brackets, alone
//   word      fd, 16 bits; pd, 15 bits, both only in a root region (its word is below 2^31 where td is 0) or fd alone in an indent grammar (the
//             height of the indent stack, at most 65,535: past it lexing starts again nowhere); td
// pd and fd count open brackets, each of them a token. Go and Rust refuse a text with more than LEAF_TOKS (2^25) tokens (E_FULL), and drop
// the lists of one that has more also between two edits of a call (relexEdits `over`), so 26 bits hold either there. TypeScript has no such
// limit, but a string there has fewer than 2^29 characters (V8 refuses a longer one on every platform), so 29 bits do.
// td counts the open frames and need not be exact: it is asked whether it is 0 (lexing starts again and joins the old
// tokens only there), and the one place that compares two of them (windowRelexStep's `lim`, a grammar with slash forms: `brackets`) reads on
// where they are equal, so two that stopped at FRAMES_MAX cost it reading and nothing else.
export const FRAMES_MAX = 7;
export type MetaLayout = 'brackets' | 'flow' | 'word';
export const metaLayout = (ir: ParserIR): MetaLayout => { const m = relexMode(ir); return m.regex ? 'brackets' : m.newline ? 'flow' : 'word'; };

// The meta of a token by the lexer's state right after it, as a function: the lexers call it (lexRecords).
export const META_AFTER = 'relexMetaAfter';
const metaAfterParams = (m: RelexMode): Fn['params'] => {
  const reads = [...(m.newline ? ['flowDepth'] : []), ...(m.regex ? ['parenHead', 'lastClose', 'lastBang'] : []), ...(frames(m) ? ['templateStack'] : []), ...(m.inertRoot ? ['inertRoot'] : []), ...(m.elements ? ['elEnded', 'laEnd'] : [])];
  return [...(m.regex || m.elements ? [{ name: 't', ty: 'tok' as const }] : []), ...lexState(m).filter((f) => reads.includes(f.name)).map((f) => ({ name: f.name, ty: f.ty }))];
};
const metaAfterFn = (m: RelexMode): Fn => ({
  name: META_AFTER, doc: 'The lexer\'s state right after a token.', params: metaAfterParams(m), ret: ['meta'], body: [ret(metaOf(m, 't'))],
});
// The same as an expression, of the token `t` a step just lexed. (A total step may have lexed tails with it, which stepToks counts: written out there.)
const metaNow = (m: RelexMode): Expr => (records(m) && !(m.total && m.kidTpl.length) ? call(META_AFTER, ...metaAfterParams(m).map((p) => p.name)) : metaOf(m, 't'));
/** What the lexer of ir passes META_AFTER: `t`, the token, and names of its state (lexState); null: it records no metas. */
export const lexRecords = (ir: ParserIR, lowering: Lowering): string[] | null => { const m = relexMode(ir, undefined, lowering.stepsElements); return records(m) ? metaAfterParams(m).map((p) => p.name) : null; };

// A token's depth under element regions, by the lexer state right after it (relexDepth).
const tdOf = (t: Ex, n: Expr = len('templateStack')): Expr => call('relexDepth', n, 'elEnded', ti(t, 'off'), 'laEnd');
const relexFramesFn = (): Fn => ({
  name: 'relexFrames',
  doc: 'A token\'s depth in a grammar without elements: the frames open after it; saturates at 7 (the state has 3 bits for it,\nand a depth that came round to 0 would be read as a place to start lexing at).',
  params: [{ name: 'n', ty: 'int' }],
  ret: ['int'],
  body: [if_(gt('n', I(FRAMES_MAX)), [ret(I(FRAMES_MAX))]), ret('n')],
});
const relexDepthFn = (): Fn => ({
  name: 'relexDepth',
  doc: 'A token\'s depth: the frames open after it, one more when it ended an element (the next token\'s lexing reads that),\nand one more when it starts before the end of a lookahead read (an edit there can change how it was lexed); saturates at 7 (relexFrames).',
  params: [{ name: 'n', ty: 'int' }, { name: 'ended', ty: 'bool' }, { name: 'off', ty: 'int' }, { name: 'la', ty: 'int' }],
  ret: ['int'],
  body: [
    let_('d', 'int', 'n'),
    if_('ended', [set('d', add('d', I(1)))]),
    if_(lt('off', 'la'), [set('d', add('d', I(1)))]),
    if_(gt('d', I(FRAMES_MAX)), [set('d', I(FRAMES_MAX))]),
    ret('d'),
  ],
});

// A root region's frames open: the stack less the root frame, which counts only while it holds a
// tag's state (bits 2-4: a tag's sub-state, its name position). In the root's children the token is at depth 0
// whatever else the word holds (an element count): the meta records the word (rootWord) and an anchor
// restores it. A word the record has no room for counts as a depth.
// In a grammar with inert elements the lexer holds two counts of open elements inside one (parser-ir.ts EL_INERT). The
// record has both in its 31 bits while they fit: the word outside the element, below 2^INNER_AT, and from there the
// element's own count, 12 bits. Where they do not it is 0, which no word is, and the token is no restart point.
const ROOT_WORD = 'relexRootWord', INNER_AT = 19;
const rootWordFn = (): Fn => ({
  name: ROOT_WORD,
  doc: 'The root word as a state records it: with the open elements of the inert element the lexer is in above the word outside it (back; -1: in none); 0: they do not fit.',
  params: [{ name: 'stack', ty: 'depths' }, { name: 'back', ty: 'int' }],
  ret: ['int'],
  body: [
    let_('w', 'int', at('stack', I(0))),
    let_('n', 'int', I(0)),
    if_(ge('back', I(0)), [set('n', shr(sub('w', I(EL_INERT)), I(5))), set('w', 'back')]),
    if_(or(ge('w', I(1 << INNER_AT)), ge('n', I(1 << (31 - INNER_AT)))), [ret(I(0))]),
    ret(add('w', shl('n', I(INNER_AT)))),
  ],
});
const rootDepthFn = (m: RelexMode): Fn => ({
  name: 'relexRootDepth',
  doc: 'The frames open in a root region: the stack less the root frame unless it holds a tag\'s state.',
  params: [{ name: 'stack', ty: 'depths' }, ...(m.inertRoot ? [{ name: 'back', ty: 'int' as const }] : [])],
  ret: ['int'],
  body: [
    let_('w', 'int', at('stack', I(0))),
    if_(and(eq(sub(shr('w', I(2)), shl(shr('w', I(5)), I(3))), I(0)), m.inertRoot ? ne(call(ROOT_WORD, 'stack', 'back'), I(0)) : lt(shr('w', I(16)), I(32768))), [ret(sub(len('stack'), I(1)))]),
    ret(len('stack')),
  ],
});

// Lexer state at the resume point, recovered from the anchor token `anchorTk` = oldTk[rb] and its meta `anchor` = oldToks[rb].
function restoreFromAnchor(m: RelexMode): Stmt[] {
  const s: Stmt[] = [set('scanOff', ti('anchorTk', 'end'))];
  if (m.newline) s.push(set('flowDepth', mi('anchor', 'fd')), set('pendingNl', eq(ti('anchorTk', 'kid'), I(m.kidNl))));
  if (m.regex) {
    // a token's literal id from its text: none for a region token (regionKids)
    const lidOfTok = (name: string, t: Expr): Stmt[] => m.regionKids.length
      ? [if_(inKids(ti(t, 'kid'), m.regionKids), [set(name, I(0))], [set(name, { k: 'lidOf', s: ttext('oldText', t) })])]
      : [set(name, { k: 'lidOf', s: ttext('oldText', t) })];
    s.push(
      ...lidOfTok('prevLid', x('anchorTk')),
      set('prevKid', ti('anchorTk', 'kid')),
      set('hasPrev', T),
      if_(ge('rb', I(1)), [
        ...lidOfTok('bpLid', at('oldTk', sub('rb', I(1)))),
        set('hasPrev2', T),
      ]),
      set('lastClose', mf('anchor', 'lc')),
      set('lastBang', mf('anchor', 'lb')),
      set('parenHead', call('reconstructParens', 'oldToks', 'oldTk', 'oldText', 'rb')),
    );
  }
  // Template depth is not restorable from meta: the anchor search only accepts td == 0. A root region's one frame
  // is: its word (the lexer pushes the root frame itself only on an empty stack).
  if (m.root) s.push(let_('rootHi', 'int', mi('anchor', 'pd')), ...(m.inertRoot ? [
    let_('rootW', 'int', add(shl('rootHi', I(16)), mi('anchor', 'fd'))),
    let_('inside', 'int', shr('rootW', I(INNER_AT))),
    if_(gt('inside', I(0)), [set('inertRoot', sub('rootW', shl('inside', I(INNER_AT)))), set('rootW', add(I(EL_INERT + EL_ROOT_FRAME), shl('inside', I(5))))]),
    push('templateStack', 'rootW'),
  ] : [push('templateStack', add(shl('rootHi', I(16)), mi('anchor', 'fd')))]), ...(m.raw ? [push('tagAt', I(-1))] : []));
  return s;
}

// ---- functions ----

function toMetaFn(): Fn {
  const zero: RelexMode = { window: false, hold: false, stop: false, newline: false, regex: false, template: false, elements: false, raw: false, inert: '', root: false, inertRoot: false, indent: null, regionKids: [], tokFl: false, adjacent: false, kidNl: -1, kidTpl: [], tplKids: [], names: null, lidLParen: -1, carry: { rparen: -1, postfix: [], units: [], heads: false }, look: { arms: [], over: [], reach: [], opens: [] }, lookTotal: { arms: [], over: [], reach: [], opens: [] }, kidOf: () => -1, rxTok: null, hard: [] };
  return {
    name: 'toMeta',
    doc: 'Stateless meta for tokens of a lexer whose meta carries no lexer state.',
    params: [{ name: 'toks', ty: 'toks' }],
    ret: ['metas'],
    body: [
      let_('meta', 'metas', newList('metas', len('toks'))),
      for_('_i', I(0), len('toks'), [push('meta', metaOf(zero, 't'))]),
      ret('meta'),
    ],
  };
}

// The error of a text of more tokens than the target's leaves can name (RelexMode.leafToks), or none.
export const TOO_MANY = 'tooMany';
const tooManyFn = (most: number): Fn => ({
  name: TOO_MANY, doc: '', params: [{ name: 'toks', ty: 'toks' }], ret: [ERR],
  body: [
    if_(le(len('toks'), I(most)), [ret(NO_ERR)]),
    let_('t', 'tok', at('toks', I(most))),
    ret({ k: 'some', e: { k: 'mkRec', rec: 'LexErr', fields: { kind: I(E_FULL), off: ti('t', 'off'), end: ti('t', 'end') } } }),
  ],
});

// The error of a text longer than those targets' offsets reach, or none. (`most` is a variable: where an int has 32 bits no text is
// longer, and a comparison with a literal would be a compiler's warning.)
export const TOO_LONG = 'tooLong';
const tooLongFn = (): Fn => ({
  name: TOO_LONG, doc: '', params: [{ name: 'src', ty: 'str' }], ret: [ERR],
  body: [
    let_('most', 'int', I(TEXT_BYTES)),
    if_(le(len('src'), 'most'), [ret(NO_ERR)]),
    let_('off', 'int', 'most'),
    while_({ k: 'not', e: call('editPos', 'src', 'off') }, [set('off', sub('off', I(1)))]),
    ret({ k: 'some', e: { k: 'mkRec', rec: 'LexErr', fields: { kind: I(E_LONG), off: x('off'), end: len('src') } } }),
  ],
});

function scanMetaToksFn(m: RelexMode): Fn {
  const doc = m.total ? 'Fresh total lex of src: (meta, tokens, the error it stops at or none).' : 'Fresh lex of src: (meta, tokens).';
  if (!perToken(m)) {
    return {
      name: nm(m, 'scanMetaToks'), doc, params: [{ name: 'src', ty: 'str' }, ...goalPar(m)], ret: ['metas', 'toks', ERR],
      body: [{ k: 'lexAll', text: x('src'), out: 'toks', err: 'err', ...(m.total ? { total: true } : {}), ...(m.goal ? { goal: x('gw') } : {}) }, ...softErr(m), ret(call('toMeta', 'toks'), 'toks', 'err')],
    };
  }
  return {
    name: nm(m, 'scanMetaToks'),
    doc: `${doc}${records(m) ? ' The lexer records each meta but the last one\'s.' : ' One lexFrom step per token so each meta records the lexer state after it.'}\nBoth lists grow as tokens are pushed: their length is known only once the scan ends.${m.slash ? '\nThe last result: the indices of the slash tokens.' : ''}`,
    params: [{ name: 'src', ty: 'str' }, ...goalPar(m)],
    ret: ['metas', 'toks', ERR, ...(m.slash ? ['idxs' as const] : [])],
    body: [
      let_('toks', 'toks', newList('toks', undefined, 'src')),
      let_('meta', 'metas', newList('metas')),
      ...(m.slash ? [let_('sl', 'idxs', newList('idxs'))] : []),
      let_('pos', 'int', I(0)),
      let_('err', ERR, m.leafToks !== undefined ? call(TOO_LONG, 'src') : NO_ERR),
      ...(m.leafToks !== undefined ? [if_(failed('err'), [ret('meta', 'toks', 'err', ...(m.slash ? ['sl'] : []))])] : []),
      ...stateLets(m),
      while_(lt('pos', len('src')), [
        lexStep(m, 'src', 'pos', 'toks', 'sl', undefined, 'meta'),
        ...softErr(m),
        if_(failed('err'), [BREAK]),
        if_(eq(len('toks'), len('meta')), [BREAK]),
        ...(m.total ? [let_('before', 'int', len('meta'))] : []),
        ...stepToks(m, 'toks', m.regex || m.elements, [push('meta', metaNow(m))]),
      ]),
      // (no tokens then: a grammar with slash forms parses those before a lexer error)
      ...(m.leafToks !== undefined ? [
        let_('full', ERR, call(TOO_MANY, 'toks')),
        if_(failed('full'), [let_('none', 'toks', newList('toks')), ret('meta', 'none', 'full', ...(m.slash ? ['sl'] : []))]),
      ] : []),
      ret('meta', 'toks', 'err', ...(m.slash ? ['sl'] : [])),
    ],
  };
}

const checkStreamEqFn = (m: RelexMode): Fn => {
  // stop (a strict document's that parses the tokens before a lexer error, RelexMode.stop): tk are those and stop is the error, or none.
  const stop = m.stop && !m.total, E = (e: string, f: string): Expr => ({ k: 'field', e: { k: 'unwrap', e: x(e) }, f } as Expr);
  const metas: Stmt[] = [
    ...(m.indent ? [let_('fresh', 'metas', call(IND_META, 'text', 'freshTk', I(1), I(0)))] : []),
    if_(ne(len('fresh'), len('meta')), [ret(F)]),
    for_('i', I(0), len('fresh'), [
      let_('f', 'meta', at('fresh', 'i')),
      let_('g', 'meta', at('meta', 'i')),
      if_({ k: 'not', e: { k: 'metaEq', a: x('f'), b: x('g') } }, [ret(F)]),
    ]),
  ];
  return {
    name: nm(m, 'checkStreamEq'),
    doc: `A document's meta and tokens == a fresh scan's (every field of both)${stop ? '; stop: up to that error' : ''}.`,
    params: [{ name: 'text', ty: 'str' }, { name: 'meta', ty: 'metas' }, { name: 'tk', ty: 'toks' }, ...(stop ? [{ name: 'stop', ty: ERR }] : []), ...goalPar(m)],
    ret: ['bool'],
    body: [
      { k: 'letCall', names: [m.indent ? '_' : 'fresh', 'freshTk', 'err', ...(m.slash ? ['_'] : [])], call: call(nm(m, 'scanMetaToks'), 'text', ...goalArg(m)) },
      ...(stop ? [let_('cut', 'bool', F), if_(failed('stop'), [
        // (THE CUT: tk are the text's first tokens)
        set('cut', eq(E('stop', 'kind'), I(E_CUT))),
        if_({ k: 'not', e: x('cut') }, [
          if_({ k: 'not', e: failed('err') }, [ret(F)]),
          if_(or(ne(E('err', 'kind'), E('stop', 'kind')), ne(E('err', 'off'), E('stop', 'off')), ne(E('err', 'end'), E('stop', 'end'))), [ret(F)]),
        ]),
      ], [if_(failed('err'), [ret(F)]), ...metas])] : [
        if_(failed('err'), [ret(F)]),
        ...metas,
      ]),
      if_(stop ? or(lt(len('freshTk'), len('tk')), and({ k: 'not', e: x('cut') }, ne(len('freshTk'), len('tk')))) : ne(len('freshTk'), len('tk')), [ret(F)]),
      for_('i', I(0), len(stop ? 'tk' : 'freshTk'), [
        if_({ k: 'not', e: { k: 'tokEq', a: at('freshTk', 'i'), b: at('tk', 'i') } }, [ret(F)]),
      ]),
      ret(T),
    ],
  };
};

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
    let_('out', 'str', { k: 'lend', e: x('text') }),
    { k: 'forEach', v: 'e', list: x('edits'), body: [
      { k: 'letCall', names: ['start', 'end'], call: call('editRange', 'out', 'e') },
      set('out', { k: 'splice', s: x('out'), a: x('start'), b: x('end'), ins: { k: 'editText', e: x('e') } }),
    ] },
    ret('out'),
  ],
});

const joinEditsFn = (): Fn => ({
  name: 'joinEdits',
  doc: 'The edits of a call from the one at from on, as ONE edit of text: the text after them, the edit\'s start and end, and where its inserted text ends in the new one.',
  params: [{ name: 'text', ty: 'str' }, { name: 'edits', ty: 'edits' }, { name: 'from', ty: 'idx' }],
  ret: ['str', 'int', 'int', 'int'],
  body: [
    let_('out', 'str', { k: 'lend', e: x('text') }),
    // out[a, b): what the edits so far wrote or removed around; the text before a and after b is as it was
    let_('a', 'int', len('text')),
    let_('b', 'int', I(0)),
    let_('i', 'idx', I(0)),
    { k: 'forEach', v: 'e', list: x('edits'), body: [
      if_(ge('i', 'from'), [
        { k: 'letCall', names: ['start', 'end'], call: call('editRange', 'out', 'e') },
        let_('ins', 'str', { k: 'editText', e: x('e') }),
        if_(lt('start', 'a'), [set('a', 'start')]),
        if_(gt('end', 'b'), [set('b', 'end')]),
        set('b', add('b', sub(len('ins'), sub('end', 'start')))),
        set('out', { k: 'splice', s: x('out'), a: x('start'), b: x('end'), ins: x('ins') }),
      ]),
      set('i', add('i', I(1))),
    ] },
    let_('outLen', 'int', len('out')),
    let_('stop', 'int', sub('b', sub('outLen', len('text')))),
    ret('out', 'a', 'stop', 'b'),
  ],
});

const findTokAtOffKindFn = (): Fn => ({
  name: 'findTokAtOffKind',
  doc: 'Index of the first token at offset off with kind kid (tokens sorted by off), or -1.',
  params: [{ name: 'tk', ty: 'toks' }, { name: 'off', ty: 'int' }, { name: 'kid', ty: 'int' }],
  ret: ['int'],
  body: [
    let_('lo', 'int', I(0)),
    let_('hi', 'int', len('tk')),
    while_(lt('lo', 'hi'), [
      let_('mid', 'int', shr(add('lo', 'hi'), I(1))),
      if_(lt(ti(at('tk', 'mid'), 'off'), 'off'), [set('lo', add('mid', I(1)))], [set('hi', 'mid')]),
    ]),
    while_(and(lt('lo', len('tk')), eq(ti(at('tk', 'lo'), 'off'), 'off')), [
      if_(eq(ti(at('tk', 'lo'), 'kid'), 'kid'), [ret('lo')]),
      set('lo', add('lo', I(1))),
    ]),
    ret(I(-1)),
  ],
});

const reconstructParensFn = (): Fn => ({
  name: 'reconstructParens',
  doc: 'Open-paren head flags in effect after toks[b], rebuilt from pd/hd of earlier "(" tokens.',
  params: [{ name: 'toks', ty: 'metas' }, { name: 'tk', ty: 'toks' }, { name: 'text', ty: 'str' }, { name: 'b', ty: 'int' }],
  ret: ['bools'],
  body: [
    let_('need', 'int', I(0)),
    if_(ge('b', I(0)), [set('need', mi(at('toks', 'b'), 'pd'))]),
    let_('out', 'bools', { k: 'falses', n: x('need') }),
    let_('i', 'int', 'b'),
    while_(and(ge('i', I(0)), gt('need', I(0))), [
      let_('t', 'meta', at('toks', 'i')),
      if_(and(eq(mi('t', 'pd'), 'need'), eq(ttext('text', at('tk', 'i')), S('('))), [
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

// ---- the suffix adopted under another paren stack ----
// A `(` typed or deleted, and no `)` for it yet, changes the paren stack after every later token, and so does `if (` for `f(`.
// What the lexer reads of that state is little: a `)` takes its `(`'s head flag off the stack (parenHead) into lastClose, a
// postfix-or-prefix operator (`!`, `++`, `--`) notes whether an operand precedes it (lastBang), and only the token right after either
// reads the note, if it is one an operand decides (RelexMode.carry: a slash, a tag, another such operator). So where old token oIdx
// and the new one are the same token, the old tokens after it are the new ones up to one that reads a note that changed; they
// differ only in what the meta records of the state, which is written over (relexCarried). relexCarry walks them with both
// stacks: below the depth at oIdx a `)` takes one flag off each. It ends where the two states are the same again.
// One read is of the depth itself, compared with what it was at a token before: the opener that ends a directive's head. Both stacks
// move alike, so the outcome is the same but where a `)` meets an empty one, which stays empty: a `)` inside a frame that meets one
// empty stack is taken for the token that read it.
const relexCarryFn = (m: RelexMode): Fn => {
  const lid = ti(at('tk', 'j'), 'lid'), isPostfix = (l: Ex): Expr[] => m.carry.postfix.map((p) => eq(l, I(p)));
  const units = and(lt(ti(at('tk', 'j'), 'off'), len('text')), or(...m.carry.units.map((u) => eq(code('text', ti(at('tk', 'j'), 'off')), I(u)))));
  const flip = (): Stmt[] => [
    let_('flip', 'int', I(0)),
    if_('dc', [set('flip', I(1))]),
    ...(m.carry.postfix.length ? [if_('db', [set('flip', add('flip', I(2)))])] : []),
    push('out', 'j'), push('out', sub('b', 'a')), push('out', 'flip'),
  ];
  return {
    name: 'relexCarry',
    doc: 'What the lexer state records differently after the old tokens from oIdx on, when the stack there is now and not was, and dc / db say whether\n' +
      'lastClose / lastBang changed: [-1, j0, dpd0, flip0, j1, ...], from token jk on the depth dpdk more and the flags flipk turned over (the last: none);\n' +
      'or [j] alone: old token j is not the new one, it reads what changed.',
    params: [{ name: 'text', ty: 'str' }, { name: 'toks', ty: 'metas' }, { name: 'tk', ty: 'toks' }, { name: 'oIdx', ty: 'int' }, { name: 'was', ty: 'bools' }, { name: 'now', ty: 'bools' }, { name: 'dc0', ty: 'bool' }, { name: 'db0', ty: 'bool' }],
    ret: ['ints'],
    body: [
      let_('dc', 'bool', 'dc0'),
      let_('db', 'bool', 'db0'),
      // the flags left on each stack, and how many at the bottom are the same on both
      let_('a', 'int', len('was')),
      let_('b', 'int', len('now')),
      let_('c', 'int', I(0)),
      while_(and(lt('c', 'a'), lt('c', 'b')), [if_(ne(at('was', 'c'), at('now', 'c')), [BREAK]), set('c', add('c', I(1)))]),
      let_('out', 'ints', newList('ints')),
      push('out', I(-1)),
      // whether the token after j - 1 reads a note that changed
      let_('j', 'int', 'oIdx'),
      let_('live', 'bool', or(and('dc', eq(lid, I(m.carry.rparen))), ...(m.carry.postfix.length ? [and('db', or(...isPostfix(lid)))] : []))),
      set('j', add('j', I(1))),
      ...flip(),
      while_(and(lt('j', len('toks')), or('dc', 'db', ne('a', 'b'), gt('a', 'c'))), [
        let_('l', 'int', lid),
        if_('live', [
          if_(or(...isPostfix('l'), units), [let_('stop', 'ints', newList('ints')), push('stop', 'j'), ret('stop')]),
          set('live', F),
        ]),
        ...(m.carry.heads ? [if_(and(eq('l', I(m.carry.rparen)), ne(eq('a', I(0)), eq('b', I(0))), ne(mi(at('toks', 'j'), 'td'), I(0))), [let_('stop', 'ints', newList('ints')), push('stop', 'j'), ret('stop')])] : []),
        if_(eq('l', I(m.carry.rparen)), [
          let_('d', 'int', sub('b', 'a')),
          let_('was1', 'bool', 'dc'),
          set('dc', F),
          if_(eq(mi(at('toks', sub('j', I(1))), 'pd'), 'a'), [
            let_('x', 'bool', F),
            if_(gt('a', I(0)), [set('a', sub('a', I(1))), set('x', at('was', 'a'))]),
            let_('y', 'bool', F),
            if_(gt('b', I(0)), [set('b', sub('b', I(1))), set('y', at('now', 'b'))]),
            set('dc', ne('x', 'y')),
            set('live', 'dc'),
          ]),
          if_(or(ne('was1', 'dc'), ne('d', sub('b', 'a'))), flip()),
        ], m.carry.postfix.length ? [if_(and('db', or(...isPostfix('l'))), [set('db', F), ...flip()])] : undefined),
        set('j', add('j', I(1))),
      ]),
      if_(or('dc', 'db', ne('a', 'b')), [push('out', 'j'), push('out', I(0)), push('out', I(0))]),
      ret('out'),
    ],
  };
};
const relexCarriedFn = (): Fn => ({
  name: 'relexCarried',
  doc: 'The metas after the window changed as relexCarry says (by, its result over the old list), the token delta td more in the new list.',
  params: [{ name: 'toks', ty: 'metas', take: true }, { name: 'by', ty: 'ints' }, { name: 'td', ty: 'int' }],
  ret: ['metas'],
  body: [
    let_('k', 'int', I(1)),
    while_(lt(add('k', I(3)), len('by')), [
      let_('d', 'int', at('by', add('k', I(1)))),
      let_('flip', 'int', at('by', add('k', I(2)))),
      if_(or(ne('d', I(0)), ne('flip', I(0))), [
        for_('j', add(at('by', 'k'), 'td'), add(at('by', add('k', I(3))), 'td'), [{ k: 'carryAt', list: 'toks', i: x('j'), dpd: x('d'), flip: x('flip') }]),
      ]),
      set('k', add('k', I(3))),
    ]),
    ret('toks'),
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
  private prefix: string;
  constructor(prefix = 'relexUnits') { this.prefix = prefix; }
  test(c: Ex, set: CSet): Expr {
    const ascii = set.filter(([a]) => a <= 127).map(([a, b]): [number, number] => [Math.max(0, a), Math.min(127, b)]);
    if (ascii.length <= 2) return inUnits(c, set);
    const key = JSON.stringify(ascii);
    let name = this.byKey.get(key);
    if (!name) {
      name = `${this.prefix}${this.sets.length}`;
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

// Whether kind c is one of ks, as ranges: asked of every token a relex reads, and a region's kinds are numbered in a row.
const inKids = (c: Ex, ks: number[]): Expr => or(...unitRuns(ks).map(([a, b]) => (a === b ? eq(c, I(a)) : and(ge(c, I(a)), le(c, I(b))))));

// A total relex (m.total, the total lexer's plan): where the token's own candidate is in its arm depends on
// whether it is flagged (fl: lexFlagged, a total document's list of them): an unterminated token of kind K
// (flagged) was made by K's unterminated form, after K's own scan failed; an unflagged one, or a flagged one
// of a kind without that form (an identifier with an invalid escape), by K's scan; a character no token
// begins with (flagged, kind 0) after every candidate of its arm failed (no candidate has its kind).
const ownCand = (m: RelexMode, c: { tok: string; open: boolean }): Expr => {
  const k = eq('kid', I(m.kidOf(c.tok)));
  if (!m.total || !m.look.opens.includes(c.tok)) return k;
  return c.open ? and(k, 'fl') : and(k, { k: 'not', e: x('fl') });
};
// The lexer tries the regex only where no value stands before the slash (VALUE_FN, the rule it asks itself). A division then reads
// nothing past its end; taken for a failed regex it would read its whole line, and an edit anywhere behind it on the line, in a
// minified file the rest of the file, would lex from there. (In a tag, and after the token that ended an element, the lexer tries
// none either, which the kept state does not say: taken for tried, as is a slash whose form the parse demanded.)
// (relexRxTried and its calls are printed under this and nothing else; VALUE_FN, which it calls, under relexAsksValue.)
const triesRx = (m: RelexMode): boolean => m.window && m.rxTok !== null && m.look.arms.some((a) => a.cands.some((c) => c.readEnd && c.tok === m.rxTok));
const rxArgs = (m: RelexMode, toks: string, tk: string, w: Ex): Ex[] => (triesRx(m) ? [toks, tk, w] : []);
const rxParams = (m: RelexMode): Fn['params'] => (triesRx(m) ? [{ name: 'toks', ty: 'metas' }, { name: 'tk', ty: 'toks' }, { name: 'w', ty: 'int' }] : []);
// The document's two lists where a function asks the tokens' reads: the metas for the regex rule alone.
const readLists = (m: RelexMode, toks: string, tk: string): string[] => (triesRx(m) ? [toks, tk] : [tk]);
const readParams = (m: RelexMode, toks: string, tk: string): Fn['params'] => [...(triesRx(m) ? [{ name: toks, ty: 'metas' as const }] : []), { name: tk, ty: 'toks' }];
// (printed with the scanners: lex-family.ts valueFn)
const valueExtern = (): Fn => ({ name: VALUE_FN, doc: '', params: [...['kid', 'lid', 'bp'].map((name) => ({ name, ty: 'int' as const })), { name: 'lc', ty: 'bool' }, { name: 'lb', ty: 'bool' }], ret: ['bool'], body: [], extern: true });
const rxTriedFn = (m: RelexMode): Fn => {
  // a token's literal id from its text: none for a region token (regionKids)
  const lid = (name: string, t: string): Stmt[] => {
    const read: Expr = { k: 'lidOf', s: ttext('text', x(t)) };
    return m.regionKids.length ? [let_(name, 'int', I(0)), if_({ k: 'not', e: inKids(ti(t, 'kid'), m.regionKids) }, [set(name, read)])] : [let_(name, 'int', read)];
  };
  return {
    name: 'relexRxTried',
    doc: 'Whether the lexer tried the regex at token w: no value stood before it.',
    params: [{ name: 'text', ty: 'str' }, { name: 'toks', ty: 'metas' }, { name: 'tk', ty: 'toks' }, { name: 'w', ty: 'int' }],
    ret: ['bool'],
    body: [
      if_(lt('w', I(1)), [ret(T)]),
      let_('p', 'tok', at('tk', sub('w', I(1)))),
      let_('s', 'meta', at('toks', sub('w', I(1)))),
      ...lid('l', 'p'),
      let_('bp', 'int', I(0)),
      if_(gt('w', I(1)), [let_('q', 'tok', at('tk', sub('w', I(2)))), ...lid('ql', 'q'), set('bp', 'ql')]),
      ret({ k: 'not', e: call(VALUE_FN, ti('p', 'kid'), 'l', 'bp', mf('s', 'lc'), mf('s', 'lb')) }),
    ],
  };
};
const readsBeforeFn = (m: RelexMode): Fn => {
  const body: Stmt[] = m.look.arms.length ? [let_('r', 'int', I(0)), if_(ge('off', len('text')), [ret('r')]), let_('u', 'int', code('text', 'off'))] : [let_('r', 'int', I(0))];
  // A region's own token (a tag's, a text run's) is made by its frame step, not by a dispatch arm: its reads are the
  // frame step's (its look end), not the failed scans of the arm its first unit has (a `"` in HTML text is not after
  // an attribute value's failed scan, a `/` in JSX text not after a regex attempt).
  const own = [...new Set(m.regionKids)];
  if (own.length && m.look.arms.length) body.unshift(if_(inKids('kid', own), [ret(I(0))]));
  m.look.arms.forEach((arm, ai) => {
    const steps: Stmt[] = [];
    arm.cands.forEach((c, k) => {
      if (c.tok !== null) steps.push(if_(ownCand(m, { tok: c.tok, open: c.open }), [ret('r')]));
      const read = c.readEnd === null ? [] : 'lit' in c.readEnd ? [if_(gt(add('off', litLen(c.readEnd.lit)), 'r'), [set('r', add('off', litLen(c.readEnd.lit)))])] : [let_(`e${ai}_${k}`, 'int', call(c.readEnd.fn, 'text', 'off')), if_(gt(`e${ai}_${k}`, 'r'), [set('r', `e${ai}_${k}`)])];
      steps.push(...(read.length && c.tok === m.rxTok ? [if_(call('relexRxTried', 'text', 'toks', 'tk', 'w'), read)] : read));
    });
    const test = arm.units === null ? ge('u', I(128)) : inUnits('u', unitRuns(arm.units));
    body.push(if_(test, [...steps, ret('r')]));
  });
  body.push(ret('r'));
  const usesFl = m.look.arms.some((a) => a.cands.some((c) => c.tok !== null && m.total && m.look.opens.includes(c.tok)));
  return {
    name: nm(m, 'relexReadsBefore'),
    doc: 'Where the failed attempts that decided the token of kind kid at off read to (exclusive): the attempts its dispatch arm makes\nbefore its own candidate that can read past its end + 1; 0 when none.' + (m.total ? ' fl: whether the token is flagged (lexFlagged).' : ''),
    params: [{ name: 'text', ty: 'str' }, { name: 'off', ty: 'int' }, { name: 'kid', ty: 'int' }, ...(m.total ? [{ name: usesFl ? 'fl' : '_fl', ty: 'bool' as const }] : []), ...rxParams(m)],
    ret: ['int'],
    body,
  };
};

const overEndFn = (m: RelexMode, u: UnitSets): Fn => ({
  name: 'relexOverEnd',
  doc: 'Where the match of the token of kind kid that ends at e read to (exclusive), when it can be past e + 1: through the units\nits pattern can pass, from a unit its match can read further at; 0 otherwise.' + (m.look.over.some((o) => o.fn !== null) ? '\n(A token whose reads a line feed does not end has a routine of its own.)' : ''),
  params: [{ name: 'text', ty: 'str' }, { name: 'e', ty: 'int' }, { name: 'kid', ty: 'int' }],
  ret: ['int'],
  body: [
    if_(ge('e', len('text')), [ret(I(0))]),
    ...(m.look.over.some((o) => o.fn === null) ? [let_('c', 'int', code('text', 'e'))] : []),
    ...m.look.over.map((o) => (o.fn !== null ? if_(eq('kid', I(m.kidOf(o.tok))), [ret(call(o.fn, 'text', 'e'))]) : if_(and(eq('kid', I(m.kidOf(o.tok))), u.test('c', o.trig)), [
      let_('q', 'int', 'e'),
      while_(lt('q', len('text')), [
        let_('u', 'int', code('text', 'q')),
        if_({ k: 'not', e: u.test('u', o.examined) }, [BREAK]),
        set('q', add('q', I(1))),
      ]),
      ret(add('q', I(1))),
    ]))),
    ret(I(0)),
  ],
});

// Whether the reach test (relexInReach, as UnitSets / inUnits print it) holds for every code unit: the reach covers every ASCII
// unit and has a member beyond ASCII (then every unit >= 128 is taken as one). Then the walk back from the edit start in
// relexReadsAnchor passes every unit and ends at -1 whatever the text: z is printed as -1, with no walk (and no test).
// (javascript, typescript and their JSX dialects: a regex attempt and an unterminated comment or string read every unit.)
export const reachIsEveryUnit = (reach: CSet): boolean => {
  if (!reach.some(([, b]) => b >= 128)) return false;
  let next = 0;
  for (const [a, b] of [...reach].sort((p, q) => p[0] - q[0])) {
    if (a > next) return false;
    if (b + 1 > next) next = b + 1;
    if (next > 127) return true;
  }
  return false;
};

const inReachFn = (m: RelexMode, u: UnitSets): Fn => ({
  name: nm(m, 'relexInReach'),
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
      let_('r0', 'int', sub('start', litLen(P, -1))),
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

// ---- the alignment of two token streams ----
// The edit's alignment of the old and new token streams: the tokens equal at the start (same kind,
// span, flags and text) and at the end (same kind, flags and text, the span moved by the text's
// length change), never overlapping. The flags are every flag the parser reads of a token: the
// newline flag, and an indent grammar's comment / multi-line-flow flags (`tokFl`: its sameLine
// steps read them; a comment that replaces white space of its length changes only a flag).
// With an `adjacent` step the parse of a token reads the gap before it, so an unchanged suffix token
// keeps its gap too (whether token i begins where token i - 1 ends).
// ONE function (relexAlign) for both uses: over two whole lists from nothing (alignOf), and
// inside a windowed relex step from what the window already gives (relexSplice), where the new list
// does not exist yet: its token i is read through relexNewAt (a kept token, one of the window's, or
// an old token after the resync point moved by the edit's length change).
const newAtFn = (): Fn => ({
  name: 'relexNewAt',
  doc: 'Token i of the new stream: tk up to rb, then win, then tk[i - tokDelta] moved by delta.',
  params: [{ name: 'tk', ty: 'toks' }, { name: 'win', ty: 'toks' }, { name: 'rb', ty: 'int' }, { name: 'wn', ty: 'int' }, { name: 'tokDelta', ty: 'int' }, { name: 'delta', ty: 'int' }, { name: 'i', ty: 'int' }],
  ret: ['tok'],
  body: [
    if_(le('i', 'rb'), [ret(at('tk', 'i'))]),
    if_(le('i', add('rb', 'wn')), [ret(at('win', sub(sub('i', 'rb'), I(1))))]),
    ret({ k: 'shiftTok', t: at('tk', sub('i', 'tokDelta')), delta: x('delta') }),
  ],
});
function relexAlignFn(m: RelexMode): Fn {
  const flagsNe: Expr = or(ne(tnl('o'), tnl('m')), ...(m.tokFl ? [ne(ti('o', 'fl'), ti('m', 'fl'))] : []));
  const brk = (c: Expr): Stmt => if_(c, [BREAK]);
  const newAt = (i: Ex): Expr => call('relexNewAt', 'tk', 'win', 'rb', 'wn', 'tokDelta', 'delta', i);
  return {
    name: 'relexAlign',
    doc: 'The tokens of tk the new stream (relexNewAt) has at its start (pMax of them at most) and at its end, counted on from p0 and s0.',
    params: [
      { name: 'oldText', ty: 'str' }, { name: 'tk', ty: 'toks' }, { name: 'newText', ty: 'str' }, { name: 'win', ty: 'toks' },
      { name: 'rb', ty: 'int' }, { name: 'wn', ty: 'int' }, { name: 'newN', ty: 'int' }, { name: 'delta', ty: 'int' }, { name: 'p0', ty: 'int' }, { name: 's0', ty: 'int' }, { name: 'pMax', ty: 'int' },
    ],
    ret: ['int', 'int'],
    body: [
      let_('oldN', 'int', len('tk')),
      let_('tokDelta', 'int', sub('newN', 'oldN')),
      let_('prefix', 'int', 'p0'),
      ...(m.again ? [
        let_('pEnd', 'int', 'pMax'),
        if_(lt('newN', 'pEnd'), [set('pEnd', 'newN')]),
        // (the tokens after a window that changed neither their place nor their index are the old ones, not asked)
        let_('ask', 'int', 'pEnd'),
        if_(and(eq('delta', I(0)), eq('tokDelta', I(0)), lt(add('rb', 'wn'), 'ask')), [set('ask', add(add('rb', 'wn'), I(1)))]),
      ] : []),
      while_(m.again ? lt('prefix', 'ask') : and(lt('prefix', 'pMax'), lt('prefix', 'newN')), [
        let_('o', 'tok', at('tk', 'prefix')),
        let_('m', 'tok', newAt('prefix')),
        brk(or(ne(ti('o', 'kid'), ti('m', 'kid')), ne(ti('o', 'off'), ti('m', 'off')), ne(ti('o', 'end'), ti('m', 'end')), flagsNe)),
        brk(ne(ttext('oldText', 'o'), ttext('newText', 'm'))),
        set('prefix', add('prefix', I(1))),
      ]),
      ...(m.again ? [if_(eq('prefix', 'ask'), [set('prefix', 'pEnd')])] : []),
      // The length change is signed: both lengths are taken as int before the subtraction.
      let_('newLen', 'int', len('newText')),
      let_('lenDelta', 'int', sub('newLen', len('oldText'))),
      let_('minN', 'int', 'oldN'),
      if_(lt('newN', 'minN'), [set('minN', 'newN')]),
      // (a start past what the prefix leaves: the streams' ends overlap the prefix)
      let_('suffix', 'int', 's0'),
      if_(gt(add('prefix', 'suffix'), 'minN'), [set('suffix', sub('minN', 'prefix'))]),
      while_(lt(add('prefix', 'suffix'), 'minN'), [
        let_('oi', 'int', sub(sub('oldN', I(1)), 'suffix')),
        let_('ni', 'int', sub(sub('newN', I(1)), 'suffix')),
        let_('o', 'tok', at('tk', 'oi')),
        let_('m', 'tok', newAt('ni')),
        brk(or(ne(ti('o', 'kid'), ti('m', 'kid')), flagsNe)),
        ...(m.adjacent ? [
          let_('og', 'bool', F),
          if_(gt('oi', I(0)), [set('og', eq(ti('o', 'off'), ti(at('tk', sub('oi', I(1))), 'end')))]),
          let_('ng', 'bool', F),
          if_(gt('ni', I(0)), [let_('mp', 'tok', newAt(sub('ni', I(1)))), set('ng', eq(ti('m', 'off'), ti('mp', 'end')))]),
          brk(ne('og', 'ng')),
        ] : []),
        brk(or(ne(ti('m', 'off'), add(ti('o', 'off'), 'lenDelta')), ne(ti('m', 'end'), add(ti('o', 'end'), 'lenDelta')))),
        brk(ne(ttext('oldText', 'o'), ttext('newText', 'm'))),
        set('suffix', add('suffix', I(1))),
      ]),
      ret('prefix', 'suffix'),
    ],
  };
}

// The alignment computed over two whole lists: the new stream is the list itself (a window from the
// first token to the last), nothing known at either end.
const alignOf = (oldText: Ex, oldToks: Ex, newText: Ex, newToks: Ex, pMax: Ex = len(oldToks)) =>
  call('relexAlign', oldText, oldToks, newText, newToks, I(-1), len(newToks), len(newToks), I(0), I(0), I(0), pMax);

// The end of a windowed step: the document's two lists changed IN PLACE (the old tokens (rb, oIdx]
// replaced by the window's, every token after them moved by delta: a meta holds no position), and
// the step's alignment, taken from the window instead of computed over the file: the tokens up to
// rb are kept and the ones after oIdx are the old ones moved, so relexAlign starts there and goes
// on over the window's own tokens (an edit that leaves a token of the window as it was). It runs
// before the lists change, and its result is the one computed over the old and the new list
// (relexEdits checks that when asked).
function relexSpliceFn(): Fn {
  return {
    name: 'relexSplice',
    doc: 'A relex step\'s end: the window replaces the old tokens (rb, oIdx] of both lists in place, the tokens after it move by delta (a meta holds no position).\nReturns the lists and the step\'s alignment.',
    params: [
      { name: 'oldText', ty: 'str' }, { name: 'toks', ty: 'metas', take: true }, { name: 'tk', ty: 'toks', take: true }, { name: 'newText', ty: 'str' },
      { name: 'win', ty: 'metas' }, { name: 'scratch', ty: 'toks' }, { name: 'rb', ty: 'int' }, { name: 'oIdx', ty: 'int' }, { name: 'delta', ty: 'int' },
    ],
    ret: ['metas', 'toks', 'idx', 'idx'],
    body: [
      let_('oldN', 'int', len('toks')),
      let_('wn', 'int', len('win')),
      let_('newN', 'int', sub(add(add('rb', 'wn'), 'oldN'), 'oIdx')),
      { k: 'letCall', names: ['prefix', 'suffix'], call: call('relexAlign', 'oldText', 'tk', 'newText', 'scratch', 'rb', 'wn', 'newN', 'delta', add('rb', I(1)), sub(sub('oldN', 'oIdx'), I(1)), 'oldN') },
      { k: 'spliceIn', list: 'toks', a: add('rb', I(1)), b: add('oIdx', I(1)), from: x('win'), n: x('wn') },
      { k: 'spliceIn', list: 'tk', a: add('rb', I(1)), b: add('oIdx', I(1)), from: x('scratch'), n: x('wn') },
      if_(ne('delta', I(0)), [
        { k: 'shiftFrom', list: 'tk', from: add(add('rb', I(1)), 'wn'), delta: x('delta') },
      ]),
      ret('toks', 'tk', 'prefix', 'suffix'),
    ],
  };
}

// ---- the long readers: the tokens whose read passes the next token's end + 1 ----
// Anchor rule (ii) asks for the first token in (z, rb] whose read R (relexReadTo) passes the edit start ST. For w < rb the next
// token w + 1 <= rb ends at or before ST; a token whose read stays within the next token's end + 1 (a short reader) then
// passes ST only when that token ends at ST. So the answer is among the LONG readers (R > the next token's end + 1) and the
// few tokens next to rb whose next token ends at ST or after. A windowed relex's document keeps the long readers in one
// list: [F, i0, r0, i1, r1, ...], F the frontier (every long reader before token F is listed: F 0 in a new document, an
// empty list), then each listed token's index and R - its offset, in token order. The query (windowRelexStep) reads the
// list below F and asks the tokens from F on, recording them and moving F (so a first edit asks the tokens the walk asked,
// and a later one only what is new); a query that starts after F (z past it) asks only its own tokens and records nothing.
// A kept token's R and its next token are unchanged by an edit (R <= ST), so after the splice only the anchor and the
// window's tokens are asked again, the entries after the window move by the token delta, and so does F.
const readToFn = (m: RelexMode): Fn => {
  const rb: Expr = call(nm(m, 'relexReadsBefore'), 'text', 'off', 'kid', ...(m.total ? ['fl'] : []), ...rxArgs(m, 'toks', 'tk', 'w')), oe: Expr = call('relexOverEnd', 'text', 'end', 'kid');
  // relexOverEnd exists only for a mode with a token whose match can read past its end + 1, relexReadsBefore only for one with a
  // noted failed attempt (a dispatch arm of the look plan)
  const body: Stmt[] = !m.look.arms.length ? [ret(oe)] : !m.look.over.length ? [ret(rb)]
    : [let_('a', 'int', rb), let_('b', 'int', oe), if_(gt('b', 'a'), [ret('b')]), ret('a')];
  return {
    name: nm(m, 'relexReadTo'),
    doc: 'Where the lexer read to (exclusive) to decide the token of kind kid at [off, end), where that can be past end + 1: its failed\nattempts\' reads and its own match\'s; at most end + 1 otherwise.' + (m.total ? ' fl: whether the token is flagged (lexFlagged).' : ''),
    // (a position the mode's reads do not start from is not read: named as unused)
    params: [{ name: 'text', ty: 'str' }, { name: m.look.arms.length ? 'off' : '_off', ty: 'int' }, { name: m.look.over.length ? 'end' : '_end', ty: 'int' }, { name: 'kid', ty: 'int' }, ...(m.total ? [{ name: m.look.arms.length ? 'fl' : '_fl', ty: 'bool' as const }] : []), ...rxParams(m)],
    ret: ['int'],
    body,
  };
};

// A total relex asks whether a token is flagged: its document's list (relexIsFlagged), or, for validation, the
// definition (lexFlagged over the lexer's tokens tk).
const flOf = (m: RelexMode, how: 'list' | 'fresh', text: string, w: Ex, list = 'flags'): Ex[] =>
  (!m.total ? [] : how === 'list' ? [call('relexIsFlagged', list, w)] : [call(LEX_FLAGGED_FN, text, 'tk', w)]);
const walkReadsFn = (m: RelexMode): Fn => ({
  name: nm(m, 'relexWalkReads'),
  doc: 'Anchor rule (ii) by its definition, for validation: every token in (z, rb] asked; the anchor before the first one whose read\npasses st (rb when none does).',
  params: [{ name: 'text', ty: 'str' }, ...readParams(m, 'toks', 'tk'), { name: 'rb', ty: 'int' }, { name: 'z', ty: 'int' }, { name: 'st', ty: 'int' }],
  ret: ['int'],
  body: [
    let_('out', 'int', 'rb'),
    let_('w', 'int', 'rb'),
    while_(and(ge('w', I(0)), gt(ti(at('tk', 'w'), 'off'), 'z')), [
      let_('wt', 'tok', at('tk', 'w')),
      if_(gt(call(nm(m, 'relexReadTo'), 'text', ti('wt', 'off'), ti('wt', 'end'), ti('wt', 'kid'), ...flOf(m, 'fresh', 'text', 'w'), ...rxArgs(m, 'toks', 'tk', 'w')), 'st'), [set('out', sub('w', I(1)))]),
      set('w', sub('w', I(1))),
    ]),
    ret('out'),
  ],
});

// Whether token w of toks is a long reader; its entry's R - off when it is (-1 otherwise).
const longOf = (m: RelexMode, how: 'list' | 'fresh', text: string, w: Ex, out: string): Stmt[] => [
  let_(out, 'int', I(-1)),
  if_(lt(add(w, I(1)), len('tk')), [
    let_(`${out}t`, 'tok', at('tk', w)),
    let_(`${out}r`, 'int', call(nm(m, 'relexReadTo'), text, ti(`${out}t`, 'off'), ti(`${out}t`, 'end'), ti(`${out}t`, 'kid'), ...flOf(m, how, text, w), ...rxArgs(m, 'toks', 'tk', w))),
    if_(gt(`${out}r`, add(ti(at('tk', add(w, I(1))), 'end'), I(1))), [set(out, sub(`${out}r`, ti(`${out}t`, 'off')))]),
  ]),
];

const lookSpliceFn = (m: RelexMode): Fn => ({
  name: nm(m, 'relexLookSplice'),
  doc: 'A relex step\'s change of the long readers (relexReadTo), after relexSplice replaced the old tokens (rb, oIdx] by the window\'s wn:\nthe anchor\'s and the window\'s tokens asked on the new text, the entries after them moved by the token delta, and the frontier.' + (m.total ? '\nflags: the new text\'s flagged tokens.' : ''),
  params: [{ name: 'text', ty: 'str' }, ...readParams(m, 'toks', 'tk'), ...(m.total ? [{ name: 'flags', ty: 'ints' as const }] : []), { name: 'look', ty: 'ints', take: true }, { name: 'rb', ty: 'int' }, { name: 'oIdx', ty: 'int' }, { name: 'wn', ty: 'int' }],
  ret: ['ints'],
  body: [
    let_('fr', 'int', at('look', I(0))),
    // every listed token is at or before the anchor: kept, with its next token
    if_(le('fr', 'rb'), [ret('look')]),
    let_('a', 'int', 'rb'),
    if_(lt('a', I(0)), [set('a', I(0))]),
    let_('td', 'int', sub(add('rb', 'wn'), 'oIdx')),
    let_('ne', 'int', shr(sub(len('look'), I(1)), I(1))),
    // the entries [j0, j1): the tokens a to oIdx, relexed (the anchor's next token is new)
    let_('j0', 'int', I(0)),
    let_('jh', 'int', 'ne'),
    while_(lt('j0', 'jh'), [
      let_('jm', 'int', shr(add('j0', 'jh'), I(1))),
      if_(lt(at('look', add(shl('jm', I(1)), I(1))), 'a'), [set('j0', add('jm', I(1)))], [set('jh', 'jm')]),
    ]),
    let_('j1', 'int', 'j0'),
    while_(and(lt('j1', 'ne'), le(at('look', add(shl('j1', I(1)), I(1))), 'oIdx')), [set('j1', add('j1', I(1)))]),
    let_('nw', 'ints', newList('ints')),
    let_('wEnd', 'int', add(add('rb', 'wn'), I(1))),
    for_('w', 'a', 'wEnd', [
      ...longOf(m, 'list', 'text', 'w', 'lr'),
      if_(ge('lr', I(0)), [push('nw', 'w'), push('nw', 'lr')]),
    ]),
    let_('nfr', 'int', add('fr', 'td')),
    if_(lt('nfr', 'wEnd'), [set('nfr', 'wEnd')]),
    let_('nn', 'int', len('nw')),
    { k: 'spliceIn', list: 'look', a: add(shl('j0', I(1)), I(1)), b: add(shl('j1', I(1)), I(1)), from: x('nw'), n: x('nn') },
    if_(ne('td', I(0)), [
      let_('k', 'int', add(add(shl('j0', I(1)), I(1)), 'nn')),
      while_(lt('k', len('look')), [
        { k: 'setAt', list: 'look', i: x('k'), e: add(at('look', 'k'), 'td') },
        set('k', add('k', I(2))),
      ]),
    ]),
    { k: 'setAt', list: 'look', i: I(0), e: x('nfr') },
    ret('look'),
  ],
});

const lookOkFn = (m: RelexMode): Fn => ({
  name: nm(m, 'relexLookOk'),
  doc: 'Whether a document\'s long readers are a fresh count\'s below its frontier (validation).',
  params: [{ name: 'text', ty: 'str' }, ...readParams(m, 'toks', 'tk'), { name: 'look', ty: 'ints' }],
  ret: ['bool'],
  body: [
    if_(eq(len('look'), I(0)), [ret(T)]),
    let_('fr', 'int', at('look', I(0))),
    if_(gt('fr', len('tk')), [ret(F)]),
    let_('k', 'int', I(1)),
    for_('w', I(0), 'fr', [
      ...longOf(m, 'fresh', 'text', 'w', 'lr'),
      if_(ge('lr', I(0)), [
        if_(ge(add('k', I(1)), len('look')), [ret(F)]),
        if_(or(ne(at('look', 'k'), 'w'), ne(at('look', add('k', I(1))), 'lr')), [ret(F)]),
        set('k', add('k', I(2))),
      ]),
    ]),
    ret(eq('k', len('look'))),
  ],
});

const readsAnchorFn = (m: RelexMode): Fn => ({
  name: nm(m, 'relexReadsAnchor'),
  doc: 'Anchor rule (ii): the anchor before the first token in (z, rb] whose read passes st (rb if none): the first long reader listed\n(relexLookSplice) that does, or else the first asked of those the list does not cover (from its frontier F on: recorded) and of\nthose a short read can pass (next token ending at st or after: d on). Returns it, the list, and whether check found the walk\'s.',
  params: [{ name: 'oldText', ty: 'str' }, ...readParams(m, 'oldToks', 'tk'), ...(m.total ? [{ name: 'flags', ty: 'ints' as const }] : []), { name: 'look', ty: 'ints', take: true }, { name: 'rb', ty: 'int' }, { name: 'st', ty: 'int' }, { name: 'check', ty: 'bool' }],
  ret: ['int', 'ints', 'bool'],
  body: [
    let_('stepOk', 'bool', T),
    let_('out', 'int', 'rb'),
    if_(eq(len('look'), I(0)), [push('look', I(0))]),
    // z: the last unit before st that no read past a token's end + 1 can pass (-1: none; reachIsEveryUnit)
    ...(reachIsEveryUnit(m.look.reach) ? [let_('z', 'int', I(-1))] : [
      let_('z', 'int', sub('st', I(1))),
      while_(and(ge('z', I(0)), call(nm(m, 'relexInReach'), code('oldText', 'z'))), [set('z', sub('z', I(1)))]),
    ]),
    if_(ge('rb', I(0)), [
      // lo: the first token after z (offsets never decrease)
      let_('lo', 'int', I(0)),
      let_('lh', 'int', add('rb', I(1))),
      while_(lt('lo', 'lh'), [
        let_('lm', 'int', shr(add('lo', 'lh'), I(1))),
        if_(gt(ti(at('tk', 'lm'), 'off'), 'z'), [set('lh', 'lm')], [set('lo', add('lm', I(1)))]),
      ]),
      let_('d', 'int', 'rb'),
      while_(and(gt('d', I(0)), ge(ti(at('tk', 'd'), 'end'), 'st')), [set('d', sub('d', I(1)))]),
      let_('fr', 'int', at('look', I(0))),
      let_('e', 'int', 'fr'),
      if_(lt('d', 'e'), [set('e', 'd')]),
      let_('hit', 'int', I(-1)),
      // the list's entries for tokens in [lo, e), from the first at or after lo
      let_('ne', 'int', shr(sub(len('look'), I(1)), I(1))),
      let_('j', 'int', I(0)),
      let_('jh', 'int', 'ne'),
      while_(lt('j', 'jh'), [
        let_('jm', 'int', shr(add('j', 'jh'), I(1))),
        if_(lt(at('look', add(shl('jm', I(1)), I(1))), 'lo'), [set('j', add('jm', I(1)))], [set('jh', 'jm')]),
      ]),
      while_(and(lt('j', 'ne'), lt(at('look', add(shl('j', I(1)), I(1))), 'e')), [
        let_('wi', 'int', at('look', add(shl('j', I(1)), I(1)))),
        if_(gt(add(ti(at('tk', 'wi'), 'off'), at('look', add(shl('j', I(1)), I(2)))), 'st'), [set('hit', 'wi'), BREAK]),
        set('j', add('j', I(1))),
      ]),
      // the tokens from max(lo, e) to rb, asked; one at the frontier is recorded and moves it
      if_(lt('hit', I(0)), [
        let_('w', 'int', 'e'),
        if_(lt('w', 'lo'), [set('w', 'lo')]),
        while_(le('w', 'rb'), [
          let_('wt', 'tok', at('tk', 'w')),
          let_('r', 'int', call(nm(m, 'relexReadTo'), 'oldText', ti('wt', 'off'), ti('wt', 'end'), ti('wt', 'kid'), ...flOf(m, 'list', 'oldText', 'w'), ...rxArgs(m, 'oldToks', 'tk', 'w'))),
          if_(eq('w', 'fr'), [
            if_(and(lt(add('w', I(1)), len('tk')), gt('r', add(ti(at('tk', add('w', I(1))), 'end'), I(1)))), [
              push('look', 'w'),
              push('look', sub('r', ti('wt', 'off'))),
            ]),
            set('fr', add('w', I(1))),
          ]),
          if_(gt('r', 'st'), [set('hit', 'w'), BREAK]),
          set('w', add('w', I(1))),
        ]),
      ]),
      { k: 'setAt', list: 'look', i: I(0), e: x('fr') },
      let_('rbr', 'int', 'rb'),
      if_(ge('hit', I(0)), [set('rbr', sub('hit', I(1)))]),
      // with validation, the walk over every token in (z, rb] must find the same anchor
      if_(and('check', ne(call(nm(m, 'relexWalkReads'), 'oldText', ...readLists(m, 'oldToks', 'tk'), 'rb', 'z', 'st'), 'rbr')), [set('stepOk', F)]),
      set('out', 'rbr'),
    ]),
    ret('out', 'look', 'stepOk'),
  ],
});

// ---- the flagged tokens of a total lex (lex-family.ts lexFlags) ----
// A total document keeps the indices of its flagged tokens (a character no token begins with, or a token with a lexer
// diagnostic), in order: an edit asks only the window's tokens, so a valid text pays nothing per token. The indices are
// the token lists' own (absolute, as relexLookSplice's), moved by the token delta after the window. After relexSplice
// replaced the old tokens (rb, oIdx] by the window's wn:
// - a token after the window is an old one moved by the edit's length; its diagnostic re-matches its own kind's scanner
//   (or the template span) from its start, forward, and reads at most one unit before its start, all in the text after
//   the resync token's start, which is unchanged: its flag is the old one;
// - a kept token at or before the anchor keeps its flag: its kind and literal are the old ones, and its diagnostic's
//   re-match is a read the lexer made when it took the token: an unflagged one's is its own match (a terminated token
//   of a kind with an unterminated form is its scanner's match; an identifier's escape check is the scanner run that
//   made it; a template piece's span ends at its own delimiter), a flagged one's its kind's FAILED scan before its
//   unterminated form, or the scan whose match had the invalid escape; the total relex's plan (lexLookPlan(ir, true))
//   checks every read that decided the token, these too, so anchor rule (ii) proves none reached the edit;
// - the window's tokens are asked.
const flagSpliceFn = (ir: ParserIR, m: RelexMode): Fn => ({
  name: FLAG_SPLICE_FN,
  doc: 'A total relex step\'s change of the flagged tokens, after relexSplice replaced the old tokens (rb, oIdx] by the window\'s wn:\nthe listed ones up to the anchor kept, the window\'s asked on the new text, the entries after them moved by the token delta.',
  params: [{ name: 'text', ty: 'str' }, ...(m.cutNone ? [{ name: 'toks', ty: 'metas' as const }] : []), { name: 'tk', ty: 'toks' }, { name: 'flags', ty: 'ints', take: true }, { name: 'rb', ty: 'int' }, { name: 'oIdx', ty: 'int' }, { name: 'wn', ty: 'int' }],
  ret: ['ints'],
  body: [
    let_('n', 'int', len('flags')),
    let_('k', 'int', I(0)),
    while_(and(lt('k', 'n'), le(at('flags', 'k'), 'rb')), [set('k', add('k', I(1)))]),
    let_('j', 'int', 'k'),
    while_(and(lt('j', 'n'), le(at('flags', 'j'), 'oIdx')), [set('j', add('j', I(1)))]),
    let_('nw', 'ints', newList('ints')),
    for_('w', add('rb', I(1)), add(add('rb', 'wn'), I(1)), [if_(m.cutNone ? flaggedTok(ir, 'w') : call(LEX_FLAGGED_FN, 'text', 'tk', 'w'), [push('nw', 'w')])]),
    let_('nn', 'int', len('nw')),
    { k: 'spliceIn', list: 'flags', a: x('k'), b: x('j'), from: x('nw'), n: x('nn') },
    let_('td', 'int', sub(add('rb', 'wn'), 'oIdx')),
    if_(ne('td', I(0)), [
      for_('q', add('k', 'nn'), len('flags'), [{ k: 'setAt', list: 'flags', i: x('q'), e: add(at('flags', 'q'), 'td') }]),
    ]),
    ret('flags'),
  ],
});

// Where elements begin in code, a cut raw body, or the tagClose before one cut to nothing, is flagged too (lexElCutAt). That reads
// the tokens back to the tag's `<`, the next token, and the close tag's name in the text. With the tokens alone an operator
// would pass for a tagClose (`T<style></s`), or the end of a close tag with a `<` in it (`</<style></s`), and what was read
// would be nobody's: no look end covers the text behind it, and the window may replace the tokens before it. So the frames
// decide: from the tag's `<` to the token behind the tagClose every token has one open, and the relex starts, and joins the old
// tokens, only after one that has none. Then
// - the walk of a kept token reads kept tokens only;
// - the token behind is the close tag's `</`, whose frame is open up to its tagClose, and no name reads past that: an edit in what
//   is read of the text relexes the tag.
const CUT_BODY_FN = 'relexCutBody';
/** Makes the flagged tokens of a total document anew, of (text, metas, tokens, an empty list, -1, -1, the number of tokens): a window of them all. */
export const FLAG_SPLICE_FN = 'relexFlagSplice';
const isRawTok = (ir: ParserIR, ids: ReturnType<typeof buildLexIdPlan>, t: Ex): Expr => rawKinds(ir).map((n) => eq(ti(t, 'kid'), I(kidOf(ids, n)))).reduce((a, b) => or(a, b));
// (asked of every token of a text, so without a call for a literal: lexFlagged of one is whether it has no lid)
const flaggedTok = (ir: ParserIR, w: Ex, ids = buildLexIdPlan(ir), kid = ti(at('tk', w), 'kid'), lid = ti(at('tk', w), 'lid'), cut = call(CUT_BODY_FN, 'text', 'toks', 'tk', w)): Expr => or(
  and(eq(kid, I(0)), or(eq(lid, I(0)), and(eq(lid, I(lidOf(ids, ir.elements!.tagClose))), cut))),
  and(ne(kid, I(0)), or(call(LEX_FLAGGED_FN, 'text', 'tk', w), and(isRawTok(ir, ids, at('tk', w)), cut))));
const cutNoneFns = (ir: ParserIR, ids = buildLexIdPlan(ir), e = ir.elements!): Fn[] => [{
  name: CUT_BODY_FN,
  doc: 'Whether the raw body or tagClose i is a cut raw body (lexElCut), or the tagClose before an empty one.',
  params: [{ name: 'text', ty: 'str' }, { name: 'toks', ty: 'metas' }, { name: 'tk', ty: 'toks' }, { name: 'i', ty: 'int' }],
  ret: ['bool'],
  body: [
    let_('t', 'tok', at('tk', 'i')),
    let_('e', 'int', ti('t', 'end')),
    { k: 'let', name: 'none', ty: 'bool', init: { k: 'not', e: isRawTok(ir, ids, 't') } },
    if_(or(ge(add('i', I(1)), len('tk')), and('none', or({ k: 'not', e: { k: 'hasAt', s: x('text'), i: x('e'), lit: e.tagOpen + e.closeMarker } },
      // (a body that is a token: the question is that token's)
      isRawTok(ir, ids, at('tk', add('i', I(1))))))), [ret(F)]),
    let_('n', 'int', call(LEX_CUT_TAG_FN, 'tk', 'i')),
    if_(lt('n', I(0)), [ret(F)]),
    let_('nt', 'tok', at('tk', 'n')),
    if_('none', [
      { k: 'letCall', names: ['_', 'rk', '_'], call: call(EL_RAW_FN, 'text', ti('nt', 'off'), ti('nt', 'end'), 'e', I(0)) },
      if_(eq('rk', I(0)), [ret(F)]),
    ]),
    for_('j', sub('n', I(1)), add('i', I(2)), [if_(eq(mi(at('toks', 'j'), 'td'), I(0)), [ret(F)])]),
    ret(call(EL_CUT_AT_FN, 'text', ti('nt', 'off'), ti('nt', 'end'), 'e')),
  ],
}];

// ---- the cut raw bodies of a total lex (lex-family.ts lexElCut) ----
// Where a raw body was cut was decided by the element's name and the text from the body's start TO THE END: whether the element's
// close, a tag of its name or a better cut follows. So an edit anywhere behind one may move the cut, and the token reads past any
// look end. Its token is flagged; an edit asks the question again for each cut body at or before the anchor, on the new text (the
// name and the body before the edit are the same in both): the same end, still a cut, and the token stays; else the relex begins
// before it. The tokens behind it are then read again as for any other edit. (An edit before the body's tag that leaves the tag's
// tokens leaves the name and all the text behind it. An edit in the tag or in the body relexes the body: the look end holds it.)
// So it is with an open quote (lexQuoteCut), which was decided by the text from it to its second quote and a few characters more, or to the end.
const CUTS_HOLD_FN = 'relexCutsHold';
const cutsHoldFn = (ir: ParserIR): Fn => {
  const e = ir.elements!, ids = buildLexIdPlan(ir);
  const raw = rawKinds(ir).map((n) => eq(ti('t', 'kid'), I(kidOf(ids, n)))).reduce((a, b) => or(a, b));
  return {
    name: CUTS_HOLD_FN,
    doc: 'rb, or the anchor before the first cut raw body up to it that newText ends elsewhere.',
    params: [{ name: 'newText', ty: 'str' }, { name: 'tk', ty: 'toks' }, { name: 'flags', ty: 'ints' }, { name: 'rb', ty: 'int' }],
    ret: ['int'],
    body: [
      for_('f', I(0), len('flags'), [
        let_('i', 'int', at('flags', 'f')),
        if_(gt('i', 'rb'), [BREAK]),
        let_('t', 'tok', at('tk', 'i')),
        ...quoteToks(ir).map((n, j) => if_(and(eq(ti('t', 'kid'), I(kidOf(ids, n))), ne(call(QUOTE_END_FN + (j || ''), 'newText', ti('t', 'off')), ti('t', 'end'))), [ret(sub('i', I(1)))])),
        // (a body cut to nothing in a region entered from code: its open tag's tagClose)
        if_(cutEnds(ir) ? raw : or(raw, eq(ti('t', 'lid'), I(lidOf(ids, e.tagClose)))), [
          ...(cutEnds(ir) ? [let_('p', 'int', ti('t', 'off'))] : [let_('p', 'int', ti('t', 'end')), if_(raw, [set('p', ti('t', 'off'))])]),
          let_('nt', 'tok', at('tk', call(LEX_CUT_TAG_FN, 'tk', 'i'))),
          { k: 'letCall', names: ['e', '_'], call: call(EL_CUT_FN, 'newText', ti('nt', 'off'), ti('nt', 'end'), 'p', I(0)) },
          if_(or(ne('e', ti('t', 'end')), { k: 'not', e: call(EL_CUT_AT_FN, 'newText', ti('nt', 'off'), ti('nt', 'end'), 'e') }), [ret(sub('i', I(1)))]),
        ]),
      ]),
      ret('rb'),
    ],
  };
};

// Whether token i is in a total document's list of flagged tokens (in order: a binary search).
const isFlaggedFn = (): Fn => ({
  name: 'relexIsFlagged',
  doc: 'Whether token i is listed in flags, a total document\'s flagged tokens (relexFlagSplice), in order.',
  params: [{ name: 'flags', ty: 'ints' }, { name: 'i', ty: 'int' }],
  ret: ['bool'],
  body: [
    let_('lo', 'int', I(0)),
    let_('hi', 'int', len('flags')),
    while_(lt('lo', 'hi'), [
      let_('mid', 'int', shr(add('lo', 'hi'), I(1))),
      if_(lt(at('flags', 'mid'), 'i'), [set('lo', add('mid', I(1)))], [set('hi', 'mid')]),
    ]),
    ret(and(lt('lo', len('flags')), eq(at('flags', 'lo'), 'i'))),
  ],
});

const flagsOkFn = (m: RelexMode): Fn => ({
  name: 'relexFlagsOk',
  doc: 'Whether a total document\'s flagged tokens are a fresh count\'s (validation).',
  params: [{ name: 'text', ty: 'str' }, ...(m.cutNone ? [{ name: 'toks', ty: 'metas' as const }] : []), { name: 'tk', ty: 'toks' }, { name: 'flags', ty: 'ints' }],
  ret: ['bool'],
  body: [
    ...(m.cutNone ? [let_('none', 'ints', newList('ints')), let_('fresh', 'ints', call(FLAG_SPLICE_FN, 'text', 'toks', 'tk', 'none', I(-1), I(-1), len('tk')))]
      : [let_('fresh', 'ints', call(LEX_FLAGS_FN, 'text', 'tk'))]),
    if_(ne(len('fresh'), len('flags')), [ret(F)]),
    for_('i', I(0), len('flags'), [if_(ne(at('fresh', 'i'), at('flags', 'i')), [ret(F)])]),
    ret(T),
  ],
});

// A step's text longer than the target's offsets reach: the step's error, before it reads the text.
const stepTooLong = (m: RelexMode, lists: string[], after: Ex[], stop = false): Stmt[] => m.leafToks === undefined ? [] : [
  let_('long', ERR, call(TOO_LONG, 'newText')),
  if_(failed('long'), [ret(...lists, ...(m.total ? ['flags'] : []), I(0), I(0), I(0), ...after, 'long', ...(stop ? [newList('toks')] : []), ...(m.stays ? [newList('ints')] : []))]),
];

function windowRelexStepFn(m: RelexMode): Fn {
  // the edit start the anchor search reads: an inert decision the edit flips moves it back (relexInertStart)
  const ST = m.inert ? 'from' : 'start';
  const anchorSearch: Stmt[] = [
    // the last token that ends before the edit start (token ends never decrease: a binary search)
    let_('lo', 'int', I(0)),
    let_('hi', 'int', len('oldToks')),
    while_(lt('lo', 'hi'), [
      let_('mid', 'int', shr(add('lo', 'hi'), I(1))),
      if_(lt(ti(at('oldTk', 'mid'), 'end'), ST), [set('lo', add('mid', I(1)))], [set('hi', 'mid')]),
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
          if_(gt(ti(at('oldTk', 'i'), 'end'), ST), [BREAK]),
          // (in a total lex a piece ending at the end of input may be unterminated, or a zero-width
          // tail: it read to the end, so it anchors no edit there)
          ...(m.kidTpl.length && m.total
            ? [if_(and(eq(ti(at('oldTk', 'i'), 'end'), ST), or(ge(ST, len('oldText')), and(...m.kidTpl.map((k) => ne(ti(at('oldTk', 'i'), 'kid'), I(k)))))), [BREAK])]
            : m.kidTpl.length
            ? [if_(and(eq(ti(at('oldTk', 'i'), 'end'), ST), ...m.kidTpl.map((k) => ne(ti(at('oldTk', 'i'), 'kid'), I(k)))), [BREAK])]
            : [if_(eq(ti(at('oldTk', 'i'), 'end'), ST), [BREAK])]),
          if_(eq(mi(at('oldToks', 'i'), 'td'), I(0)), [set('rb', 'i'), BREAK]),
        ]),
        // None of those is at depth 0 (the edit is inside an element or a template, or after a tag in a root region):
        // the anchor is the last one before them at depth 0 (the walk back below).
        if_(lt('rb', I(0)), [
          set('rb', 'rb0'),
          while_(and(ge('rb', I(0)), ne(mi(at('oldToks', 'rb'), 'td'), I(0))), [set('rb', sub('rb', I(1)))]),
        ]),
      ]),
    );
  }
  if (looks(m)) {
    anchorSearch.push(
      { k: 'comment', text: 'Anchor rule (ii): no token at or before the anchor read the edit (relexReadsAnchor).' },
      { k: 'letCall', names: ['rbr', 'look1', 'anchorOk'], call: call(nm(m, 'relexReadsAnchor'), 'oldText', ...readLists(m, 'oldToks', 'oldTk'), ...(m.total ? ['flags'] : []), 'look', 'rb', ST, 'check') },
      set('rb', 'rbr'),
      let_('stepOk', 'bool', 'anchorOk'),
    );
  }
  // (nor did a cut raw body the edit moves)
  if (m.cuts && m.total) anchorSearch.push(
    set('rb', call(CUTS_HOLD_FN, 'newText', 'oldTk', 'flags', 'rb')),
  );
  if (looks(m) || (m.cuts && m.total)) {
    if (frames(m)) {
      anchorSearch.push(
        { k: 'comment', text: 'Back to a td == 0 token at or before it.' },
        while_(and(ge('rb', I(0)), ne(mi(at('oldToks', 'rb'), 'td'), I(0))), [set('rb', sub('rb', I(1)))]),
      );
    }
  }

  // Old token ot (its meta: o) at the shifted offset is interchangeable with t when its lexical identity and
  // the lexer state after it match; then the rest of the old stream is adopted shifted.
  const same: Expr[] = [
    eq(ti('ot', 'kid'), ti('t', 'kid')),
    eq(ti('ot', 'end'), sub(ti('t', 'end'), 'delta')),
    eq(tnl('ot'), tnl('t')),
    eq(ttext('oldText', 'ot'), { k: 'substr', s: x('newText'), a: ti('t', 'off'), b: ti('t', 'end') }),
  ];
  if (m.newline) same.push(eq(mi('o', 'fd'), 'flowDepth'));
  if (m.root) same.push(eq(mi('o', 'fd'), wordLo(rootWord(m))), eq(mi('o', 'pd'), shr(rootWord(m), I(16))));
  if (m.elements || m.template) same.push(eq(mi('o', 'td'), I(0)));   // (the new token's depth: asked before the search)
  // (whether the resync asks the old token's meta)
  const readsMeta = m.newline || m.root || m.elements || m.template || m.regex;
  const pre: Stmt[] = [];
  if (m.regex) {
    pre.push(
      let_('newPrev', 'str', S('')),
      // the new token before t: the window's, or the anchor (a kept token: its text is the same in both texts)
      if_(gt(len('win'), I(1)), [set('newPrev', ttext('newText', at('scratch', sub(len('win'), I(2)))))], [if_(ge('rb', I(0)), [set('newPrev', ttext('newText', at('oldTk', 'rb')))])]),
      let_('oldPrev', 'str', S('')),
      if_(ge('oIdx', I(1)), [set('oldPrev', ttext('oldText', at('oldTk', sub('oIdx', I(1)))))]),
    );
    same.push(eq('newPrev', 'oldPrev'));
  }
  // a mode with reads past a token's end + 1 keeps its list of long readers (relexLookSplice) and checks the anchor
  const L = looks(m);
  const STOP = m.stop && !m.total ? ['scratch'] : [];
  // a total relex keeps the document's flagged tokens (relexFlagSplice) beside its token lists
  const FL = m.total ? ['newFlags'] : [];
  const HELD = m.stays ? ['held'] : [], NOT_HELD = m.stays ? [newList('ints')] : [];
  const splice = (oIdx: Ex, err: Ex, by?: string): Stmt[] => [
    ...askHeld(m, 'scratch', oIdx),
    ...(STOP.length ? [if_('ask', [ret('oldToks', 'oldTk', 'look1', I(0), I(0), I(0), T, err, 'scratch')])] : []),
    { k: 'letCall', names: [by ? 'movedToks' : 'newToks', 'newTk', 'prefix', 'suffix'], call: call('relexSplice', 'oldText', 'oldToks', 'oldTk', 'newText', 'win', 'scratch', 'rb', oIdx, 'delta') },
    ...(by ? [let_('newToks', 'metas', call('relexCarried', 'movedToks', by, sub(add('rb', len('win')), oIdx)))] : []),
    ...(m.total && m.regex ? [if_(gt(len('carried'), I(0)), [set('newToks', call('relexCarried', 'newToks', 'carried', sub(add('rb', len('win')), oIdx)))])] : []),
    ...(m.total && m.stays && m.cutNone ? [let_('flagN', 'int', len('flags'))] : []),
    ...(m.total ? [let_('newFlags', 'ints', call(FLAG_SPLICE_FN, 'newText', ...(m.cutNone ? ['newToks'] : []), 'newTk', 'flags', 'rb', oIdx, len('win')))] : []),
    // A raw body was cut to nothing, or is no more (relexCutBody): the document's strict error is another one, so it parses again. The kept TREE is
    // right even then: the recovering parse reads the total tokens alone, by relexHeld's list of what it reads of them, and such a cut makes
    // no token and no diagnostic; a text the strict parse accepts is judged at every edit (the documents' judge). Whatever the tree is made to
    // read besides (the cut itself, say, for an error of its own) has to be asked here or in relexHeld too.
    ...(m.total && m.stays && m.cutNone ? [if_(ne(len('newFlags'), 'flagN'), [set('held', newList('ints'))])] : []),
    ...(L ? [
      let_('newLook', 'ints', call(nm(m, 'relexLookSplice'), 'newText', ...readLists(m, 'newToks', 'newTk'), ...(m.total ? ['newFlags'] : []), 'look1', 'rb', oIdx, len('win'))),
      if_(and('check', { k: 'not', e: call(nm(m, 'relexLookOk'), 'newText', ...readLists(m, 'newToks', 'newTk'), 'newLook') }), [set('stepOk', F)]),
      ret('newToks', 'newTk', 'newLook', ...FL, 'relexed', 'prefix', 'suffix', 'stepOk', err, ...STOP, ...HELD),
    ] : [ret('newToks', 'newTk', ...FL, 'relexed', 'prefix', 'suffix', err, ...STOP, ...HELD)]),
  ];
  // (a total step, which returns nothing from inside its loop, splices in one place: after it)
  const adoptAt = (by?: string): Stmt[] => m.total ? [set('lastOld', 'oIdx'), ...(by ? [set('carried', by)] : []), set('done', T), BREAK] : splice('oIdx', NO_ERR, by);
  const adopt: Stmt[] = adoptAt();
  // The lexer state of a regex context is the old one, or the old tokens after oIdx are adopted under another (relexCarry). Where one
  // of them is not the new token, no token before it can end the window, nor one before the window is twice as long (so the walks and
  // the stacks rebuilt here stay within a constant of the text lexed).
  const adoptCarried: Stmt[] = [
    let_('oldStack', 'bools', call('reconstructParens', 'oldToks', 'oldTk', 'oldText', 'oIdx')),
    let_('dc', 'bool', ne(mf('o', 'lc'), 'lastClose')),
    let_('db', 'bool', ne(mf('o', 'lb'), 'lastBang')),
    if_(and({ k: 'not', e: or('dc', 'db') }, call('parenStacksEq', 'oldStack', 'parenHead')), adopt),
    let_('by', 'ints', call('relexCarry', 'oldText', 'oldToks', 'oldTk', 'oIdx', 'oldStack', 'parenHead', 'dc', 'db')),
    if_(lt(at('by', I(0)), I(0)), adoptAt('by')),
    set('minOld', at('by', I(0))),
    let_('far', 'int', add('rb', shl(sub('oIdx', 'rb'), I(1)))),
    if_(lt('minOld', 'far'), [set('minOld', 'far')]),
  ];
  const onCandidate: Stmt[] = m.regex
    ? [if_(and(...same), adoptCarried)]
    : [if_(and(...same), adopt)];

  return {
    name: nm(m, 'windowRelexStep'),
    doc: 'One edit: keep tokens before the anchor, relex from the anchor with restored lexer state,\n' +
      'and adopt the old suffix, moved, at the first token past the edit whose state matches (relexSplice: in place).\n' +
      `Returns (meta, tokens${L ? ', the long readers' : ''}${m.total ? ', the flagged tokens' : ''}, tokens relexed, the alignment${L ? ', whether check found the anchor and the list to be the\nwalk\'s and a fresh one\'s' : ''}, the lexer error or none${STOP.length ? ', the tokens lexed (before an error: after the prefix)' : ''}).`,
    params: [
      { name: 'oldText', ty: 'str' }, { name: 'oldToks', ty: 'metas', take: true }, { name: 'oldTk', ty: 'toks', take: true },
      ...(L ? [{ name: 'look', ty: 'ints' as const, take: true }] : []), ...(m.total ? [{ name: 'flags', ty: 'ints' as const, take: true }] : []), { name: 'newText', ty: 'str' },
      { name: 'start', ty: 'int' }, { name: 'end', ty: 'int' }, { name: 'ins', ty: 'str' }, ...(m.stays ? [{ name: 'stay', ty: 'bool' as const }] : []), ...(L ? [{ name: 'check', ty: 'bool' as const }] : []), ...(STOP.length ? [{ name: 'lim', ty: 'int' as const }, { name: 'ask', ty: 'bool' as const }] : []), ...(m.log ? [{ name: 'log', ty: 'log' as const }] : []), ...goalPar(m),
    ],
    ret: [...(['metas', 'toks'] as Ty[]), ...(L ? ['ints' as const] : []), ...(m.total ? ['ints' as const] : []), 'int', 'idx', 'idx', ...(L ? ['bool' as const] : []), ERR, ...(STOP.length ? ['toks' as const] : []), ...(m.stays ? ['ints' as const] : [])],
    body: [
      ...stepTooLong(m, ['oldToks', 'oldTk', ...(L ? ['look'] : [])], L ? [T] : [], STOP.length > 0),
      let_('delta', 'int', sub(len('ins'), sub('end', 'start'))),
      let_('editEnd', 'int', add('start', len('ins'))),
      ...(m.inert ? [let_('from', 'int', call('relexInertStart', 'oldText', 'newText', 'start', 'end', 'editEnd'))] : []),
      ...anchorSearch,
      { k: 'comment', text: 'The window: the metas of the tokens lexed from the anchor on (the tokens themselves are in scratch).' },
      let_('win', 'metas', newList('metas')),
      let_('scanOff', 'int', I(0)),
      ...stateLets(m),
      if_(ge('rb', I(0)), [let_('anchorTk', 'tok', at('oldTk', 'rb')), ...(m.newline || m.regex || m.root ? [let_('anchor', 'meta', at('oldToks', 'rb'))] : []), ...restoreFromAnchor(m)]),
      let_('scratch', 'toks', newList('toks')),
      ...(m.regex ? [let_('minOld', 'int', I(0))] : []),
      let_('relexed', 'int', I(0)),
      let_('err', ERR, NO_ERR),
      ...(STOP.length ? [let_('left', 'int', 'lim'), if_(lt('lim', I(0)), [set('left', sub(I(0), 'lim'))])] : []),
      ...(m.total ? [let_('oldLen', 'int', len('oldToks')), let_('lastOld', 'int', sub('oldLen', I(1))), ...(m.regex ? [let_('carried', 'ints', newList('ints'))] : []), let_('done', 'bool', F)] : []),
      while_(m.total ? and({ k: 'not', e: x('done') }, lt('scanOff', len('newText'))) : lt('scanOff', len('newText')), [
        let_('before', 'int', len('scratch')),
        lexStep(m, 'newText', 'scanOff', 'scratch', undefined, m.log ? 'log' : undefined),
        ...softErr(m),
        if_(failed('err'), [
          ...(STOP.length ? [let_('kept', 'int', add('rb', I(1)))] : []),
          L ? ret('oldToks', 'oldTk', 'look1', ...(m.total ? ['flags'] : []), 'relexed', STOP.length ? 'kept' : I(0), I(0), 'stepOk', 'err', ...STOP, ...NOT_HELD) : ret('oldToks', 'oldTk', ...(m.total ? ['flags'] : []), 'relexed', STOP.length ? 'kept' : I(0), I(0), 'err', ...STOP, ...NOT_HELD),
        ]),
        if_(eq(len('scratch'), 'before'), [BREAK]),
        ...stepToks(m, 'scratch', true, [
          push('win', metaNow(m)),
          set('relexed', add('relexed', I(1))),
          // (a token inside a frame is no resync: asked before the search, which every token of an open element would make)
          if_(and(ge(ti('t', 'off'), 'editEnd'), ...(m.elements || m.template ? [eq(m.elements ? mi(last('win'), 'td') : depthNow(m), I(0))] : [])), [
            let_('oIdx', 'int', call('findTokAtOffKind', 'oldTk', sub(ti('t', 'off'), 'delta'), ti('t', 'kid'))),
            if_(ge('oIdx', m.regex ? 'minOld' : I(0)), [let_('ot', 'tok', at('oldTk', 'oIdx')), ...(readsMeta ? [let_('o', 'meta', at('oldToks', 'oIdx'))] : []), ...pre, ...onCandidate]),
          ]),
          ...(STOP.length ? [if_(and(gt('left', I(0)), ge(ti('t', 'off'), 'editEnd')), [
            set('left', sub('left', I(1))),
            if_(eq('left', I(0)), [
              let_('was', 'int', call('findTokAtOffKind', 'oldTk', sub(ti('t', 'off'), 'delta'), ti('t', 'kid'))),
              if_(or(lt('lim', I(0)), lt('was', I(0)), ne(mi(at('oldToks', 'was'), 'td'), mi(last('win'), 'td')), ne(mi(at('oldToks', 'was'), 'pd'), mi(last('win'), 'pd'))), [
                let_('till', 'int', add('rb', I(1))),
                ret('oldToks', 'oldTk', 'look1', 'relexed', 'till', I(0), 'stepOk', { k: 'some', e: { k: 'mkRec', rec: 'LexErr', fields: { kind: I(E_CUT), off: ti('t', 'end'), end: ti('t', 'end') } } }, 'scratch'),
              ]),
              // (that token may stand as it did by chance: asked again as many tokens on)
              set('left', 'lim'),
            ]),
          ])] : []),
        ]),
      ]),
      // (signed: -1 for a document without tokens, a text that did not lex)
      ...(m.total ? [{ k: 'comment' as const, text: 'Without a resync the window ran to the end of the text, and replaces every old token after the anchor.' }] : [
        { k: 'comment' as const, text: 'No resync: the window ran to the end of the text, and replaces every old token after the anchor.' },
        let_('oldLen', 'int', len('oldToks')),
        let_('lastOld', 'int', sub('oldLen', I(1))),
      ]),
      ...splice('lastOld', 'err'),
    ],
  };
}

// The window's lexer of an indent grammar, printed with each target's lexer: the tokens a lex of s resumed by the record `at` (empty: from
// the start) makes up to the first one from offset lim on it can be resumed after (lim -1: to the end), the end of the lexer's list from the
// state on (IND_AT_HEAD, IND_TAIL), and its error.
const indFromExtern = (m: RelexMode): Fn => ({ name: nm(m, IND_FROM), doc: '', params: [{ name: 's', ty: 'str' }, { name: 'at', ty: 'ints' }, { name: 'lim', ty: 'int' }], ret: ['toks', 'ints', ERR], body: [], extern: true });

// windowRelexStep of an indent grammar (the restart and the resync: indent-family.ts "The lexer restarted"). A lex that finds no
// resync at its limit is made again from the anchor to a limit four times as far: the work stays within a constant of the last one's.
function indentRelexStepFn(m: RelexMode): Fn {
  const FL = m.total ? ['newFlags'] : [];
  const HELD = m.stays ? ['held'] : [], NOT_HELD = m.stays ? [newList('ints')] : [];
  const splice = (oIdx: Ex, err: Ex): Stmt[] => [
    ...askHeld(m, 'lexed', oIdx),
    { k: 'letCall', names: ['newToks', 'newTk', 'prefix', 'suffix'], call: call('relexSplice', 'oldText', 'oldToks', 'oldTk', 'newText', 'win', 'lexed', 'rb', oIdx, 'delta') },
    ...(m.total ? [let_('newFlags', 'ints', call(FLAG_SPLICE_FN, 'newText', 'newTk', 'flags', 'rb', oIdx, len('win')))] : []),
    ret('newToks', 'newTk', ...FL, 'relexed', 'prefix', 'suffix', err, ...HELD),
  ];
  const tail = (cell: number): Expr => at('tail', sub(len('tail'), I(cell)));
  return {
    name: nm(m, 'windowRelexStep'),
    doc: 'One edit: keep the tokens before the anchor (the last token the lexer can be restarted after that no read of the edited text decided), lex on\n' +
      'from it, and adopt the old suffix, moved, at the first such token past the edit that the old text has too, with the same state.\n' +
      `Returns (meta, tokens${m.total ? ', the flagged tokens' : ''}, tokens relexed, the alignment, the lexer error).`,
    params: [
      { name: 'oldText', ty: 'str' }, { name: 'oldToks', ty: 'metas', take: true }, { name: 'oldTk', ty: 'toks', take: true },
      ...(m.total ? [{ name: 'flags', ty: 'ints' as const, take: true }] : []), { name: 'newText', ty: 'str' },
      { name: 'start', ty: 'int' }, { name: 'end', ty: 'int' }, { name: 'ins', ty: 'str' }, ...(m.stays ? [{ name: 'stay', ty: 'bool' as const }] : []),
    ],
    ret: [...(['metas', 'toks'] as Ty[]), ...(m.total ? ['ints' as const] : []), 'int', 'idx', 'idx', ERR, ...(m.stays ? ['ints' as const] : [])],
    body: [
      ...stepTooLong(m, ['oldToks', 'oldTk'], []),
      let_('delta', 'int', sub(len('ins'), sub('end', 'start'))),
      let_('rb', 'int', I(-1)),
      let_('from', 'int', I(0)),
      let_('sp0', 'int', I(1)),
      let_('kb', 'int', I(0)),
      let_('rec', 'ints', newList('ints')),
      let_('q', 'int', call(IND_LINE, 'oldText', 'start')),
      if_(ge('q', I(0)), [
        // the last token that ends at or before q (token ends never decrease), then back to a restart point
        let_('lo', 'int', I(0)),
        let_('hi', 'int', len('oldToks')),
        while_(lt('lo', 'hi'), [
          let_('mid', 'int', shr(add('lo', 'hi'), I(1))),
          if_(le(ti(at('oldTk', 'mid'), 'end'), 'q'), [set('lo', add('mid', I(1)))], [set('hi', 'mid')]),
        ]),
        set('rb', sub('lo', I(1))),
        while_(and(ge('rb', I(0)), ne(mi(at('oldToks', 'rb'), 'td'), I(0))), [set('rb', sub('rb', I(1)))]),
        if_(ge('rb', I(0)), [
          set('rec', call(IND_AT, 'oldText', 'oldToks', 'oldTk', 'rb')),
          set('from', ti(at('oldTk', 'rb'), 'end')),
          set('sp0', mi(at('oldToks', 'rb'), 'fd')),
          set('kb', ti(at('oldTk', 'rb'), 'kid')),
        ]),
      ]),
      let_('relexed', 'int', I(0)),
      let_('oldLen', 'int', len('oldToks')),
      let_('lim', 'int', I(-1)),
      if_(gt('oldLen', I(0)), [set('lim', call(IND_NEXT, 'newText', add('start', len('ins'))))]),
      let_('lexed', 'toks', newList('toks')),
      let_('win', 'metas', newList('metas')),
      let_('err', ERR, NO_ERR),
      let_('done', 'bool', F),
      ...(m.total ? [let_('lastOld', 'int', sub('oldLen', I(1)))] : []),
      while_({ k: 'not', e: x('done') }, [
        { k: 'letCall', names: ['stepToks', 'tail', 'stepErr'], call: call(nm(m, IND_FROM), 'newText', 'rec', 'lim') },
        set('lexed', 'stepToks'),
        set('err', 'stepErr'),
        ...softErr(m),
        set('win', call(IND_META, 'newText', 'lexed', 'sp0', 'kb')),
        set('relexed', add('relexed', len('win'))),
        if_(or(failed('err'), lt('lim', I(0)), ge(tail(IND_TAIL.pos), len('newText'))), [set('done', T)], [
          let_('t', 'tok', at('lexed', sub(len('win'), I(1)))),
          let_('m', 'meta', last('win')),
          let_('oIdx', 'int', call('findTokAtOffKind', 'oldTk', sub(ti('t', 'off'), 'delta'), ti('t', 'kid'))),
          if_(ge('oIdx', I(0)), [
            let_('o', 'meta', at('oldToks', 'oIdx')),
            if_(and(eq(mi('m', 'td'), I(0)), eq(mi('o', 'td'), I(0)), eq(ti(at('oldTk', 'oIdx'), 'end'), sub(ti('t', 'end'), 'delta')), eq(mi('o', 'fd'), mi('m', 'fd'))), [
              let_('was', 'ints', call(IND_AT, 'oldText', 'oldToks', 'oldTk', 'oIdx')),
              let_('same', 'bool', T),
              for_('j', I(IND_AT_HEAD), len('was'), [if_(ne(at('was', 'j'), at('tail', sub('j', I(IND_AT_HEAD)))), [set('same', F)])]),
              if_('same', m.total ? [set('lastOld', 'oIdx'), set('done', T)] : splice('oIdx', NO_ERR)),
            ]),
          ]),
          ...((s: Stmt): Stmt[] => m.total ? [if_({ k: 'not', e: x('done') }, [s])] : [s])(set('lim', call(IND_NEXT, 'newText', add('from', shl(sub('lim', 'from'), I(2)))))),
        ]),
      ]),
      if_(failed('err'), [ret('oldToks', 'oldTk', ...(m.total ? ['flags'] : []), 'relexed', I(0), I(0), 'err', ...NOT_HELD)]),
      ...(m.total ? [] : [{ k: 'comment' as const, text: 'No resync: the window ran to the end of the text, and replaces every old token after the anchor.' }, let_('lastOld', 'int', sub('oldLen', I(1)))]),
      ...splice('lastOld', NO_ERR),
    ],
  };
}

/** The arguments of a relexEdits call. A windowed relex TAKES the document's two lists (`toks`, `tk`: spelled as the target
 * hands a list over; the document assigns the returned ones) and its list of long readers (`look`, relexLookSplice: empty
 * in a new document, and wherever the document drops its token lists; it stays empty in a mode without reads past a token) and is told whether to check its alignment (a document with
 * validation on); a mode without one only reads the old tokens (`tkRead`: spelled as the target lends a list). `goal`: the document's
 * goal word, passed where the lexer reads it (ParserIR.gates). */
export const relexEditsArgs = (ir: ParserIR, a: { text: string; toks: string; tkRead: string; tk: string; look: string; edits: string; check: string; lim: string; goal: string }): string[] =>
  [...(relexMode(ir).window ? [a.text, a.toks, a.tk, a.look, a.edits, a.check, ...(relexMode(ir).stop ? [a.lim] : [])] : [a.text, a.tkRead, a.edits]), ...(lexReadsGoal(ir) ? [a.goal] : [])];
/** The arguments of a relexEditsTotal call: relexEditsArgs's, and a windowed relex also TAKES the document's flagged tokens
 * (`flags`, relexFlagSplice; a mode without a window counts them afresh). `stay`: whether to ask relexHeld, in a target whose documents do (relexStays). */
export const relexEditsTotalArgs = (ir: ParserIR, a: Omit<Parameters<typeof relexEditsArgs>[1], 'lim'> & { flags: string; stay?: string }): string[] =>
  [...(relexMode(ir).window ? [a.text, a.toks, a.tk, a.look, a.flags, a.edits, ...(a.stay === undefined ? [] : [a.stay]), a.check] : [a.text, a.tkRead, a.edits]), ...(lexReadsGoal(ir) ? [a.goal] : [])];
/** Whether a document's relex asks VALUE_FN (relexRxTried): a strict one, or with `recovery` the total one beside it. A lexer whose document does
 * not ask prints no such function. */
export const relexAsksValue = (ir: ParserIR, recovery: boolean): boolean => {
  const m = relexMode(ir);
  return triesRx(m) || (recovery && triesRx({ ...m, look: m.lookTotal }));
};

/** Whether the grammar's relexEdits takes the document's lists (a windowed relex: it changes them in place). */
export const relexTakes = (ir: ParserIR): boolean => relexMode(ir).window;

/** Whether a strict document keeps its tokens and its tree while its text does not lex: they are those of the last text that did (its
 * base), and the text is the base with one range replaced. The next call is made on the base, that range and its edits as one
 * (joinEdits). The lists are the lexer's own reading of the base, with no slash form a parse demanded in them, so they hold no state of a
 * parse. With slash forms the tokens before the error are parsed all the same, and may demand another reading of what it stopped at (RelexMode.stop). */
export const relexHolds = (ir: ParserIR): boolean => relexMode(ir).hold;

/** THE CUT. A key that opens a tag, a template or an attribute's string changes how the lexer reads all that follows, and the text has no
 * tree until it is closed: the parse refuses it near the key. So the window of a strict document that adopts rows stops after CUT.tokens
 * tokens (relexEdits `lim`; 0: never) that begin at or past the edit's end: where the last of them (else of twice, three times as many) is not a token of the old text
 * or stands at another depth, or (lim negative: the document's text has no tree already) wherever it is. That is no error of the text
 * (E_CUT): the document parses the tokens so far as it does those before a lexer error. A parse that refuses them and examined no index
 * at or past their end, and demanded no slash form, refuses every text that begins with them; any other says nothing, and the edit is
 * made again without a limit. The document stays on its base (relexHolds), so the key that closes what was open finds the old tokens.
 * What such a text's lexer error is, is worked out when asked (windowRelexStep `ask`: the error alone, nothing spliced).
 * In the targets: a run over such a list (cutEnd) lexes nothing for a demand, notes it (cutAsk) and rejects; cutOpen: its verdict is not
 * the text's. An edit is cut only where the document has rows (without them the parse is of the whole text, and its lexing the smaller
 * part) and is one edit, or joins those of a text without a tree: a cut behind a second edit is as right, but drops the rows and saves
 * nothing, so nothing tests for it. */
export const CUT = { tokens: 128 };   // (the gates' harness lowers it: their texts are a few lines)
/** Whether the grammar's strict document cuts. */
export const relexCuts = (ir: ParserIR): boolean => relexMode(ir).stop;

export const RELEX_EDITS = 'relexEdits';
/** The total document's relexEdits (emitRelexTotal); its call takes relexEditsArgs's arguments. */
export const RELEX_EDITS_TOTAL = 'relexEditsTotal';

// Every edit of a call is a range of the text it applies to, checked before a document's lists are
// touched: the relex changes them in place, and a malformed edit must leave the document as it was.
// The last edit's text is not built (one edit: no text at all).
const checkEditsFn = (): Fn => ({
  name: 'checkEdits',
  doc: 'Rejects a malformed edit (editRange) before anything changes.',
  params: [{ name: 'text', ty: 'str' }, { name: 'edits', ty: 'edits' }],
  ret: [],
  body: [
    let_('out', 'str', { k: 'lend', e: x('text') }),
    let_('left', 'int', len('edits')),
    { k: 'forEach', v: 'e', list: x('edits'), body: [
      { k: 'letCall', names: ['start', 'end'], call: call('editRange', 'out', 'e') },
      set('left', sub('left', I(1))),
      if_(gt('left', I(0)), [set('out', { k: 'splice', s: x('out'), a: x('start'), b: x('end'), ins: { k: 'editText', e: x('e') } })]),
    ] },
  ],
});

// A copy of a token list (its entries too: a windowed step moves them in place), for the alignment check.
const copyToks = (name: string, from: string): Stmt[] => [for_('j', I(0), len(from), [push(name, { k: 'shiftTok', t: at(from, 'j'), delta: I(0) })])];

function relexEditsFn(m: RelexMode): Fn {
  const doc = m.total
    ? 'Apply edits to a document\'s (text, meta, tokens): returns (new text, meta, tokens, (a windowed relex) its long readers, its flagged tokens, tokens relexed, the alignment\'s prefix and suffix,\nwhether check found it to be the computed one and the flagged tokens a fresh count\'s, the lexer error or none). With a lexer error the lists are unspecified.'
    : `Apply edits to a document's (text, meta, tokens): returns (new text, meta, tokens, (a windowed relex) its long readers, tokens relexed, the alignment's prefix and suffix,\nwhether check found it to be the computed one, the lexer error or none${m.stop ? ', the tokens lexed before it, the old ones kept before those' : ''}).${m.hold ? '\nWith a lexer error: the text and lists before that edit, how many edits they hold, and the range the rest replaces.' : ' With a lexer error the lists are unspecified.'}`;
  // a total relex: the document's flagged tokens (lex-family.ts lexFlags), taken and returned (empty with a lexer error)
  const FL = m.total ? ['flags'] : [];
  const params: Fn['params'] = [{ name: 'text', ty: 'str' }, { name: 'toks', ty: 'metas', take: true }, { name: 'tk', ty: 'toks', take: true }, { name: 'look', ty: 'ints', take: true }, ...(m.total ? [{ name: 'flags', ty: 'ints' as const, take: true }] : []), { name: 'edits', ty: 'edits' }, ...(m.stays ? [{ name: 'stay', ty: 'bool' as const }] : []), { name: 'check', ty: 'bool' }, ...(m.stop && !m.total ? [{ name: 'lim', ty: 'int' as const }] : []), ...goalPar(m)];
  const retTy: Ty[] = ['str', 'metas', 'toks', 'ints', ...(m.total ? ['ints' as const] : []), 'int', 'idx', 'idx', 'bool', ERR, ...(m.stop && !m.total ? ['toks' as const, 'idx' as const] : []), ...(m.stays ? ['ints' as const] : [])];
  // (relexHeld of the call's only edit)
  const HELD = m.stays ? ['stepHeld'] : [], STAY = m.stays ? ['stay'] : [], NOT_HELD = m.stays ? [newList('ints')] : [];
  const STOP = m.stop && !m.total, stops = (toks: Ex, kept: Ex): Ex[] => (STOP ? [toks, kept] : []), stepStop = STOP ? ['stepLexed'] : [];
  if (!m.window) {
    // every token is lexed again and the alignment is the computed one: the old tokens are only read (relexEditsArgs);
    // the flagged tokens are counted afresh
    return {
      name: nm(m, RELEX_EDITS), doc: `${doc}\nThis lexer mode has no windowed relex: the whole text is re-lexed, and the alignment computed.`,
      params: [{ name: 'text', ty: 'str' }, { name: 'old', ty: 'toks' }, { name: 'edits', ty: 'edits' }, ...goalPar(m)], ret: retTy.slice(0, 3).concat(retTy.slice(4)),
      body: [
        let_('next', 'str', call('applyEdits', 'text', 'edits')),
        { k: 'letCall', names: ['meta', 'fresh', 'err'], call: call(nm(m, 'scanMetaToks'), 'next', ...goalArg(m)) },
        ...(m.total ? [let_('flags', 'ints', newList('ints'))] : []),
        if_(failed('err'), [ret('next', 'meta', 'fresh', ...FL, I(0), I(0), I(0), T, 'err')]),
        ...(m.total ? [set('flags', call(LEX_FLAGS_FN, 'next', 'fresh'))] : []),
        let_('n', 'int', len('meta')),
        { k: 'letCall', names: ['prefix', 'suffix'], call: alignOf('text', 'old', 'next', 'fresh') },
        ret('next', 'meta', 'fresh', ...FL, 'n', 'prefix', 'suffix', T, 'err'),
      ],
    };
  }
  const hold = m.hold && !m.total;
  const NOLOG: Ex[] = [...(STOP ? [m.leafToks !== undefined ? 'upTo' : 'lim', F] : []), ...(m.log ? [{ k: 'noLog' } as Expr] : [])];
  const stopped: (string | Ex)[] = hold ? ['steps', 'start', 'end'] : ['relexed', I(0), I(0)];
  // With validation: the two lists a step is given are of the same tokens (one meta per token).
  const paired = (toks: string, tk: string): Stmt => if_(and('check', ne(len(toks), len(tk))), [set('ok', F)]);
  // A text between two edits of a call is no text of the document, so it need not lex: where the lexer stops in one, that edit and the
  // rest of the call are one edit of the text before it (the step leaves its lists as they were when it returns an error).
  // So it is where a text between two edits has more tokens than a leaf can name: the text the call leaves may have fewer. The step has
  // changed the lists, and a count of open brackets may have come round in their states (metaLayout), so they are emptied, and the
  // rest is read from the text's start.
  const OVER = m.leafToks === undefined ? null : gt(len('stepTk'), I(m.leafToks));
  const joinRest = (names: string[], lists: string[], check: Ex[]): Stmt[] => [
    ...(OVER === null ? [] : [
      let_('over', 'bool', and(gt('left', I(0)), OVER)),
      if_('over', [set('stepToks', newList('metas')), set('stepTk', newList('toks')), ...(lists.includes('stepLook') ? [set('stepLook', newList('ints'))] : []), ...(m.total ? [set('stepFlags', newList('ints'))] : []), set('before', newList('toks')), ...(hold ? [set('steps', I(1))] : [])]),
    ]),
    if_(and(OVER === null ? failed('err') : or(failed('err'), 'over'), gt('left', I(0))), [
      { k: 'letCall', names: ['all', 'from', 'to', 'till'], call: call('joinEdits', 'curText', 'edits', sub(sub(len('edits'), 'left'), I(1))) },
      set('relexed', add('relexed', 'stepRelexed')),
      paired('stepToks', 'stepTk'),
      { k: 'setCall', names, call: call(nm(m, 'windowRelexStep'), 'curText', ...lists, 'all', 'from', 'to', { k: 'substr', s: x('all'), a: x('from'), b: x('till') }, ...STAY, ...check, ...NOLOG, ...goalArg(m)) } as Stmt,
      set('next', 'all'),
      ...(hold ? [set('start', 'from'), set('end', 'to')] : []),
      set('left', I(0)),
    ]),
  ];
  // The error of a text that does not lex is the step's, unless the text may have more tokens than a leaf can name (a line has at most
  // three of no width, so a text has fewer than four a byte): the first token too many may lie before what stopped the step, and the scan
  // of the whole text knows.
  const limitFirst = (lists: string[]): Stmt[] => m.leafToks === undefined ? [] : [
    if_(gt(len('next'), shr(I(m.leafToks), I(2))), [
      { k: 'letCall', names: ['_', STOP ? 'firstTk' : '_', 'first', ...(m.slash ? ['_'] : [])], call: call(nm(m, 'scanMetaToks'), 'next', ...goalArg(m)) },
      ret(hold ? 'curText' : 'next', ...lists, ...stopped, 'ok', 'first', ...stops('firstTk', I(0)), ...NOT_HELD),
    ]),
  ];
  return {
    name: nm(m, RELEX_EDITS), doc, params, ret: retTy,
    body: [
      { k: 'run', call: call('checkEdits', 'text', 'edits') },
      // An indent grammar's restart state is computed at the document's first edit, and marked so in `look` (which such a grammar uses for nothing else).
      ...(m.indent ? [if_(eq(len('look'), I(0)), [set('toks', call(IND_META, 'text', 'tk', I(1), I(0))), push('look', I(1))])] : []),
      let_('curText', 'str', { k: 'lend', e: x('text') }),
      let_('relexed', 'int', I(0)),
      let_('oldN', 'idx', len('toks')),
      // the alignment of the whole call: the least of its steps' (a token kept by every step is kept)
      let_('prefix', 'idx', 'oldN'),
      let_('suffix', 'idx', 'oldN'),
      let_('ok', 'bool', T),
      ...(m.stays ? [let_('held', 'ints', newList('ints'))] : []),
      let_('left', 'idx', len('edits')),
      let_('orig', 'toks', newList('toks')),
      if_('check', copyToks('orig', 'tk')),
      { k: 'forEach', v: 'e', list: x('edits'), body: [
        ...(hold ? [let_('steps', 'int', sub(len('edits'), 'left'))] : []),
        set('left', sub('left', I(1))),
        { k: 'letCall', names: ['start', 'end'], call: call('editRange', 'curText', 'e') },
        let_('ins', 'str', { k: 'editText', e: x('e') }),
        // (one of the large blocks a key in a broken text makes and frees; Rust takes up to 0.55 ms for such a key in 1 MB of TSX, much of it
        // page faults: measure that session, a tag typed at 32 file lengths, before adding another)
        let_('next', 'str', { k: 'splice', s: x('curText'), a: x('start'), b: x('end'), ins: x('ins') }),
        // (THE CUT: not in a text that may have too many tokens, which only a scan of all of it tells)
        ...(STOP && m.leafToks !== undefined ? [let_('upTo', 'int', 'lim'), if_(gt(len('next'), shr(I(m.leafToks), I(2))), [set('upTo', I(0))])] : []),
        let_('before', 'toks', newList('toks')),
        paired('toks', 'tk'),
        if_('check', copyToks('before', 'tk')),
        ...(looks(m) ? [
          { k: 'letCall', names: ['stepToks', 'stepTk', 'stepLook', ...(m.total ? ['stepFlags'] : []), 'stepRelexed', 'p', 's', 'stepOk', 'err', ...stepStop, ...HELD], call: call(nm(m, 'windowRelexStep'), 'curText', 'toks', 'tk', 'look', ...FL, 'next', 'start', 'end', 'ins', ...STAY, 'check', ...NOLOG, ...goalArg(m)) } as Stmt,
          ...joinRest(['stepToks', 'stepTk', 'stepLook', ...(m.total ? ['stepFlags'] : []), 'stepRelexed', 'p', 's', 'stepOk', 'err', ...stepStop, ...HELD], ['stepToks', 'stepTk', 'stepLook', ...(m.total ? ['stepFlags'] : [])], ['check']),
          if_(failed('err'), [...limitFirst(['stepToks', 'stepTk', 'stepLook', ...(m.total ? ['stepFlags'] : [])]), ret(hold ? 'curText' : 'next', 'stepToks', 'stepTk', 'stepLook', ...(m.total ? ['stepFlags'] : []), ...stopped, 'ok', 'err', ...stops('stepLexed', 'p'), ...NOT_HELD)]),
          set('look', 'stepLook'),
          if_({ k: 'not', e: x('stepOk') }, [set('ok', F)]),
        ] : [
          { k: 'letCall', names: ['stepToks', 'stepTk', ...(m.total ? ['stepFlags'] : []), 'stepRelexed', 'p', 's', 'err', ...stepStop, ...HELD], call: call(nm(m, 'windowRelexStep'), 'curText', 'toks', 'tk', ...FL, 'next', 'start', 'end', 'ins', ...STAY, ...NOLOG, ...goalArg(m)) } as Stmt,
          ...joinRest(['stepToks', 'stepTk', ...(m.total ? ['stepFlags'] : []), 'stepRelexed', 'p', 's', 'err', ...stepStop, ...HELD], ['stepToks', 'stepTk', ...(m.total ? ['stepFlags'] : [])], []),
          if_(failed('err'), [...limitFirst(['stepToks', 'stepTk', 'look', ...(m.total ? ['stepFlags'] : [])]), ret(hold ? 'curText' : 'next', 'stepToks', 'stepTk', 'look', ...(m.total ? ['stepFlags'] : []), ...stopped, 'ok', 'err', ...stops('stepLexed', 'p'), ...NOT_HELD)]),
        ]),
        set('toks', 'stepToks'),
        set('tk', 'stepTk'),
        ...(m.stays ? [set('held', 'stepHeld')] : []),
        // with validation, the kept flagged tokens must be a fresh count's (lexFlags walks every token)
        ...(m.total ? [
          set('flags', 'stepFlags'),
          if_(and('check', { k: 'not', e: call('relexFlagsOk', 'next', ...(m.cutNone ? ['toks'] : []), 'tk', 'flags') }), [set('ok', F)]),
        ] : []),
        // each step's alignment is the one computed over the step's two lists
        if_('check', [
          { k: 'letCall', names: ['cp', 'cs'], call: alignOf('curText', 'before', 'next', 'tk') },
          if_(or(ne('cp', 'p'), ne('cs', 's')), [set('ok', F)]),
        ]),
        if_(lt('p', 'prefix'), [set('prefix', 'p')]),
        if_(lt('s', 'suffix'), [set('suffix', 's')]),
        set('curText', 'next'),
        set('relexed', add('relexed', 'stepRelexed')),
        if_(eq('left', I(0)), [BREAK]),
      ] },
      let_('minN', 'idx', 'oldN'),
      if_(lt(len('toks'), 'minN'), [set('minN', len('toks'))]),
      if_(gt(add('prefix', 'suffix'), 'minN'), [set('suffix', sub('minN', 'prefix'))]),
      // ... and the call's names tokens the document's old and new list share: that many at the start, that many at
      // the end (several edits may leave more equal than any step kept: an edit and its undo)
      if_('check', [
        { k: 'letCall', names: ['cp', 'cs'], call: alignOf('text', 'orig', 'curText', 'tk', 'prefix') },
        if_(or(lt('cp', 'prefix'), lt('cs', 'suffix')), [set('ok', F)]),
      ]),
      ...(m.leafToks !== undefined ? [let_('full', ERR, call(TOO_MANY, 'tk')),
        // (kept: this text without its tokens, all edits made, which nothing in it is to be replaced by another: the next edit reads all of it)
        ...(hold ? [if_(failed('full'), [ret('curText', newList('metas'), newList('toks'), newList('ints'), I(1), I(0), I(0), 'ok', 'full', ...stops(newList('toks'), I(0)))])] : [])] : []),
      ret('curText', 'toks', 'tk', 'look', ...FL, 'relexed', 'prefix', 'suffix', 'ok', m.leafToks !== undefined ? 'full' : NO_ERR, ...stops(newList('toks'), I(0)), ...(m.stays ? ['held'] : [])),
    ],
  };
}

export function relexFamilyFns(m: RelexMode): Fn[] {
  return relexFamily(m).fns;
}

// The family's functions and the unit tables they test (printed with them).
export function relexFamily(m: RelexMode): { fns: Fn[]; sets: CharSet[] } {
  const fns: Fn[] = m.leafToks !== undefined ? [tooManyFn(m.leafToks), tooLongFn()] : [];
  const u = new UnitSets();
  if (m.indent) fns.push(...indentRelexFns(m.indent), indFromExtern(m));
  if (!perToken(m)) fns.push(toMetaFn());
  if (m.elements) fns.push(relexDepthFn()); else if (m.template) fns.push(relexFramesFn());
  if (m.inertRoot) fns.push(rootWordFn());
  if (m.root) fns.push(rootDepthFn(m));
  if (records(m)) fns.push(metaAfterFn(m));
  fns.push(scanMetaToksFn(m), checkStreamEqFn(m), ...editExterns(), editRangeFn(), applyEditsFn(), newAtFn(), relexAlignFn(m));
  if (m.window) {
    fns.push(findTokAtOffKindFn());
    if (m.regex) fns.push(reconstructParensFn(), parenStacksEqFn(), relexCarryFn(m), relexCarriedFn());
    if (looks(m)) {
      // The read-end routines are the lex-scan family's, printed with the scanners.
      for (const name of new Set([...m.look.over.flatMap((o) => o.fn ?? []), ...m.look.arms.flatMap((a) => a.cands.flatMap((c) => (c.readEnd !== null && 'fn' in c.readEnd ? [c.readEnd.fn] : [])))])) {
        fns.push({ name, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'], body: [], extern: true });
      }
      fns.push(...(triesRx(m) ? [valueExtern(), rxTriedFn(m)] : []), ...(m.look.arms.length ? [readsBeforeFn(m)] : []), ...(m.look.over.length ? [overEndFn(m, u)] : []), ...(reachIsEveryUnit(m.look.reach) ? [] : [inReachFn(m, u)]));
      fns.push(readToFn(m), walkReadsFn(m), readsAnchorFn(m), lookSpliceFn(m), lookOkFn(m));
    }
    if (m.inert) fns.push(inertStartFn(m));
    fns.push(relexSpliceFn(), m.indent ? indentRelexStepFn(m) : windowRelexStepFn(m), checkEditsFn(), joinEditsFn());
  }
  fns.push(relexEditsFn(m));
  return { fns, sets: u.sets };
}

export function emitRelexFamily(ir: ParserIR, lowering: Lowering): string {
  const { fns, sets } = relexFamily({ ...relexMode(ir, lowering.leafToks, lowering.stepsElements), log: lowering.logParam === true && ir.slash !== undefined });
  return printFns(lowering, [...fns, rejectFn(ir.slash !== undefined, ir.guards !== undefined)], sets, [LEX_ERR]);
}

// The strict tokens of a text a total lex found an error in, as far as its strict parse may need them. Up to the first flagged token
// (k) the total lex's tokens are the strict one's, and so is the lexer's state after one of depth 0: the strict lexer goes on from the last
// such token before k. A caller whose parse examined the last token given asks again with a larger n.
export const RELEX_STRICT_FN = 'relexStrict';
function relexStrictFn(m: RelexMode): Fn {
  return {
    name: RELEX_STRICT_FN,
    doc: m.cuts ? 'n strict tokens of oldText (fewer: the end, an error) after its first total tokens, before k: (them, how many come first, whether all, the error).'
      : 'The strict tokens of oldText after the last of its total tokens before k (the first flagged one) the lexer can be restarted after: n of them, or\nfewer where the text ends or a lexer error stops it. Returns (them, how many total tokens come before them, whether they are all, the error).',
    params: [{ name: 'oldText', ty: 'str' }, { name: 'oldToks', ty: 'metas' }, { name: 'oldTk', ty: 'toks' }, { name: 'k', ty: 'int' }, { name: 'n', ty: 'int' }, ...goalPar(m)],
    ret: ['toks', 'int', 'bool', ERR],
    body: [
      let_('rb', 'int', sub('k', I(1))),
      while_(and(ge('rb', I(0)), ne(mi(at('oldToks', 'rb'), 'td'), I(0))), [set('rb', sub('rb', I(1)))]),
      let_('scanOff', 'int', I(0)),
      ...stateLets(m),
      if_(ge('rb', I(0)), [...(m.newline || m.regex || m.root ? [let_('anchor', 'meta', at('oldToks', 'rb'))] : []), let_('anchorTk', 'tok', at('oldTk', 'rb')), ...restoreFromAnchor(m)]),
      let_('scratch', 'toks', newList('toks')),
      let_('err', ERR, NO_ERR),
      while_(lt('scanOff', len('oldText')), [
        let_('before', 'int', len('scratch')),
        if_(ge('before', 'n'), [ret('scratch', add('rb', I(1)), F, 'err')]),
        lexStep(m, 'oldText', 'scanOff', 'scratch'),
        if_(or(failed('err'), eq(len('scratch'), 'before')), [BREAK]),
      ]),
      ret('scratch', add('rb', I(1)), T, 'err'),
    ],
  };
}
// An edit inside one token, or inside the blanks and comments between two that do not touch, of a text whose tree the document keeps (its recovering
// parse demanded no slash form): where the tokens after it are those before it, moved, the parse of them takes the same steps, and the tree, its rows
// and its repairs are those before, moved (heldPos). The parse reads a token's kind, literal, line break and whether it touches its neighbour; its
// TEXT in few places, which rule the token out: a template piece's escapes, an element's name (two names are compared), and whether a token in a tag is
// over several lines (recovery-family.ts enPeekLines). Two more questions read the text over several tokens: an element signature's guess (lgSig), and a
// parse that asked it keeps no tree for the next edit; whether the mending lex is wanted (mendAsk), which is asked again of the text after it. A repair that quotes a token is worded again by its caller.
/** Whether a total document of the grammar can ask that (a windowed relex). */
export const relexStays = (ir: ParserIR): boolean => relexMode(ir).window;
// (asked by the step before it splices its window: the tokens before the window are untouched, those after it all moved)
const HELD_FN = 'relexHeld';
const askHeld = (m: RelexMode, win: string, oIdx: Ex): Stmt[] => m.stays ? [
  let_('held', 'ints', newList('ints')),
  if_(and('stay', eq(len('win'), sub(oIdx, 'rb'))), [set('held', call(HELD_FN, 'oldText', 'oldTk', 'newText', win, 'rb', oIdx, 'start', 'end', 'delta'))]),
] : [];
function heldFn(m: RelexMode): Fn {
  const no = ret(newList('ints'));
  const backslash = (text: string, t: string): Stmt => for_('i', ti(t, 'off'), ti(t, 'end'), [if_(eq(code(text, 'i'), I(92)), [no])]);
  // (a name that is a rule's tokens: any word, and the punctuation between two; a bracket is taken for one too, which only walks on)
  const isName = (text: string, t: string): Expr => { const c = code(text, ti(t, 'off')); return m.names!.kinds.length ? or(...m.names!.kinds.map((k) => eq(ti(t, 'kid'), I(k)))) : or(and(ge(c, I(48)), le(c, I(57))), ge(c, I(65)), eq(c, I(36))); };
  const lines = (text: string, to: Ex): Stmt => for_('i', 'start', to, [if_(eq(code(text, 'i'), I(10)), [no])]);
  const moved = (f: 'off' | 'end'): Expr => eq(ti('t', f), add(ti('o', f), 'delta'));
  return {
    name: HELD_FN,
    doc: 'Whether the edit [start, end) of oldText, delta longer, left the tokens the parse reads as they were, win in the place of those of (rb, oIdx]:\n(a, b), every token\'s ends at or before a where they were and every one at or after b moved by delta; none: no.',
    params: [
      { name: 'oldText', ty: 'str' }, { name: 'tk', ty: 'toks' }, { name: 'text', ty: 'str' }, { name: 'win', ty: 'toks' }, { name: 'rb', ty: 'int' }, { name: 'oIdx', ty: 'int' },
      { name: 'start', ty: 'int' }, { name: 'end', ty: 'int' }, { name: 'delta', ty: 'int' },
    ],
    ret: ['ints'],
    body: [
      let_('a', 'int', I(0)),
      let_('b', 'int', len('oldText')),
      if_(ge('rb', I(0)), [set('a', ti(at('tk', 'rb'), 'end'))]),
      if_(lt(add('oIdx', I(1)), len('tk')), [set('b', ti(at('tk', add('oIdx', I(1))), 'off'))]),
      let_('past', 'bool', F),
      for_('k', I(0), sub('oIdx', 'rb'), [
        let_('o', 'tok', at('tk', add(add('rb', I(1)), 'k'))),
        let_('t', 'tok', at('win', 'k')),
        if_(or(ne(ti('o', 'kid'), ti('t', 'kid')), ne(tnl('o'), tnl('t')), ...(m.tokFl ? [ne(ti('o', 'fl'), ti('t', 'fl'))] : [])), [no]),
        if_(and(le(ti('o', 'end'), 'start'), eq(ti('t', 'off'), ti('o', 'off')), eq(ti('t', 'end'), ti('o', 'end'))), [set('a', ti('o', 'end'))], [
          if_(and(ge(ti('o', 'off'), 'end'), moved('off'), moved('end')), [if_({ k: 'not', e: x('past') }, [set('past', T), set('b', ti('o', 'off'))])], [
            // the token the edit is inside of
            if_(or('past', gt(ti('o', 'off'), 'start'), lt(ti('o', 'end'), 'end'), ne(ti('t', 'off'), ti('o', 'off')), { k: 'not', e: moved('end') }, ge(ti('o', 'off'), ti('o', 'end')), ge(ti('t', 'off'), ti('t', 'end'))), [no]),
            ...(m.elements ? [lines('oldText', 'end'), lines('text', add('end', 'delta'))] : []),
            // (a leaf's text is compared with literals whatever its kind: headLeafText)
            if_(ne({ k: 'lidOf', s: ttext('oldText', 'o') }, { k: 'lidOf', s: ttext('text', 't') }), [no]),
            ...(m.tplKids.length ? [if_(or(...m.tplKids.map((k) => eq(ti('t', 'kid'), I(k)))), [backslash('oldText', 'o'), backslash('text', 't')])] : []),
            ...(m.names ? [if_(isName('text', 't'), [
              let_('j', 'int', add('rb', 'k')),
              while_(ge('j', I(0)), [
                let_('p', 'tok', at('tk', 'j')),
                if_(or(...(m.names.close < 0 ? [] : [eq(ti('p', 'kid'), I(m.names.close))]), eq(ttext('oldText', 'p'), S(m.names.open))), [no]),
                if_(lt(ti('p', 'off'), ti('p', 'end')), [if_(and({ k: 'not', e: isName('oldText', 'p') }, ...m.names.seps.map((s) => ne(ttext('oldText', 'p'), S(s)))), [BREAK])]),
                set('j', sub('j', I(1))),
              ]),
            ])] : []),
            set('past', T),
            set('a', ti('o', 'off')),
            set('b', ti('o', 'end')),
          ]),
        ]),
      ]),
      // (blanks between two tokens: neither pair of texts has them touching)
      if_(or(gt('a', 'start'), lt('b', 'end'), ge('a', 'b'), ge('a', add('b', 'delta'))), [no]),
      let_('held', 'ints', newList('ints')),
      push('held', 'a'),
      push('held', 'b'),
      ret('held'),
    ],
  };
}
// The total relex's own functions: the ones whose lexing differs. The helpers they call (edit
// ranges, the anchor rule's reads, paren stacks) are the strict family's.
// Its anchor rule reads the total lexer's plan (lexLookPlan(ir, true)): the functions that ask it are printed again
// with the suffix, beside a token's flag (relexIsFlagged); the read-end routines it adds are the lex-scan family's
// (lexScanFamily(ir, true)), and its unit tables are named apart from the strict family's.
export function relexTotalFns(ir: ParserIR, m: RelexMode, stays: boolean, strictPart: boolean): { fns: Fn[]; sets: CharSet[] } {
  const t: RelexMode = { ...m, total: true, stays, look: m.lookTotal };
  const u = new UnitSets('relexUnitsTotal');
  const lookFns: Fn[] = [];
  if (t.window && looks(t)) {
    const strictEnds = new Set(m.look.arms.flatMap((a) => a.cands.flatMap((c) => (c.readEnd !== null && 'fn' in c.readEnd ? [c.readEnd.fn] : []))));
    for (const name of new Set(t.look.arms.flatMap((a) => a.cands.flatMap((c) => (c.readEnd !== null && 'fn' in c.readEnd && !(looks(m) && strictEnds.has(c.readEnd.fn)) ? [c.readEnd.fn] : []))))) {
      lookFns.push({ name, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'], body: [], extern: true });
    }
    // (the matches' reads, relexOverEnd, are the strict family's: a total lex's own tokens add none, lexLookPlan)
    if (JSON.stringify(t.look.over) !== JSON.stringify(m.look.over)) throw new Error('relex-family: the total lexer\'s plan checks other matches than the strict one\'s');
    // (the strict family prints it where a strict lex can fail a regex past its end: one that must close on its line does not)
    lookFns.push(...(triesRx(t) && !triesRx(m) ? [valueExtern(), rxTriedFn(t)] : []), isFlaggedFn(), ...(t.look.arms.length ? [readsBeforeFn(t)] : []), ...(reachIsEveryUnit(t.look.reach) ? [] : [inReachFn(t, u)]));
    lookFns.push(readToFn(t), walkReadsFn(t), readsAnchorFn(t), lookSpliceFn(t), lookOkFn(t));
  }
  return { fns: [scanMetaToksFn(t), checkStreamEqFn(t), ...lookFns, ...(t.cuts ? [cutsHoldFn(ir)] : []), ...(t.window ? [...(t.cutNone ? cutNoneFns(ir) : []), flagSpliceFn(ir, t), flagsOkFn(t), ...(t.indent ? [indFromExtern(t), indentRelexStepFn(t)] : [windowRelexStepFn(t)])] : []), relexEditsFn(t), ...(strictPart ? [relexStrictFn(m)] : []), ...(stays ? [heldFn(m)] : [])], sets: u.sets };
}
// The flagged tokens' functions of a total lex (lex-family.ts emitLexDiags), printed in the same module.
const lexFlagExterns = (cuts: boolean, quotes: number): Fn[] => [
  { name: LEX_FLAGGED_FN, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'toks', ty: 'toks' }, { name: 'i', ty: 'int' }], ret: ['bool'], body: [], extern: true },
  ...(cuts ? [
    { name: EL_RAW_FN, doc: '', params: [{ name: 's', ty: 'str' }, ...['a', 'b', 'p', 'look0'].map((name) => ({ name, ty: 'int' as const }))], ret: ['int', 'int', 'int'], body: [], extern: true },
    { name: LEX_CUT_TAG_FN, doc: '', params: [{ name: 'toks', ty: 'toks' }, { name: 'i', ty: 'int' }], ret: ['int'], body: [], extern: true },
    { name: EL_CUT_FN, doc: '', params: [{ name: 's', ty: 'str' }, ...['a', 'b', 'p', 'look'].map((name) => ({ name, ty: 'int' as const }))], ret: ['int', 'int'], body: [], extern: true },
    { name: EL_CUT_AT_FN, doc: '', params: [{ name: 's', ty: 'str' }, ...['a', 'b', 'e'].map((name) => ({ name, ty: 'int' as const }))], ret: ['bool'], body: [], extern: true },
  ] satisfies Fn[] : []),
  ...Array.from({ length: quotes }, (_, i): Fn => ({ name: QUOTE_END_FN + (i || ''), doc: '', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'], body: [], extern: true })),
  { name: LEX_FLAGS_FN, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'toks', ty: 'toks' }], ret: ['ints'], body: [], extern: true },
];
/** The total relex (the recovery module's total document), printed after the strict family (emitRelexFamily), whose helpers it calls.
 * strictPart: the condition under which the target prints its calls of relexStrict; the function is printed under no other. */
export function emitRelexTotal(ir: ParserIR, lowering: Lowering, stays: boolean, strictPart: boolean): string {
  const mode = relexMode(ir, lowering.leafToks, lowering.stepsElements), strict = relexFamily(mode);
  const { fns: own, sets } = relexTotalFns(ir, mode, stays, strictPart);
  // (the strict family's tables are printed with it; the total one's own here)
  const head = sets.map((c) => lowering.charSet(lowering.ident(c.name), c.ranges, c.cold === true));
  return [...head, printFns(lowering, [...strict.fns, ...lexFlagExterns(!!mode.cuts, quoteToks(ir).length), ...own], [...strict.sets, ...sets], [LEX_ERR], [], (f) => own.includes(f), false)].join('\n');
}
