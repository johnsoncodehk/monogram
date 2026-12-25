// Indent mode's lexer (IndentConfig, src/grammar/types.ts), authored once as algo-ir and printed
// for each target with the scan family (lex-family.ts lexScanFamily): the whole lexer of an indent
// grammar, not a set of hooks in a target's dispatch loop. The reference is the interpreter's
// lexer (src/interpreter/lexer.ts: the `indent` branches of emitLexer, emitIndentHelpers,
// emitLineStart, emitBlockScalar); each stage below is that lexer's stage, in its order.
//
// `lexIndent(s) -> ints` (the recovery module's: `lexIndent(s, total)`): four ints per token (start, end, kind id * 8 + flags, literal id), then
// a trailer of four: the error's kind (-1: none), start and end, and the token count (the list is
// longer than 4 * count after the flow fold merged tokens). It takes a resume record and a limit too: see
// "The lexer restarted" below. Flags: 1 a line terminator before the
// token, 2 a comment before it, 4 a multi-line flow collection closed before it (the parser's
// `sameLine` step reads them: parser-ir.ts Step). A target converts the ints to its tokens.
//
// A total lex (`total`, total parsing's): a character no token begins with is a token of no kind
// and no literal over that character, and the lex goes on; it is a token of its line as any other
// (the line's content: what the recovering lexer of the old JS target, the users' total lex before
// the portable one, did). The trailer then holds error kind 0 at the last such character. The errors of INDENT_ERRORS end a total lex as they end a strict one (HARD_LEX_KINDS).
//
// Offsets are in the target's native string units. A column is a count of leading spaces, and a
// difference of two offsets is used as a column only across ASCII indicators and spaces.
import { LIMIT_ERRORS } from './reject-family.ts';
import { type IndentPlan, type LexIdPlan, type LexTok, type ParserIR, buildLexIdPlan, kidOf, lexTokFirstBytes, lidOf, lidsIn } from './parser-ir.ts';
import { ALL, CHARS, type CSet, readsOnAfter, readsOnSecond, subset, union } from '../grammar/lex-match-plan.ts';
import type { TokenPattern } from '../grammar/types.ts';
import type { Expr, Fn, Stmt } from './algo-ir.ts';
import { isKeywordLiteral } from '../grammar/grammar-utils.ts';
import { punctNotBeforeName, templateLiterals, tokLook, TPL_SPAN, tplSpanStrict, UNI_EXT, UNI_IDENT } from './lex-family.ts';

// Whether the lexer keeps the column of the node that holds the one begun last (`par`): a node of several lines is measured against it.
const keepsNode = (c: IndentPlan): boolean => c.foldTokens.length > 0 || c.blockScalar !== null;
// The tokens that hold a whole block of lines: a block scalar, a raw block.
const blockToks = (c: IndentPlan): string[] => [...(c.blockScalar ? [c.blockScalar.token] : []), ...(c.rawBlock !== null ? [c.rawBlock] : [])];
export const INDENT_LEX_FN = 'lexIndent';
// The lexer errors of indent mode (LexErr kinds; 0..4 are the token-stream lexer's): the message
// is `head` + ' at offset ' + the error's start; `quote`: the text start..end stands, quoted, after
// the head (the interpreter's messages, word for word).
export const INDENT_ERRORS: readonly { kind: number; head: string; quote?: true }[] = [
  { kind: 8, head: 'Tab character used in indentation' },
  { kind: 9, head: 'Flow collection line is not sufficiently indented' },
  { kind: 10, head: 'Multi-line quoted scalar continuation is not sufficiently indented' },
  { kind: 11, head: 'Block scalar leading empty line is more indented than content' },
  { kind: 12, head: 'Undeclared tag handle', quote: true },
];
// The lexer errors no total lex continues past (LexErr kinds): in indent mode, every error of
// INDENT_ERRORS; a token-stream lexer has none (every error of its is a token and a diagnostic). `full`: and, in a target that has a
// limit of tokens, a text past it (reject-family.ts LEAF_TOKS).
// Total parsing gives such a text no root and that one error.
export const hardLexKinds = (indent: boolean, full = false): number[] => [...(indent ? INDENT_ERRORS.map((e) => e.kind) : []), ...(full ? LIMIT_ERRORS.map((e) => e.kind) : [])];
/** The test "the lexer error kind `lhs` is one no total lex continues past", with a target's
 *  equality operator; null when the lexer has no such kind. */
export const hardLexTest = (indent: boolean, lhs: string, eq: string, full = false): string | null => {
  const ks = hardLexKinds(indent, full).map((k) => `${lhs} ${eq} ${k}`);
  return ks.length === 0 ? null : ks.length === 1 ? ks[0]! : `(${ks.join(' || ')})`;
};
const E_TAB = 8, E_FLOW = 9, E_QUOTED = 10, E_BLOCK_LEAD = 11, E_HANDLE = 12;
export const TOK_NL = 1, TOK_COMMENT = 2, TOK_FLOW = 4;

type Ex = Expr | string;
const x = (e: Ex): Expr => (typeof e === 'string' ? { k: 'var', name: e } : e);
const I = (v: number): Expr => ({ k: 'int', v });
const F: Expr = { k: 'bool', v: false };
const T: Expr = { k: 'bool', v: true };
const bin = (op: Extract<Expr, { k: 'bin' }>['op']) => (a: Ex, b: Ex): Expr => ({ k: 'bin', op, a: x(a), b: x(b) });
const add = bin('add'), sub = bin('sub'), shl = bin('shl'), shr = bin('shr'), lt = bin('lt'), le = bin('le'), gt = bin('gt'), ge = bin('ge'), eq = bin('eq'), ne = bin('ne'), and2 = bin('and'), or2 = bin('or');
const all = (...es: Ex[]): Expr => es.map(x).reduce((a, b) => and2(a, b));
const any = (...es: Ex[]): Expr => (es.length ? es.map(x).reduce((a, b) => or2(a, b)) : F);
const not = (e: Ex): Expr => ({ k: 'not', e: x(e) });
const len = (e: Ex): Expr => ({ k: 'len', e: x(e) });
const code = (i: Ex): Expr => ({ k: 'code', s: x('s'), i: x(i) });
const litLen = (lit: string): Expr => ({ k: 'litLen', lit });
const at = (list: string, i: Ex): Expr => ({ k: 'at', list: x(list), i: x(i) });
const call = (fn: string, ...args: Ex[]): Expr & { k: 'call' } => ({ k: 'call', fn, args: args.map(x) });
const substr = (a: Ex, b: Ex): Expr => ({ k: 'substr', s: x('s'), a: x(a), b: x(b) });
const let_ = (name: string, init: Ex): Stmt => ({ k: 'let', name, ty: 'int', init: x(init) });
const set = (name: string, e: Ex): Stmt => ({ k: 'set', name, e: x(e) });
const inc = (name: string, by: Ex = I(1)): Stmt => set(name, add(name, by));
const if_ = (c: Ex, then: Stmt[], els?: Stmt[]): Stmt => ({ k: 'if', c: x(c), then, else: els });
const while_ = (c: Ex, body: Stmt[]): Stmt => ({ k: 'while', c: x(c), body });
const ret = (e: Ex): Stmt => ({ k: 'return', es: [x(e)] });
const push = (list: string, e: Ex): Stmt => ({ k: 'push', list, e: x(e) });
// A token of the lexer's list.
const cells = (off: Ex, end: Ex, kf: Ex, lid: Ex): Stmt => ({ k: 'push', list: 'out', e: x(off), more: [x(end), x(kf), x(lid)] });
const setAt = (list: string, i: Ex, e: Ex): Stmt => ({ k: 'setAt', list, i: x(i), e: x(e) });
const BREAK: Stmt = { k: 'break' };
const isOne = (v: Ex, cs: number[]): Expr => any(...[...new Set(cs)].map((c) => eq(v, I(c))));
// Whether the literal stands in s at i, for any i >= 0 (hasAt takes i <= len(s)).
const has = (i: Ex, lit: string): Expr => all(le(i, len('s')), { k: 'hasAt', s: x('s'), i: x(i), lit });
// Bit b of a non-negative int (the IR has no bitwise and).
const bit = (v: Ex, b: number): Expr => sub(shr(v, I(b)), shl(shr(v, I(b + 1)), I(1)));
const sig = (name: string, doc: string, params: string[], retTy: 'int' | 'bool', body: Stmt[]): Fn =>
  ({ name, doc, params: [{ name: 's', ty: 'str' }, ...params.map((p) => ({ name: p, ty: 'int' as const }))], ret: [retTy], body });

const AT = 'lexIndAt', SEP_AFTER = 'lexIndSepAfter', KEY_SEP_AT = 'lexIndKeySepAt', FOLD_END = 'lexIndFoldEnd',
  STARTS_BLOCK = 'lexIndStartsBlock', COMPACT_NESTS = 'lexIndCompactNests', FLOW_KEY = 'lexIndFlowKey', MARKER_AT = 'lexIndMarkerAt',
  BS_SIG = 'lexIndBlockHeader', BLANK = 'lexIndBlank', WORD_LID = 'lexIndWordLid', SPAN_EQ = 'lexIndSpanEq', HAS_LT = 'lexIndHasLineTerm', CP_LEN = 'lexIndCharLen', CH_WIDTH = 'lexIndCharWidth', RAW_OPENS = 'lexIndRawOpens';
const A = (i: Ex): Expr => call(AT, 's', i);   // the unit at i, or -1 outside s (the interpreter's charCodeAt giving NaN)
const WS = [32, 9], EOL = [10, 13];
const inLetters = (c: Ex): Expr => any(all(ge(c, I(65)), le(c, I(90))), all(ge(c, I(97)), le(c, I(122))));
const MAX_RANGES = 4;   // of the first units a token's scan is tested for (canBegin)

export type IndentHost = {
  // A scanner Fn of a token pattern under a name of its own (pushed by the caller's family).
  scanner(name: string, pattern: TokenPattern, skip: boolean): Fn;
  // The name of the matcher of a pattern (the family's own, registered there).
  matcher(pattern: TokenPattern): string;
  // The literals a token's text can be (lex-family.ts tokenLiterals).
  tokenLiterals(t: LexTok): string[];
  // Whether its text can be a punctuation literal's (which is not that literal: lex-family.ts lexerLiterals).
  mayBePunct(t: LexTok): boolean;
};

export const scannerNameOf = (tok: string): string => `lexScan${tok.replace(/[^A-Za-z0-9]/g, '_')}`;

