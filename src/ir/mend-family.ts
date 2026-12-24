// The mending lex: how the recovering parse reads a text whose elements do not close.
//
// The lexer of an element region (ElementPlan) leaves a tag at its tagClose and a hole at its holeClose. In a text where one of them
// is missing it never leaves: the close tags behind it are read as code, and everything to the end of the text is misread though nothing
// is wrong with it. mendToks lexes such a text again and closes what the text shows to be open:
//   - a tag ends at a tagOpen that cannot stand in it (type arguments stand right behind the tag's name, an element behind the
//     attribute assign; nothing else does, and in a close tag nothing at all);
//   - `</name>` closes the nearest open element of that name (of the MEND_NEAR nearest elements), and what is open inside it: elements, a tag, a hole. The hole then ends at
//     the end of its own line (the first one at the hole's level) and the text behind it is the element's again;
//     It is stray, and closes nothing here, where what is open inside that element still ends behind it, before the element's name closes
//     again: a tag by a tagClose before the next tagOpen (not one behind the attribute assign: `=>` in the code behind the outermost element), an element by its own close tag. Not found within MEND_AHEAD: not stray. A
//     `</name>` in a tag that names no open element is stray where a second tagClose follows its own before the next tagOpen. In a tag
//     that holds open type arguments none is stray: they are the next tag, and it is that one's text. The lexer reads a stray one as it
//     does in any text;
//   - type arguments a tag was ended behind are none: the tag ends in front of them (`<a` typed before `<b c="">`).
//   - `/>` read as code in a tag's hole ends the hole too. A hole in a tag that is no attribute's value (it stands behind no `=`) and
//     does not close ends right behind its holeOpen: the attributes behind it are the tag's, and a tag lexes what may begin in such a
//     hole (a spread) as code does.
//   - a quoted token of a tag (JSX's strings: a quote, a run of anything else, the quote) whose opening quote was only just typed takes
//     the text up to the next quote, which opens the value of a later attribute. That second quote shows it: a name begins right behind
//     it (`a="<b c="d">` is read as `a="<b c="` and `d`) that is no attribute (`a="b"c="d"` is sound), or `=` stands in front of it and
//     what is behind it ends no attribute (`href="?q="` is sound). The string then ends at its first line break or tagOpen; without one,
//     in front of the attribute name it took. A quote with no second one in the text is a value up to the first tagOpen or the line's
//     end. All this reads the text alone, no other token: a demand cannot change it.
// A hole and type arguments go back in the text, MEND_BACKS times at most: a token far behind decides there about tokens in front of it. The
// parse then demands slash forms of these tokens and has them lexed again, and what a demand changes must begin at its slash
// (trail.algo.ts). So the text alone, before any demand, says where the lex goes back, and every lex the parse reads is given those places
// (went): it does there at once what the first one came back for and goes back nowhere else (what is open where it would ends there), so it
// reads the text forwards only. The first lex's own tokens are used where it went nowhere; else they carry what it read before it went back.
//
// It runs only on a text the strict parse has rejected (a valid text can hold `</a>` in a regular expression in a hole), and only where
// mendAsk finds a trace of it, so no other text pays. It is the lexer's own steps (relex-family.ts lexStep) with the frame stack changed
// between two of them: the lexer knows nothing of it. A root region has no such texts: its lexer leaves every tag at the next tagClose
// and counts no elements.
import { type LexTok, type ParserIR, buildLexIdPlan, kidOf, lidOf } from './parser-ir.ts';
import type { CharSet, Expr, Fn, Lowering, Stmt, TokInt } from './algo-ir.ts';
import { printFns } from './algo-ir.ts';
import type { TokenPattern } from '../grammar/types.ts';
import { LEX_ERR, type RelexMode, goalPar, lexStep, relexMode, softErr, stateLets } from './relex-family.ts';