// The sniffs over the source (the interpreter's emitIndentHelpers, statement for statement).
function sniffs(c: IndentPlan): Fn[] {
  const kv = c.keyValueSep, kvL = litLen(kv);
  const compact = c.compactIndicators.filter((ch) => ch.length === 1).map((ch) => ch.charCodeAt(0));
  const n = len('s');
  // The quoted-region skips of the line scan.
  const dq = (): Stmt[] => [inc('i'),
    while_(all(lt('i', n), ne(code('i'), I(34)), ne(code('i'), I(10))), [if_(eq(code('i'), I(92)), [inc('i')]), inc('i')])];
  const sq = (): Stmt[] => [inc('i'),
    while_(all(lt('i', n), ne(code('i'), I(10))), [if_(all(eq(code('i'), I(39)), ne(A(add('i', I(1))), I(39))), [BREAK]), if_(eq(code('i'), I(39)), [inc('i')]), inc('i')])];
  const lineScan = (): Stmt[] => [
    while_(lt('i', n), [
      let_('ch', code('i')),
      if_(isOne('ch', EOL), [BREAK]),
      if_(eq('ch', I(34)), dq(), [if_(eq('ch', I(39)), sq(), [
        if_(all(isOne('ch', WS), eq(A(add('i', I(1))), I(35))), [BREAK]),
        if_(call(KEY_SEP_AT, 's', 'i'), [ret(T)]),
      ])]),
      inc('i'),
    ]),
    ret(F),
  ];
  return [
    sig(AT, 'The unit of s at i, or -1 outside s.', ['i'], 'int', [if_(any(lt('i', I(0)), ge('i', n)), [ret(I(-1))]), ret(code('i'))]),
    sig(SEP_AFTER, 'Whether i is the end of s or at a space, tab or line break.', ['i'], 'bool', [if_(ge('i', n), [ret(T)]), ret(isOne(code('i'), [...WS, ...EOL]))]),
    sig(KEY_SEP_AT, 'Whether the key / value separator stands at i, followed by white space, a line break, a flow indicator or the end.', ['i'], 'bool', [
      if_(not(has('i', kv)), [ret(F)]),
      if_(ge(add('i', kvL), n), [ret(T)]),
      ret(isOne(code(add('i', kvL)), [...WS, ...EOL, 44, 91, 93, 123, 125])),
    ]),
    sig(FOLD_END, 'The end of the text the line holds from i0 as a further line of a plain scalar (a comment and the white space before it or the line break\nleft out), or -1: a comment, or a key separator stands in it.', ['i0'], 'int', [
      ...(c.comment !== null ? [if_(has('i0', c.comment), [ret(I(-1))])] : []),
      let_('i', 'i0'), let_('e', 'i0'),
      while_(lt('i', n), [
        let_('ch', code('i')),
        if_(isOne('ch', EOL), [BREAK]),
        if_(isOne('ch', WS), c.comment !== null ? [if_(has(add('i', I(1)), c.comment), [BREAK])] : [], [
          if_(all(has('i', kv), call(SEP_AFTER, 's', add('i', kvL))), [ret(I(-1))]),
          set('e', add('i', I(1))),
        ]),
        inc('i'),
      ]),
      ret('e'),
    ]),
    sig(STARTS_BLOCK, 'Whether the line content at i0 begins a block-structural node (whose leading white space is its indentation); prop: a node property counts.', ['i0', 'prop'], 'bool', [
      let_('c0', A('i0')),
      if_(isOne('c0', [91, 123, 42]), [ret(F)]),
      if_(all(lt('i0', n), isOne('c0', compact), call(SEP_AFTER, 's', add('i0', I(1)))), [ret(T)]),
      if_(all(has('i0', kv), call(SEP_AFTER, 's', add('i0', kvL))), [ret(T)]),
      if_(isOne('c0', [38, 33]), [ret(ne('prop', I(0)))]),
      let_('i', 'i0'), ...lineScan(),
    ]),
    // (rare: inlined, its variables cost the lexer's loop registers on every line)
    { ...sig(FLOW_KEY, 'Whether the flow collection or the alias at i0 is the key of a mapping: it ends on its line, and a key separator follows. first: a quote here opens a quoted scalar.', ['i0'], 'bool', [
      let_('i', 'i0'), let_('c0', code('i')),
      let_('depth', I(0)), let_('first', I(0)),
      while_(lt('i', n), [
        let_('ch', code('i')),
        if_(isOne('ch', EOL), [ret(F)]),
        if_(all(eq('c0', I(42)), isOne('ch', WS)), [BREAK]),
        if_(all(ne('c0', I(42)), not(isOne('ch', WS))), [
          if_(all(eq('first', I(1)), isOne('ch', [34, 39])), [
            inc('i'),
            while_(all(lt('i', n), ne(code('i'), 'ch'), not(isOne(code('i'), EOL))), [
              if_(all(eq('ch', I(34)), eq(code('i'), I(92)), not(isOne(A(add('i', I(1))), EOL))), [inc('i')]),
              inc('i'),
            ]),
            if_(ne(A('i'), 'ch'), [ret(F)]),
          ], [
            if_(isOne('ch', [91, 123]), [inc('depth')]),
            if_(isOne('ch', [93, 125]), [set('depth', sub('depth', I(1))), if_(eq('depth', I(0)), [inc('i'), BREAK])]),
            set('first', I(0)), if_(isOne('ch', [91, 123, 44, 58]), [set('first', I(1))]),
          ]),
        ]),
        inc('i'),
      ]),
      while_(all(lt('i', n), isOne(code('i'), WS)), [inc('i')]),
      ret(call(KEY_SEP_AT, 's', 'i')),
    ]), rare: true },
    sig(COMPACT_NESTS, "Whether a compact indicator's inline content at i0 begins a nested block collection (through up to two node properties).", ['i0'], 'bool', [
      let_('i', 'i0'), let_('k', I(0)),
      while_(lt('k', I(2)), [
        if_(not(isOne(A('i'), [38, 33])), [BREAK]),
        inc('i'),
        while_(all(lt('i', n), not(call(SEP_AFTER, 's', 'i')), ne(code('i'), I(44))), [inc('i')]),
        while_(all(lt('i', n), isOne(code('i'), WS)), [inc('i')]),
        inc('k'),
      ]),
      if_(any(ge('i', n), isOne(code('i'), EOL)), [ret(F)]),
      if_(all(isOne(code('i'), compact), call(SEP_AFTER, 's', add('i', I(1)))), [ret(T)]),
      if_(isOne(code('i'), [91, 123, 42]), [ret(call(FLOW_KEY, 's', 'i'))]),
      ret(call(STARTS_BLOCK, 's', 'i', I(0))),
    ]),
    sig(MARKER_AT, 'Whether a document marker stands at i, followed by white space, a line break or the end.', ['i'], 'bool', [
      ...(c.blockScalar?.documentMarkers ?? []).map((m) => if_(all(has('i', m), call(SEP_AFTER, 's', add('i', litLen(m)))), [ret(T)])),
      ret(F),
    ]),
    // /[|>](?:[1-9][+-]?|[+-][1-9]?|[+-]|)[ \t]*(?:(?<=[ \t])#[^\n]*)?(?:\r?\n|$)/y at the introducer p
    sig(BS_SIG, "Whether a block scalar's header runs from the introducer at p to the end of its line: indicators, white space, a comment after white space.", ['p'], 'bool', [
      let_('i', add('p', I(1))),
      if_(all(ge(A('i'), I(49)), le(A('i'), I(57))), [inc('i'), if_(isOne(A('i'), [43, 45]), [inc('i')])],
        [if_(isOne(A('i'), [43, 45]), [inc('i'), if_(all(ge(A('i'), I(49)), le(A('i'), I(57))), [inc('i')])])]),
      let_('j', 'i'), while_(isOne(A('j'), WS), [inc('j')]),
      if_(all(gt('j', 'i'), eq(A('j'), I(35))), [while_(all(lt('j', n), ne(code('j'), I(10))), [inc('j')])]),
      if_(ge('j', n), [ret(T)]),
      ret(any(eq(code('j'), I(10)), all(eq(code('j'), I(13)), eq(A(add('j', I(1))), I(10))))),
    ]),
    // /:(?:[A-Za-z][A-Za-z0-9-]*)?[ \t]*(?:\r?\n|$)/y at p, and what stands before it on its line
    sig(RAW_OPENS, "Whether the ':' at p opens a raw block: a name at most, then white space, to the end of its line; before it on the line nothing but\nwhite space, or text it touches with no white space outside round brackets and quotes.", ['p'], 'bool', [
      let_('i', add('p', I(1))),
      if_(inLetters(A('i')), [inc('i'), while_(any(inLetters(A('i')), all(ge(A('i'), I(48)), le(A('i'), I(57))), eq(A('i'), I(45))), [inc('i')])]),
      while_(isOne(A('i'), WS), [inc('i')]),
      if_(all(lt('i', n), ne(code('i'), I(10)), not(all(eq(code('i'), I(13)), eq(A(add('i', I(1))), I(10))))), [ret(F)]),
      let_('b', 'p'), while_(all(gt('b', I(0)), ne(code(sub('b', I(1))), I(10))), [set('b', sub('b', I(1)))]),
      while_(all(lt('b', 'p'), isOne(code('b'), WS)), [inc('b')]),
      if_(eq('b', 'p'), [ret(T)]),
      if_(call(BLANK, 's', 'b', 'p'), [ret(F)]),
      let_('depth', I(0)), let_('quote', I(0)),
      while_(lt('b', 'p'), [
        let_('c', code('b')),
        if_(ne('quote', I(0)), [if_(eq('c', 'quote'), [set('quote', I(0))])], [
          if_(isOne('c', [34, 39, 96]), [set('quote', 'c')]),
          if_(eq('c', I(40)), [inc('depth')]),
          if_(all(eq('c', I(41)), gt('depth', I(0))), [set('depth', sub('depth', I(1)))]),
          if_(all(isOne('c', WS), eq('depth', I(0))), [ret(F)]),
        ]),
        inc('b'),
      ]),
      ret(T),
    ]),
    // String.prototype.trim's white space: the ASCII units and the wide characters, as literals.
    sig(BLANK, 'Whether s[a, b) is white space only (what trim removes).', ['a', 'b'], 'bool', [
      let_('i', 'a'),
      while_(lt('i', 'b'), [
        let_('w', I(0)),
        if_(isOne(code('i'), [9, 10, 11, 12, 13, 32]), [set('w', I(1))]),
        ...[' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', '　', '﻿']
          .map((ch) => if_(all(eq('w', I(0)), has('i', ch)), [set('w', litLen(ch))])),
        if_(eq('w', I(0)), [ret(F)]),
        inc('i', 'w'),
      ]),
      ret(T),
    ]),
    sig(SPAN_EQ, 'Whether s[a, b) and the span of the same length at c hold the same units.', ['a', 'b', 'c'], 'bool', [
      if_(gt(add('c', sub('b', 'a')), n), [ret(F)]),
      let_('i', I(0)),
      while_(lt('i', sub('b', 'a')), [if_(ne(code(add('a', 'i')), code(add('c', 'i'))), [ret(F)]), inc('i')]),
      ret(T),
    ]),
    sig(HAS_LT, 'Whether s[a, b) holds a line terminator (LF, CR, U+2028, U+2029).', ['a', 'b'], 'bool', [
      let_('i', 'a'),
      while_(lt('i', 'b'), [if_(any(isOne(code('i'), EOL), has('i', ' '), has('i', ' ')), [ret(T)]), inc('i')]),
      ret(F),
    ]),
    // One UTF-16 unit of the interpreter's is a whole character here, except half of a surrogate
    // pair: the width of the character at i in this target's units (litLen tells the units apart).
    sig(CP_LEN, 'The units of the character at i (i < len(s)).', ['i'], 'int', [
      let_('c', code('i')),
      if_(eq(litLen('é'), I(1)), [ret(I(1))]),
      if_(lt('c', I(0xc0)), [ret(I(1))]),
      let_('w', I(2)), if_(ge('c', I(0xe0)), [set('w', I(3))]), if_(ge('c', I(0xf0)), [set('w', I(4))]),
      if_(gt(add('i', 'w'), n), [ret(sub(n, 'i'))]),
      ret('w'),
    ]),
    // A whole character in every target's units (a total lex's token over a character no token begins
    // with, as the token-stream lexers': a surrogate pair is one token).
    sig(CH_WIDTH, 'The units of the whole character at i (i < len(s)): a surrogate pair is two.', ['i'], 'int', [
      if_(all(eq(litLen('é'), I(1)), ge(code('i'), I(0xd800)), le(code('i'), I(0xdbff)), lt(add('i', I(1)), n)), [ret(I(2))]),
      ret(call(CP_LEN, 's', 'i')),
    ]),
  ];
}

// total: the recovery module's lexer, `lexIndent(s, total)`.
export function indentFns(ir: ParserIR, c: IndentPlan, host: IndentHost, total = false): Fn[] {
  const ids = buildLexIdPlan(ir);
  const kid = (name: string): number => { const k = kidOf(ids, name); if (!(k > 0)) throw new Error(`indent-family: ${name} is not a token of the grammar`); return k; };
  const lid = (text: string): number => lidOf(ids, text);
  const fns: Fn[] = [];
  let uid = 0;
  const u = (name: string): string => `${name}${uid++}`;
  const toks = ir.tokens.filter((t) => !blockToks(c).includes(t.name) && t.name !== ir.tpl?.token);
  const anyKeyword = ids.lids.slice(1).some(isKeywordLiteral);
  const kIndent = kid(c.indentToken), kDedent = kid(c.dedentToken), kNewline = kid(c.newlineToken);
  // (a raw block is content: the line after one that begins the text has its NEWLINE)
  const structKids = new Set([kIndent, kDedent, kNewline, ...(c.blockScalar ? [kid(c.blockScalar.token)] : [])]);
  const foldKids = c.foldTokens.map(kid), flowSepKids = c.flowSepAfter.map(kid);
  const plainCont = c.foldTokens.length ? c.foldTokens[c.foldTokens.length - 1]! : null;
  const flowOpenLids = c.flowOpen.map(lid).filter((l) => l > 0), flowCloseLids = c.flowClose.map(lid).filter((l) => l > 0);
  const kv = c.keyValueSep, kvLid = lid(kv);
  const ts = c.tagScope;
  // flowNl (a line break inside a flow, read when the flow closes) exists only where the lexer reads a closer (a grammar may name one
  // that no rule has):
  // Go refuses a local that is set and never read.
  const keepFlowNl = c.flowClose.some((l) => ir.puncts.includes(l));
  const setFlowNl = (v: number): Stmt[] => (keepFlowNl ? [set('flowNl', I(v))] : []);
  // Likewise `lead` (no token yet on this line but structure) and `lineCol` (this line's column, or that of the level a compact indicator opened on it):
  // read by a compact indicator, by `?`, and by the `:` of a grammar that has `?`; a grammar with none of them keeps neither.
  const keepLead = ir.puncts.some((l) => l === '?' || c.compactIndicators.includes(l));
  // `par`: the column of the node that holds the one begun last, -1: none; a further line of a node is indented more (YAML's n).
  // A line that opens a deeper level goes on with the node begun before it (`k:`, `- &x`, `---`), any other line begins one of
  // its level, and after a `:`, `-` or `?` the node held is the block's. `cont`: the last token is a further line of a plain scalar.
  const keepPar = keepsNode(c);
  const hasMarkers = !!c.blockScalar?.documentMarkers.length;
  const setPar = (): Stmt[] => (keepPar ? [set('par', top)] : []);
  // A line's start only marks the column as that of the level below (BELOW): most lines come to a `:` or `-` before anything asks for it,
  // and reading the stack at every line cost Rust 0.3% of opening a text. Asked for, or before the stack grows, it is made the column.
  const BELOW = -2;
  const askPar = (): Stmt[] => (keepPar ? [if_(eq('par', I(BELOW)), [set('par', I(-1)), if_(gt('sp', I(1)), [set('par', at('st', sub('sp', I(2))))])])] : []);
  // The columns of the `?`s that wait for their `:`: keyCol the innermost (-1: none waits), the outer ones in kc (kn of them).
  const isQGram = ir.puncts.includes('?');
  const popKey = (): Stmt[] => [set('keyCol', I(-1)), if_(gt('kn', I(0)), [set('kn', sub('kn', I(1))), set('keyCol', at('kc', 'kn'))])];
  const setLead = (v: number): Stmt[] => (keepLead ? [set('lead', I(v))] : []);
  // (the literal-id rule is lex-family.ts tokenLiterals': a named token's id is a keyword's or 0)
  const litsOfTok = (t: LexTok): string[] => host.tokenLiterals(t);
  const litsOf = (name: string): string[] => litsOfTok(ir.tokens.find((t) => t.name === name)!);
  // Where a token that can be a word can be a punctuation literal's text too, the id is taken only from the words' range (a free text `=`
  // beside the literal `=`; the word can be a template's `${`; a raw block without a mode or a body is a `:`).
  const exactLid = ir.tokens.some((t) => litsOfTok(t).length > 0 && host.mayBePunct(t)) || (c.rawBlock !== null && anyKeyword);
  const kwLid = (a: Ex, b: Ex): Expr => (exactLid ? call(WORD_LID, 's', a, b) : { k: 'lidOf', s: substr(a, b) });
  if (exactLid) fns.push({
    name: WORD_LID, doc: 'The literal id of the text s[a, b) of a named token: a word\'s (they are the ids from the first word on), else 0.',
    params: [{ name: 's', ty: 'str' }, { name: 'a', ty: 'int' }, { name: 'b', ty: 'int' }], ret: ['int'],
    body: [let_('l', { k: 'lidOf', s: substr('a', 'b') }), if_(lt('l', I(ids.kwLid)), [ret(I(0))]), ret('l')],
  });
  // The literal id of the token s[a, b) of a kind: 0 where its text can be no literal.
  const lidFor = (may: boolean, a: Ex, b: Ex): Expr => (may ? kwLid(a, b) : I(0));

  // ── state ──
  // In a template's hole a line break is white space and nothing opens a block (tokens of a block's line stay the ones the line outside reads).
  const noHole: Expr[] = ir.tpl ? [eq('tn', I(0))] : [];
  const lineBreak = (does: Stmt[]): Stmt[] => (ir.tpl ? [if_(noHole[0]!, does)] : does);
  const n = len('s');
  const tokN = shr(len('out'), I(2));
  const prevKf = at('out', sub(len('out'), I(2))), prevLid = at('out', sub(len('out'), I(1)));
  const prevKid = shr(prevKf, I(3));
  const prevPunctIs = (lids: number[]): Expr => { const l = lids.filter((v) => v > 0); return l.length ? all(eq(prevKid, I(0)), isOne(prevLid, l)) : F; };
  const top = at('st', sub('sp', I(1)));
  const stPush = (v: Ex): Stmt[] => [if_(lt('sp', len('st')), [setAt('st', 'sp', v)], [push('st', v)]), inc('sp')];
  const fail = (kind: number, off: Ex, end: Ex): Stmt[] => [set('errK', I(kind)), set('errOff', off), set('errEnd', end), set('h', I(1))];
  const ok = eq('errK', I(-1));

  // The tag-handle scope (tagScope): `hs` holds every handle a directive declared, as spans;
  // [declLo, declHi) are the ones in force, [pendLo, len) the ones the next document takes.
  const handleFn = ts ? host.matcher(ts.handle) : '', leadFn = ts ? host.matcher(ts.directiveLead) : '';
  const tagHook = (k: number, off: Ex, end: Ex): Stmt[] => {
    if (!ts) return [];
    const text = substr(off, end);
    if (ts.directiveTokens.map(kid).includes(k)) {
      const i = u('di'), e1 = u('de'), e2 = u('dh');
      return [let_(i, I(0)), while_(le(i, sub(end, off)), [
        let_(e1, call(leadFn, text, i)),
        if_(ge(e1, I(0)), [let_(e2, call(handleFn, text, e1)), if_(ge(e2, I(0)), [if_(gt(e2, e1), [push('hs', add(off, e1)), push('hs', add(off, e2))]), BREAK])]),
        inc(i),
      ])];
    }
    if (ts.activateTokens.map(kid).includes(k)) return [set('declLo', 'pendLo'), set('declHi', len('hs')), set('pendLo', len('hs'))];
    if (ts.resetTokens.map(kid).includes(k)) return [set('declLo', len('hs')), set('declHi', len('hs')), set('pendLo', len('hs'))];
    if (kid(ts.tagToken) === k) {
      const e = u('te'), known = u('tk'), j = u('tj');
      return [let_(e, call(handleFn, text, I(0))), if_(gt(e, I(0)), [
        let_(known, I(0)),
        ...ts.builtinHandles.map((b) => if_(all(eq(e, litLen(b)), has(off, b)), [set(known, I(1))])),
        let_(j, 'declLo'),
        while_(all(eq(known, I(0)), lt(j, 'declHi')), [
          if_(all(eq(sub(at('hs', add(j, I(1))), at('hs', j)), e), call(SPAN_EQ, 's', off, add(off, e), at('hs', j))), [set(known, I(1))]),
          inc(j, I(2)),
        ]),
        // (h is the token's: its matcher sets it after the push; Rust refuses the dead store here)
        if_(eq(known, I(0)), fail(E_HANDLE, off, add(off, e)).slice(0, 3)),
      ])];
    }
    return [];
  };
  // A token pushed (the interpreter's tkPush): its flags, then what the push changes.
  const tok = (k: number, lidE: Ex, off: Ex, end: Ex, litLid = 0): Stmt[] => [
    cells(off, end, add(I(k * 8), add('pNl', add(shl('pCmt', I(1)), shl('pFlow', I(2))))), lidE),
    set('pNl', I(0)), set('pCmt', I(0)), set('pFlow', I(0)),
    ...(structKids.has(k) ? [] : [set('content', I(1)), ...setLead(0)]),
    ...(k === 0 && flowOpenLids.includes(litLid) ? [
      // entering the outermost flow right after a `:` / `-` block indicator arms the indent rule of a flow's lines
      if_(eq('flow', I(0)), [
        set('flowCol', I(-1)),
        if_(all(ge(len('out'), I(8)), eq(shr(at('out', sub(len('out'), I(6))), I(3)), I(0)), isOne(at('out', sub(len('out'), I(5))), lidsIn(ids, [kv, '-']))), [set('flowCol', top)]),
        ...setFlowNl(0),
      ]),
      inc('flow'),
    ] : []),
    ...(k === 0 && flowCloseLids.includes(litLid) ? [
      if_(gt('flow', I(0)), [set('flow', sub('flow', I(1)))]),
      if_(eq('flow', I(0)), [set('flowCol', I(-1)), if_(eq('flowNl', I(1)), [set('pFlow', I(1))]), set('flowNl', I(0))]),
    ] : []),
    ...tagHook(k, off, end),
  ];

  // ── the line start: blank and comment lines, then INDENT / DEDENT / NEWLINE and the plain fold ──
  const lineStart = (): Stmt[] => {
    const cmt = c.comment;
    // A line right after a plain scalar, indented more than the node that holds the scalar, is text of the scalar whatever it
    // begins with (YAML 1.2.2 [134], [135]): the line's text is one token, after an INDENT where the scalar's second line is
    // deeper than the block's column, else after a NEWLINE; the scalar's further lines leave the stack as it is.
    const foldLine: Stmt[] = plainCont === null ? [] : [
      if_(all(gt('col', 'par'), gt(tokN, I(0)), isOne(prevKid, foldKids), eq('pCmt', I(0)), ...(hasMarkers ? [any(ne('col', I(0)), not(call(MARKER_AT, 's', 'p')))] : [])), [
        ...askPar(),
        if_(gt('col', 'par'), [
          let_('ft', 'p'), while_(isOne(A('ft'), WS), [inc('ft')]),
          let_('fe', call(FOLD_END, 's', 'ft')),
          if_(ge('fe', I(0)), [
            if_(all(eq('cont', I(0)), gt('col', top)), [...stPush('col'), ...tok(kIndent, I(0), 'p', 'p')], tok(kNewline, I(0), 'p', 'p')),
            ...tok(kid(plainCont), lidFor(litsOf(plainCont).length > 0, 'ft', 'fe'), 'ft', 'fe'),
            set('pos', 'fe'), set('ls', I(0)), set('fold', I(1)),
          ]),
        ]),
      ]),
      set('cont', 'fold'),
    ];
    return [if_(all(eq('h', I(0)), eq('flow', I(0)), eq('ls', I(1))), [
      set('h', I(1)),
      let_('p', 'pos'), let_('col', I(0)),
      while_(all(lt('p', n), eq(code('p'), I(32))), [inc('p'), inc('col')]),
      if_(ge('p', n), [set('pos', 'p'), set('ls', I(0))], [
        let_('ch', code('p')),
        if_(isOne('ch', EOL), [set('pos', add('p', I(1))), if_(all(eq('ch', I(13)), eq(A('pos'), I(10))), [inc('pos')])], [
          let_('goOn', I(1)),
          if_(eq('ch', I(9)), [
            let_('b', 'p'), while_(isOne(A('b'), WS), [inc('b')]),
            let_('bc', A('b')),
            if_(any(ge('b', n), isOne('bc', EOL)), [
              set('pos', 'b'), if_(all(eq('bc', I(13)), eq(A(add('pos', I(1))), I(10))), [inc('pos', I(2))], [if_(lt('b', n), [inc('pos')])]),
              set('goOn', I(0)),
            ]),
          ]),
          ...(cmt !== null ? [if_(all(eq('goOn', I(1)), has('p', cmt), ...(c.commentExcept !== null ? [not(has(add('p', litLen(cmt)), c.commentExcept))] : [])), [
            let_('ce', 'p'), while_(all(lt('ce', n), ne(code('ce'), I(10))), [inc('ce')]),
            set('pos', 'ce'), set('pCmt', I(1)), set('goOn', I(0)),
          ])] : []),
          if_(eq('goOn', I(1)), [
            set('pos', 'p'), ...(keepLead ? [set('lineCol', 'col')] : []),
            // a window's lex ends here, before a line that holds a token, after a token it can be resumed after. (Where the test stands decides the
            // registers the whole loop has: at a line's start it cost Go 1.0% of opening a text, at a line's end Rust 1.9%, here neither.)
            if_(all(ge('lim', I(0)), gt('pos', 'lim'), gt(len('out'), I(0)), eq('keyCol', I(-1)), ...(plainCont !== null ? [eq('cont', I(0))] : []), ...(ts ? [eq('declLo', 'declHi'), eq('pendLo', len('hs'))] : [])), [
              if_(all(ge(at('out', sub(len('out'), I(4))), 'lim'), not(isOne(prevKid, [0, ...structKids]))), [BREAK]),
            ]),
            let_('fold', I(0)), ...foldLine,
            // a tab is illegal where the leading white space is a block-structural node's indentation
            if_(all(eq('fold', I(0)), eq('ch', I(9))), [
              let_('tb', 'p'), while_(isOne(A('tb'), WS), [inc('tb')]),
              if_(call(STARTS_BLOCK, 's', 'tb', I(1)), [...fail(E_TAB, 'p', 'p'), set('fold', I(2))]),
            ]),
            if_(eq('fold', I(0)), [
              if_(gt('col', top), [...askPar(), ...stPush('col'), ...tok(kIndent, I(0), 'pos', 'pos')], [
                while_(all(gt('sp', I(1)), gt(top, 'col')), [set('sp', sub('sp', I(1))), ...tok(kDedent, I(0), 'pos', 'pos')]),
                ...(isQGram ? [while_(lt('col', 'keyCol'), popKey())] : []),
                ...(keepPar ? [set('par', I(BELOW))] : []),
                if_(all(eq('content', I(1)), eq(top, 'col')), tok(kNewline, I(0), 'pos', 'pos')),
              ]),
              set('ls', I(0)), ...setLead(1),
            ]),
          ]),
        ]),
      ]),
    ])];
  };

  // ── white space and line breaks ──
  const blank = (): Stmt[] => {
    const closeCodes = c.flowClose.filter((ch) => ch.length === 1).map((ch) => ch.charCodeAt(0));
    return [
      if_(all(eq('h', I(0)), isOne('cc', WS)), [
        set('h', I(1)),
        // a tab between a block indicator and the block-structural node it introduces is that node's indentation
        if_(all(eq('flow', I(0)), ...noHole, gt(tokN, I(0)), prevPunctIs([...c.compactIndicators.map(lid), kvLid])), [
          let_('wq', 'pos'), let_('wt', I(0)),
          while_(isOne(A('wq'), WS), [if_(eq(code('wq'), I(9)), [set('wt', I(1))]), inc('wq')]),
          let_('wp', I(1)), if_(eq(prevLid, I(kvLid)), [set('wp', I(0))]),
          if_(all(eq('wt', I(1)), call(STARTS_BLOCK, 's', 'wq', 'wp')), fail(E_TAB, 'pos', 'pos')),
        ]),
        if_(ok, [inc('pos')]),
      ]),
      if_(all(eq('h', I(0)), isOne('cc', EOL)), [
        set('h', I(1)),
        inc('pos'), if_(all(eq('cc', I(13)), eq(A('pos'), I(10))), [inc('pos')]),
        ...lineBreak([
        if_(eq('flow', I(0)), [set('ls', I(1))], [
          ...setFlowNl(1),
          // inside a value / item flow a content line is indented more than the enclosing block column
          if_(ge('flowCol', I(0)), [
            let_('nc', I(0)), while_(eq(A(add('pos', 'nc')), I(32)), [inc('nc')]),
            let_('nq', add('pos', 'nc')), while_(isOne(A('nq'), WS), [inc('nq')]),
            let_('nf', A('nq')),
            if_(all(lt('nq', n), not(isOne('nf', EOL)), ...(c.comment !== null ? [not(has('nq', c.comment))] : []), not(isOne('nf', closeCodes)), le('nc', 'flowCol')), fail(E_FLOW, 'nq', 'nq')),
          ]),
        ]),
        ]),
      ]),
    ];
  };

  // ── a block scalar: the introducer's line and every following line indented as its content ──
  const blockScalar = (): Stmt[] => {
    const bs = c.blockScalar;
    if (!bs) return [];
    const intro = bs.introducers.filter((ch) => ch.length === 1).map((ch) => ch.charCodeAt(0));
    const kTok = kid(bs.token);
    const lineBreakAfter = (p: string, at0: string, c0: string): Stmt[] => [set(p, add(at0, I(1))), if_(all(eq(c0, I(13)), eq(A(p), I(10))), [inc(p)])];
    return [if_(all(eq('h', I(0)), eq('flow', I(0)), ...noHole, isOne('cc', intro), call(BS_SIG, 's', 'pos')), [
      set('h', I(1)),
      let_('bi', add('pos', I(1))), if_(isOne(A('bi'), [43, 45]), [inc('bi')]),
      let_('bd', A('bi')),
      let_('explicit', I(0)), if_(all(ge('bd', I(49)), le('bd', I(57))), [set('explicit', I(1))]),
      ...askPar(),
      let_('pinned', I(-1)), if_(all(eq('explicit', I(1)), ge('par', I(0))), [set('pinned', add('par', sub('bd', I(48))))]),
      let_('p', 'pos'), while_(all(lt('p', n), ne(code('p'), I(10))), [inc('p')]), if_(lt('p', n), [inc('p')]),
      let_('maxLead', I(-1)), let_('saw', I(0)), let_('stop', I(0)),
      while_(all(lt('p', n), eq('stop', I(0))), [
        let_('q', 'p'), let_('bc', I(0)),
        while_(all(lt('q', n), eq(code('q'), I(32))), [inc('q'), inc('bc')]),
        if_(ge('q', n), [set('p', 'q'), set('stop', I(1))], [
          let_('qc', code('q')),
          if_(isOne('qc', EOL), [if_(all(eq('saw', I(0)), gt('bc', 'maxLead')), [set('maxLead', 'bc')]), ...lineBreakAfter('p', 'q', 'qc')], [
            let_('tabBlank', I(0)),
            if_(eq('qc', I(9)), [
              let_('t', 'q'), while_(isOne(A('t'), WS), [inc('t')]),
              let_('tc', A('t')),
              if_(any(ge('t', n), isOne('tc', EOL)), [
                set('tabBlank', I(1)),
                if_(le('bc', 'par'), [...fail(E_TAB, 'q', 'q'), set('stop', I(1))], [
                  if_(all(eq('saw', I(0)), gt('bc', 'maxLead')), [set('maxLead', 'bc')]),
                  ...lineBreakAfter('p', 't', 'tc'),
                ]),
              ]),
            ]),
            if_(eq('tabBlank', I(0)), [
              if_(all(eq('bc', I(0)), call(MARKER_AT, 's', 'q')), [set('stop', I(1))], [
                let_('isContent', I(0)),
                if_(ge('pinned', I(0)), [if_(ge('bc', 'pinned'), [set('isContent', I(1))])], [if_(gt('bc', 'par'), [set('isContent', I(1))])]),
                if_(eq('isContent', I(1)), [
                  if_(all(eq('saw', I(0)), gt('maxLead', 'bc'), eq('explicit', I(0))), [...fail(E_BLOCK_LEAD, 'q', 'q'), set('stop', I(1))], [
                    set('saw', I(1)),
                    let_('e', 'q'), while_(all(lt('e', n), ne(code('e'), I(10))), [inc('e')]),
                    set('p', 'e'), if_(lt('e', n), [inc('p')]),
                  ]),
                ], [set('stop', I(1))]),
              ]),
            ]),
          ]),
        ]),
      ]),
      if_(ok, [
        let_('be', 'p'), if_(ge('p', n), [set('be', n)]),
        ...tok(kTok, lidFor(anyKeyword, 'pos', 'be'), 'pos', 'be'),
        set('pos', 'be'), set('ls', I(1)),
      ]),
    ])];
  };

  // ── a raw block: `:mode` at the end of a line, glued to what the line holds (or alone on it), and every following line that is
  // indented more than the block, as one token ──
  const rawBlock = (): Stmt[] => (c.rawBlock === null ? [] : [
    if_(all(eq('h', I(0)), eq('flow', I(0)), ...noHole, eq('cc', I(58)), call(RAW_OPENS, 's', 'pos')), [
      set('h', I(1)),
      let_('rp', 'pos'), while_(all(lt('rp', n), ne(code('rp'), I(10))), [inc('rp')]), if_(lt('rp', n), [inc('rp')]),
      while_(lt('rp', n), [
        let_('rq', 'rp'), while_(eq(A('rq'), I(32)), [inc('rq')]),
        if_(isOne(A('rq'), EOL), [set('rp', add('rq', I(1))), if_(all(eq(code('rq'), I(13)), eq(A('rp'), I(10))), [inc('rp')])], [
          // (white space that ends the text is the block's too)
          if_(all(lt('rq', n), le(sub('rq', 'rp'), top)), [BREAK]),
          set('rp', 'rq'), while_(all(lt('rp', n), ne(code('rp'), I(10))), [inc('rp')]), if_(lt('rp', n), [inc('rp')]),
        ]),
      ]),
      ...tok(kid(c.rawBlock), lidFor(anyKeyword, 'pos', 'rp'), 'pos', 'rp'), set('pos', 'rp'), set('ls', I(1)),
    ]),
  ]);

  // ── the flow `key: value` separator glued to a quoted key or a flow close ──
  const flowSep = (): Stmt[] => (flowSepKids.length === 0 ? [] : [
    if_(all(eq('h', I(0)), gt('flow', I(0)), gt(tokN, I(0)), has('pos', kv), any(isOne(prevKid, flowSepKids), prevPunctIs(flowCloseLids))), [
      set('h', I(1)), ...tok(0, I(kvLid), 'pos', add('pos', litLen(kv)), kvLid), inc('pos', litLen(kv)), ...setPar(),
    ]),
  ]);

  // The test of the unit at the position (cc) before a token's scans: whether one of them can begin with it. None where that takes more
  // comparisons than a scan that fails at its first unit (a plain scalar's).
  const canBegin = (...forms: LexTok[]): Expr[] => {
    const firsts = forms.map(lexTokFirstBytes);
    if (firsts.some((f) => f === null)) return [];
    const ranges: [number, number][] = [];
    for (const b of [...new Set(firsts.flatMap((f) => f!.bytes)), ...(firsts.some((f) => f!.nonAscii) ? [128] : [])].sort((a, b) => a - b)) {
      const last = ranges[ranges.length - 1];
      if (last !== undefined && last[1] === b - 1) last[1] = b; else ranges.push([b, b]);
    }
    if (ranges.length > MAX_RANGES) return [];
    // (128 stands for every unit from there on)
    return [any(...ranges.map(([lo, hi]) => (lo === hi && lo < 128 ? eq('cc', I(lo)) : hi === 128 ? ge('cc', I(lo)) : all(ge('cc', I(lo)), le('cc', I(hi))))))];
  };

  // ── the token matchers, in declaration order: the block pattern outside flow, the plain one inside ──
  const matchers = (): Stmt[] => toks.flatMap((t): Stmt[] => {
    const v = c.variants[t.name] ?? {};
    const k = kid(t.name), plain = scannerNameOf(t.name);
    let block = plain;
    if (v.blockPattern !== undefined) { const f = host.scanner(`${t.name}_block`, v.blockPattern, t.skip); fns.push(f); block = f.name; }
    const r = u('r');
    const forms: LexTok[] = [...(v.blockOnly && v.blockPattern !== undefined ? [] : [t]), ...(v.blockPattern !== undefined ? [{ kind: 'pattern', name: t.name, pattern: v.blockPattern, skip: t.skip } as LexTok] : [])];
    const scan: Stmt[] = v.blockPattern !== undefined || v.blockOnly
      ? [if_(eq('flow', I(0)), [set(r, call(block, 's', 'pos'))], v.blockOnly ? [] : [set(r, call(plain, 's', 'pos'))])]
      : [set(r, call(plain, 's', 'pos'))];
    // a name goes on with the characters of names beyond ASCII (caf|é), whatever other token could begin there
    if (ir.identLike.includes(t.name)) scan.push(if_(ge(A(r), I(0x80)), [set(r, call(UNI_EXT, 's', r))]));
    const lits = litsOfTok(t).length > 0;
    const quoted: Stmt[] = [];
    if (v.string && c.blockScalar) {
      const kk = u('k'), cut = u('cut'), bad = u('bad'), e = u('e'), spn = u('sp');
      quoted.push(if_(call(HAS_LT, 's', 'pos', r), [
        // a document marker at the start of a line inside the scalar is a document boundary: the token ends before that line
        let_(cut, I(-1)), let_(kk, 'pos'),
        while_(all(lt(kk, r), lt(cut, I(0))), [if_(all(eq(code(kk), I(10)), call(MARKER_AT, 's', add(kk, I(1)))), [set(cut, kk)]), inc(kk)]),
        if_(ge(cut, I(0)), [...tok(k, lidFor(lits, 'pos', cut), 'pos', cut), set('pos', cut), set('h', I(1))], [
          // each non-blank continuation line is indented more than the scalar's parent node
          if_(eq('flow', I(0)), [
            ...askPar(), let_(bad, I(-1)), set(kk, 'pos'),
            while_(all(lt(kk, r), lt(bad, I(0))), [
              if_(eq(code(kk), I(10)), [
                let_(e, add(kk, I(1))), while_(all(lt(e, r), ne(code(e), I(10))), [inc(e)]),
                if_(not(call(BLANK, 's', add(kk, I(1)), e)), [
                  let_(spn, I(0)), while_(all(lt(add(add(kk, I(1)), spn), e), eq(code(add(add(kk, I(1)), spn)), I(32))), [inc(spn)]),
                  if_(le(spn, 'par'), [set(bad, add(kk, I(1)))]),
                ]),
              ]),
              inc(kk),
            ]),
            if_(ge(bad, I(0)), fail(E_QUOTED, bad, bad)),
          ]),
        ]),
      ]));
    }
    // a comment indicator opens a comment only at a line start or after white space: glued, it
    // refuses the match and every matcher after it (the punctuation follows)
    const glued: Stmt[] = c.comment === null ? [] : [if_(all(eq('h', I(0)), has('pos', c.comment), gt('pos', I(0)), not(isOne(code(sub('pos', I(1))), [...WS, ...EOL]))), [set('mstop', I(1))])];
    const take: Stmt[] = t.skip
      ? [if_(call(HAS_LT, 's', 'pos', r), [set('pNl', I(1))]), ...(c.comment !== null ? [if_(has('pos', c.comment), [set('pCmt', I(1))])] : []), set('pos', r), set('h', I(1))]
      : [...tok(k, lidFor(lits, 'pos', r), 'pos', r), set('pos', r), set('h', I(1))];
    return [if_(all(eq('h', I(0)), eq('mstop', I(0)), ...canBegin(...forms)), [
      let_(r, I(-1)), ...scan,
      if_(ge(r, I(0)), [...quoted, ...glued, if_(all(eq('h', I(0)), eq('mstop', I(0))), take)]),
    ])];
  });

  // ── punctuation, longest first; a compact indicator's inline node nests at its own column ──
  const puncts = (): Stmt[] => ir.puncts.map((lit): Stmt => {
    const L = litLen(lit), l = lid(lit);
    const isKv = lit === kv, isCompact = c.compactIndicators.includes(lit), isQ = lit === '?';
    const nests = isCompact || (isKv && isQGram);   // the indicators whose content on the same line may open a level
    const was = u('was'), nest = u('nest'), q = u('q'), cc0 = u('c');
    // a declared lookahead (ParserIR.punctNotBefore): not formed before a unit of its class
    const nb = ir.punctNotBefore[lit] ? [not(call(punctNotBeforeName(ir, lit), 's', add('pos', L)))] : [];
    return if_(all(eq('h', I(0)), has('pos', lit), ...nb), [
      set('h', I(1)),
      ...(nests || isQ ? [let_(was, 'lead')] : []),
      ...(isQ ? [if_(all(eq('flow', I(0)), eq(was, I(1)), ne('keyCol', 'lineCol')), [
        if_(ge('keyCol', I(0)), [if_(lt('kn', len('kc')), [setAt('kc', 'kn', 'keyCol')], [push('kc', 'keyCol')]), inc('kn')]),
        set('keyCol', 'lineCol'),
      ])] : []),
      ...tok(0, I(l), 'pos', add('pos', L), l), inc('pos', L), ...(isKv || isCompact ? setPar() : []),
      ...(nests ? [let_(nest, I(0))] : []),
      // the value half of a line-lead `? key` at the same column nests too
      ...(isKv && isQGram ? [if_(all(eq(was, I(1)), eq('lineCol', 'keyCol')), [set(nest, I(1)), ...popKey()])] : []),
      ...(isCompact ? [if_(eq(was, I(1)), [set(nest, I(1))])] : []),
      ...(nests ? [if_(all(eq('flow', I(0)), eq(nest, I(1))), [
        let_(q, 'pos'), while_(all(lt(q, n), eq(code(q), I(32))), [inc(q)]),
        let_(cc0, A(q)),
        if_(all(gt(q, 'pos'), lt(q, n), not(isOne(cc0, [9, ...EOL])), ...(c.comment !== null ? [not(has(q, c.comment))] : []),
          gt(add('lineCol', sub(q, sub('pos', L))), top), call(COMPACT_NESTS, 's', q)), [
          // (a tab opens none: the white space below says it is no indentation)
          // the line goes on at the level's column: a further indicator on it is measured from there
          set('lineCol', add('lineCol', sub(q, sub('pos', L)))), ...stPush('lineCol'), ...tok(kIndent, I(0), q, q), ...setLead(1),
        ]),
      ])] : []),
    ]);
  });

  // ── a template's pieces: `tp` holds, per open hole, the braces open in it (tn holes). A total lex delivers a piece the input
  // ends inside as its kind, and closes a hole still open at the end with a zero-width tail (their diagnostics: lex-family.ts lexDiags) ──
  const tpl = ir.tpl, holeTop = at('tp', sub('tn', I(1)));
  const tplLits = templateLiterals(ir, ids.lids.slice(1));
  const templates = (): Stmt[] => {
    if (tpl === null) return [];
    const piece = (lead: string, whole: string, holed: string, wholeLits: string[], holedLits: string[], ended: Stmt[], opened: Stmt[]): Stmt[] => {
      const q = u('tq');
      return [
        set('h', I(1)), let_(q, call(TPL_SPAN, 's', add('pos', litLen(lead)), ...(tplSpanStrict(tpl) ? [F] : []))),
        if_(lt(q, I(0)), total
          ? [if_('total', [...tok(kid(whole), lidFor(wholeLits.length > 0, 'pos', n), 'pos', n), ...ended, set('soft', 'pos'), set('pos', n)], fail(2, n, n).slice(0, 3))]
          : fail(2, n, n).slice(0, 3), [
          if_(has(q, tpl.interpOpen), [inc(q, litLen(tpl.interpOpen)), ...tok(kid(holed), lidFor(holedLits.length > 0, 'pos', q), 'pos', q), ...opened],
            [inc(q, litLen(tpl.open)), ...tok(kid(whole), lidFor(wholeLits.length > 0, 'pos', q), 'pos', q), ...ended]),
          set('pos', q),
        ]),
      ];
    };
    return [
      if_(all(eq('h', I(0)), gt('tn', I(0))), [
        if_(has('pos', tpl.interpClose), [
          if_(eq(holeTop, I(0)), piece(tpl.interpClose, '$templateTail', '$templateMiddle', tplLits.tail, tplLits.middle, [set('tn', sub('tn', I(1)))], []),
            [setAt('tp', sub('tn', I(1)), sub(holeTop, I(1)))]),
        ], [if_(eq('cc', I(tpl.braceOpen.charCodeAt(0))), [setAt('tp', sub('tn', I(1)), add(holeTop, I(1)))])]),
      ]),
      if_(all(eq('h', I(0)), has('pos', tpl.open)), piece(tpl.open, tpl.token, '$templateHead', tplLits.whole, tplLits.head, [],
        [if_(lt('tn', len('tp')), [setAt('tp', 'tn', I(0))], [push('tp', I(0))]), inc('tn')])),
    ];
  };

  // ── a name that begins beyond ASCII, bare or after an identifier prefix, where no token and no punctuation matched ──
  const names = (): Stmt[] => ir.identLike.flatMap((t): Stmt[] => {
    const e = u('ne'), prefix = ir.identPrefix[t]!;
    if (!prefix && t !== ir.identToken) return [];
    return [if_(all(eq('h', I(0)), prefix ? has('pos', prefix) : ge('cc', I(0x80))), [
      let_(e, call(UNI_IDENT, 's', prefix ? add('pos', litLen(prefix)) : 'pos')),
      if_(gt(e, 'pos'), [...tok(kid(t), lidFor(litsOf(t).length > 0, 'pos', e), 'pos', e), set('pos', e), set('h', I(1))]),
    ])];
  });

  // ── a character no token starts with, right after a plain scalar in a flow: more of that scalar ──
  const midScalar = (): Stmt[] => (plainCont === null ? [] : [
    if_(all(eq('h', I(0)), gt('flow', I(0)), gt(tokN, I(0)), isOne(prevKid, foldKids)), [
      set('h', I(1)),
      let_('me', add('pos', call(CP_LEN, 's', 'pos'))),
      let_('mb', call(scannerNameOf(plainCont), substr('me', n), I(0))),
      if_(gt('mb', I(0)), [inc('me', 'mb')]),
      ...tok(kid(plainCont), lidFor(litsOf(plainCont).length > 0, 'pos', 'me'), 'pos', 'me'), set('pos', 'me'),
    ]),
  ]);

  // ── the end: DEDENTs, then a plain scalar folded across a line break inside a flow is ONE token ──
  const foldMay = c.foldTokens.some((t) => litsOf(t).length > 0);
  const q4 = (i: Ex, f: number): Expr => add(shl(i, I(2)), I(f));
  const merge = (): Stmt[] => (foldKids.length === 0 ? [set('w', tokN)] : [
    let_('depth', I(0)), let_('r', I(0)), let_('total', tokN),
    while_(lt('r', 'total'), [
      let_('kf', at('out', q4('r', 2))), let_('mk', shr('kf', I(3))), let_('mt', at('out', q4('r', 3))),
      let_('joined', I(0)),
      if_(all(gt('depth', I(0)), gt('w', I(0)), eq(bit('kf', 1), I(0)), isOne('mk', foldKids)), [
        let_('pk', at('out', q4(sub('w', I(1)), 2))),
        if_(isOne(shr('pk', I(3)), foldKids), [
          setAt('out', q4(sub('w', I(1)), 1), at('out', q4('r', 1))),
          setAt('out', q4(sub('w', I(1)), 2), add(shl('mk', I(3)), sub('pk', shl(shr('pk', I(3)), I(3))))),
          setAt('out', q4(sub('w', I(1)), 3), lidFor(foldMay, at('out', q4(sub('w', I(1)), 0)), at('out', q4('r', 1)))),
          set('joined', I(1)),
        ]),
      ]),
      if_(eq('joined', I(0)), [
        if_(ne('w', 'r'), [0, 1, 2, 3].map((f) => setAt('out', q4('w', f), at('out', q4('r', f))))),
        inc('w'),
      ]),
      if_(eq('mk', I(0)), [
        if_(isOne('mt', flowOpenLids), [inc('depth')], [if_(all(isOne('mt', flowCloseLids), gt('depth', I(0))), [set('depth', sub('depth', I(1)))])]),
      ]),
      inc('r'),
    ]),
  ]);

  const ints = (name: string): Stmt => ({ k: 'let', name, ty: 'ints', init: { k: 'newList', ty: 'ints' } });
  const body: Stmt[] = [
    { k: 'let', name: 'out', ty: 'cells', init: { k: 'newList', ty: 'cells', text: x('s') } }, ints('st'), ...(ts ? [ints('hs')] : []),
    push('st', I(0)), let_('sp', I(1)),
    ...(total ? [let_('soft', I(-1))] : []),
    let_('pos', I(0)), let_('errK', I(-1)), let_('errOff', I(0)), let_('errEnd', I(0)),
    let_('flow', I(0)), let_('pNl', I(0)), let_('pCmt', I(0)), let_('pFlow', I(0)), ...(keepFlowNl ? [let_('flowNl', I(0))] : []),
    let_('ls', I(1)), let_('content', I(0)), ...(keepLead ? [let_('lead', I(0))] : []),
    ...(keepLead ? [let_('lineCol', I(0))] : []), let_('keyCol', I(-1)), ...(isQGram ? [ints('kc'), let_('kn', I(0))] : []), let_('flowCol', I(-1)), ...(keepPar ? [let_('par', I(-1))] : []), ...(plainCont !== null ? [let_('cont', I(0))] : []),
    ...(tpl ? [ints('tp'), let_('tn', I(0))] : []),
    ...(ts ? [let_('declLo', I(0)), let_('declHi', I(0)), let_('pendLo', I(0))] : []),
    // resumed after a token (relexIndAt's record): the state a lex from the start has there
    if_(gt(len('at'), I(0)), [
      set('pos', at('at', I(0))), set('ls', I(0)), set('content', I(1)),
      cells(at('at', I(1)), at('at', I(2)), shl(at('at', I(3)), I(3)), I(0)),
      ...(keepPar ? [set('par', at('at', I(AT_HEAD)))] : []),
      let_('ai', I(AT_HEAD + 2)), while_(lt('ai', len('at')), [...stPush(at('at', 'ai')), inc('ai')]),
    ]),
    while_(all(lt('pos', n), ok), [
      let_('h', I(0)), let_('mstop', I(0)),
      ...lineStart(),
      let_('cc', A('pos')),
      ...blank(), ...blockScalar(), ...rawBlock(), ...flowSep(), ...templates(), ...matchers(), ...puncts(), ...names(), ...midScalar(),
      // the turn's last stage: the error ends the loop (`ok`), so h is not set (Rust refuses a dead store)
      if_(eq('h', I(0)), total ? [if_('total', [
        // (a token of its line, as any other: its line's content)
        let_('uw', call(CH_WIDTH, 's', 'pos')),
        ...tok(0, I(0), 'pos', add('pos', 'uw')),
        set('soft', 'pos'), inc('pos', 'uw'),
      ], fail(0, 'pos', 'pos').slice(0, 3))] : fail(0, 'pos', 'pos').slice(0, 3)),
    ]),
    let_('w', I(0)),
    if_(ok, [
      ...(tpl && total ? [if_('total', [while_(gt('tn', I(0)), [set('tn', sub('tn', I(1))), ...tok(kid('$templateTail'), lidFor(tplLits.tail.length > 0, n, n), n, n).slice(0, 4), set('soft', n)])])] : []),
      if_(ge('pos', n), [while_(gt('sp', I(1)), [set('sp', sub('sp', I(1))), ...tok(kDedent, I(0), 'pos', 'pos')])]),
      ...merge(),
    ]),
    ...(total ? [if_(all(ok, ge('soft', I(0))), [set('errK', I(0)), set('errOff', 'soft'), set('errEnd', 'soft')])] : []),
    // where the lex can be resumed: the state a resume record holds from AT_HEAD on
    if_(ge('lim', I(0)), [...askPar(), push('out', keepPar ? 'par' : I(-1)), let_('si', I(0)), while_(lt('si', 'sp'), [push('out', at('st', 'si')), inc('si')])]),
    push('out', add('sp', I(1))), push('out', 'pos'),
    push('out', 'errK'), push('out', 'errOff'), push('out', 'errEnd'), push('out', 'w'),
    ret('out'),
  ];
  const main: Fn = {
    name: INDENT_LEX_FN,
    doc: 'The tokens of s under indent mode: (start, end, kind * 8 + flags, literal id) per token, then (the length of the state,\nwhere the lex stopped, error kind or -1, start, end, token count).\nat: a resume record (relexIndAt), or empty: from the start. lim: -1, or where to stop: at the first line that starts after a token from there on\nthat a lex can be resumed after; the state (par, the indent stack) then stands before the trailer.',
    params: [{ name: 's', ty: 'str' }, { name: 'at', ty: 'ints' }, { name: 'lim', ty: 'int' }, ...(total ? [{ name: 'total', ty: 'bool' as const }] : [])], ret: ['cells'], body,
  };
  // Only the sniffs this grammar's lexer calls (a grammar without block scalars or flows calls fewer):
  // Go compiles an uncalled function; the uncalled-function check (test/portable-lists.ts goUncalled) refuses it.
  const sn = sniffs(c), keep = new Set<string>(), todo: unknown[] = [main, ...fns];
  while (todo.length) {
    const v = todo.pop();
    if (typeof v !== 'object' || v === null) continue;
    if (Array.isArray(v)) { todo.push(...v); continue; }
    const e = v as { k?: string; fn?: string };
    if (e.k === 'call' && e.fn !== undefined && !keep.has(e.fn)) { keep.add(e.fn); const f = sn.find((g) => g.name === e.fn); if (f) todo.push(f); }
    todo.push(...Object.values(v));
  }
  return [...sn.filter((f) => keep.has(f.name)), ...fns, main];
}