export const MEND_ASK = 'mendAsk', MEND_TOKS = 'mendToks', MEND_NAME = 'mendName', MEND_STRAY = 'mendStray', MEND_WENT = 'mendWent', MEND_QUOTE = 'mendQuote';
const MEND_BACKS = 8, MEND_NEAR = 64;
// How many characters behind a close tag are read for the end of what it would close with it. In 7,693 real TSX files the next close tag of the
// same name is nearer than this at 93 % of the line starts inside a `<div>` (1,024: 70 %).
const MEND_AHEAD = 4096;
/** Whether a grammar's recovering parse has a mending lex: its elements are entered from code (JSX), not the text's root (markup). */
export const hasMend = (ir: ParserIR): boolean => !!ir.elements && ir.elements.entry !== 'root' && relexMode(ir).window;
/** What stands between an attribute's name and its value. */
export const ASSIGN = '=';
/** The quotes of a token that is a quote, a run of anything else, and the quote, one row per quote; none for another token. */
export function quoteRows(t: LexTok | undefined): { token: string; quote: string }[] {
  const token = t?.name ?? '', p = t?.kind === 'pattern' ? t.pattern : '';
  const rows = (typeof p !== 'string' && p.type === 'alt' ? p.items : [p]).map((f) => {
    if (typeof f === 'string' || f.type !== 'seq' || f.items.length !== 3) return null;
    const [q, run, end] = f.items as [TokenPattern, TokenPattern, TokenPattern];
    if (typeof q !== 'string' || q.length !== 1 || q !== end || typeof run === 'string' || run.type !== 'repeat' || run.min > 0 || run.max !== undefined) return null;
    const u = run.body;
    return typeof u !== 'string' && u.type === 'charClass' && u.negate && u.items.length === 1 && u.items[0]!.type === 'char' && u.items[0]!.value === q ? { token, quote: q } : null;
  });
  return rows.every((r) => r !== null) ? rows : [];
}
/** The quoted tokens of a tag whose end the mending lex judges, one row per quote. */
export const mendQuotes = (ir: ParserIR): { token: string; quote: string }[] =>
  (hasMend(ir) ? ir.elements!.tagTokens.flatMap((token) => quoteRows(ir.tokens.find((d) => d.name === token))) : []);
// What a name holds, and what an attribute's name does.
const WORD = 'mendWord', ATTR = 'mendAttr';
const MEND_SETS: CharSet[] = [
  { name: WORD, cold: true, ranges: [[36, 36], [48, 57], [65, 90], [95, 95], [97, 122]] },
  { name: ATTR, cold: true, ranges: [[36, 36], [45, 46], [48, 58], [65, 90], [95, 95], [97, 122]] },
];

type Ex = Expr | string;
const x = (e: Ex): Expr => (typeof e === 'string' ? { k: 'var', name: e } : e);
const I = (v: number): Expr => ({ k: 'int', v }), T: Expr = { k: 'bool', v: true }, F: Expr = { k: 'bool', v: false };
const bin = (op: Extract<Expr, { k: 'bin' }>['op']) => (a: Ex, b: Ex): Expr => ({ k: 'bin', op, a: x(a), b: x(b) });
const add = bin('add'), sub = bin('sub'), shr = bin('shr'), shl = bin('shl'), lt = bin('lt'), le = bin('le'), gt = bin('gt'), ge = bin('ge'), eq = bin('eq'), ne = bin('ne'), or = bin('or'), band = bin('band');
const and = (...es: Ex[]): Expr => es.map(x).reduce((a, b) => ({ k: 'bin', op: 'and', a, b }));
const not = (e: Ex): Expr => ({ k: 'not', e: x(e) });
const len = (e: Ex): Expr => ({ k: 'len', e: x(e) }), at = (list: string, i: Ex): Expr => ({ k: 'at', list: x(list), i: x(i) });
const tok = (i: Ex, f: TokInt): Expr => ({ k: 'tokInt', t: at('toks', i), f });
const code = (i: Ex): Expr => ({ k: 'code', s: x('src'), i: x(i) }), hasAt = (i: Ex, lit: string): Expr => ({ k: 'hasAt', s: x('src'), i: x(i), lit });
const litLen = (lit: string): Expr => ({ k: 'litLen', lit });
const let_ = (name: string, ty: 'int' | 'bool' | 'toks' | 'ints', init: Ex): Stmt => ({ k: 'let', name, ty, init: x(init) });
const set = (name: string, e: Ex): Stmt => ({ k: 'set', name, e: x(e) });
const setAt = (list: string, i: Ex, e: Ex): Stmt => ({ k: 'setAt', list, i: x(i), e: x(e) });
const if_ = (c: Ex, then: Stmt[], els?: Stmt[]): Stmt => ({ k: 'if', c: x(c), then, ...(els ? { else: els } : {}) });
const while_ = (c: Ex, body: Stmt[]): Stmt => ({ k: 'while', c: x(c), body });
const push = (list: string, ...es: Ex[]): Stmt[] => es.map((e): Stmt => ({ k: 'push', list, e: x(e) }));
const cut = (list: string, n: Ex): Stmt => ({ k: 'truncate', list, n: x(n) });
const ret = (...es: Ex[]): Stmt => ({ k: 'return', es: es.map(x) });
const newList = (ty: 'toks' | 'ints'): Expr => ({ k: 'newList', ty });