// ---- The lexer restarted (the windowed relex of an indent grammar's document: relex-family.ts) ----
// The lexer can be restarted after a token t when everything it carries there is t itself, the indent stack and the
// column of the node that holds t: t is a named token (no structure token, no block scalar, no punctuation: what follows a
// punctuation can be decided with it, a compact indicator's INDENT or a closed flow's flag), no further line of a plain scalar, outside every flow, with
// no `?` key column waiting for its `:`, no tag handle in force or declared, and no scan before it that failed after
// reading past a line's end (`far`). A document's meta records it from its first edit on (relex-family.ts relexEdits;
// opening one pays nothing for it): fd the stack's height after the token, td 0 where the lexer can be restarted after it. The stack's columns are read back from the INDENT tokens (relexIndAt), each stands at its column; the node's column from the token that set it.
//
// THE READS. A token before the restart point must not depend on the edited text. What decides a token reads to the line
// feed that ends the token's last line at most: the line scans (sniffs) stop at a line break, a pattern whose reads cannot
// pass a line feed stops at it, a block scalar's end is decided by the first units of the line after it (so it is no
// restart point, and a named token after it stands past those units). Two kinds of read pass a line feed:
// - a line scan that counts no unterminated quote as an error (STARTS_BLOCK's) steps over the line feed a quoted region ends at, and
//   every quoted region's scan over a unit after a backslash. A line without a quote or a backslash, after a line that ends in no
//   backslash, holds every such scan at its line feed: relexIndLine finds the last such line feed before the edit, and the
//   anchor ends at or before it;
// - a token whose pattern can pass a line feed (a quoted scalar over several lines), unterminated or cut at a document
//   marker, has read past the token made in its place: every token from there on has td 1 (`far`).
// A template is no such token: one that ends has read nothing past its end, and one that does not is an error, or in a total lex a
// token that runs to the end of the text, with nothing after it. A token in an open hole has td 1 (`hole`).
// indentRelexPlan proves the pattern part from the grammar, and gives none (every edit lexes the whole text) where it cannot.
//
// THE RESYNC. The new lex stops after a restart point t that starts on a line after the edit. Where the old text has the same
// token there, a restart point too, with the same stack and node column, the old tokens after it are the new ones: a token after t reads text from t's
// line on, which the edit left as it was, and starts on a later line than t (the lex stops at a line's start), which sets the line's column anew.
export interface IndentRelex {
  c: IndentPlan;
  ids: LexIdPlan;
  // The first units of the tokens whose pattern can pass a line feed; the kinds tried after one of them that can start
  // with one of those units; and per such kind the units at a match's end where the match can have read on.
  units: CSet;
  after: number[];
  over: { kid: number; second: CSet; trig: CSet }[];
  // the quoted scalars that can be cut at a document marker (the lexer's `cut`)
  cut: number[];
  // the kinds that open and close a template's hole; null: no templates
  holes: [number, number] | null;
}
const LF = 10;
/** The restart plan of an indent grammar's lexer, or null: the reads of a token cannot be bounded by its line. */
export function indentRelexPlan(ir: ParserIR): IndentRelex | null {
  const c = ir.indent;
  if (!c) return null;
  const ids = buildLexIdPlan(ir);
  const kid = (name: string): number => kidOf(ids, name);
  const toks = ir.tokens.filter((t) => !blockToks(c).includes(t.name) && t.name !== ir.tpl?.token);
  // each token's scans: its pattern, and the one outside flows
  const forms = toks.map((t): LexTok[] => { const b = c.variants[t.name]?.blockPattern; return [t, ...(b !== undefined ? [{ kind: 'pattern', name: t.name, pattern: b, skip: t.skip } as LexTok] : [])]; });
  const passes = (t: LexTok): boolean => {
    switch (t.kind) {
      case 'string': case 'block': return true;
      case 'line': return !t.stops.includes(LF);
      case 'run': return [...t.first, ...t.cont].some(([a, b]) => a <= LF && LF <= b);
      case 'runBail': return [...t.first, ...t.cont].some(([a, b]) => a <= LF && LF <= b) || readsOnAfter(t.pattern, LF);
      case 'pattern': return readsOnAfter(t.pattern, LF);
    }
  };
  const firsts = forms.map((fs) => fs.map(lexTokFirstBytes));
  const plan: IndentRelex = { c, ids, holes: ir.tpl ? [kid('$templateHead'), kid('$templateTail')] : null, units: [], after: [], over: [], cut: [] };
  for (let i = 0; i < toks.length; i++) {
    if (!forms[i]!.some(passes)) continue;
    // (a skip token leaves no token to mark; a first unit beyond ASCII is not tested)
    if (toks[i]!.skip || firsts[i]!.some((f) => f === null || f.nonAscii)) return null;
    const mine = new Set(firsts[i]!.flatMap((f) => f!.bytes));
    plan.units = union(plan.units, [...mine].map((b) => [b, b] as [number, number]));
    if (ir.puncts.some((p) => mine.has(p.charCodeAt(0)))) return null;
    for (let j = i + 1; j < toks.length; j++) {
      if (!firsts[j]!.some((f) => f === null || f.bytes.some((b) => mine.has(b)))) continue;
      if (toks[j]!.skip) return null;
      if (!plan.after.includes(kid(toks[j]!.name))) plan.after.push(kid(toks[j]!.name));
    }
    const looks = forms[i]!.map(tokLook).filter((l) => l.over > 1 && l.trig.length > 0);
    // (only an attempt that can read on after a line feed counts: told by the token's second unit where the pattern is known)
    const pats = forms[i]!.map((t) => (t.kind === 'pattern' || t.kind === 'runBail' ? readsOnSecond(t.pattern, [...mine], LF) : ALL));
    if (looks.length) plan.over.push({ kid: kid(toks[i]!.name), second: pats.reduce((a, b) => union(a, b), []), trig: looks.reduce((a: CSet, l) => union(a, l.trig), []) });
    if (c.variants[toks[i]!.name]?.string && c.blockScalar?.documentMarkers.length) plan.cut.push(kid(toks[i]!.name));
  }
  return plan;
}