function mendFns(ir: ParserIR, m: RelexMode): Fn[] {
  const e = ir.elements!, ids = buildLexIdPlan(ir), open = lidOf(ids, e.tagOpen);
  // the sub-state of an element frame: 0 its children, 1 an open tag, 2 a close tag (lex-family.ts EL_FRAME_FN)
  const inChildren = (count: Ex): Expr => add(shl(count, I(4)), I(2));
  // els: the elements, 4 ints each: the frame, the name's span in the text, the frame's element count (0: its tag is open).
  // holes: the open holes, 4 ints each: the frame, the token behind its holeOpen, how many ints els had, and what it is: 0 among children, 1 it
  // ends with its line, 2 an attribute's value, 3 in a tag behind no `=`.
  const el = (i: Ex, f: number): Expr => at('els', f ? add(i, I(f)) : i), hole = (i: Ex, f: number): Expr => at('holes', f ? add(i, I(f)) : i);
  const lastTok = (f: TokInt): Expr => tok(sub(len('toks'), I(1)), f);
  // the last token's literal (lexer state where a regex context reads it)
  const prev = m.regex ? 'prevLid' : 'prev';
  const assign = lidOf(ids, '='), selfClose = e.closeMarker + e.tagClose;
  // Token i is the closeMarker of a selfClose read as code (it need be no literal of the grammar). The frame below frame f is an open tag's (its low 4 bits).
  const selfClosed = (i: Ex): Expr => and(eq(sub(tok(i, 'end'), tok(i, 'off')), litLen(e.closeMarker)), hasAt(tok(i, 'off'), selfClose));
  // (a grammar without slash forms is lexed once)
  const again = ir.slash !== undefined, was = (off: Ex): Expr => ({ k: 'call', fn: MEND_WENT, args: [x('went'), x(off)] });
  const inTag = (f: Ex): Expr => and(gt(f, I(0)), eq(band(at('templateStack', sub(f, I(1))), I(15)), I(6)));
  const c0 = (lit: string): Expr => I(lit.charCodeAt(0)), names = (at: Ex, k: Ex): Expr => ({ k: 'call', fn: MEND_NAME, args: [x('src'), x(at), x('els'), x(k)] });
  const behind = (lit: string): Expr => add('g', litLen(lit));
  const noArgs = e.tagOpenInTag ? [set('args', I(0))] : [];
  const quotes = mendQuotes(ir), quoteKids = [...new Set(quotes.map((q) => kidOf(ids, q.token)))];
  const inSet = (set: string, i: Ex): Expr => ({ k: 'inSet', set, c: code(i) });
  // (z on from a, over what stands before the first of the given characters)
  const upTo = (z: string, end: Ex, ...cs: string[]): Stmt => while_(and(lt(z, end), ...cs.map((c) => ne(code(z), c0(c)))), [set(z, add(z, I(1)))]);
  const nameEnds = [...new Set([e.tagOpen, e.tagClose, e.closeMarker, e.holeOpen].filter(Boolean).map((l) => l.charCodeAt(0)))];
  const askQuote = (i: Ex, kid: string): Stmt => ({ k: 'letCall', names: ['z', kid], call: { k: 'call', fn: MEND_QUOTE, args: [x('src'), x('toks'), x(i)] } });
  const badQuote = (i: Ex): Stmt[] => [askQuote(i, '_'), if_(ge('z', I(0)), [ret(T)])];
  return [{
    name: MEND_ASK, doc: '',   // whether toks show an element left open
    params: [{ name: 'src', ty: 'str' }, { name: 'toks', ty: 'toks' }], ret: ['bool'],
    body: [
      { k: 'for', v: 'i', from: I(1), to: len('toks'), body: [if_(or(and(eq(tok(sub('i', I(1)), 'lid'), I(open)), eq(tok(sub('i', I(1)), 'end'), tok('i', 'off')), hasAt(tok('i', 'off'), e.closeMarker)), selfClosed('i')), [ret(T)])] },   // (not `x </* c */ y`)
      // (every token of a rejected text is asked: mendQuote is called only of those it can say something of; a loop of its own, which a text whose
      // tags say yes never enters)
      ...(quotes.length ? [
        if_(gt(len('toks'), I(0)), badQuote(I(0))),
        { k: 'for', v: 'i', from: I(1), to: len('toks'), body: [if_([...quoteKids.map((k) => eq(tok('i', 'kid'), I(k))), eq(tok(sub('i', I(1)), 'lid'), I(assign))].reduce(or), badQuote('i'))] } as Stmt,
      ] : []),
      ret(e.text ? and(gt(len('toks'), I(0)), eq(lastTok('kid'), I(kidOf(ids, e.text)))) : F),
    ],
  }, {
    name: MEND_NAME, doc: '',   // whether element k's name stands at i, a tagClose behind it (in an open tag or a blank)
    params: [{ name: 'src', ty: 'str' }, { name: 'i', ty: 'int' }, { name: 'els', ty: 'ints' }, { name: 'k', ty: 'int' }], ret: ['bool'],
    body: [
      let_('z', 'int', add('i', sub(el('k', 2), el('k', 1)))),
      ret(and(lt('z', len('src')), or(hasAt('z', e.tagClose), and(le(code('z'), I(32)), eq(code(sub('i', I(1))), c0(e.tagOpen)))), eq({ k: 'substr', s: x('src'), a: x('i'), b: x('z') }, { k: 'substr', s: x('src'), a: el('k', 1), b: el('k', 2) }))),
    ],
  }, {
    name: MEND_STRAY, doc: '',   // whether a close tag closes nothing: element i has its name, which begins at p (i -1: none has); e the innermost element, tag: its tag is open
    params: [{ name: 'src', ty: 'str' }, { name: 'els', ty: 'ints' }, { name: 'i', ty: 'int' }, { name: 'e', ty: 'int' }, { name: 'p', ty: 'int' }, { name: 'tag', ty: 'bool' }], ret: ['bool'],
    body: [
      let_('g', 'int', 'p'), let_('shut', 'bool', F),
      if_(ge('i', I(0)), [set('g', add(add('g', I(1)), sub(el('i', 2), el('i', 1))))]),   // (behind its own tagClose)
      while_(and(lt('g', len('src')), lt('g', add('p', I(MEND_AHEAD)))), [
        let_('c', 'int', code('g')),
        let_('close', 'bool', and(eq('c', c0(e.tagClose)), ne(code(sub('g', I(1))), c0('=')))),
        // (no element has its name: its own tagClose first, right behind the name)
        if_(lt('i', I(0)), [
          if_(or(eq('c', c0(e.tagOpen)), and(not('shut'), le('c', I(32)))), [ret(F)]), if_('close', [if_('shut', [ret(T)]), set('shut', gt('g', 'p'))]),
        ], [if_(and('tag', 'close'), [set('shut', T)]),
          if_(eq('c', c0(e.tagOpen)), [
            if_(and('tag', not('shut')), [ret(F)]),
            if_(hasAt('g', e.tagOpen + e.closeMarker), [
              if_(names(behind(e.tagOpen + e.closeMarker), 'i'), [ret('shut')]),
              if_(names(behind(e.tagOpen + e.closeMarker), 'e'), [set('shut', T)]),
            ], [if_(and(not('shut'), names(behind(e.tagOpen), 'e')), [ret(F)])]),
          ])]),
        set('g', add('g', I(1))),
      ]),
      ret(F),
    ],
  }, ...(quotes.length ? [{
    name: MEND_QUOTE, doc: '',   // where the string token i begins ends, and its kind, if the lexer ended it wrongly; else z -1
    params: [{ name: 'src', ty: 'str' as const }, { name: 'toks', ty: 'toks' as const }, { name: 'i', ty: 'int' as const }], ret: ['int' as const, 'int' as const],
    body: [
      let_('a', 'int', tok('i', 'off')), let_('b', 'int', tok('i', 'end')), let_('kid', 'int', tok('i', 'kid')), let_('z', 'int', I(-1)),
      if_(quoteKids.map((k) => eq('kid', I(k))).reduce(or), [
        let_('n', 'int', 'b'), let_('open', 'bool', F), let_('assigned', 'bool', and(gt(sub('b', I(2)), 'a'), hasAt(sub('b', I(2)), '='))),
        if_(lt('b', len('src')), [if_(inSet(WORD, 'b'), [
          while_(and(lt('n', len('src')), inSet(ATTR, 'n')), [set('n', add('n', I(1)))]),
          set('open', not(and(hasAt('n', '='), [...quotes.map((q) => q.quote), ...(e.holeOpen ? [e.holeOpen] : [])].map((v) => hasAt(add('n', I(1)), v)).reduce(or)))),
        ], [set('open', and('assigned', gt(code('b'), I(32)), not(hasAt('b', e.tagClose)), not(hasAt('b', selfClose))))])]),
        if_('open', [
          set('z', 'a'), upTo('z', 'b', '\n', e.tagOpen),
          if_(eq('z', 'b'), [
            set('z', I(-1)), set('n', sub('b', I(2))),
            if_('assigned', [
              while_(and(gt(sub('n', I(1)), 'a'), inSet(ATTR, sub('n', I(1)))), [set('n', sub('n', I(1)))]),
              if_(and(lt('n', sub('b', I(2))), gt(sub('n', I(1)), 'a'), le(code(sub('n', I(1))), I(32))), [set('z', 'n')]),
            ]),
          ]),
        ]),
      ], [if_(gt('i', I(0)), [if_(eq(tok(sub('i', I(1)), 'lid'), I(assign)), quotes.map(({ token, quote }) =>
        if_(hasAt('a', quote), [
          let_('n', 'int', add('a', I(1))), upTo('n', len('src'), quote),
          if_(eq('n', len('src')), [set('z', 'a'), upTo('z', 'b', e.tagOpen), set('kid', I(kidOf(ids, token)))]),
        ])))])]),
      while_(and(gt('z', add('a', I(1))), le(code(sub('z', I(1))), I(32))), [set('z', sub('z', I(1)))]),
      ret('z', 'kid'),
    ],
  }] : []), ...(again ? [{
    name: MEND_WENT, doc: '',   // whether the first lex went back to off
    params: [{ name: 'went', ty: 'ints' as const }, { name: 'off', ty: 'int' as const }], ret: ['bool' as const],
    body: [{ k: 'for', v: 'i', from: I(0), to: len('went'), body: [if_(eq(at('went', 'i'), 'off'), [ret(T)])] } as Stmt, ret(F)],
  }] : []), {
    // Every lex the parser reads runs forwards only. A lex that went back holds what it had read before: it answers one question, where
    // to go back (goes), and its tokens go to nobody (the last lines).
    name: MEND_TOKS, doc: 'src/ir/mend-family.ts.',
    params: [{ name: 'src', ty: 'str' }, ...goalPar(m), ...(m.log ? [{ name: 'log', ty: 'log' as const }] : []), ...(again ? [{ name: 'first', ty: 'bool' as const }, { name: 'went', ty: 'ints' as const }] : [])],
    ret: ['toks', 'bool', ...(again ? ['ints' as const] : [])],
    body: [
      let_('toks', 'toks', newList('toks')), let_('els', 'ints', newList('ints')), let_('holes', 'ints', newList('ints')),
      let_('did', 'bool', F), let_('backs', 'int', I(MEND_BACKS)), ...(again ? [if_(not('first'), [set('backs', I(0))]), let_('goes', 'ints', newList('ints'))] : []), let_('pos', 'int', I(0)), ...(e.tagOpenInTag ? [let_('argf', 'int', I(0)), let_('args', 'int', I(0))] : []), let_('nf0', 'int', I(0)), let_('sb0', 'int', I(-1)),
      { k: 'let', name: 'err', ty: 'opt_LexErr', init: { k: 'none', rec: 'LexErr' } }, ...stateLets(m),
      while_(and(lt('pos', len('src')), not({ k: 'isSome', e: x('err') })), [
        let_('nf', 'int', len('templateStack')), let_('fr', 'int', I(0)), let_('sb', 'int', I(-1)),   // (sb -1: code)
        if_(gt('nf', I(0)), [set('fr', at('templateStack', sub('nf', I(1))))]),
        let_('count', 'int', shr('fr', I(4))),
        ...(m.regex ? [] : [let_('prev', 'int', I(0)), if_(gt(len('toks'), I(0)), [set('prev', lastTok('lid'))])]),
        if_(eq(band('fr', I(3)), I(2)), [set('sb', band(shr('fr', I(2)), I(3))), ...(e.directives ? [if_(eq('sb', I(3)), [set('sb', I(-1))])] : [])]),   // (a directive: code, or a body whose tags have frames of their own)
        // what the last token did: a tag opened, a tag ended (an open tag's element is open now, any other's gone), a hole opened
        if_(and(eq('sb', I(1)), eq(prev, I(open)), or(ne('sb0', I(1)), gt('nf', 'nf0'))), [
          let_('b', 'int', 'pos'),
          while_(lt('b', len('src')), [let_('c', 'int', code('b')), if_([I(32), ...nameEnds.map(I)].map((u, k) => (k ? eq : le)('c', u)).reduce(or), [{ k: 'break' }]), set('b', add('b', I(1)))]),
          ...push('els', sub('nf', I(1)), 'pos', 'b', I(0)), ...noArgs,
        ], [if_(and(eq('sb', I(0)), gt('sb0', I(0)), eq('nf', 'nf0'), gt(len('els'), I(0))), [
          if_(and(eq('sb0', I(1)), eq(prev, I(lidOf(ids, e.tagClose)))), [let_('last', 'int', sub(len('els'), I(1))), setAt('els', 'last', 'count')], [cut('els', sub(len('els'), I(4)))]),
        ])]),
        let_('h', 'int', I(-1)),
        if_(and(eq('fr', I(1)), gt('nf', 'nf0')), [
          let_('kind', 'int', I(0)),
          if_(inTag(sub('nf', I(1))), [set('kind', I(3)), if_(eq(tok(sub(len('toks'), I(2)), 'lid'), I(assign)), [set('kind', I(2))])]),
          ...push('holes', sub('nf', I(1)), len('toks'), len('els'), 'kind'),
          ...(again ? [if_(was(lastTok('off')), [set('h', sub(len('holes'), I(4)))])] : []),
        ]),
        ...['els', 'holes'].map((l) => while_(and(gt(len(l), I(0)), ge(at(l, sub(len(l), I(4))), 'nf')), [cut(l, sub(len(l), I(4)))])),
        ...(e.tagOpenInTag ? [if_(lt('nf', 'argf'), noArgs)] : []),   // (a tag's type arguments go with the tag)
        let_('e', 'int', len('els')), set('e', sub('e', I(4))), let_('i', 'int', I(-1)), let_('end', 'bool', F), let_('back', 'int', I(0)),
        let_('q', 'int', 'pos'), let_('line', 'int', I(-1)), let_('slash', 'bool', F),
        while_(lt('q', len('src')), [
          let_('c', 'int', code('q')), if_(gt('c', I(32)), [{ k: 'break' }]), if_(and(lt('line', I(0)), eq('c', I(10))), [set('line', 'q')]),
          set('q', add('q', I(1))),
        ]),
        if_(and(eq('fr', I(1)), gt(len('holes'), I(0)), eq(at('holes', sub(len('holes'), I(1))), I(1)), or(ge('line', I(0)), hasAt('q', selfClose))), [
          set('end', T), ...(m.regex ? [set('slash', T)] : []), set('pos', 'q'), if_(ge('line', I(0)), [set('pos', 'line')]), set('nf', sub('nf', I(1))), set('count', I(-1)),
        ], [
          if_(lt('h', I(0)), [if_(and(gt('backs', I(0)), gt(len('holes'), I(0)), eq(at('holes', sub(len('holes'), I(4))), sub('nf', I(1))), gt(at('holes', sub(len('holes'), I(1))), I(1)), selfClosed(sub(len('toks'), I(1)))), [set('h', sub(len('holes'), I(4)))],
          [if_(hasAt('q', e.tagOpen), [
            set('slash', hasAt('q', e.tagOpen + e.closeMarker)), let_('p', 'int', add('q', litLen(e.tagOpen + e.closeMarker))),
            // the nearest open element the close tag at q names
            if_(and('slash', or(ne('sb', I(0)), eq('q', 'pos'))), [
              set('i', 'e'),
              while_(ge('i', I(0)), [
                if_(and(gt(el('i', 3), I(0)), names('p', 'i')), [{ k: 'break' }]),
                set('i', sub('i', I(4))), if_(lt('i', sub('e', I(4 * MEND_NEAR))), [set('i', I(-1))]),
              ]),
            ]),
            // (a stray one: i -2, and the lexer reads it)
            if_(and('slash', or(e.tagOpenInTag ? and(eq('sb', I(1)), eq('args', I(0))) : eq('sb', I(1)), and(eq('sb', I(0)), ge('i', I(0)), lt('i', 'e')))), [
              if_({ k: 'call', fn: MEND_STRAY, args: [x('src'), x('els'), x('i'), x('e'), x('p'), eq('sb', I(1))] }, [set('i', I(-2))]),
            ]),
            set('end', and(ge('i', I(0)), or(lt('i', 'e'), ne('sb', I(0))))),   // (else the lexer closes that one)
            if_(and(lt('i', I(0)), ne('i', I(-2)), gt('sb', I(0))), [
              ...(e.tagOpenInTag ? [set('end', or('slash', eq('sb', I(2)))), if_(and(not('end'), eq('tagAngle', I(0)), ne(prev, I(assign)), ge('e', I(0))), [
                if_(and(eq(el('e', 2), 'pos'), eq('q', 'pos'), lt(el('e', 1), 'pos')), [set('args', len('toks')), set('argf', 'nf'), ...(again ? [if_(was('q'), [set('end', T), set('back', 'args')])] : [])], [set('end', T)]),
              ])] : [set('end', T)]),
            ]),
            if_(and('end', gt('backs', I(0))), [
              ...(e.tagOpenInTag ? [if_(and(eq('sb', I(1)), gt('args', I(0))), [set('back', 'args'), set('pos', tok('args', 'off')), set('i', I(-1)), ...(m.regex ? [set('slash', F)] : [])])] : []),
              if_(ge('i', I(0)), [
                // (the outermost hole inside that element that may still end with its line)
                let_('j', 'int', len('holes')), set('j', sub('j', I(4))),
                while_(and(ge('j', I(0)), gt(hole('j', 0), el('i', 0))), [if_(ne(hole('j', 3), I(1)), [set('h', 'j')]), set('j', sub('j', I(4)))]),
              ]),
            ]),
          ])])]),
          if_(ge('h', I(0)), [
            // back behind that hole's holeOpen: it ends with its line; one that is no attribute's value ends there, the tag goes on
            set('end', T), set('back', hole('h', 1)), set('pos', tok(sub('back', I(1)), 'end')), set('nf', hole('h', 0)), set('count', I(1)),
            cut('els', hole('h', 2)),
            if_(eq(hole('h', 3), I(3)), [set('nf', sub('nf', I(1))), set('count', at('templateStack', 'nf'))], [setAt('holes', add('h', I(3)), I(1)), set('h', add('h', I(4)))]),
            cut('holes', 'h'),
            ...(m.regex ? [cut('parenHead', I(0))] : []),
          ], [if_(ge('i', I(0)), [set('nf', el('i', 0)), set('count', inChildren(el('i', 3))), cut('els', add('i', I(4)))], [if_('end', [
            // the tag ends here: an open one opened nothing, a close one closed its element
            if_(ge('e', I(0)), [cut('els', 'e')]),
            set('nf', sub('nf', I(1))), set('count', sub('count', 'sb')), if_(ge('count', I(0)), [set('count', inChildren(add('count', I(1))))]),
          ])])]),
        ]),
        // the frames below nf stay, and one of count where that is one
        if_('end', [
          cut('templateStack', 'nf'), if_(ge('count', I(0)), [{ k: 'push', list: 'templateStack', e: x('count') }]),
          if_(gt('back', I(0)), [
            ...(again ? [
              let_('to', 'int', 'pos'), if_(ge('h', I(0)), [set('to', tok(sub('back', I(1)), 'off'))]),
              while_(and(gt(len('goes'), I(0)), ge(at('goes', sub(len('goes'), I(1))), 'to')), [cut('goes', sub(len('goes'), I(1)))]), ...push('goes', 'to'),
            ] : []),
            set('backs', sub('backs', I(1))), cut('toks', 'back'), ...(m.regex ? [set('prevLid', I(lidOf(ids, e.holeOpen))), set('prevKid', I(0)), set('hasPrev2', F)] : []),
          ]),
          // (what follows in code: an element where one may start, else what stands behind a value)
          ...(m.regex ? [set('hasPrev', or(or('slash', ge('i', I(0))), ge('h', I(0))))] : []), set('elEnded', F), set('tagAngle', I(0)), ...noArgs,
          set('did', T), set('sb0', I(-1)), set('nf0', len('templateStack')), ...(m.raw ? [
          // (raw text: the current tag of each element frame, kept beside the stack)
          let_('tags', 'int', I(0)),
          { k: 'for', v: 'j', from: I(0), to: len('templateStack'), body: [if_(eq(band(at('templateStack', 'j'), I(3)), I(2)), [set('tags', add('tags', I(1)))])] } as Stmt,
          cut('tagAt', 'tags'),
        ] : [])], [
          set('sb0', 'sb'), set('nf0', 'nf'), set('back', len('toks')),
          lexStep(m, 'src', 'pos', 'toks', undefined, m.log ? 'log' : undefined), ...softErr(m),
          if_(eq(len('toks'), 'back'), [{ k: 'break' }]),
          ...(quotes.length ? [if_(gt('sb', I(0)), [askQuote('back', 'quoted'), if_(ge('z', I(0)), [
            setAt('toks', 'back', { k: 'retok', t: at('toks', 'back'), end: x('z'), kid: x('quoted') }), set('pos', 'z'), set('did', T),
          ])])] : []),
        ]),
      ]),
      ...(again ? [if_(and('first', gt(len('goes'), I(0))), [
        { k: 'letCall', names: ['whole', '_', '_'], call: { k: 'call', fn: MEND_TOKS, args: [x('src'), ...goalPar(m).map((p) => x(p.name)), ...(m.log ? [x('log')] : []), F, x('goes')] } }, ret('whole', T, 'goes'),
      ])] : []),
      ret('toks', 'did', ...(again ? ['goes'] : [])),
    ],
  }];
}

/** The mending lex of the recovery module ('' for a grammar without one), printed after its total lexer. */
export function emitMendFamily(ir: ParserIR, lowering: Lowering): string {
  if (!hasMend(ir)) return '';
  const m: RelexMode = { ...relexMode(ir, undefined, lowering.stepsElements), total: true, log: lowering.logParam === true && ir.slash !== undefined };
  return printFns(lowering, mendFns(ir, m), mendQuotes(ir).length ? MEND_SETS : [], [LEX_ERR]);
}