// The functions a document of an indent grammar calls beside the lexer (relex-family.ts relexFamily).
export const IND_META = 'relexIndMeta', IND_AT = 'relexIndAt', IND_LINE = 'relexIndLine', IND_NEXT = 'relexIndNext', IND_FROM = 'lexIndFrom';
const IND_COL = 'relexIndCol';
// A resume record: [the token's end, its offset, end and kind, then the state a resync compares: the
// column of the node that holds the token (the lexer's `par`), the indent stack...].
const AT_HEAD = 4;
export const IND_AT_HEAD = AT_HEAD;
// The trailer cells after the state, from the end of the lexer's list: the state's length, where the lex stopped.
export const IND_TAIL = { sp: 6, pos: 5 } as const;

export function indentRelexFns(r: IndentRelex): Fn[] {
  const { c, ids } = r;
  const lid = (t: string): number => (ids.lids.includes(t) ? lidOf(ids, t) : 0);
  const lids = (ts: string[]): number[] => ts.map(lid).filter((l) => l > 0);
  const kIndent = kidOf(ids, c.indentToken), kDedent = kidOf(ids, c.dedentToken), kNewline = kidOf(ids, c.newlineToken);
  const structural = (k: Ex): Expr => isOne(k, [kIndent, kDedent, kNewline]);
  const metaAt = (i: Ex): Expr => ({ k: 'at', list: x('toks'), i: x(i) });
  const mi = (m: Ex, f: 'fd'): Expr => ({ k: 'metaInt', m: x(m), f });
  const ti = (t: Ex, f: 'off' | 'end' | 'kid' | 'lid'): Expr => ({ k: 'tokInt', t: x(t), f });
  const unit = (i: Ex): Expr => ({ k: 'code', s: x('text'), i: x(i) });
  const inSet = (v: Ex, cs: CSet): Expr => (subset(CHARS, cs) ? T : any(...cs.map(([a, b]) => (a === b ? eq(v, I(Math.min(a, 0x10ffff))) : all(ge(v, I(Math.max(a, 0))), le(v, I(b)))))));
  const both = (a: Expr, b: Expr): Expr => (a === T ? b : b === T ? a : all(a, b));
  const col: Fn = {
    name: IND_COL, doc: 'The column of offset q of text (an INDENT token\'s: spaces and compact indicators stand before it on its line, a unit each).',
    params: [{ name: 'text', ty: 'str' }, { name: 'q', ty: 'int' }], ret: ['int'],
    body: [
      let_('p', 'q'),
      while_(all(gt('p', I(0)), not(isOne(unit(sub('p', I(1))), EOL))), [set('p', sub('p', I(1)))]),
      ret(sub('q', 'p')),
    ],
  };
  const atFn: Fn = {
    name: IND_AT, doc: 'The resume record of the lexer after token b (a td 0 token): [its end, its offset, end and kind, its node\'s column, the indent stack...],\nthe stack read back from the INDENT tokens before it, each at its column. The node\'s column: the block\'s at the last `:`, `-` or `?`, or that of the level below the last\nline that opened no level (-1: none below).',
    params: [{ name: 'text', ty: 'str' }, { name: 'toks', ty: 'metas' }, { name: 'tk', ty: 'toks' }, { name: 'b', ty: 'int' }], ret: ['ints'],
    body: [
      { k: 'let', name: 'out', ty: 'ints', init: { k: 'newList', ty: 'ints' } },
      { k: 'let', name: 't', ty: 'tok', init: { k: 'at', list: x('tk'), i: x('b') } },
      push('out', ti('t', 'end')),
      push('out', ti('t', 'off')), push('out', ti('t', 'end')), push('out', ti('t', 'kid')),
      let_('need', sub(mi(metaAt('b'), 'fd'), I(1))),
      push('out', I(-1)), let_('nh', keepsNode(c) ? I(-1) : I(0)),
      { k: 'for', v: '_k', from: I(0), to: add('need', I(1)), body: [push('out', I(0))] },
      let_('i', 'b'),
      while_(all(any(gt('need', I(0)), lt('nh', I(0))), ge('i', I(0))), [
        { k: 'let', name: 'm', ty: 'meta', init: metaAt('i') },
        { k: 'let', name: 'mt', ty: 'tok', init: { k: 'at', list: x('tk'), i: x('i') } },
        // the height of the level whose column is the node's (0: none)
        if_(lt('nh', I(0)), [
          if_(isOne(ti('mt', 'kid'), [kDedent, kNewline]), [set('nh', sub(mi('m', 'fd'), I(1)))]),
          if_(all(eq(ti('mt', 'kid'), I(0)), any(...[...new Set([c.keyValueSep, ...c.compactIndicators])].map((l) =>
            all(eq(sub(ti('mt', 'end'), ti('mt', 'off')), litLen(l)), { k: 'hasAt', s: x('text'), i: ti('mt', 'off'), lit: l })))), [set('nh', mi('m', 'fd'))]),
        ]),
        if_(all(eq(ti('mt', 'kid'), I(kIndent)), eq(mi('m', 'fd'), add('need', I(1)))), [
          setAt('out', add(I(AT_HEAD + 1), 'need'), call(IND_COL, 'text', ti('mt', 'off'))),
          set('need', sub('need', I(1))),
        ]),
        set('i', sub('i', I(1))),
      ]),
      if_(gt('nh', I(0)), [setAt('out', I(AT_HEAD), at('out', add(I(AT_HEAD), 'nh')))]),
      ret('out'),
    ],
  };
  // The state of the walk: the stack's height, the flow depth, the height the outermost `?` waits at for its `:` (kq; 0: none waits), whether a tag handle
  // may be in force (hs) or declared for the next document (hp), `far`, and whether the line is a further one of a plain scalar or opened a level
  // after one, up to its first `:`, `-` or `?` (fl: the tokens before it do not tell which node holds it). At a td 0 token all but the height are 0, so a walk
  // from there (before: its kind) gives what a walk from the start gives.
  const qLid = lid('?'), kvLid = lid(c.keyValueSep), ts = c.tagScope, fold = c.foldTokens.length ? kidOf(ids, c.foldTokens[c.foldTokens.length - 1]!) : 0;
  const leaves = c.foldTokens.map((n) => kidOf(ids, n));
  const opens = lids(c.flowOpen), closes = lids(c.flowClose);
  const kids = (ns: string[]): number[] => ns.map((n) => kidOf(ids, n)).filter((k) => k > 0);
  const FAR = r.units.length > 0;
  const far: Stmt[] = !FAR ? [] : [
    ...(r.after.length ? [if_(all(isOne('k', r.after), lt(ti('t', 'off'), len('text'))), [if_(inSet(unit(ti('t', 'off')), r.units), [set('far', I(1))])])] : []),
    ...r.over.map((o) => if_(all(eq('k', I(o.kid)), lt(ti('t', 'end'), len('text'))), [if_(both(inSet(unit(ti('t', 'end')), o.trig), inSet(unit(add(ti('t', 'off'), I(1))), o.second)), [set('far', I(1))])])),
    // (cut at a marker: a line feed and the marker follow, and the token's end is no plain closer)
    ...(r.cut.length ? [if_(all(isOne('k', r.cut), lt(ti('t', 'end'), len('text')), gt(sub(ti('t', 'end'), ti('t', 'off')), I(0))), [
      let_('te', ti('t', 'end')),
      if_(all(eq(unit('te'), I(LF)), call(MARKER_AT, 'text', add('te', I(1)))), [
        if_(any(lt(sub('te', ti('t', 'off')), I(2)), ne(unit(sub('te', I(1))), unit(ti('t', 'off'))), isOne(unit(sub('te', I(2))), [34, 39, 92])), [set('far', I(1))]),
      ]),
    ])] : []),
    // more of a plain scalar in a flow (the lexer's midScalar), merged into the scalar before it: any such unit in it
    ...(fold && opens.length ? [if_(all(gt('flow', I(0)), eq('k', I(fold))), [
      let_('u', ti('t', 'off')),
      while_(lt('u', ti('t', 'end')), [if_(inSet(unit('u'), r.units), [set('far', I(1))]), inc('u')]),
    ])] : []),
  ];
  const clear: Expr[] = [...(r.holes ? [eq('hole', I(0))] : []), ...(opens.length ? [eq('flow', I(0))] : []), ...(qLid ? [eq('kq', I(0))] : []), ...(ts ? [eq('hs', I(0)), eq('hp', I(0))] : []), ...(FAR ? [eq('far', I(0))] : []), ...(fold ? [eq('fl', I(0))] : [])];
  const prevKid: Expr = ti({ k: 'at', list: x('tk'), i: sub('i', I(1)) }, 'kid');
  const punct: Stmt[] = [
    ...(fold ? [if_(isOne('l', lids([c.keyValueSep, ...c.compactIndicators])), [set('fl', I(0))])] : []),
    ...(opens.length ? [if_(isOne('l', opens), [inc('flow')], closes.length ? [if_(all(isOne('l', closes), gt('flow', I(0))), [set('flow', sub('flow', I(1)))])] : undefined)] : []),
    // a `?` that leads its line, or the level a compact indicator opened: the height it waits at, of the outermost where several wait
    ...(qLid ? [if_(all(eq('l', I(qLid)), eq('kq', I(0)), ...(opens.length ? [eq('flow', I(0))] : [])), [
      if_(eq('i', I(0)), [if_(eq('before', I(0)), [set('kq', 'sp')])], [if_(structural(prevKid), [set('kq', 'sp')])]),
    ]),
    // the key / value separator that leads a line at that height takes the `?`
    ...(kvLid ? [if_(all(eq('l', I(kvLid)), gt('kq', I(0)), eq('kq', 'sp'), gt('i', I(0))), [if_(eq(prevKid, I(kNewline)), [set('kq', I(0))])])] : [])] : []),
    ...(FAR ? [if_(all(eq('l', I(0)), lt(ti('t', 'off'), len('text'))), [if_(inSet(unit(ti('t', 'off')), r.units), [set('far', I(1))])])] : []),
  ];
  const metaFn: Fn = {
    name: IND_META, doc: 'The meta of the tokens tk of text: fd the indent stack\'s height after a token, td 0 where the lexer can be restarted after it (src/ir/indent-family.ts).\nThe walk starts at height sp0: at the text\'s first token (before: 0), or after a td 0 token of the kind before.',
    params: [{ name: FAR ? 'text' : '_text', ty: 'str' }, { name: 'tk', ty: 'toks' }, { name: 'sp0', ty: 'int' }, { name: qLid || fold ? 'before' : '_before', ty: 'int' }], ret: ['metas'],
    body: [
      { k: 'let', name: 'meta', ty: 'metas', init: { k: 'newList', ty: 'metas', cap: len('tk') } },
      let_('sp', 'sp0'), ...(r.holes ? [let_('hole', I(0))] : []), ...(opens.length ? [let_('flow', I(0))] : []), ...(qLid ? [let_('kq', I(0))] : []), ...(ts ? [let_('hs', I(0)), let_('hp', I(0))] : []), ...(FAR ? [let_('far', I(0))] : []),
      ...(fold ? [let_('fl', I(0)), let_('p1', 'before'), let_('p2', I(0))] : []),
      { k: 'for', v: 'i', from: I(0), to: len('tk'), body: [
        { k: 'let', name: 't', ty: 'tok', init: { k: 'at', list: x('tk'), i: x('i') } },
        let_('k', ti('t', 'kid')), let_('td', I(1)),
        ...(fold ? [
          if_(isOne('k', [kDedent, kNewline]), [set('fl', I(0))]),
          if_(all(eq('k', I(kIndent)), isOne('p1', leaves)), [set('fl', I(1))]),
          if_(all(eq('k', I(fold)), eq('p1', I(kNewline)), isOne('p2', leaves)), [set('fl', I(1))]),
          set('p2', 'p1'), set('p1', 'k'),
        ] : []),
        ...(punct.length ? [if_(eq('k', I(0)), [let_('l', ti('t', 'lid')), ...punct])] : []),
        if_(all(ne('k', I(0)), ne('k', I(kNewline))), [
          if_(eq('k', I(kIndent)), [inc('sp')], [
            if_(eq('k', I(kDedent)), [set('sp', sub('sp', I(1))), ...(qLid ? [if_(lt('sp', 'kq'), [set('kq', I(0))])] : [])], [
              ...far,
              ...(r.holes ? [if_(eq('k', I(r.holes[0])), [inc('hole')]), if_(eq('k', I(r.holes[1])), [set('hole', sub('hole', I(1)))])] : []),
              ...(ts ? [
                if_(isOne('k', kids(ts.directiveTokens)), [set('hp', I(1))]),
                if_(isOne('k', kids(ts.activateTokens)), [set('hs', 'hp'), set('hp', I(0))]),
                if_(isOne('k', kids(ts.resetTokens)), [set('hs', I(0)), set('hp', I(0))]),
              ] : []),
              if_(all(...clear, lt('sp', I(65536)), ...blockToks(c).map((t) => ne('k', I(kidOf(ids, t))))), [set('td', I(0))]),
            ]),
          ]),
        ]),
        let_('fd', 'sp'), if_(gt('fd', I(65535)), [set('fd', I(65535))]),
        push('meta', { k: 'mkMeta', fd: x('fd'), pd: I(0), lc: F, lb: F, hd: F, td: x('td') }),
      ] },
      ret('meta'),
    ],
  };
  const line: Fn = {
    name: IND_LINE, doc: 'The last line feed before `from` that no read of the lexer that decided a token before it passes: its line holds no quote and no backslash,\nand the line before ends in no backslash (src/ir/indent-family.ts); -1: none.',
    params: [{ name: 'text', ty: 'str' }, { name: 'from', ty: 'int' }], ret: ['int'],
    body: [
      let_('q', I(-1)), let_('i', 'from'),
      while_(gt('i', I(0)), [
        set('i', sub('i', I(1))),
        let_('c', unit('i')),
        if_(eq('c', I(LF)), [
          if_(ge('q', I(0)), [if_(any(eq('i', I(0)), ne(unit(sub('i', I(1))), I(92))), [ret('q')])]),
          set('q', 'i'),
        ], [if_(isOne('c', [34, 39, 92]), [set('q', I(-1))])]),
      ]),
      ret('q'),
    ],
  };
  const next: Fn = {
    name: IND_NEXT, doc: 'The start of the first line after offset p of text, -1: none.',
    params: [{ name: 'text', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'],
    body: [let_('i', 'p'), while_(lt('i', len('text')), [inc('i'), if_(eq(unit(sub('i', I(1))), I(LF)), [ret('i')])]), ret(I(-1))],
  };
  return [...(r.cut.length ? [{ name: MARKER_AT, doc: '', params: [{ name: 's', ty: 'str' as const }, { name: 'i', ty: 'int' as const }], ret: ['bool' as const], body: [], extern: true }] : []), col, atFn, metaFn, line, next];
}
