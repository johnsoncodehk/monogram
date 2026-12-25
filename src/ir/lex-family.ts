// Lexer scan family: how far each token of a grammar extends from a position, authored once and
// printed for each target through the `Lowering` it registers with `defineParserTarget`.
//
// Every scanner is `(s, p) -> end`, with end > p for a match and -1 for none (a negative p never
// matches); an identifier whose escapes spell no IdentifierName is the lexer error -2 - e, for the
// token s[p, e) (as the template span reports its errors). An identifier(-like) token's scanner checks a match that came from the token pattern
// rather than the ASCII run (the branch that can take a `\u` escape) with `IDENT_ESC`, out of
// line, so an ASCII-run identifier pays nothing. A token pattern means what its regex means (the
// interpreter's lexer runs that regex):
// the end of the first match in the regex's order of choices, where a choice that leaves the rest
// of the pattern unmatched is given up for the next one. Where committing to the first choice is
// that answer (src/grammar/lex-match-plan.ts decides it per node), a pattern compiles to a matcher of its
// own shape — greedy `repeat`, ordered `alt`, zero-width `lookahead` / `anchor` — that never
// backs up; elsewhere the node's matcher carries the rest of the pattern and tries it after each
// choice in turn. Scanners only read the source; they never touch lexer state.
//
// Boundary: the dispatch loop stays with each target — whitespace, punctuation, the first-byte
// arms (buildLexDispatchPlan), lexer-mode state (regex / template / newline), token storage, and
// what to do when no scanner matches. A target calls `scanner(name)` at its dispatch site, or,
// when its lowering splices inline fns, prints `scanInline(name)` there.
//
// Offsets are in the target's native string units; the family only does arithmetic on them.

import { type LexIdPlan, ESC_NOTE, kidsIn, lidFlagTable, BRACKET_PAIRS, EL_INERT, EL_NAME_AT, EL_ROOT_FRAME, EL_ROOT_RAW, EL_ROOT_STEP, elementReadsEq, elementSkipsText, innerInArm, type ElementPlan, type LexTok, type ParserIR, buildLexDispatchPlan, buildLexIdPlan, elementTokens, kidOf, lexTokFirstBytes, lidOf, punctFirstBytes, tplEndKids } from './parser-ir.ts';
import { ENGINE_WHITESPACE, JS_WS, SIGNATURE_ENDS, SIGNATURE_LOOK } from '../grammar/grammar-analysis.ts';
import { tokenPatternLiteralRuns } from '../grammar/token-pattern.ts';
import type { TokenCharClassItem, TokenPattern } from '../grammar/types.ts';
import { relexMode, relexWindow } from './relex-family.ts';
import { ASSIGN, mendQuotes, quoteRows } from './mend-family.ts';
import { isKeywordLiteral } from '../grammar/grammar-utils.ts';
import { indentFns } from './indent-family.ts';
import { ATOM, type CharSet, type CodeRange, type Expr, type Fn, type Lowering, type Printed, type R, type Stmt, inlineFn, printFns, printStmts } from './algo-ir.ts';
import { ACCEPT, ALL, type CSet, committed, complement, contOf, continuesAt, examinedUnits, exitsWhereBodyStops, failRead, farClass, info, intersect, leadIn, mayMatchText, minUnits, oneChar, oneEnd, overRead, overTrigger, type ReadWalk, readWalk, union, walkPasses, wordSet } from '../grammar/lex-match-plan.ts';
import { oneUnit } from '../grammar/text-units.ts';

type Ex = Expr | string;
const x = (e: Ex): Expr => (typeof e === 'string' ? { k: 'var', name: e } : e);
const I = (v: number): Expr => ({ k: 'int', v });
const F: Expr = { k: 'bool', v: false };
const T: Expr = { k: 'bool', v: true };
const bin = (op: Extract<Expr, { k: 'bin' }>['op']) => (a: Ex, b: Ex): Expr => ({ k: 'bin', op, a: x(a), b: x(b) });
const add = bin('add'), sub = bin('sub'), shl = bin('shl'), lt = bin('lt'), le = bin('le'), gt = bin('gt'), ge = bin('ge'), eq = bin('eq'), ne = bin('ne');
const any = (es: Expr[]): Expr => (es.length ? es.reduce((a, b) => ({ k: 'bin', op: 'or', a, b })) : F);
const and = (a: Ex, b: Ex): Expr => ({ k: 'bin', op: 'and', a: x(a), b: x(b) });
const or = (a: Ex, b: Ex): Expr => ({ k: 'bin', op: 'or', a: x(a), b: x(b) });
const not = (e: Ex): Expr => ({ k: 'not', e: x(e) });
const len = (e: Ex): Expr => ({ k: 'len', e: x(e) });
const code = (i: Ex): Expr => ({ k: 'code', s: x('s'), i: x(i) });
const hasAt = (i: Ex, lit: string): Expr => ({ k: 'hasAt', s: x('s'), i: x(i), lit });
const inSet = (set: string, c: Ex): Expr => ({ k: 'inSet', set, c: x(c) });
const call = (fn: string, i: Ex): Expr => ({ k: 'call', fn, args: [x('s'), x(i)] });
const call4 = (fn: string, ...args: Ex[]): Expr => ({ k: 'call', fn, args: args.map(x) });
const let_ = (name: string, init: Ex): Stmt => ({ k: 'let', name, ty: 'int', init: x(init) });
const set = (name: string, e: Ex): Stmt => ({ k: 'set', name, e: x(e) });
const if_ = (c: Ex, then: Stmt[], els?: Stmt[]): Stmt => ({ k: 'if', c: x(c), then, else: els });
// body under c, or body itself when there is no condition
const wrapIf = (c: Expr | null, body: Stmt[]): Stmt[] => (c ? [if_(c, body)] : body);
const while_ = (c: Ex, body: Stmt[]): Stmt => ({ k: 'while', c: x(c), body });
const ret = (e: Ex): Stmt => ({ k: 'return', es: [x(e)] });
const BREAK: Stmt = { k: 'break' };
const NONE = ret(I(-1));
// Ordered alternation over matchers: the first one's match; `r` holds each try and starts at the first.
// The last one's answer is the alternation's (a matcher answers a position or -1).
const alts = (ms: string[]): Stmt[] => (ms.length === 0 ? [NONE] : [...ms.slice(0, -1).flatMap((m, i) => [i === 0 ? let_('r', call(m, 'p')) : set('r', call(m, 'p')), if_(ge('r', I(0)), [ret('r')])]), ret(call(ms[ms.length - 1]!, 'p'))]);

const inRanges = (v: Ex, rs: CodeRange[]): Expr => any(rs.map(([lo, hi]) => (lo === hi ? eq(v, I(lo)) : and(ge(v, I(lo)), le(v, I(hi))))));

// An ordered alternation that reads the first unit once and tries only the alternatives that can
// begin with it, in their order: an alternative that consumes nothing (nullable) is tried for every
// unit and at the end of s, one that must consume is tried where its first set (lex-match-plan
// `info().first`) holds the unit. ASCII units are compared exactly; every unit >= 128 is one class
// (a non-ASCII character begins with such a unit in every target's units, and no single unit is
// it). Units with the same alternatives form a class; the class with the most ASCII units is the
// fall-through, the others are tested before it. Where the fall-through tries every alternative
// the plain order would try before its last one, the tests save nothing on the common path, so
// the plain alternation is kept. A fall-through that tries no alternative is not the common path:
// the matcher is entered where some alternative can begin (the lexer's first-unit dispatch), so
// there the tests are kept (a Number is tried at every `.`, where its integer form cannot begin).
function firstUnitAlts(pats: TokenPattern[], ms: string[]): Stmt[] {
  const is = pats.map(info);
  const at = (c: number): number[] => is.flatMap((i, k) => (i.nullable || i.first.some(([lo, hi]) => (c >= 128 ? hi >= 128 : lo <= c && c <= hi)) ? [k] : []));
  const classes = new Map<string, { alts: number[]; units: number[] }>();
  for (let c = 0; c <= 128; c++) {
    const a = at(c), key = String(a);
    const cl = classes.get(key) ?? { alts: a, units: [] };
    cl.units.push(c);
    classes.set(key, cl);
  }
  const ascii = (cl: { units: number[] }) => cl.units.filter((u) => u < 128).length;
  const all = [...classes.values()];
  const fall = all.reduce((a, b) => (ascii(b) > ascii(a) ? b : a));
  if (fall.alts.length > 0 && fall.alts.length === fall.alts[fall.alts.length - 1]! + 1) return alts(ms);
  const pick = (ks: number[]): Stmt[] => alts(ks.map((k) => ms[k]!));
  const ranges = (units: number[]): CodeRange[] => units.reduce<CodeRange[]>((rs, u) => {
    const r = rs[rs.length - 1];
    if (r && r[1] === u - 1 && u < 128) r[1] = u; else rs.push([u, u]);
    return rs;
  }, []);
  const test = (units: number[]): Expr => any(ranges(units).map(([lo, hi]) => (lo === 128 ? ge('c', I(128)) : lo === hi ? eq('c', I(lo)) : and(ge('c', I(lo)), le('c', I(hi))))));
  return [
    if_(ge('p', len('s')), pick(is.flatMap((i, k) => (i.nullable ? [k] : [])))),
    ...(all.length > 1 ? [let_('c', code('p'))] : []),
    ...all.filter((cl) => cl !== fall).map((cl) => if_(test(cl.units), pick(cl.alts))),
    ...pick(fall.alts),
  ];
}
// A class's ASCII ranges, compared with one code unit, and its non-ASCII characters, matched as
// literals: a non-ASCII character is more than one unit in a UTF-8 target, so no single unit is
// it. A class with a range beyond ASCII has no such spelling (farClass): it decodes the character (WIDE_UNIT).
function classParts(items: TokenCharClassItem[]): { narrow: CodeRange[]; wide: string[] } {
  const narrow: CodeRange[] = [], wide: string[] = [];
  for (const it of items) {
    if (it.type === 'char') { if (oneUnit(it.value)) narrow.push([it.value.charCodeAt(0), it.value.charCodeAt(0)]); else wide.push(it.value); continue; }
    const lo = it.from.charCodeAt(0), hi = it.to.charCodeAt(0);
    if (!oneUnit(it.to)) throw new Error(`lex-family: a character class range ${JSON.stringify(it.from)}-${JSON.stringify(it.to)} beyond ASCII has no scanner in every target's units`);
    narrow.push([lo, hi]);
  }
  return { narrow, wide };
}
// Such a class's items as ranges of UTF-16 units, the interpreter's comparison. A character beyond U+FFFF is two units
// there and one character in a UTF-8 target, so a range holds all surrogates or none.
function farRanges(items: TokenCharClassItem[]): CodeRange[] {
  return items.map((it): CodeRange => {
    const [a, b] = it.type === 'char' ? [it.value, it.value] : [it.from, it.to];
    const lo = a.charCodeAt(0), hi = b.charCodeAt(0);
    if (a.length > 1 || b.length > 1 || (lo <= 0xdfff && hi >= 0xd800 && (lo > 0xd800 || hi < 0xdfff))) throw new Error(`lex-family: a class with a range beyond ASCII and ${JSON.stringify(a)}-${JSON.stringify(b)}, part of the characters beyond U+FFFF, has no scanner in every target's units`);
    return [lo, hi];
  });
}
/** The UTF-16 unit the character at p begins with, (s, p) -> int, for a unit >= 128: in a UTF-8 target the character is
 *  decoded (0xd800 for one beyond U+FFFF, which stands for every surrogate). */
export const WIDE_UNIT = 'lexWideUnit';
const UTF16: Expr = { k: 'bin', op: 'eq', a: { k: 'litLen', lit: String.fromCharCode(0xe9) }, b: { k: 'int', v: 1 } };
const wideUnitFn = (): Fn => {
  const low = (i: number): Expr => sub(code(add('p', I(i))), I(128));
  const bits = (a: Expr, n: number, b: Expr): Expr => add(shl(a, I(n)), b);
  return { ...sig(WIDE_UNIT, 'The UTF-16 unit the character at p, beyond ASCII, begins with (0xd800 for one beyond U+FFFF).', [
    let_('c', code('p')),
    if_(UTF16, [ret('c')]),
    if_(and(lt('c', I(0xe0)), lt(add('p', I(1)), len('s'))), [ret(bits(sub('c', I(0xc0)), 6, low(1)))]),
    if_(and(lt('c', I(0xf0)), lt(add('p', I(2)), len('s'))), [ret(bits(bits(sub('c', I(0xe0)), 6, low(1)), 6, low(2)))]),
    ret(I(0xd800)),
  ]), rare: true };
};
// The end of the character at p whose first unit is c, a unit >= 128 (the end of s where s ends inside it).
const wideEnd: Stmt[] = [
  let_('e', add('p', I(1))),
  if_(not(UTF16), [set('e', add('p', I(2))), if_(ge('c', I(0xe0)), [set('e', add('p', I(3)))]), if_(ge('c', I(0xf0)), [set('e', add('p', I(4)))])]),
  if_(gt('e', len('s')), [ret(len('s'))]), ret('e'),
];

// A literal's length in the target's units.
const litLen = (lit: string | readonly string[], plus = 0): Expr => ({ k: 'litLen', lit, plus });
// The units every match of p takes, where that is one width: a literal's length, one unit for a
// pattern every path of which takes one unit in every target's units; null otherwise.
const width = (p: TokenPattern): Expr | null => (typeof p === 'string' && p !== '' ? litLen(p) : oneChar(p) ? I(1) : null);
const ident = (t: string): string => t.replace(/[^A-Za-z0-9]/g, '_');

export const scannerName = (tok: string): string => `lexScan${ident(tok)}`;
// An identifier's escape check, (s, p, q, e) -> int (see identEsc).
export const IDENT_ESC = 'lexIdentEsc';
// The target's Unicode identifier class of a code point, (cp) -> int: 0 neither, 1
// IdentifierPart only, 2 IdentifierStart too (uni-ident.ts). The target prints it.
export const UNI_CLASS = 'lexUniClass';
// The target's Unicode IdentifierName at a position, (s, p) -> int: the end of an IdentifierStart
// then IdentifierPart run beginning at p (uni-ident.ts), or -1; the interpreter's LX_UNI_IDENT.
// The target prints it.
export const UNI_IDENT = 'lexUniIdent';
// The end of the IdentifierPart run at e in s where it begins beyond ASCII, or e, (s, e) -> int; the interpreter's LX_UNI_CONT.
// Called by the shared indent lexer alone (the token-stream lexers print the call themselves). The target prints it.
export const UNI_EXT = 'lexUniExt';
/** The template span scanner (see `tplSpan`). */
export const TPL_SPAN = 'lexTplSpan';
/** Whether the template span scanner takes `strict`: only a template with an escape check reads it. */
export const tplSpanStrict = (t: { escapeValid: TokenPattern | null }): boolean => t.escapeValid !== null;

const sig = (name: string, doc: string, body: Stmt[]): Fn => ({ name, doc, params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'], body });

class LexScan {
  // The literal table (LexIdPlan.lids): a word-set test looks a run's text up in it (wordSetBody).
  private readonly lidTable: readonly string[];
  constructor(lidTable: readonly string[]) { this.lidTable = lidTable; }
  sets: CharSet[] = [];
  fns: Fn[] = [];
  wideUnits = false;   // some scanner decodes a character (WIDE_UNIT)
  runs = false;    // some scanner calls the target's runEnd routine
  finds = false;   // some scanner calls the target's find routine
  lids = false;    // some scanner looks a text up in the literal table (a word-set test)
  stopSets = new Map<string, number[]>();   // the sets of stops some scanner's findAny takes
  private pats = new Map<string, string>();

  runEnd(set: string, i: Ex): Expr {
    this.runs = true;
    return { k: 'runEnd', set, s: x('s'), i: x(i) };
  }

  find(i: Ex, lit: string): Expr {
    this.finds = true;
    return { k: 'find', s: x('s'), i: x(i), lit };
  }

  findAny(i: Ex, stops: number[]): Expr {
    this.stopSets.set(JSON.stringify(stops), stops);
    return { k: 'findAny', s: x('s'), i: x(i), stops };
  }

  charSet(name: string, rs: CodeRange[]): string {
    this.sets.push({ name, ranges: rs.filter(([lo]) => lo <= 127).map(([lo, hi]) => [Math.max(0, lo), Math.min(127, hi)]) });
    return name;
  }

  // The table of a set of ASCII units a read-end routine runs over: one per distinct set, cold.
  private units = new Map<string, string>();
  unitSet(rs: CodeRange[]): string {
    const key = JSON.stringify(rs);
    let name = this.units.get(key);
    if (!name) {
      name = `lexUnits${this.units.size}`;
      this.units.set(key, name);
      this.sets.push({ name, ranges: rs.map(([lo, hi]) => [Math.max(0, lo), Math.min(127, hi)]), cold: true });
    }
    return name;
  }

  // The matcher fn for a token pattern; sub-patterns come first, so every callee precedes its caller.
  pattern(p: TokenPattern): string {
    const key = JSON.stringify(p);
    const known = this.pats.get(key);
    if (known) return known;
    const body = this.patternBody(p);
    const name = `lexMatch${this.pats.size}`;
    this.pats.set(key, name);
    // A word-set test is out of line and `rare` (algo-ir Fn): it sits behind a token's lead (a
    // Decorator's `@`), and its literal lookup inlined into a lexer's dispatch loop moved that loop's
    // register layout (Rust lex_into +2.7% self instructions on gen-tm.tsx with identical calls,
    // profile run 49074106841).
    this.fns.push({ ...sig(name, 'A token-pattern matcher: the position after the match, or -1.', body), ...(wordSet(p) ? { rare: true } : {}) });
    return name;
  }

  private patternBody(p: TokenPattern): Stmt[] {
    if (typeof p === 'string') return [if_(hasAt('p', p), [ret(add('p', litLen(p)))]), NONE];
    switch (p.type) {
      case 'anyChar': return [if_(lt('p', len('s')), [ret(add('p', I(1)))]), NONE];
      case 'charClass': {
        if (farClass(p.items)) {
          // ASCII first, by the unit; a character beyond it by its decoded unit
          this.wideUnits = true;
          const rs = farRanges(p.items), taken = (e: Expr): Expr => (p.negate ? not(e) : e);
          return [
            if_(ge('p', len('s')), [NONE]), let_('c', code('p')),
            if_(lt('c', I(128)), [if_(taken(inRanges('c', rs.filter(([lo]) => lo < 128))), [ret(add('p', I(1)))]), NONE]),
            let_('u', call(WIDE_UNIT, 'p')),
            if_(not(taken(inRanges('u', rs.filter(([, hi]) => hi >= 128)))), [NONE]),
            ...wideEnd,
          ];
        }
        const { narrow, wide } = classParts(p.items);
        const m = inRanges('c', narrow);
        const head = [if_(ge('p', len('s')), [NONE]), let_('c', code('p'))];
        // A character beyond ASCII begins with a unit >= 128 in every target's units, so the
        // class's wide characters are compared only there.
        const beyond = (then: Stmt[]): Stmt[] => (wide.length ? [if_(ge('c', I(128)), then)] : []);
        if (p.negate) return [...head, if_(m, [NONE]), ...beyond(wide.map((ch) => if_(hasAt('p', ch), [NONE]))), ret(add('p', I(1)))];
        return [...head, if_(m, [ret(add('p', I(1)))]), ...beyond(wide.map((ch) => if_(hasAt('p', ch), [ret(add('p', litLen(ch)))]))), NONE];
      }
      case 'seq': {
        const ws = wordSet(p);
        if (ws) return this.wordSetBody(ws.words, ws.run);
        // Each step's position is its own local, checked to be a position in s before the
        // next step reads from it (a matcher returns -1 or a position in s).
        // A start anchor is a test of the step's position, not a matcher (it reads nothing of s).
        let at = 'p';
        const steps = p.items.flatMap((it, k): Stmt[] => {
          if (typeof it !== 'string' && it.type === 'anchor' && it.kind === 'start') return [if_(ne(at, I(0)), [NONE])];
          const m = this.pattern(it);
          const q = `q${k}`, from = at;
          at = q;
          return [let_(q, call(m, from)), if_(any([lt(q, I(0)), gt(q, len('s'))]), [NONE])];
        });
        return [...steps, ret(at)];
      }
      case 'alt': {
        const ms = p.items.map((it) => this.pattern(it));
        return firstUnitAlts(p.items, ms);
      }
      case 'repeat': {
        if (!p.greedy) throw new Error('lex-family: lazy repeat unsupported');
        const b = p.body;
        const counted = p.min > 0 || p.max !== undefined;
        const tail = counted ? [if_(lt('n', I(p.min)), [NONE])] : [];
        const step = [set('q', add('q', I(1))), ...(counted ? [set('n', add('n', I(1)))] : [])];
        const cap = p.max !== undefined ? [if_(ge('n', I(p.max)), [BREAK])] : [];
        if (typeof b !== 'string' && b.type === 'charClass' && !farClass(b.items) && classParts(b.items).wide.length === 0) {
          const m = inRanges('c', classParts(b.items).narrow);
          return [
            let_('q', 'p'), ...(counted ? [let_('n', I(0))] : []),
            while_(lt('q', len('s')), [...cap, let_('c', code('q')), if_(b.negate ? m : not(m), [BREAK]), ...step]),
            ...tail, ret('q'),
          ];
        }
        const m = this.pattern(b);
        return [
          let_('q', 'p'), ...(counted ? [let_('n', I(0))] : []), let_('r', call(m, 'q')),
          while_(and(ge('r', I(0)), ne('r', 'q')), [set('q', 'r'), ...(counted ? [set('n', add('n', I(1)))] : []), ...cap, set('r', call(m, 'q'))]),
          ...tail, ret('q'),
        ];
      }
      case 'lookahead': {
        const m = this.pattern(p.body);
        return [let_('r', call(m, 'p')), if_(p.negate ? lt('r', I(0)) : ge('r', I(0)), [ret('p')]), NONE];
      }
      case 'anchor':
        // A line start (the regex's `^` under its `m` flag): the start of s, or right after a line
        // terminator (LF, CR, U+2028, U+2029: each compared as a literal, in the target's units).
        if (p.kind === 'lineStart') return [if_(any([eq('p', I(0)), ...LINE_TERMS.map((u) => String.fromCharCode(u)).map((ch) => and(ge('p', litLen(ch)), hasAt(sub('p', litLen(ch)), ch)))]), [ret('p')]), NONE];
        return [if_(eq('p', p.kind === 'start' ? I(0) : len('s')), [ret('p')]), NONE];
      case 'lookbehind': return this.lookbehind(p);
      default: throw new Error(`lex-family: pattern '${(p as { type: string }).type}' unsupported`);
    }
  }

  // A word-set test (lex-match-plan wordSet): the run's end e, then whether s[p, e) is one of the
  // words: one read of the run and one membership test, whatever the number of words. The run's
  // matcher is the one a token reading the same run already has (`star(identPart)`). Membership is
  // the literal id of s[p, e) in the words' ids when every word is a literal of the grammar (the
  // lexer's literal table then holds them all; ids in runs are one range test each), else the
  // words compared one by one.
  private wordSetBody(words: string[], run: TokenPattern): Stmt[] {
    const read = let_('e', call(this.pattern(run), 'p'));
    if (!words.every((w) => this.lidTable.indexOf(w) > 0)) {
      return [read, ...[...new Set(words)].map((w) => if_(and(eq(sub('e', 'p'), litLen(w)), hasAt('p', w)), [ret('e')])), NONE];
    }
    const ids = [...new Set(words.map((w) => this.lidTable.indexOf(w)))].sort((a, b) => a - b);
    const rs: CodeRange[] = [];
    for (const id of ids) { const last = rs[rs.length - 1]; if (last && last[1] === id - 1) last[1] = id; else rs.push([id, id]); }
    this.lids = true;
    return [
      read,
      { k: 'let', name: 'l', ty: 'int', init: { k: 'lidOf', s: { k: 'substr', s: x('s'), a: x('p'), b: x('e') } } },
      if_(inRanges('l', rs), [ret('e')]), NONE,
    ];
  }

  // A lookbehind of fixed shape: literals and one-character classes, matched right to left from
  // p. A character before a position is one ASCII unit or one of the class's wide characters
  // (compared as literals); a NEGATED class matches any other character, whose width in units is
  // not known, so it is taken only as the leftmost item (nothing is read before it).
  private lookbehind(p: Extract<TokenPattern, { type: 'lookbehind' }>): Stmt[] {
    const items = typeof p.body !== 'string' && p.body.type === 'seq' ? p.body.items : [p.body];
    const no = p.negate ? ret('p') : NONE, yes = p.negate ? NONE : ret('p');
    const out: Stmt[] = [if_(lt('p', I(0)), [NONE]), let_('q', 'p')];
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k]!;
      if (typeof it === 'string') { out.push(if_(lt('q', litLen(it)), [no]), set('q', sub('q', litLen(it))), if_(not(hasAt('q', it)), [no])); continue; }
      if (it.type !== 'charClass') throw new Error(`lex-family: a lookbehind over '${it.type}' has no portable scanner (literals and one-character classes only)`);
      const { narrow, wide } = classParts(it.items);
      const c = `c${k}`, w = `w${k}`;
      out.push(if_(le('q', I(0)), [no]), let_(c, code(sub('q', I(1)))));
      const wideAt = (ch: string): Expr => and(ge('q', litLen(ch)), hasAt(sub('q', litLen(ch)), ch));
      if (it.negate) {
        if (k !== 0) throw new Error('lex-family: a negated class inside a lookbehind has a portable scanner only as its leftmost item');
        out.push(if_(and(lt(c, I(128)), inRanges(c, narrow)), [no]), ...wide.map((ch) => if_(wideAt(ch), [no])));
      } else {
        // the width of the character taken: 1 for an ASCII member, a wide member's length, else no match
        out.push(let_(w, I(0)), if_(and(lt(c, I(128)), inRanges(c, narrow)), [set(w, I(1))]), ...wide.map((ch) => if_(and(eq(w, I(0)), wideAt(ch)), [set(w, litLen(ch))])), if_(eq(w, I(0)), [no]), ...(k > 0 ? [set('q', sub('q', w))] : []));
      }
    }
    return [...out, yes];
  }

  // The matcher for p followed by the continuation k: the end of the first match of p then k in
  // the regex's order of choices, or -1. Where committing is that answer it is p's own matcher.
  exact(p: TokenPattern, k: TokenPattern[] = []): string {
    const c = contOf(k, ACCEPT);
    if (committed(p, c)) {
      const m = this.pattern(p);
      return k.length === 0 ? m : this.fnFor(['then', p, k], () => [let_('e', call(m, 'p')), if_(lt('e', I(0)), [NONE]), ret(this.kAt(k, 'e'))]);
    }
    if (typeof p === 'string') throw new Error('lex-family: unreachable');
    switch (p.type) {
      case 'seq':
        return p.items.length === 0 ? this.exact('', k) : this.exact(p.items[0], [...p.items.slice(1), ...k]);
      case 'alt': {
        const ms = p.items.map((it) => this.exact(it, k));
        return this.fnFor(['alt', p, k], () => firstUnitAlts(p.items.map((it): TokenPattern => ({ type: 'seq', items: [it, ...k] })), ms));
      }
      case 'lookahead': {
        const m = this.exact(p.body);
        const rest = k.length ? this.exact(k[0], k.slice(1)) : null;
        return this.fnFor(['look', p, k], () => [let_('r', call(m, 'p')), if_(p.negate ? ge('r', I(0)) : lt('r', I(0)), [NONE]), ret(rest ? call(rest, 'p') : x('p'))]);
      }
      case 'repeat': return this.exactRepeat(p, k, c);
      default: throw new Error(`lex-family: pattern '${p.type}' unsupported`);
    }
  }

  private exactRepeat(p: Extract<TokenPattern, { type: 'repeat' }>, k: TokenPattern[], c: ReturnType<typeof contOf>): string {
    const b = info(p.body);
    const where = `repeat of ${JSON.stringify(p.body).slice(0, 80)}`;
    if (b.nullable) throw new Error(`lex-family: a ${where} that can match empty, where the pattern must back up into it`);
    if (p.min > 0) return this.exact(p.body, [{ ...p, min: p.min - 1, max: p.max === undefined ? undefined : p.max - 1 }, ...k]);
    if (p.max === 0) return this.exact('', k);
    const m = this.exact(p.body);
    const counted = p.max !== undefined;
    const capped = counted ? [if_(ge('n', I(p.max!)), [BREAK])] : [];
    if (!p.greedy) {
      // Lazy: the continuation first, one more repeat only when it fails.
      if (!oneChar(p.body) && !oneEnd(p.body)) throw new Error(`lex-family: a lazy ${where} whose body can end in more than one place`);
      return this.fnFor(['lazy', p, k], () => [
        let_('q', 'p'), let_('n', I(0)),
        while_({ k: 'bool', v: true }, [
          let_('r', this.kAt(k, 'q')), if_(ge('r', I(0)), [ret('r')]),
          ...(counted ? [if_(ge('n', I(p.max!)), [NONE])] : []),
          let_('e', call(m, 'q')), if_(le('e', 'q'), [NONE]), set('q', 'e'), set('n', add('n', I(1))),
        ]),
        // (no statement after the loop: it ends only by a return, and Rust refuses an unreachable one)
      ]);
    }
    // Every repeat ends where the body cannot go on, and only that end can let the rest match.
    if (oneEnd(p.body) && exitsWhereBodyStops(p.body, c)) {
      return this.fnFor(['run', p, k], () => [
        let_('q', 'p'), let_('n', I(0)), let_('r', call(m, 'q')),
        while_(and(ge('r', I(0)), ne('r', 'q')), [set('q', 'r'), set('n', add('n', I(1))), ...capped, set('r', call(m, 'q'))]),
        ret(this.kAt(k, 'q')),
      ]);
    }
    // A body of one width: the repeats end that far apart; try the rest from the most.
    const w = width(p.body);
    if (w !== null) {
      return this.fnFor(['back', p, k], () => [
        let_('q', 'p'), let_('n', I(0)), let_('r', call(m, 'q')),
        while_(ge('r', I(0)), [set('q', 'r'), set('n', add('n', I(1))), ...capped, set('r', call(m, 'q'))]),
        while_(ge('q', 'p'), [set('r', this.kAt(k, 'q')), if_(ge('r', I(0)), [ret('r')]), set('q', sub('q', w))]),
        NONE,
      ]);
    }
    // A bounded repeat: one more repeat, else the rest.
    if (counted) return this.exact({ type: 'alt', items: [{ type: 'seq', items: [p.body, { ...p, max: p.max! - 1 }] }, ''] }, k);
    // A body that ends in one place from each start: the only choice is how many repeats, so the
    // start of each is kept and the rest is tried from the most repeats back to none.
    if (oneEnd(p.body)) {
      return this.fnFor(['stack', p, k], () => [
        { k: 'let', name: 'ends', ty: 'ints', init: { k: 'newList', ty: 'ints' } },
        let_('q', 'p'), let_('r', call(m, 'q')),
        while_(ge('r', I(0)), [{ k: 'push', list: 'ends', e: x('q') }, set('q', 'r'), set('r', call(m, 'q'))]),
        let_('i', len('ends')),
        while_(T, [
          set('r', this.kAt(k, 'q')), if_(ge('r', I(0)), [ret('r')]),
          if_(eq('i', I(0)), [BREAK]),
          set('i', sub('i', I(1))), set('q', { k: 'at', list: x('ends'), i: x('i') }),
        ]),
        NONE,
      ]);
    }
    throw new Error(`lex-family: a ${where} the pattern must back up into, whose matches are not all one width and whose body can end in more than one place`);
  }

  private kAt(k: TokenPattern[], at: string): Expr {
    return k.length === 0 ? x(at) : call(this.exact(k[0], k.slice(1)), at);
  }

  private fnFor(key: unknown[], body: () => Stmt[]): string {
    const id = JSON.stringify(key);
    const known = this.pats.get(id);
    if (known) return known;
    const b = body();
    const name = `lexMatch${this.pats.size}`;
    this.pats.set(id, name);
    this.fns.push(sig(name, 'A token-pattern matcher followed by the rest of its pattern: the position after both, or -1.', b));
    return name;
  }

  // A template literal's text from p (after its opener or a hole's closer) to the delimiter that
  // ends it: the position of that `interpOpen` or closing `open`, -1 when the source ends first,
  // or -2 - q when `strict` and the backslash at q begins no well-formed escape. A backslash
  // otherwise takes the next character.
  tplSpan(t: { open: string; interpOpen: string; escapeValid: TokenPattern | null }): Fn {
    const strict = tplSpanStrict(t);
    const esc = t.escapeValid === null ? null : this.exact(t.escapeValid);
    const skip = set('q', add('q', I(2)));
    const escape = esc === null ? [skip] : [if_('strict', [
      let_('e', call(esc, 'q')),
      if_(lt('e', I(0)), [ret(sub(I(-2), 'q'))]),
      set('q', 'e'),
    ], [skip])];
    return {
      name: TPL_SPAN,
      doc: 'A template span: the position of the delimiter ending it, -1 when unterminated, -2 - q for a malformed escape at q (strict).',
      params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }, ...(strict ? [{ name: 'strict', ty: 'bool' as const }] : [])],
      ret: ['int'],
      body: [
        let_('q', 'p'),
        while_(lt('q', len('s')), [
          if_(hasAt('q', t.interpOpen), [ret('q')]),
          if_(eq(code('q'), I(92)), escape, [
            if_(hasAt('q', t.open), [ret('q')]),
            set('q', add('q', I(1))),
          ]),
        ]),
        NONE,
      ],
    };
  }

  // A pattern that begins with a choice, at p: the first units after which an attempt reads on only at some second units
  // (continuesAt), and at another one has read two units. Without it the run below answers for a `.` of `a.b.c` (which may
  // begin a number) with the end of the whole chain, for every `.` of it: the square of the chain's length.
  private secondStops(p: TokenPattern): Stmt[] {
    const bySecond = new Map<string, { second: CSet; first: CSet }>();
    for (let c = 0; c < 128; c++) {
      if (intersect(info(p).first, [[c, c]]).length === 0) continue;
      const second = continuesAt(p, c);
      if (intersect(second, complement([[0, 127]])).length > 0) continue;
      const key = JSON.stringify(second);
      bySecond.set(key, { second, first: union(bySecond.get(key)?.first ?? [], [[c, c]]) });
    }
    if (bySecond.size === 0) return [];
    const stop = ret(add('p', I(2)));
    return [if_(lt('p', len('s')), [let_('c0', code('p')), ...[...bySecond.values()].map(({ second, first }) => if_(inRanges('c0', first), second.length === 0 ? [stop]
      : [if_(ge(add('p', I(1)), len('s')), [stop]), if_(not(inRanges(code(add('p', I(1))), second)), [stop])]))])];
  }

  // The exclusive end of what a failed attempt of t at p read (tokLook: its failRead is more than
  // a few units). The fixed leading items of the pattern are walked as the matcher took them, so
  // an attempt that failed among them reports only what it read there; past them, the attempt
  // read at most up to and including the first unit no path can go past, or the end of the source.
  // `walk` (the relex's look plan): a read a line feed does not bound is followed state by state instead (lineWalk).
  readEnd(t: LexTok, walk: ReadWalk | null = null): Fn {
    const name = readEndName(t.name);
    const end1 = add(len('s'), I(1));
    const doc = `${t.name}: where what a failed attempt at p read ends.`;
    const mk = (body: Stmt[]): Fn => ({ ...sig(name, doc, [if_(lt('p', I(0)), [ret(I(0))]), ...body]), cold: true });
    switch (t.kind) {
      case 'string': return mk([if_(and(lt('p', len('s')), eq(code('p'), I(t.delim.charCodeAt(0)))), [ret(end1)]), ret(add('p', I(1)))]);
      case 'block': return mk([if_(hasAt('p', t.open), [ret(end1)]), ret(add('p', litLen(t.open)))]);
      case 'line': return mk([ret(add('p', litLen(t.prefix)))]);
      case 'run': return mk([ret(add('p', I(1)))]);
      case 'runBail': case 'pattern': {
        if (walk !== null) return mk(this.walkReads(walk));
        const items = typeof t.pattern !== 'string' && t.pattern.type === 'seq' ? t.pattern.items : [t.pattern];
        const body: Stmt[] = [let_('q', 'p')];
        let k = 0;
        for (; k < items.length; k++) {
          const it = items[k]!;
          if (typeof it === 'string' && it !== '') {
            body.push(if_(not(hasAt('q', it)), [ret(add('q', litLen(it)))]), set('q', add('q', litLen(it))));
          } else if (typeof it !== 'string' && it.type === 'charClass' && !farClass(it.items) && classParts(it.items).wide.length === 0 && !it.negate) {
            body.push(if_(ge('q', len('s')), [ret(add('q', I(1)))]), if_(not(inRanges(code('q'), classParts(it.items).narrow)), [ret(add('q', I(1)))]), set('q', add('q', I(1))));
          } else break;
        }
        if (k === 0 && t.kind === 'pattern') body.push(...this.secondStops(t.pattern));
        const ex = examinedUnits({ type: 'seq', items: items.slice(k) });
        const stop = intersect(complement(ex), [[0, 0xffff]]);
        const stopUnits = stop.flatMap(([a, b]) => (b - a < 8 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : [-1]));
        if (stop.length === 0 && k === 0) return mk([ret(end1)]);
        if (stop.length === 0) {
          // the read runs to the end: the advance past the last prefix item is never read
          const last = body.pop();
          if (last?.k !== 'set' || last.name !== 'q') throw new Error(`lex-family: ${name}: expected the advance of q last`);
          body.push(ret(end1));
        }
        else if (stopUnits.length <= 4 && stopUnits.every((c) => c >= 0 && (c < 0xd800 || c > 0xdfff))) body.push(ret(add(this.findAny('q', stopUnits), I(1))));
        else {
          // The run of the units it can pass: an ASCII unit by its table (one per distinct set, shared
          // by the tokens that read alike), a unit beyond ASCII only when some path can take one
          // (each of its units is >= 128).
          const ascii = intersect(ex, [[0, 127]]), wide = intersect(ex, [[128, 0x10ffff]]).length > 0;
          const units = this.unitSet(ascii);
          body.push(
            while_(lt('q', len('s')), [
              let_('c', code('q')),
              if_(not(wide ? or(inSet(units, 'c'), ge('c', I(128))) : inSet(units, 'c')), [BREAK]),
              set('q', add('q', I(1))),
            ]),
            ret(add('q', I(1))),
          );
        }
        return mk(body);
      }
    }
  }

  // Where the reads of `w` (lex-match-plan.ts readWalk) from p end: one past the first unit no state goes on after.
  private walkReads(w: ReadWalk): Stmt[] {
    const many = w.rows.length > 1;
    type Out = { set: CSet; wide: boolean; to: number };
    const test = (e: Out): Expr => {
      const t = e.set.length > 2 ? inSet(this.unitSet(e.set), 'c') : inRanges('c', e.set);
      return !e.wide ? t : e.set.length ? or(t, ge('c', I(128))) : ge('c', I(128));
    };
    const states = w.rows.map((row, s): Stmt[] => {
      const taken = row.reduce((a, e) => union(a, e.set), [] as CSet);
      // every unit has one outcome: a state, or the end of the read; the one with the longest test is the rest
      const outs: Out[] = [...row, { set: intersect(complement(taken), [[0, 127]]), wide: !row.some((e) => e.wide), to: -1 }].filter((e) => e.set.length > 0 || e.wide);
      const cost = (e: Out): number => e.set.length + (e.wide ? 1 : 0);
      const last = outs.reduce((a, e) => (cost(e) > cost(a) ? e : a)), self = outs.find((e) => e.to === s);
      const go = (e: Out): Stmt[] => (e.to < 0 ? [BREAK] : e === self ? [] : [set('st', I(e.to))]);
      const tail = self && last !== self ? [if_(not(test(self)), go(last))] : go(last);
      return outs.filter((e) => e !== last && e !== self).reduceRight<Stmt[]>((rest, e) => [if_(test(e), go(e), rest.length ? rest : undefined)], tail);
    });
    return [
      let_('q', 'p'),
      ...(many ? [let_('st', I(0))] : []),
      while_(lt('q', len('s')), [
        let_('c', code('q')),
        ...(many ? states.reduceRight<Stmt[]>((rest, body, s) => (s === states.length - 1 ? body : [if_(eq('st', I(s)), body, rest)]), []) : states[0]!),
        set('q', add('q', I(1))),
      ]),
      ret(add('q', I(1))),
    ];
  }

  // Where the attempts that decided the end p of a match of t read to.
  readOver(t: LexTok, walk: ReadWalk): Fn {
    return { ...sig(readOverName(t.name), `${t.name}: where what decided the end p of a match read ends.`, [if_(lt('p', I(0)), [ret(I(0))]), ...this.walkReads(walk)]), cold: true };
  }

  // A pattern match that consumed nothing is no token. An identifier's pattern match is checked
  // for its escapes: the match and the check are one cold function of the token (`escScan`), so the
  // scanner, which the dispatch loop inlines, keeps the shape of a plain pattern call.
  private nonEmpty(m: string): Stmt[] {
    return this.esc === null ? [let_('e', call(m, 'p')), if_(gt('e', 'p'), [ret('e')]), NONE] : [ret(call(this.escScan(m), 'p'))];
  }
  // The same after a run that stopped at a bail character (e is already bound).
  private fallback(m: string): Stmt[] {
    return this.esc === null ? [set('e', call(m, 'p')), if_(gt('e', 'p'), [ret('e')]), NONE] : [ret(call(this.escScan(m), 'p'))];
  }
  // The identifier prefix of the token being scanned (null: not identifier-like), and its name.
  private esc: string | null = null;
  private escTok = '';
  // Whether a scanner calls IDENT_ESC (escScan): the function is pushed only then.
  escCalled = false;
  // A prefixed identifier (`#name`) whose pattern does not match: the prefix then a Unicode
  // IdentifierName (`#℘`), as the interpreter's prefixed fallback (lexer.ts), which it takes
  // where no token matches; here it is taken in the token's own scanner, before the dispatch tries
  // a later candidate, so uniPrefixAlone proves that no other token or punct can match there.
  private escScan(m: string): string {
    const name = `${scannerName(this.escTok)}Esc`, q = this.esc ? add('p', litLen(this.esc)) : x('p');
    this.escCalled = true;
    if (!this.fns.some((f) => f.name === name)) {
      const uni: Stmt[] = this.esc ? [if_(hasAt('p', this.esc), [ret(call4(UNI_IDENT, 's', q))])] : [];
      const orUni = this.esc ? `; else ${this.esc} then a Unicode IdentifierName` : '';
      this.fns.push({
        name, cold: true, doc: `${this.escTok}: its token pattern's match, whose escapes must spell IdentifierName characters${orUni}.`,
        params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'],
        body: [let_('e', call(m, 'p')), if_(gt('e', 'p'), [ret(call4(IDENT_ESC, 's', q, 'e'))]), ...uni, NONE],
      });
    }
    return name;
  }

  // A negative p is no position in s. Ruling it out first also tells native compilers that every
  // index the scanner reads is non-negative, so they can drop per-character bounds checks.
  // `esc`: t's identifier prefix when it is an identifier(-like) token (see the header), else null.
  scanner(t: LexTok, esc: string | null): Fn {
    this.esc = esc;
    this.escTok = t.name;
    const f = this.scanBody(t);
    this.esc = null;
    return { ...f, body: [if_(lt('p', I(0)), [NONE]), ...f.body] };
  }

  // Whether the identifier text s[q, e) (after its prefix), as its token pattern matched it, spells
  // an IdentifierName: every `\u` escape decodes to an IdentifierStart (the first character) or an
  // IdentifierPart character. As the interpreter's lexIdentValid, which matches the decoded text,
  // a high-surrogate escape followed by a low-surrogate escape is the one character they spell.
  // Returns e; when the text is no IdentifierName, the lexer error -2 - e.
  // Cold: only a token whose pattern match went past the ASCII run calls it.
  identEsc(note: boolean): Fn {
    // The escape at i (`\uXXXX` or `\u{X...}`, as the token pattern matched it) into v; i moves
    // past it. A braced value stops growing past U+10FFFF, so it cannot overflow.
    const hex = (v: string): Stmt[] => [
      let_('d', code('i')),
      if_(ge('d', I(97)), [set('d', sub('d', I(87)))], [if_(ge('d', I(65)), [set('d', sub('d', I(55)))], [set('d', sub('d', I(48)))])]),
      if_(le(v, I(0x10ffff)), [set(v, add(shl(v, I(4)), 'd'))]),
      set('i', add('i', I(1))),
    ];
    const escape = (v: string): Stmt[] => [
      set('i', add('i', I(2))),
      let_(v, I(0)),
      if_(eq(code('i'), I(123)), [
        set('i', add('i', I(1))),
        while_(ne(code('i'), I(125)), hex(v)),
        set('i', add('i', I(1))),
      ], [let_('n', add('i', I(4))), while_(lt('i', 'n'), hex(v))]),
    ];
    const inR = (v: string, lo: number, hi: number) => and(ge(v, I(lo)), le(v, I(hi)));
    const BAD = ret(sub(I(-2), 'e'));
    return {
      name: IDENT_ESC, cold: true,
      doc: 'Whether an identifier spells its escapes as IdentifierName characters: e, else the lexer error -2 - e.',
      params: [{ name: 's', ty: 'str' }, { name: 'q', ty: 'int' }, { name: 'e', ty: 'int' }],
      ret: ['int'],
      body: [
        let_('i', 'q'),
        while_(lt('i', 'e'), [
          if_(eq(code('i'), I(92)), [
            ...(note ? [{ k: 'run', call: { k: 'call', fn: ESC_NOTE, args: [] } } as Stmt] : []),
            let_('need', I(1)),
            if_(eq('i', 'q'), [set('need', I(2))]),
            ...escape('cp'),
            if_(and(inR('cp', 0xd800, 0xdbff), and(lt('i', 'e'), eq(code('i'), I(92)))), [
              ...escape('lo'),
              if_(inR('lo', 0xdc00, 0xdfff), [set('cp', add(add(I(0x10000), shl(sub('cp', I(0xd800)), I(10))), sub('lo', I(0xdc00))))]),
            ]),
            if_(or(inR('cp', 0xd800, 0xdfff), gt('cp', I(0x10ffff))), [BAD]),
            if_(lt({ k: 'call', fn: UNI_CLASS, args: [x('cp')] }, 'need'), [BAD]),
          ], [set('i', add('i', I(1)))]),
        ]),
        ret('e'),
      ],
    };
  }

  private scanBody(t: LexTok): Fn {
    const name = scannerName(t.name);
    const first = (rs: CodeRange[], then: Stmt[]): Stmt[] => [if_(ge('p', len('s')), [NONE]), let_('c', code('p')), if_(not(inRanges('c', rs)), [NONE]), ...then];
    switch (t.kind) {
      case 'run':
        return sig(name, `${t.name}: a first character, then a run of continue characters.`, first(t.first, [
          let_('e', add('p', I(1))),
          while_(lt('e', len('s')), [let_('d', code('e')), if_(not(inRanges('d', t.cont)), [BREAK]), set('e', add('e', I(1)))]),
          ret('e'),
        ]));
      case 'runBail': {
        const m = this.exact(t.pattern);
        // A run that may not stop at a non-ASCII character goes to the matcher alone.
        if (t.cont.some(([, hi]) => hi > 127)) return sig(name, `${t.name} is scanned by its token pattern alone.`, this.nonEmpty(m));
        const tag = ident(t.name);
        const fs = this.charSet(`lexFirst${tag}`, t.first), cs = this.charSet(`lexCont${tag}`, t.cont);
        const bails = (v: string, bs: number[], nonAscii: boolean): Expr => any([...bs.map((b) => eq(v, I(b))), ...(nonAscii ? [ge(v, I(128))] : [])]);
        const head = [...new Set([...t.bail, ...t.headBail])].sort((a, b) => a - b);
        return sig(name, `${t.name}: an ASCII run while no bail character stops it, else the token pattern.`, [
          if_(ge('p', len('s')), [NONE]),
          let_('c', code('p')),
          if_(inSet(fs, 'c'), [
            let_('e', this.runEnd(cs, add('p', I(1)))),
            if_(ge('e', len('s')), [ret('e')]),
            let_('d', code('e')),
            if_(not(bails('d', t.bail, t.bailNonAscii)), [ret('e')]),
            ...this.fallback(m),
          ]),
          if_(bails('c', head, t.bailNonAscii || t.headBailNonAscii), this.nonEmpty(m)),
          NONE,
        ]);
      }
      case 'string': {
        const d = t.delim.charCodeAt(0);
        return sig(name, `${t.name}: ${t.delim}..${t.delim}, a backslash escaping the next character.`, [
          if_(ge('p', len('s')), [NONE]),
          if_(ne(code('p'), I(d)), [NONE]),
          let_('e', add('p', I(1))),
          while_(lt('e', len('s')), [
            let_('c', code('e')),
            if_(eq('c', I(92)), [set('e', add('e', I(2)))], [if_(eq('c', I(d)), [ret(add('e', I(1)))]), set('e', add('e', I(1)))]),
          ]),
          NONE,
        ]);
      }
      case 'line':
        return sig(name, `${t.name}: ${t.prefix}, then up to its first stop.`, [
          if_(not(hasAt('p', t.prefix)), [NONE]),
          ret(this.findAny(add('p', litLen(t.prefix)), t.stops)),
        ]);
      case 'block': {
        const guard = t.guard === null ? [] : [let_('g', call(this.exact(t.guard), 'e')), if_(lt('g', I(0)), [NONE])];
        return sig(name, `${t.name} runs from ${t.open}${t.guard === null ? '' : ' (where its guard holds)'} to the first ${t.close} after it.`, [
          if_(not(hasAt('p', t.open)), [NONE]),
          let_('e', add('p', litLen(t.open))),
          ...guard,
          set('e', this.find('e', t.close)),
          if_(ge('e', len('s')), [NONE]),
          ret(add('e', litLen(t.close))),
        ]);
      }
      case 'pattern':
        return sig(name, `${t.name} is scanned by its token pattern.`, this.nonEmpty(this.exact(t.pattern)));
    }
  }
}

// ── What a token's decision reads past its own end (the relex window's lookahead plan) ──
//
// A token is decided by its own match and by the failed attempts, at its start, of the candidates
// its dispatch arm tries before its own. The relex window (src/ir/relex-family.ts) may keep a token
// before an edit only if nothing that decided it read the edited text. Every read within the
// token's end + 1 is covered by the window's margin; this plan names the reads that can go
// further, from each token's shape (src/grammar/lex-match-plan.ts for a pattern):
// - `failRead`: the most units a failed attempt reads from the token's start (-1: cannot fail);
// - `over`: the most units a successful match reads at or after its end;
// - `trig`: the units at the end at which a match can read more than one unit past it;
// - `examined`: the units any attempt can read and go past (a read stops at the first unit
//   outside it, which it reads).
export type TokLook = { failRead: number; over: number; trig: CSet; examined: CSet };
const ranges = (rs: CodeRange[]): CSet => union(rs.map(([a, b]) => [a, b]), []);
const litUnits = (s: string): CSet => union([...s].map((c) => [c.charCodeAt(0), c.charCodeAt(0)]), []);
export function tokLook(t: LexTok): TokLook {
  const pat = (p: TokenPattern, fast: number): TokLook => ({
    failRead: Math.max(fast, failRead(p)), over: Math.max(fast, overRead(p)), trig: overTrigger(p), examined: examinedUnits(p),
  });
  switch (t.kind) {
    case 'run': return { failRead: 1, over: 1, trig: [], examined: union(ranges(t.first), ranges(t.cont)) };
    // The ASCII run reads the unit it stops at; a bail goes to the pattern.
    case 'runBail': { const l = pat(t.pattern, 1); return { ...l, examined: union(l.examined, union(ranges(t.first), ranges(t.cont))) }; }
    // Unterminated, it reads to the end of the source; a match ends at its closing delimiter.
    case 'string': return { failRead: Infinity, over: 0, trig: [], examined: ALL };
    case 'block': return { failRead: Infinity, over: 0, trig: [], examined: ALL };
    // After its prefix it cannot fail: it ends at its first stop or the end, which it reads.
    case 'line': return { failRead: t.prefix.length, over: 1, trig: [], examined: union(litUnits(t.prefix), complement(t.stops.map((c) => [c, c]))) };
    case 'pattern': return pat(t.pattern, 0);
  }
}

// A failed attempt that reads more than this many units from the token's start may read past the
// end + 1 of the token decided after it (which takes at least one unit).
const FREE_FAIL = 3;
// A match that reads more than this many units at or after its end may read past end + 1.
const FREE_OVER = 2;

export const readEndName = (tok: string): string => `lexReadEnd${ident(tok)}`;
// What a failed attempt of t reads to: its read-end routine, or, for a line comment, which fails in its prefix, the prefix.
export type ReadEnd = { fn: string } | { lit: string };
const readOverName = (tok: string): string => `lexReadOver${ident(tok)}`;
// The units a token's reads can pass bound a read by its line where a line feed is none of them. Where it is one (a value
// whose quoted part may hold an escaped line end, a name looked at up to the end of its line), reading on through that set
// runs to the end of the file from any such token, and every edit would lex from the file's first one: the read is followed
// state by state. Null: the set does.
const walks = new WeakMap<object, Map<string, ReadWalk | null>>();
export function lineWalk(t: LexTok, from: 'start' | 'end'): ReadWalk | null {
  if ((t.kind !== 'pattern' && t.kind !== 'runBail') || typeof t.pattern === 'string') return null;
  const known = walks.get(t.pattern) ?? new Map<string, ReadWalk | null>();
  walks.set(t.pattern, known);
  if (!known.has(from)) known.set(from, intersect(examinedUnits(t.pattern), [[10, 10]]).length > 0 ? readWalk(t.pattern, from) : null);
  return known.get(from)!;
}
const readEndOf = (t: LexTok): ReadEnd => (t.kind === 'line' ? { lit: t.prefix } : { fn: readEndName(t.name) });

/** The relex window's lookahead plan of a grammar's lexer.
 *  `arms`: each dispatch arm (its ASCII first units; `null` for a non-ASCII first unit) in which
 *  a candidate whose failed attempt can read past the decided token's end + 1 is tried before
 *  another candidate: its candidates in order up to the last such one (`tok` null for
 *  punctuation), that one with the name of its read-end routine, of the source and a position, (the exclusive
 *  end of what its failed attempt at p read), or with the literal it reads at most from p. `over`: the tokens whose match can read past their
 *  end + 1 (`fn`: the routine that says where to, of the source and the end; null: through the units `examined` from one of
 *  `trig`). `reach`: every unit any of those reads can go past.
 *  With `total`, the plan of the total lexer (the emit option `recovery`): its arms are tried in its own
 *  order, the scanned tokens, then the unterminated forms (`open`: a token of the kind `tok`, flagged, made
 *  where that kind's own scan failed), then the punctuation; and every arm ends in a token (the character
 *  no token begins with), so a failed attempt decides a token wherever it is in its arm. */
export type LookPlan = {
  arms: { units: number[] | null; cands: { tok: string | null; open: boolean; readEnd: ReadEnd | null }[] }[];
  over: { tok: string; trig: CSet; examined: CSet; fn: string | null }[];
  reach: CSet;
  // (total) the kinds with an unterminated form
  opens: string[];
};
// An unterminated form's scan (lexScanFamily(ir, true)), as a token whose read bounds tokLook and readEnd take.
const openTok = (t: LexTok): LexTok => ({ kind: 'pattern', name: `${t.name}_open`, pattern: openForm(t)!, skip: t.skip });
const lookPlans = new WeakMap<ParserIR, LookPlan>();
const totalLookPlans = new WeakMap<ParserIR, LookPlan>();
export function lexLookPlan(ir: ParserIR, total = false): LookPlan {
  const cache = total ? totalLookPlans : lookPlans;
  const known = cache.get(ir);
  if (known) return known;
  const plan: LookPlan = { arms: [], over: [], reach: [], opens: [] };
  cache.set(ir, plan);
  // Only the windowed relex keeps tokens before an edit (an indent grammar's has a rule of its own: indentRelexPlan).
  if (!relexMode(ir).window || ir.indent) return plan;
  const toks = scannedTokens(ir);
  const opens = total ? openScans(ir) : [], cut = new Set(total ? quoteToks(ir) : []);
  plan.opens = opens.map((t) => t.name);
  // The candidate order of every target's dispatch: the scanned tokens, (a total lex) the unterminated forms,
  // then the punctuation (target-*.ts buildLexCandidates).
  const cands: LexTok[] = [...toks, ...opens.map(openTok)];
  const looks = cands.map(tokLook);
  const firsts = [...cands.map(lexTokFirstBytes), ...ir.puncts.map(punctFirstBytes)];
  const { arms, fallbackIndices } = buildLexDispatchPlan(firsts);
  // (a quoted value that a total lex may end early, cutQuotes, always gives a token, and relexCutsHold asks again how far it goes)
  let reachSet: CSet = [];
  // A failed candidate decides a token only if another one may still match after it: a later
  // candidate of the arm, or, for a non-ASCII unit, the Unicode identifier fallback; in a total lex
  // always (the character no token begins with is a token).
  const armOf = (units: number[] | null, idx: number[], after: boolean): void => {
    const noted = idx.map((i, k) => i < cands.length && looks[i]!.failRead > FREE_FAIL && !cut.has(cands[i]!.name) && (k < idx.length - 1 || after || total));
    const lastNoted = noted.lastIndexOf(true);
    if (lastNoted < 0) return;
    plan.arms.push({
      units,
      cands: idx.slice(0, lastNoted + 1).map((i, k) => (i < toks.length ? { tok: toks[i]!.name, open: false, readEnd: noted[k] ? readEndOf(toks[i]!) : null }
        : i < cands.length ? { tok: opens[i - toks.length]!.name, open: true, readEnd: noted[k] ? { fn: readEndName(cands[i]!.name) } : null }
        : { tok: null, open: false, readEnd: null })),
    });
    for (let k = 0; k <= lastNoted; k++) if (noted[k]) { const w = lineWalk(cands[idx[k]!]!, 'start'); reachSet = union(reachSet, w ? walkPasses(w) : looks[idx[k]!]!.examined); }
  };
  for (const a of arms) armOf(a.bytes, a.indices, false);
  armOf(null, fallbackIndices, !!ir.identToken);
  // An unterminated token's own match is not checked (plan.over holds the scanned tokens' matches): its form
  // is its kind's pattern without the closer (openForm), so its scan reads nothing that its kind's failed
  // scan before it, checked in the same arm, does not read. Proved here for the reads that may pass its end + 1.
  for (const t of opens) {
    const o = tokLook(openTok(t)), k = tokLook(t);
    if (o.over > FREE_OVER && o.trig.length > 0 && (k.failRead <= FREE_FAIL || intersect(o.examined, complement(k.examined)).length > 0)) {
      throw new Error(`lex-family: ${t.name}'s unterminated form can read past its end + 1 where ${t.name}'s failed scan does not; the total relex does not check that read`);
    }
  }
  toks.forEach((t, i) => {
    const l = looks[i]!;
    if (l.over <= FREE_OVER || l.trig.length === 0) return;
    const walk = lineWalk(t, 'end');
    if (walk !== null && walk.rows[0]!.length === 0) return;   // nothing is read on after the unit at the end
    plan.over.push({ tok: t.name, trig: l.trig, examined: l.examined, fn: walk ? readOverName(t.name) : null });
    reachSet = union(reachSet, walk ? walkPasses(walk) : l.examined);
  });
  plan.reach = reachSet;
  return plan;
}

/** What the lexer asks before it tries skip token t, where t is gated (ParserIR.gates); null: nothing. In this order: `next`, the
 *  second unit of the literal `lit` t begins with (null: none), which hardly any token that begins with the same unit has, so that
 *  it pays one comparison and no call (the scanner reads the literal whole); the goal word's test (`mask` 0: none); `first`: a line
 *  break before it since the last token, or no token yet. The walk of a gap (gapTries) asks nothing: what begins so in a gap is the
 *  comment, else it were a token. */
export function tokenAsks(ir: Pick<ParserIR, 'gates'>, t: LexTok): { lit: string | null; next: number | null; mask: number; val: number; first: boolean } | null {
  const g = ir.gates?.[t.name];
  if (g === undefined) return null;
  const lit = t.kind === 'line' ? t.prefix : t.kind === 'block' ? t.open : null, next = lit !== null && /^[\0-\x7f]{2}/.test(lit) ? lit.charCodeAt(1) : null;
  return { lit, next, ...g };
}

// The scanned tokens: every lexer token except the template token, which the target's template
// state machine scans, and an element region's own tokens, which only its frames scan.
export function scannedTokens(ir: Pick<ParserIR, 'tokens' | 'tpl'> & { elements?: ElementPlan | null }): LexTok[] {
  const region = new Set(elementTokens(ir.elements ?? null));
  return ir.tokens.filter((t) => t.name !== ir.tpl?.token && !region.has(t.name));
}

// The literals a token of `t` can be: those of `lits` its text may equal, by the token's shape (a
// superset). An empty list proves the token's literal id is 0 whatever its text, so a lexer records
// 0 for it without looking its text up. An identifier(-prefixed) token's text may go on past its
// pattern with non-ASCII ID_Continue characters, so a literal with a non-ASCII character is kept.
export function tokenLiterals(ir: Pick<ParserIR, 'identToken' | 'identLike'>, t: LexTok, lits: readonly string[]): string[] {
  const ext = t.name === ir.identToken || ir.identLike.includes(t.name);
  const wide = (l: string) => [...l].some((c) => !oneUnit(c) || c.charCodeAt(0) > 127);
  const inR = (rs: CodeRange[], c: number) => rs.some(([lo, hi]) => c >= lo && c <= hi);
  const span = (l: string, open: string, close: string) => l.length >= open.length + close.length && l.startsWith(open) && l.endsWith(close);
  const may = (l: string): boolean => {
    if (ext && wide(l)) return true;
    switch (t.kind) {
      case 'run': return wide(l) || (l.length > 0 && inR(t.first, l.charCodeAt(0)) && [...l.slice(1)].every((c) => inR(t.cont, c.charCodeAt(0))));
      case 'runBail': case 'pattern': return mayMatchText(t.pattern, l);
      case 'string': return span(l, t.delim, t.delim);
      case 'line': return l.startsWith(t.prefix);
      case 'block': return span(l, t.open, t.close);
    }
  };
  return lits.filter(may);
}

// The literals whose token changes the lexer's state beyond the list it is recorded in: brackets the
// regex context keeps, operators that keep whether a value was before them, the braces a template
// hole counts, the flow brackets of newline mode. null: any token may (a root region's tag names).
// A printer records a token that can be none of them with a plain push.
export function stateLiterals(ir: Pick<ParserIR, 'regexCtx' | 'tpl' | 'newlineCfg' | 'elements'>): Set<string> | null {
  if (ir.elements?.root) return null;
  return new Set([
    ...(ir.regexCtx ? [...BRACKET_PAIRS.find(([open]) => open === '(')!, ...ir.regexCtx.postfixAfterValue] : []),
    ...(ir.tpl ? [ir.tpl.braceOpen, ir.tpl.interpClose] : []),
    ...(ir.newlineCfg ? [...ir.newlineCfg.flowOpen, ...ir.newlineCfg.flowClose] : []),
  ]);
}
export function changesState(ir: Parameters<typeof stateLiterals>[0], lits: readonly string[]): boolean {
  const st = stateLiterals(ir);
  return st === null || lits.some((l) => st.has(l));
}

// THE LITERAL-ID RULE, for every grammar and lexer mode (the interpreter's matchLiteral,
// interpreter.ts): a punctuation literal matches a punctuation token alone, a keyword literal a
// named token alone. The parsers match a literal by its id, so a NAMED token carries the id of its
// text only when that text is a keyword literal, and 0 otherwise: a plain scalar `-`, a text token
// `=`, a key `:` are not the punctuation. These are the literals a lexer looks a named token's text
// up among (every target's lexer, through SharedAlgorithms.tokenLiterals, and the indent lexer):
// tokenLiterals' keywords. A target's table holds the signs too, so where a token that can be a
// keyword can also be spelled like a sign (signLiterals: free text `if` and `=`), the lexer keeps a
// keyword's id alone (an id below LexIdPlan.kwLid is a sign's).
export function lexerLiterals(ir: Pick<ParserIR, 'identToken' | 'identLike'>, t: LexTok, lits: readonly string[]): string[] {
  return tokenLiterals(ir, t, lits).filter(isKeywordLiteral);
}
export function signLiterals(ir: Pick<ParserIR, 'identToken' | 'identLike'>, t: LexTok, lits: readonly string[]): string[] {
  return tokenLiterals(ir, t, lits).filter((l) => !isKeywordLiteral(l));
}

// The line terminators (ECMAScript LineTerminator: LF, CR, U+2028, U+2029), as code units.
const LINE_TERMS = [10, 13, 0x2028, 0x2029];
// Whether a token of `t` may hold a line terminator, by the characters its shape can consume (a
// superset, as tokenLiterals). false proves that no token of t holds one: a lexer that skips such a
// token (a line comment, a triple-slash directive, a hashbang: each stops before the line's end)
// records no newline for it, without reading its text. A lexer reads a skipped token's text for a
// line terminator only where this is true. (An identifier's non-ASCII extension adds ID_Continue
// characters only, none of them a line terminator.)
export const mayHoldLineTerm = (t: LexTok): boolean => mayHold(t, LINE_TERMS);
// Whether a token of `t` may hold one of the units.
function mayHold(t: LexTok, units: number[]): boolean {
  const chars = ((): CSet => {
    switch (t.kind) {
      case 'run': return union(t.first, t.cont);
      case 'runBail': case 'pattern': return info(t.pattern).chars;
      case 'line': return union(info(t.prefix).chars, complement(t.stops.map((c): [number, number] => [c, c])));
      // a body that takes any character (a block's), or one after a backslash (a string's)
      case 'string': case 'block': return ALL;
    }
  })();
  return intersect(chars, units.map((c): [number, number] => [c, c])).length > 0;
}
// Whether t's scanner reads the escapes of an identifier (LexScan.escScan), and so may refuse one (the lexer error -2 - e): an identifier whose
// pattern can hold a backslash; a prefixed one always (the prefix before a Unicode name is its scanner's too). None in an indent grammar: such a
// pattern is refused there, and the names beyond ASCII are the shared lexer's (indent-family.ts).
export const readsEscapes = (ir: Pick<ParserIR, 'identLike' | 'identPrefix' | 'indent'>, t: LexTok): boolean =>
  !ir.indent && ir.identLike.includes(t.name) && (!!ir.identPrefix[t.name] || mayHold(t, [92]));
// Whether a lexer of ir reads some skipped text for a line terminator, so that it prints the read:
// a scanned skip token that may hold one (its unterminated form, a block's, too), a skipped text
// token of an element region (a comment in text) or a tag's whitespace (ElementPlan.tagBlank).
export const readsSkippedLineTerms = (ir: ParserIR): boolean =>
  scannedTokens(ir).some((t) => t.skip && mayHoldLineTerm(t)) || elementSkipsText(ir) || !!ir.elements?.tagBlank;

// The literals each piece of a template literal can be, by its delimiters (a superset, as
// tokenLiterals): the whole literal and the head run from the opener, the middle and the tail
// from a hole's closer; the whole literal and the tail end at the opener, the head and the middle
// at a hole's opener.
export function templateLiterals(ir: Pick<ParserIR, 'tpl'>, lits: readonly string[]): { whole: string[]; head: string[]; middle: string[]; tail: string[] } {
  const t = ir.tpl;
  if (!t) return { whole: [], head: [], middle: [], tail: [] };
  const span = (open: string, close: string) => lits.filter((l) => l.length >= open.length + close.length && l.startsWith(open) && l.endsWith(close));
  return { whole: span(t.open, t.open), head: span(t.open, t.interpOpen), middle: span(t.interpClose, t.interpOpen), tail: span(t.interpClose, t.open) };
}

// ---- element regions (ElementPlan; docs/REGIONS.md; the interpreter's lexer.ts is the oracle) ----
//
// A frame on the lexer's frame stack (the template-hole stack of a grammar with elements) is one
// int, low 2 bits its kind: 0 template hole and 1 element hole, each with its brace count in the
// bits above (step 4); 2 element frame, with its sub-state in bits 2-3 (0 children, 1 open tag,
// 2 close tag) and its open-element count above (step 16); 3 is free (raw text). An element
// entered from code pushes 6 (an element frame in an open tag).
export const EL_FRAME_FN = 'lexElFrame';
export const EL_OPENS_FN = 'lexElOpens';
export const EL_PLAIN_FN = 'lexElPlain';
export const EL_HEAD_FN = 'lexElHead';
export const EL_INNER_FN = 'lexElInner';
export const EL_GUESS_FN = 'lexElGuess';
export const EL_RAW_FN = 'lexElRaw', EL_RAW_ENDS_FN = 'lexElRawEnds';
// (a total lex) where a raw body ends when its close tag is not finished, and whether one ended there.
export const EL_CUT_FN = 'lexElCut', EL_CUT_AT_FN = 'lexElCutAt', EL_BLANKS_FN = 'lexElBlanks';
export const EL_TAG_START_FN = 'lexElTagStart';
export const EL_TEXT_STOP_FN = 'lexElTextStop';
export const EL_TRIVIA_FN = 'lexElTrivia';
export const EL_DIR_OPEN_FN = 'lexElDirOpen';
export const EL_DIR_CONT_FN = 'lexElDirCont';
// A root region's tests (ElementPlan.root): an open tag's void name; a closeMarker that is no token
// (before the tagClose of a raw-text open tag that ignores a self-close); a tag token's keyword id.
export const EL_VOID_FN = 'lexElVoid', EL_NO_SELF_FN = 'lexElNoSelf', EL_KW_FN = 'lexElKw';
// The root's own raw list (ElementPlan.root.raw): a root tag's end (the element count and the raw
// body it opens), the body of a raw frame EL_ROOT_RAW, and one step of the attribute condition over
// a tag's tokens (the printers walk the tag's tokens, which only they hold).
export const EL_ROOT_FN = 'lexElRoot', EL_ROOT_RAW_FN = 'lexElRootRaw', EL_ATTR_FN = 'lexElAttr';
// The root's inert elements (ElementPlan.root.inert; the interpreter's lxInertTag and lxTagEnd are the oracle):
// whether the open tag whose name begins at p carries the attribute, read as text, and where that read ended; and
// the root word after a tag of an inert element ended (the printers read the tag's name token and the token before
// its tagClose, which only they hold).
export const EL_INERT_FN = 'lexElInert', EL_INERT_END_FN = 'lexElInertEnd';

// A directive frame (an element frame in sub-state 3) with its head's paren depth d: count d + 1.
// A body is count 0 (14). The frame step's `frame` -2: pop the frame, which ended no element.
// The kid the frame step returns for a skipped text token (a comment in text): no token is pushed.
export const EL_SKIP = -1;
// What the type-parameter vetoes decide at a tagOpen at an operand position (EL_OPENS_FN).
export const EL_NOT = 0, EL_OPEN = 1;

const shr = (a: Ex, b: Ex): Expr => ({ k: 'bin', op: 'shr', a: x(a), b: x(b) });
const retN = (...es: Ex[]): Stmt => ({ k: 'return', es: es.map(x) });
// The literal at `at`, in any ASCII case.
const foldAt = (at: Ex, lit: string): Expr => and(le(add(at, litLen(lit)), len('s')), [...lit].reduce<Expr>((acc, ch, i) => {
  const c = code(add(at, I(i))), lower = ch.toLowerCase(), upper = ch.toUpperCase();
  const one = lower === upper ? eq(c, I(ch.charCodeAt(0))) : or(eq(c, I(lower.charCodeAt(0))), eq(c, I(upper.charCodeAt(0))));
  return i === 0 ? one : and(acc, one);
}, T));
// Whether the name of a raw element's close tag ends at `at` (the interpreter's rawEnd; `</title-x>` in a title is body).
const rawNameEnds = (at: Ex): Expr => call(EL_RAW_ENDS_FN, at);
const rawEndsFn = (e: ElementPlan): Fn => ({
  name: EL_RAW_ENDS_FN, doc: 'Whether the name of a raw element\'s close tag ends at p: an ASCII blank of the tag, the closeMarker or the tagClose is there.',
  params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['bool'],
  body: [ret(or(or(hasAt('p', e.tagClose), hasAt('p', e.closeMarker)), and(lt('p', len('s')),
    inRanges(code('p'), (e.tagBlank ?? ENGINE_WHITESPACE).filter(([lo]) => lo < 128).map(([lo, hi]): CodeRange => [lo, Math.min(hi, 127)])))))],
});
// q at the first `end` (tagOpen + closeMarker + the name, exact) from p on whose name ends there, or the end of the text.
const rawFind = (b: LexScan, end: string): Stmt[] => [
  let_('q', b.find('p', end)),
  while_(and(lt('q', len('s')), not(rawNameEnds(add('q', litLen(end))))), [set('q', b.find(add('q', I(1)), end))]),
];
// A raw body ends at q, where tagOpen + closeMarker (`close`), the open tag's name s[a, b) and what ends a name were found
// (or at the end of the text, read to there): (q, kid, look) with look widened over that read: behind the name as far as the
// longer of the tagClose and the closeMarker.
// (A shorter record would do no harm today, and no test finds one: no token before the end of the close tag's tagClose is a
// restart point, because all of them stand in the tag's frame.)
const rawRet = (e: ElementPlan, kid: Ex): Stmt[] => [
  let_('r', 'q'),
  if_(lt('q', len('s')), [set('r', add(add(add('q', litLen(e.tagOpen + e.closeMarker)), sub('b', 'a')), litLen([e.tagClose, e.closeMarker])))]),
  if_(gt('r', 'look'), [set('look', 'r')]),
  retN('q', kid, 'look'),
];

// ---- a raw element whose close tag is not finished (a total lex) ----
// While its close tag is typed (`</`, `</tex`, `</textarea`), or after the `>` of it was deleted, a strict lex takes the rest
// of the text into the raw body. A total lex ends the body at the CUT: of the tagOpen + closeMarker in it, the one that is most
// likely the element's close tag. The walk goes from the body's start to the element's close (then nothing is cut), or, past a
// cut, to a tag that opens an element of the same name (a close behind it is that element's), or to the end of the text.
// With k the units of the element's name that follow, a cut is (its form v)
//  3: ended: a blank or a tagOpen behind the k units, and no tagClose behind the blanks (`</`, `</tex <p>`);
//  2: run on: a word goes on where the name was left (`</texword`, k > 0), and no tagClose behind it (`</span>` is no cut of a script);
//  1: longer (a root region only): the whole name with more, and its tagClose (`</textareas>`).
// The largest k wins, then the form, then the first. A `</` in a string (`"</"`, `"</b>"`) is none of them.
// In a root region the body holds the cut close tag too, and the element ends there without a close tag (a tag that is not
// finished would take in the next one); its whole name with blanks behind is cut so too. In a region entered from code the body
// ends at the `</`, and what is behind it is the unfinished close tag any element may have (the mending lex ends it:
// mend-family.ts); a `</` alone (k = 0) is no cut there, for the parser repairs a nameless close tag worse than an open body.
// WHAT A CUT WAS COMPUTED FROM: the element's name, and the text from the body's start to the end. A total document keeps
// one over an edit behind it only when the same question, asked of the new text, has the same answer (relex-family.ts
// relexCutsHold); the token of one is flagged (lexFlagged). An element with its close, or a body that runs to the end, reads no
// further than its tokens and the look end say.
const cutFolds = (e: ElementPlan): boolean => e.rawText.some((r) => r.ignoreCase);
/** Whether a total lex of the grammar ends a raw body at an unfinished close tag. */
export const hasCut = (ir: ParserIR): boolean => {
  const e = ir.elements;
  // (a root region's own raw list is exact: beside a folded list a token would not say which of the two its name was compared by)
  return !!e && relexWindow(ir) && (e.rawText.length > 0 || !!e.root?.raw) && !(e.root?.raw && cutFolds(e));
};
/** Whether the body holds the cut close tag, and the element ends there (a root region). */
export const cutEnds = (ir: ParserIR): boolean => hasCut(ir) && !!ir.elements!.root;
/** The kinds of a raw body. */
export const rawKinds = (ir: ParserIR): string[] => [...new Set([...ir.elements!.rawText, ...(ir.elements!.root?.raw ?? [])].map((r) => r.token))];
// ---- a quoted value whose closing quote is missing (a total lex of a root region) ----
// While `class="` is typed, or with one quote too many in a tag, a strict lex takes the text up to the next quote for the value: in a
// page that is the quote that opens the value of a later attribute, and every quote behind it is then read the wrong way round. A total
// lex asks what stands behind the second quote. The value is OPEN where
//  - a name goes on right behind it (`class="a id="x"`: the value would be `"a id="`, and `x` behind it) that is no attribute with a
//    quoted value itself (`a="b"c="d"` is two), or
//  - the value ends in the assign and no blank, tagClose or selfClose follows (`class=" id=""`; `href="?q="` is whole), or
//  - there is no second quote.
// It then ends at its first line break, tagOpen or tagClose (not the one of `=>`), or in front of the first attribute with a quoted value of
// its own in it, whichever comes first (with neither in it is left whole); the blanks before that are not its own. Its token is an
// unterminated one: its own scanner ends it elsewhere (lexDiagOf).
// A value whose second quote is followed by anything else is whole, whatever it holds: `title="a > b"`, `style` over many lines.
// WHAT THE END WAS COMPUTED FROM: the text from the value's first quote to its second (none: to the end), and behind that the name, and two
// characters more. A total document asks again for each open one before an edit (relex-family.ts relexCutsHold). A whole one read no
// further than its own tag, and a relex begins before the tag the edit is in (its anchor has no open frame).
export const QUOTE_CUT_FN = 'lexQuoteCut';
/** The quoted tokens a total lex may end so, one row per quote. (A value the element frames lex, behind the assign alone, is not judged:
 *  such a grammar reads a stray quote as a name.) */
export const cutQuotes = (ir: ParserIR): { token: string; quote: string }[] => (cutEnds(ir) ? scannedTokens(ir).flatMap((t) => quoteRows(t)) : []);
/** The tokens a total lex tries in their unterminated form (openTokens): lexQuoteCut ends the others. */
export const openScans = (ir: ParserIR): LexTok[] => { const cut = new Set(quoteToks(ir)); return openTokens(ir).filter((t) => !cut.has(t.name)); };
function quoteCutFn(ir: ParserIR, b: LexScan): Fn {
  const e = ir.elements!, quotes = [...new Set(cutQuotes(ir).map((q) => q.quote))], at0 = (lit: string): number => lit.charCodeAt(0);
  const word = b.charSet('LEX_QUOTE_WORD', [[36, 36], [48, 57], [65, 90], [95, 95], [97, 122]]), attr = b.charSet('LEX_QUOTE_ATTR', [[36, 36], [45, 46], [48, 58], [65, 90], [95, 95], [97, 122]]);
  const isIn = (set: string, i: Ex): Expr => or(inSet(set, code(i)), ge(code(i), I(128))), quoteAt = (i: Ex): Expr => any(quotes.map((q) => hasAt(i, q)));
  return {
    name: QUOTE_CUT_FN,
    cold: true, doc: 'Where a total lex ends the quoted value at p, whose scanner ends it at e (-1: it finds no second quote), if it is open; -1 if it is whole.',
    params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }, { name: 'e', ty: 'int' }], ret: ['int'],
    body: [
      let_('b', len('s')),
      if_(ge('e', I(0)), [
        if_(or(eq('e', 'b'), or(le(code('e'), I(32)), eq(code('e'), I(at0(e.tagClose))))), [NONE]),
        if_(isIn(word, 'e'), [
          let_('n', 'e'),
          while_(and(lt('n', 'b'), isIn(attr, 'n')), [set('n', add('n', I(1)))]),
          if_(and(hasAt('n', ASSIGN), quoteAt(add('n', I(1)))), [NONE]),
        ], [if_(or(le(sub('e', I(2)), 'p'), or(not(hasAt(sub('e', I(2)), ASSIGN)), hasAt('e', e.closeMarker + e.tagClose))), [NONE])]),
        set('b', sub('e', I(1))),
      ]),
      let_('z', add('p', I(1))),
      while_(lt('z', 'b'), [
        let_('c', code('z')),
        if_(or(eq('c', I(10)), eq('c', I(at0(e.tagOpen)))), [BREAK]),
        if_(and(eq('c', I(at0(e.tagClose))), not(hasAt(sub('z', I(1)), ASSIGN))), [
          // (the closeMarker of a self-closing end is the tag's)
          if_(and(hasAt(sub('z', I(1)), e.closeMarker + e.tagClose), or(eq(sub('z', I(2)), 'p'), le(code(sub('z', I(2))), I(32)))), [set('z', sub('z', I(1)))]),
          BREAK,
        ]),
        if_(and(eq('c', I(at0(ASSIGN))), quoteAt(add('z', I(1)))), [
          let_('m', 'z'),
          while_(and(gt(sub('m', I(1)), 'p'), and(gt(code(sub('m', I(1))), I(32)), and(ne(code(sub('m', I(1))), I(at0(ASSIGN))), not(quoteAt(sub('m', I(1))))))), [set('m', sub('m', I(1)))]),
          if_(and(lt('m', 'z'), or(eq(sub('m', I(1)), 'p'), le(code(sub('m', I(1))), I(32)))), [set('z', 'm'), BREAK]),
        ]),
        set('z', add('z', I(1))),
      ]),
      if_(and(eq('z', 'b'), ge('e', I(0))), [NONE]),
      while_(and(gt(sub('z', I(1)), 'p'), le(code(sub('z', I(1))), I(32))), [set('z', sub('z', I(1)))]),
      ret('z'),
    ],
  };
}
/** What a relex asks of the open quote at p: where a total lex of s ends it. */
export const QUOTE_END_FN = 'lexQuoteEnd';
const quoteEndFns = (ir: ParserIR, fnOf: (name: string) => Fn): Fn[] => quoteToks(ir).map((n, i) => ({
  ...sig(QUOTE_END_FN + (i || ''), 'Where a total lex ends the quoted value at p (-1: with its scanner).', [...inlineFn(fnOf(scannerName(n)), ['s', 'p'], 'qe', UNSET), ret(call4(QUOTE_CUT_FN, 's', 'p', 'qe'))]), cold: true,
}));
/** The names of the tokens cutQuotes lists. */
export const quoteToks = (ir: ParserIR): string[] => [...new Set(cutQuotes(ir).map((q) => q.token))];
const EL_SAME_FN = 'lexElSame', EL_FOLDS_FN = 'lexElFolds';
function cutFns(e: ElementPlan, b: LexScan): Fn[] {
  const close = e.tagOpen + e.closeMarker, root = !!e.root, folds = cutFolds(e), mixed = folds && e.rawText.some((r) => !r.ignoreCase), sl = len('s');
  const blanks = (e.tagBlank ?? ENGINE_WHITESPACE).filter(([lo]) => lo < 128).map(([lo, hi]): CodeRange => [lo, Math.min(hi, 127)]);
  const WORD: CodeRange[] = [[45, 46], [48, 58], [65, 90], [95, 95], [97, 122]];   // (- . : too)
  const low = (c: string): Stmt => if_(and(ge(c, I(65)), le(c, I(90))), [set(c, add(c, I(32)))]);
  const tagsOf = (ic: boolean): string[] => e.rawText.filter((r) => r.ignoreCase === ic).flatMap((r) => r.tags);
  const named = (at: (t: string) => Expr, ts: string[]): Expr => any(ts.map((t) => and(eq(sub('b', 'a'), litLen(t)), at(t))));
  // (where every entry is folded or none is, the test is not printed)
  const fold = mixed ? [call4(EL_FOLDS_FN, 's', 'a', 'b')] : [], same = (p: Ex): Expr => call4(EL_SAME_FN, 's', 'a', 'b', p, ...(mixed ? ['fold'] : []));
  const foldLet: Stmt[] = fold.map((init) => ({ k: 'let', name: 'fold', ty: 'bool', init }));
  const params: Fn['params'] = [{ name: 's', ty: 'str' }, { name: 'a', ty: 'int' }, { name: 'b', ty: 'int' }];
  // (in any ASCII case: a few other units pass it too)
  const firstAt = (j: Ex): Expr => folds ? any([eq(code(j), 'u'), eq(add(code(j), I(32)), 'u'), eq(code(j), add('u', I(32)))]) : eq(code(j), 'u');
  // Whether the close at q may be the first cut or the element's own.
  const near = add('q', litLen(close));
  const maybe = and(lt(near, sl), root ? or(firstAt(near), inRanges(code(near), [...blanks, [e.tagOpen.charCodeAt(0), e.tagOpen.charCodeAt(0)]])) : firstAt(near));
  const look = (to: Ex): Stmt => if_(gt(to, 'look'), [set('look', to)]);
  return [...(mixed ? [{
    name: EL_FOLDS_FN, cold: true, doc: 'Whether the name s[a, b) of a raw element is compared in any ASCII case (an exact entry comes first: lexElRaw).',
    params, ret: ['bool'], body: [ret(and(named((t) => foldAt('a', t), tagsOf(true)), not(named((t) => hasAt('a', t), tagsOf(false)))))],
  } satisfies Fn] : []), {
    name: EL_SAME_FN, cold: true, doc: 'How many units of s[a, b) follow at p.',
    params: [...params, { name: 'p', ty: 'int' }, ...(mixed ? [{ name: 'fold', ty: 'bool' as const }] : [])], ret: ['int'],
    body: [
      let_('k', I(0)),
      while_(and(lt(add('a', 'k'), 'b'), lt(add('p', 'k'), sl)), [
        let_('c', code(add('a', 'k'))), let_('d', code(add('p', 'k'))),
        ...(mixed ? [if_('fold', [low('c'), low('d')])] : folds ? [low('c'), low('d')] : []),
        if_(ne('c', 'd'), [BREAK]),
        set('k', add('k', I(1))),
      ]),
      ret('k'),
    ],
  }, {
    name: EL_BLANKS_FN, cold: true, doc: 'The end of the blanks at p.',
    params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'],
    body: [let_('q', 'p'), while_(and(lt('q', sl), inRanges(code('q'), blanks)), [set('q', add('q', I(1)))]), ret('q')],
  }, {
    name: EL_CUT_FN, cold: true,
    doc: 'Where a total lex ends the raw body at p of the element named s[a, b), and the look end.',
    params: [...params, { name: 'p', ty: 'int' }, { name: 'look', ty: 'int' }], ret: ['int', 'int'],
    body: [
      ...foldLet,
      // the best cut: its rank (k * 4 + its form), where the body ends there, how far that was read
      let_('bv', I(0)), let_('be', sl), let_('bl', sl), let_('u', code('a')),
      let_('q', b.find('p', close)),
      while_(lt('q', sl), [
        while_(and(eq('bv', I(0)), and(lt('q', sl), not(maybe))), [set('q', b.find(add('q', I(1)), close))]),
        if_(ge('q', sl), [BREAK]),
        { k: 'let', name: 'shut', ty: 'bool', init: hasAt('q', close) },
        let_('j', add('q', litLen(e.tagOpen))),
        if_('shut', [set('j', add('j', litLen(e.closeMarker)))]),
        // (a tag that does not begin as the name does: no unit of it follows, which only the first cut may lack)
        if_(and(lt('j', sl), or(eq('bv', I(0)), firstAt('j'))), [
          let_('k', same('j')),
          set('j', add('j', 'k')),
          { k: 'let', name: 'whole', ty: 'bool', init: eq('k', sub('b', 'a')) },
          if_(and('whole', rawNameEnds('j')), [
            // a tag of the same name behind a cut, or the element's close
            if_(not('shut'), [BREAK]),
            let_('m', ...[root ? call(EL_BLANKS_FN, 'j') : x('j')] as [Expr]),
            look(add('m', litLen([e.tagClose, e.closeMarker]))),
            ...(root ? [if_(and(gt('m', 'j'), hasAt('m', e.tagOpen)), [set('q', 'j')])] : []),
            retN('q', 'look'),
          ]),
          if_(and('shut', root ? lt('j', sl) : and(lt('j', sl), gt('k', I(0)))), [
            let_('c', code('j')), let_('m', 'j'), let_('v', I(3)),
            if_(and(gt('k', I(0)), inRanges('c', WORD)), [
              set('v', I(2)),
              while_(and(lt('m', sl), and(not(hasAt('m', e.tagOpen)), and(not(hasAt('m', e.tagClose)), eq(call(EL_BLANKS_FN, 'm'), 'm')))), [set('m', add('m', I(1)))]),
            ], [if_(and(not(hasAt('j', e.tagOpen)), eq(call(EL_BLANKS_FN, 'j'), 'j')), [set('v', I(0))])]),
            set('m', call(EL_BLANKS_FN, 'm')),
            ...(root ? [let_('to', 'j')] : []),
            if_(hasAt('m', e.tagClose), root ? [
              if_(and('whole', eq('v', I(2))), [set('v', I(1)), set('to', add('m', litLen(e.tagClose)))], [set('v', I(0))]),
            ] : [set('v', I(0))]),
            if_(and(gt('v', I(0)), gt(add(shl('k', I(2)), 'v'), 'bv')), [set('bv', add(shl('k', I(2)), 'v')), set('be', root ? 'to' : 'q'), set('bl', add('m', I(1)))]),
          ]),
        ]),
        // (an open tag says nothing before the first cut)
        if_(gt('bv', I(0)), [set('q', b.find(add('q', I(1)), e.tagOpen))], [set('q', b.find(add('q', I(1)), close))]),
      ]),
      look('bl'),
      retN('be', 'look'),
    ],
  }, {
    name: EL_CUT_AT_FN, cold: true,
    doc: 'Whether the raw body of s[a, b) that ended at e was cut there.',
    params: [...params, { name: 'e', ty: 'int' }], ret: ['bool'],
    body: [
      if_(ge('e', sl), [ret(F)]),
      if_(not(hasAt('e', close)), [ret(T)]),
      ...foldLet,
      let_('j', add('e', litLen(close))),
      if_(not(eq(same('j'), sub('b', 'a'))), [ret(T)]),
      set('j', add('j', sub('b', 'a'))),
      ...(root ? [let_('m', call4(EL_BLANKS_FN, 's', 'j')), ret(or(not(rawNameEnds('j')), and(gt('m', 'j'), hasAt('m', e.tagOpen))))] : [ret(not(rawNameEnds('j')))]),
    ],
  }];
}

// The first units of what the frame step lexes inside a tag, where a word is not among it (JSX: a tag's names, blanks and `=`
// are the ordinary scan's): the targets ask EL_PLAIN_FN before the step, so a token it has nothing for costs one test.
// Null where the step lexes the tag's names itself (a root region: nearly every token of a tag is its own), or where one
// of its tokens may begin beyond ASCII.
export function tagUnits(ir: ParserIR): CSet | null {
  const e = ir.elements, word = ir.identToken && ir.tokens.find((t) => t.name === ir.identToken);
  if (!e || !word) return null;
  const units = new Set([e.tagClose, ...(e.selfClose ? [e.closeMarker] : []), ...(e.tagOpenInTag ? [e.tagOpen] : []), ...(e.holeOpen ? [e.holeOpen] : [])].map((l) => l.charCodeAt(0)));
  const inArm = innerInArm(e) ? e.tagInner.map((t) => t.token) : [];   // (the ordinary scan's arms try them)
  for (const name of [...e.tagTokens.filter((n) => !inArm.includes(n)), ...(e.root ? [e.root.tagName] : []), ...(e.root?.inert?.tagTokens ?? []).map((t) => t.token)]) {
    const fb = lexTokFirstBytes(ir.tokens.find((t) => t.name === name)!);
    if (!fb || fb.nonAscii) return null;
    fb.bytes.forEach((u) => units.add(u));
  }
  const all = union([...units].map((u) => [u, u]), e.tagBlank ?? []);
  const ws = lexTokFirstBytes(word)?.bytes ?? [];
  return ws.length > 0 && ws.every((u) => !all.some(([lo, hi]) => lo <= u && u <= hi)) ? all : null;
}

// The first units of the inner tag tokens tried in the dispatch arms (parser-ir.ts innerInArm).
export function innerUnits(ir: ParserIR): number[] {
  const e = ir.elements;
  if (!e || !innerInArm(e)) return [];
  if (e.directives) throw new Error('portable: inner tag tokens in a region with directives');
  return [...new Set(e.tagInner.flatMap((t) => {
    const fb = lexTokFirstBytes(ir.tokens.find((x) => x.name === t.token)!);
    if (!fb || fb.nonAscii) throw new Error(`portable: elements.tagTokens: '${t.token}' (inner) may begin beyond ASCII`);
    return fb.bytes;
  }))];
}

function elementFns(ir: ParserIR, e: ElementPlan, b: LexScan, open: boolean): Fn[] {
  const ids = buildLexIdPlan(ir);
  const fns: Fn[] = [];
  const tokOf = (name: string): LexTok => ir.tokens.find((t) => t.name === name)!;
  // Called from the frame step only, so never spliced into a dispatch site.
  for (const name of [...(e.text ? [e.text] : []), ...e.tagTokens, ...(e.root ? [e.root.tagName] : []), ...(e.root?.inert?.only ?? [])]) fns.push(b.scanner(tokOf(name), null));
  // A tag token whose failed attempt reads further than its decided successor's end + 1 widens the
  // lexer's look end (the tokens before it record one level deeper: docs/REGIONS.md, Relex).
  const tagLooks = e.tagTokens.map((name) => tokLook(tokOf(name)).failRead > FREE_FAIL);
  e.tagTokens.forEach((name, i) => { if (tagLooks[i]) fns.push(b.readEnd(tokOf(name))); });
  const N = e.root?.inert ?? null;
  // (the same of a token only a tag of an inert element lexes)
  const inertLooks = (N?.tagTokens ?? []).map(({ token }) => tokLook(tokOf(token)).failRead > FREE_FAIL);
  N?.tagTokens.forEach(({ token }, i) => { if (inertLooks[i] && !e.tagTokens.includes(token)) fns.push(b.readEnd(tokOf(token))); });
  // outside an inert element (the root word in the children, or a tag's)
  const notInert = (w: Ex): Expr => lt(w, I(EL_INERT));
  // Whether a token can begin at p (its first units; any beyond ASCII when it may begin there):
  // an attempt where it cannot reads only the unit at p.
  const mayBegin = (name: string): Expr => {
    const fb = lexTokFirstBytes(tokOf(name));
    if (!fb) return T;
    return and(lt('p', len('s')), any([...fb.bytes.map((u) => eq(code('p'), I(u))), ...(fb.nonAscii ? [ge(code('p'), I(128))] : [])]));
  };
  const L = litLen(e.tagOpen);
  // Whether a tagOpen at p opens a tag (tagStart: the unit after it is in the class); every place
  // that opens one tests it, the entry from code included (the printers call it there).
  const opensTag = (at: Ex): Expr => (e.tagStart ? and(hasAt(at, e.tagOpen), { k: 'call', fn: EL_TAG_START_FN, args: [x('s'), add(at, L)] }) : hasAt(at, e.tagOpen));
  if (e.tagStart) fns.push({
    name: EL_TAG_START_FN,
    doc: 'Whether the unit at p may follow a tagOpen that opens a tag (elements.tagStart).',
    params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['bool'],
    body: [if_(ge('p', len('s')), [{ k: 'return', es: [F] }]), let_('c', code('p')), { k: 'return', es: [inRanges('c', e.tagStart)] }],
  });
  // The children's text tokens (ElementPlan.textTokens): each its scanner's own copy (a scanned
  // token's scanner may be spliced into the dispatch, unprinted); a failed attempt that reads past
  // the end + 1 of the token decided after it, and a match that reads past its own end + 1, are
  // recorded in the look end (an unterminated block comment in text reads to the end of the file).
  const copies = new Map<string, { name: string; rd: string | null; bytes: readonly number[]; begin: (at: Ex) => Expr }>();
  const scanCopy = (token: string, role: string) => {
    let c = copies.get(token);
    if (c) return c;
    const t = tokOf(token), l = tokLook(t);
    if (!e.textItems.includes(token) && !scannedTokens(ir).some((s) => s.name === token)) throw new Error(`portable: ${role}: '${token}' is not a scanned token`);
    if (l.over > FREE_OVER && l.trig.length > 0) throw new Error(`portable: ${role}: '${token}' reads past its end + 1 when it matches (no record of that read yet)`);
    const fb = lexTokFirstBytes(t);
    if (!fb || fb.nonAscii) throw new Error(`portable: ${role}: '${token}' may begin beyond ASCII (a run is tested at every unit)`);
    const name = `lexElScan${ident(token)}`;
    fns.push({ ...b.scanner(t, null), name, inline: false });
    const rd = l.failRead > FREE_FAIL ? readEndName(token) : null;
    if (rd && !fns.some((f) => f.name === rd)) fns.push(b.readEnd(t));
    c = { name, rd, bytes: fb.bytes, begin: (at: Ex) => and(lt(at, len('s')), any(fb.bytes.map((u) => eq(code(at), I(u))))) };
    copies.set(token, c);
    return c;
  };
  const tts = e.textTokens.map(({ token, after }) => ({ token, ...scanCopy(token, 'text token'), kid: kidOf(ids, token), skip: tokOf(token).skip, after }));
  const ttFail = (t: (typeof tts)[number], at: Ex, k: string): Stmt[] => (t.rd ? [let_(k, call(t.rd, at)), if_(gt(k, 'look'), [set('look', k)])] : []);
  const D = e.directives;
  if (D && !ir.regexCtx) throw new Error('portable: element directives need the regex context');
  const dirBegin = (at: Ex): Expr => and(lt(at, len('s')), any([...new Set(D!.open.map((r) => r.lit.charCodeAt(0)))].map((u) => eq(code(at), I(u)))));
  const callLook = (names: [string, string], fn: string, at: Ex): Stmt => ({ k: 'setCall', names, call: { k: 'call', fn, args: [x('s'), x(at), x('look')] } });
  const ws = D || e.signature ? b.exact({ type: 'repeat', body: JS_WS, min: 0, greedy: true }) : '';
  // The ASCII blanks at v walked in place, the space first and an indentation by two; at the first other unit c: `then`.
  const blanks = intersect(info(JS_WS).first, [[0, 127]]).reverse();
  const blankRun = (v: string, then: Stmt[]): Stmt => while_(lt(v, len('s')), [let_('c', code(v)), if_(not(inRanges('c', blanks)), then), set(v, add(v, I(1))), while_(hasAt(v, '  '), [set(v, add(v, I(2)))])]);
  // The units code's skip tokens begin with.
  const codeSkips = (): number[] => [...new Set(scannedTokens(ir).filter((t) => t.skip).flatMap((t) => scanCopy(t.name, 'code trivia').bytes))];
  if (D || e.signature) {
    // Code trivia after a directive literal, or a type-parameter list: whitespace and the grammar's skip tokens (a failed
    // skip attempt's read recorded, as the scan matcher's).
    const skips = scannedTokens(ir).filter((t) => t.skip).map((t) => scanCopy(t.name, 'code trivia'));
    const begins = codeSkips();
    const body: Stmt[] = [let_('look', 'look0'), let_('p', 'p0'), let_('more', I(1)), while_(ne('more', I(0)), [
      set('more', I(0)),
      // (the indentation of an element's children, at every tag: ASCII blanks in place, the others the class's)
      blankRun('p', [if_(ge('c', I(128)), [set('p', call(ws, 'p'))]), BREAK]),
      if_(and(lt('p', len('s')), any(begins.map((u) => eq(code('p'), I(u))))), [
        let_('moved', I(0)),
        ...skips.map((k, i) => if_(and(eq('moved', I(0)), k.begin('p')), [
          let_(`m${i}`, call(k.name, 'p')),
          if_(gt(`m${i}`, 'p'), [set('p', `m${i}`), set('moved', I(1))], k.rd ? [let_(`r${i}`, call(k.rd, 'p')), if_(gt(`r${i}`, 'look'), [set('look', `r${i}`)])] : undefined),
        ])),
        if_(ne('moved', I(0)), [set('more', I(1))]),
      ]),
    ]), retN('p', 'look')];
    fns.push({ name: EL_TRIVIA_FN, doc: 'Where code trivia (whitespace, skip tokens) from p0 ends, and the look end.', params: [{ name: 's', ty: 'str' }, { name: 'p0', ty: 'int' }, { name: 'look0', ty: 'int' }], ret: ['int', 'int'], body });
  }
  if (D) {
    // A directive literal of a table at q (after whitespace, for a continuation), not running on
    // into an identifier, followed by one of its required literal sequences (trivia between): its
    // row, or -1; what it read is recorded (a comment in the trivia can reach the end of the file).
    const idc = (at: Ex): Expr => and(lt(at, len('s')), inRanges(code(at), D.idCont));
    const table = (name: string, rows: typeof D.open, lead: boolean): void => {
      const body: Stmt[] = [let_('look', 'look0'), let_('p0', lead ? call(ws, 'q') : 'q'), let_('far', add('p0', I(1))), let_('hit', I(-1))];
      rows.forEach((r, i) => {
        const e0 = `e${i}`;
        const seqs: Stmt[] = r.nexts.map((nx, j) => {
          const pv = `p${i}_${j}`, ok = `ok${i}_${j}`;
          if (!nx.length) return if_(lt('hit', I(0)), [set('hit', I(i))]);
          return if_(lt('hit', I(0)), [
            let_(pv, e0), let_(ok, I(1)),
            // the position moves past each literal but the last (nothing reads it after that)
            ...nx.map((l, k) => if_(ne(ok, I(0)), [
              { k: 'setCall', names: [pv, 'look'], call: { k: 'call', fn: EL_TRIVIA_FN, args: [x('s'), x(pv), x('look')] } } as Stmt,
              if_(gt(add(add(pv, litLen(l.lit)), I(1)), 'far'), [set('far', add(add(pv, litLen(l.lit)), I(1)))]),
              if_(l.word ? or(not(hasAt(pv, l.lit)), idc(add(pv, litLen(l.lit)))) : not(hasAt(pv, l.lit)), [set(ok, I(0))], k < nx.length - 1 ? [set(pv, add(pv, litLen(l.lit)))] : undefined),
            ])),
            if_(ne(ok, I(0)), [set('hit', I(i))]),
          ]);
        });
        body.push(if_(and(lt('hit', I(0)), hasAt('p0', r.lit)), [
          let_(e0, add('p0', litLen(r.lit))),
          if_(gt(add(e0, I(1)), 'far'), [set('far', add(e0, I(1)))]),
          ...(r.word ? [if_(not(idc(e0)), seqs)] : seqs),
        ]));
      });
      body.push(if_(gt('far', 'look'), [set('look', 'far')]), retN('hit', 'look'));
      fns.push({ name, doc: `The ${lead ? 'continuation' : 'opener'} row at q (-1: none), and the look end.`, params: [{ name: 's', ty: 'str' }, { name: 'q', ty: 'int' }, { name: 'look0', ty: 'int' }], ret: ['int', 'int'], body });
    };
    table(EL_DIR_OPEN_FN, D.open, false);
    if (D.cont.length) table(EL_DIR_CONT_FN, D.cont, true);
  }
  if (tts.length || D) {
    // Inside a run (q past its first unit): whether a text token starts at q (its `after` class
    // permitting), or a directive opener does, so the run stops before it; its match is lexed at
    // the next run's start. The run's end is decided by that match: the text token before it read
    // what the match read (its text and the unit at its end: a text token reads no further,
    // scanCopy), so the look end covers it (`x{{ a }}` with `=` typed inside the `{{`: the run
    // goes on, so the text token before it is lexed again).
    const body: Stmt[] = [let_('look', 'look0')];
    // (inside an inert element only its own text tokens stop a run)
    tts.forEach((t, i) => body.push(if_([...(N && !N.textTokens.includes(t.token) ? [notInert('fr')] : []), t.after ? and(t.begin('q'), inRanges(code(sub('q', I(1))), t.after)) : t.begin('q')].reduce((a, c) => and(a, c)), [
      let_(`m${i}`, call(t.name, 'q')),
      if_(gt(`m${i}`, 'q'), [if_(gt(add(`m${i}`, I(1)), 'look'), [set('look', add(`m${i}`, I(1)))]), retN(I(1), 'look')]),
      ...ttFail(t, 'q', `r${i}`),
    ])));
    if (D) body.push(if_(dirBegin('q'), [let_('d', I(0)), callLook(['d', 'look'], EL_DIR_OPEN_FN, 'q'), if_(ge('d', I(0)), [retN(I(1), 'look')])]));
    body.push(retN(I(0), 'look'));
    fns.push({ name: EL_TEXT_STOP_FN, doc: `Whether a text token starts at q inside a text run (1), and the look end${N ? '; fr: the root word' : ''}.`, params: [{ name: 's', ty: 'str' }, { name: 'q', ty: 'int' }, { name: 'look0', ty: 'int' }, ...(N ? [{ name: 'fr', ty: 'int' as const }] : [])], ret: ['int', 'int'], body });
  }
  // with an inert prefix the frame also keeps where the prefix next occurs (`ia`, the lexer's inertAt: -1 not searched;
  // n none), returned after the look end
  const IA = !!N?.prefix;
  const LK: Ex[] = IA ? ['look', 'ia'] : ['look'];
  const stopAt = (at: Ex): Stmt => ({ k: 'setCall', names: ['hit', 'look'], call: { k: 'call', fn: EL_TEXT_STOP_FN, args: [x('s'), x(at), x('look'), ...(N ? [x('fr')] : [])] } });
  // The frame step (the frame fr on top is an element frame): what the frame lexes at p, before
  // the ordinary scan. Returns (end, kid, lid, frame, push, angle, look): end -1 when the frame
  // lexes nothing there (the ordinary scan lexes p); else the token [p, end) of kind kid and
  // literal lid, the top frame's new value (-1: pop it, after the token), a frame to push after
  // it (0: none), the new type-argument depth in the tag, and the look end.
  const NO = retN(I(-1), I(0), I(0), 'fr', I(0), 'angle', ...LK);
  const tagEnd = (self: boolean): Stmt[] => [
    let_('count', shr('fr', I(4))),
    ...(self ? [] : [if_(eq('sb', I(1)), [set('count', add('count', I(1)))], [set('count', sub('count', I(1)))])]),
    if_(le('count', I(0)), [set('top', I(-1))], [set('top', add(shl('count', I(4)), I(2)))]),
  ];
  const tok = (end: Ex, kid: number, lid: number, top: Ex, push: number, angle: Ex): Stmt => retN(end, I(kid), I(lid), top, I(push), angle, ...LK);
  const kidE = (n: string) => kidOf(ids, n), lidE = (l: string) => lidOf(ids, l);
  // a directive frame for the head beginning here (its paren depth + 1 in the count)
  const headFrame = add(shl(add('depth', I(1)), I(4)), I(14));
  const R = e.root;
  // the root frame entering a tag (sub-state and name position added): with the root's own raw
  // list it keeps its element count (in the children it is EL_ROOT_FRAME + the count)
  // (and with inert elements their state)
  const rootAt = (add_: number): Expr => (R?.raw || N ? add('fr', I(add_)) : I(EL_ROOT_FRAME + add_));
  const tagOpenUnit = e.tagOpen.charCodeAt(0);
  // (inside an inert element only its own text tokens are tried)
  const ttTry = (t: (typeof tts)[number], i: number): Stmt => if_(N && !N.textTokens.includes(t.token) ? and(notInert('fr'), t.begin('p')) : t.begin('p'), [
    let_(`x${i}`, call(t.name, 'p')),
    if_(gt(`x${i}`, 'p'), [t.skip ? retN(`x${i}`, I(EL_SKIP), I(0), 'fr', I(0), 'angle', ...LK) : tok(`x${i}`, t.kid, 0, 'fr', 0, 'angle')]),
    ...ttFail(t, 'p', `y${i}`),
  ]);
  // a text token that may begin with the tagOpen (HTML's `<!--`) is tried before the tag test
  const ttFirst = (t: { token: string }) => !!lexTokFirstBytes(tokOf(t.token))?.bytes.includes(tagOpenUnit);
  const children: Stmt[] = [
    ...tts.flatMap((t, i) => (ttFirst(t) ? [ttTry(t, i)] : [])),
    // a root region: a tag pushes no frame; the root frame's sub-state is the tag's, and the next
    // token is at the name position; a close tag without its token is its two literals (the
    // ordinary scan lexes the closeMarker)
    ...(R ? [if_(opensTag('p'), [
      if_(hasAt(add('p', L), e.closeMarker), [tok(add('p', L), 0, lidE(e.tagOpen), rootAt(8 + EL_NAME_AT), 0, I(0))]),
      // an open tag outside an inert element that carries the inert attribute: its attributes are the inert ones;
      // what decided that was read to `il`. A name the attribute's pattern matches begins with the prefix, so with no
      // occurrence of it at or after the tag's name the tag carries none: it is not read (and records no read end;
      // the relex checks that decision at relex time: relex-family.ts relexInertStart)
      ...(N ? [if_(notInert('fr'), [
        ...(IA ? [if_(lt('ia', add('p', L)), [set('ia', b.find(add('p', L), N.prefix))])] : []),
        ...wrapIf(IA ? lt('ia', len('s')) : null, [
          { k: 'letCall', names: ['ih', 'il'], call: { k: 'call', fn: EL_INERT_FN, args: [x('s'), add('p', L)] } } as Stmt,
          if_(gt('il', 'look'), [set('look', 'il')]),
          if_(ne('ih', I(0)), [tok(add('p', L), 0, lidE(e.tagOpen), add(rootAt(4 + EL_NAME_AT), I(EL_INERT)), 0, I(0))]),
        ]),
      ])] : []),
      tok(add('p', L), 0, lidE(e.tagOpen), rootAt(4 + EL_NAME_AT), 0, I(0)),
    ])] : [if_(opensTag('p'), [
      // in a directive body a tag opens a frame of its own; a close tag closes none of the body's
      ...(D ? [if_(eq('sb', I(3)), [
        if_(hasAt(add('p', L), e.closeMarker), [tok(add(add('p', L), litLen(e.closeMarker)), kidE(e.closeTag), 0, 'fr', 10, I(0))]),
        tok(add('p', L), 0, lidE(e.tagOpen), 'fr', 6, I(0)),
      ])] : []),
      if_(hasAt(add('p', L), e.closeMarker), [tok(add(add('p', L), litLen(e.closeMarker)), kidE(e.closeTag), 0, add('fr', I(8)), 0, I(0))]),
      tok(add('p', L), 0, lidE(e.tagOpen), add('fr', I(4)), 0, I(0)),
    ])]),
    ...(e.holeOpen ? [if_(hasAt('p', e.holeOpen), [tok(add('p', litLen(e.holeOpen)), 0, lidE(e.holeOpen), 'fr', 1, 'angle')])] : []),
  ];
  if (D) {
    const LC = litLen(e.holeClose);
    // a body's closer: then a continuation (the frame is a head again) or the directive's end
    children.push(if_(and(eq('sb', I(3)), hasAt('p', e.holeClose)), [
      let_('c', I(-1)),
      ...(D.cont.length ? [callLook(['c', 'look'], EL_DIR_CONT_FN, add('p', LC))] : []),
      if_(ge('c', I(0)), [retN(add('p', LC), I(0), I(lidE(e.holeClose)), headFrame, I(0), 'angle', ...LK)]),
      retN(add('p', LC), I(0), I(lidE(e.holeClose)), I(-2), I(0), 'angle', ...LK),
    ]));
    // an opener: its frame is pushed before its token (end p: no token), which the ordinary scan
    // then lexes inside it; a code block opener pushes an element hole
    const nOpen = D.open.filter((r) => !r.block).length;
    children.push(if_(dirBegin('p'), [
      let_('o', I(0)), callLook(['o', 'look'], EL_DIR_OPEN_FN, 'p'),
      if_(ge('o', I(0)), [
        ...(nOpen < D.open.length ? [if_(ge('o', I(nOpen)), [retN('p', I(0), I(0), 'fr', I(1), 'angle', ...LK)])] : []),
        retN('p', I(0), I(0), 'fr', headFrame, 'angle', ...LK),
      ]),
    ]));
  }
  tts.forEach((t, i) => { if (!ttFirst(t)) children.push(ttTry(t, i)); });
  // A run that ends at a tagOpen ended there because the unit after it starts a tag (or a text token
  // starts there, whose attempt recorded its own read): that unit, past the text token's end + 1, was
  // read, so the look end covers it (the anchor rule: a token whose decision read the edit is not kept).
  const readsTagStart: Stmt[] = e.tagStart ? [if_(and(gt('te', 'p'), hasAt('te', e.tagOpen)), [
    if_(gt(add(add('te', L), I(1)), 'look'), [set('look', add(add('te', L), I(1)))]),
  ])] : [];
  if (e.text && (tts.length || D)) {
    // the run: the text token's class runs (joined by every tagOpen that opens no tag), up to the
    // first unit past its first where a text token starts (the interpreter's lxTextStopAt)
    const join = e.tagStart ? [
      if_(and(hasAt('te', e.tagOpen), not(opensTag('te'))), [
        set('hit', I(0)), if_(gt('te', 'p'), [stopAt('te')]),
        if_(eq('hit', I(0)), [set('te', add('te', L)), set('more', I(1))]),
      ]),
    ] : [];
    children.push(let_('te', 'p'), let_('more', I(1)), let_('hit', I(0)), while_(ne('more', I(0)), [
      set('more', I(0)),
      let_('tm', call(scannerName(e.text), 'te')),
      let_('tr', 'te'), if_(gt('tm', 'te'), [set('tr', 'tm')]),
      // a text token can stop the run only at a unit both share (grammar-analysis textStopInRun):
      // else it is tried at the run's start and at a joined tagOpen only, as the interpreter does
      ...(e.textStopInRun || D ? [
        let_('q', 'te'), if_(eq('te', 'p'), [set('q', add('p', I(1)))]),
        set('hit', I(0)),
        while_(and(lt('q', 'tr'), eq('hit', I(0))), [stopAt('q'), if_(eq('hit', I(0)), [set('q', add('q', I(1)))])]),
        if_(lt('q', 'tr'), [set('te', 'q')], [set('te', 'tr'), ...join]),
      ] : [set('te', 'tr'), ...join]),
    ]));
    children.push(...readsTagStart, if_(gt('te', 'p'), [tok('te', kidE(e.text), 0, 'fr', 0, 'angle')]));
  } else if (e.text) {
    children.push(let_('te', call(scannerName(e.text), 'p')));
    // with tagStart the run goes on over every tagOpen that opens no tag
    if (e.tagStart) children.push(if_(lt('te', 'p'), [set('te', 'p')]), while_(and(hasAt('te', e.tagOpen), not(opensTag('te'))), [
      set('te', add('te', L)), let_('tm', call(scannerName(e.text), 'te')), if_(gt('tm', 'te'), [set('te', 'tm')]),
    ]));
    children.push(...readsTagStart, if_(gt('te', 'p'), [tok('te', kidE(e.text), 0, 'fr', 0, 'angle')]));
  }
  const tag: Stmt[] = [];
  // a root region's tag: its frame after the name position (tf: the frame without the position's
  // bit once no name can follow)
  const tf = R ? 'tf' : 'fr';
  if (R) {
    // the tag-name position (the root frame's EL_NAME_AT bit): a closeMarker keeps the position
    // (nothing here: the ordinary scan lexes it; tested first, so `</` costs no name scan); else
    // the tagName token alone, by its own pattern; anything else means the tag has no name and
    // goes on as anywhere in a tag. Past this statement tf never has the bit, so the tag tokens
    // below test no position.
    // (with the root's element count above it, the position is bit 4 alone)
    const nameAt = R.raw || N ? ne(sub(shr('fr', I(4)), shl(shr('fr', I(5)), I(1))), I(0)) : ne(shr('fr', I(4)), I(0));
    tag.push(let_('tf', 'fr'), if_(nameAt, [
      if_(hasAt('p', e.closeMarker), [NO]),
      let_('nm', call(scannerName(R.tagName), 'p')),
      if_(gt('nm', 'p'), [tok('nm', kidE(R.tagName), 0, sub('fr', I(EL_NAME_AT)), 0, 'angle')]),
      set('tf', sub('fr', I(EL_NAME_AT))),
    ]));
  }
  if (e.tagBlank) {
    // a tag's whitespace (grammar-analysis.ts tagBlankOf): skipped, no token
    const blank = (at: Ex) => and(lt(at, len('s')), inRanges(code(at), e.tagBlank!));
    tag.push(if_(blank('p'), [let_('w', add('p', I(1))), while_(blank('w'), [set('w', add('w', I(1)))]), retN('w', I(EL_SKIP), I(0), tf, I(0), 'angle', ...LK)]));
  }
  // (one of tagAfterEq only right after the attribute assign)
  // (one of tagInner only right after its unit, when that stands inside a name: the caller's inName, elementInnerName)
  const innerAt = (name: string): Expr[] => e.tagInner.filter((t) => t.token === name).map((t) => and(and(gt('p', I(0)), eq(code(sub('p', I(1))), I(t.after))), x('inName')));
  // a tag of an inert element (the pending bit or the count: the word is past EL_INERT): the inert attribute rule's
  // tokens, tried before the region's own
  if (N) tag.push(if_(and(not(notInert(tf)), eq('angle', I(0))), N.tagTokens.flatMap(({ token, afterEq }, i): Stmt[] => {
    const tryIt: Stmt[] = [
      let_(`n${i}`, call(scannerName(token), 'p')),
      if_(gt(`n${i}`, 'p'), [e.tagKw.includes(token)
        ? retN(`n${i}`, I(kidE(token)), { k: 'call', fn: EL_KW_FN, args: [x('s'), x('p'), x(`n${i}`)] }, tf, I(0), 'angle', ...LK)
        : tok(`n${i}`, kidE(token), 0, tf, 0, 'angle')]),
      ...(inertLooks[i] ? [if_(mayBegin(token), [let_(`m${i}`, call(readEndName(token), 'p')), if_(gt(`m${i}`, 'look'), [set('look', `m${i}`)])])] : []),
    ];
    return afterEq ? [if_('afterEq', tryIt)] : tryIt;
  })));
  // (a token with a few first units, an attribute string's quotes, is tried only at one of them)
  const few = (name: string): boolean => { const fb = lexTokFirstBytes(tokOf(name)); return !!fb && !fb.nonAscii && fb.bytes.length <= 4; };
  e.tagTokens.forEach((name, i) => innerInArm(e) && innerAt(name).length ? undefined : tag.push(if_([eq('angle', I(0)), ...(few(name) ? [mayBegin(name)] : []), ...(e.tagAfterEq.includes(name) ? [x('afterEq')] : []), ...innerAt(name)].reduce((a, b) => and(a, b)), [
    let_(`g${i}`, call(scannerName(name), 'p')),
    if_(gt(`g${i}`, 'p'), [e.tagKw.includes(name)
      ? retN(`g${i}`, I(kidE(name)), { k: 'call', fn: EL_KW_FN, args: [x('s'), x('p'), x(`g${i}`)] }, tf, I(0), 'angle', ...LK)
      : tok(`g${i}`, kidE(name), 0, tf, 0, 'angle')]),
    ...(tagLooks[i] ? wrapIf(few(name) ? null : mayBegin(name), [let_(`r${i}`, call(readEndName(name), 'p')), if_(gt(`r${i}`, 'look'), [set('look', `r${i}`)])]) : []),
  ])));
  tag.push(
    ...(e.selfClose ? [if_(and(and(eq('sb', I(1)), eq('angle', I(0))), hasAt('p', e.closeMarker + e.tagClose)), [
      ...tagEnd(true), tok(add('p', litLen(e.closeMarker + e.tagClose)), kidE(e.selfClose), 0, 'top', 0, I(0)),
    ])] : []),
    // a root region's tag ends back in the root's children (no count: a void or optional-end
    // element has no close tag)
    // (with the root's own raw list the count stays: EL_ROOT_FN updates it from what the tag was)
    // (and with inert elements their state: EL_INERT_END_FN updates it)
    if_(hasAt('p', e.tagClose), R ? [tok(add('p', litLen(e.tagClose)), 0, lidE(e.tagClose), R.raw || N ? add(shl(shr('tf', I(4)), I(4)), I(EL_ROOT_FRAME)) : I(EL_ROOT_FRAME), 0, I(0))] : [
      if_(gt('angle', I(0)), [tok(add('p', litLen(e.tagClose)), 0, lidE(e.tagClose), 'fr', 0, sub('angle', I(1)))]),
      ...tagEnd(false), tok(add('p', litLen(e.tagClose)), 0, lidE(e.tagClose), 'top', 0, I(0)),
    ]),
    // after the attribute assign an element is a value (`a=<b/>`); elsewhere type arguments
    ...(e.tagOpenInTag ? [if_(opensTag('p'), [
      if_('afterEq', [tok(add('p', L), 0, lidE(e.tagOpen), 'fr', 6, I(0))]),
      tok(add('p', L), 0, lidE(e.tagOpen), 'fr', 0, add('angle', I(1))),
    ])] : []),
    ...(e.holeOpen ? [if_(and(eq('angle', I(0)), hasAt('p', e.holeOpen)), [tok(add('p', litLen(e.holeOpen)), 0, lidE(e.holeOpen), 'fr', 1, 'angle')])] : []),
  );
  fns.push({
    name: EL_FRAME_FN,
    doc: `The element frame fr on top of the frame stack lexes at p: (end, kid, lid, frame, push, angle, look${IA ? ', where the inert prefix next occurs' : ''}).`,
    params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }, { name: 'fr', ty: 'int' }, { name: 'angle', ty: 'int' }, ...(elementReadsEq(e) ? [{ name: 'afterEq', ty: 'bool' as const }] : []), ...(e.tagInner.length && !innerInArm(e) ? [{ name: 'inName', ty: 'bool' as const }] : []), { name: 'look0', ty: 'int' }, ...(IA ? [{ name: 'ia0', ty: 'int' as const }] : []), ...(D ? [{ name: 'depth', ty: 'int' as const }] : [])],
    ret: ['int', 'int', 'int', 'int', 'int', 'int', 'int', ...(IA ? ['int' as const] : [])],
    body: [
      let_('look', 'look0'),
      ...(IA ? [let_('ia', 'ia0')] : []),
      ...(R ? [] : [let_('top', 'fr')]),   // (a root region's tag ends in the root's children: no count)
      let_('sb', sub(shr('fr', I(2)), shl(shr('fr', I(4)), I(2)))),
      ...(D ? [
        // children, or a directive body (sub-state 3, count 0)
        if_(or(eq('sb', I(0)), and(eq('sb', I(3)), eq(shr('fr', I(4)), I(0)))), [...children, NO]),
        // a directive head (count = its paren depth + 1): code, by the ordinary scan; a hole opener
        // at that depth opens the body, a deeper one an element hole
        if_(eq('sb', I(3)), [
          if_(hasAt('p', e.holeOpen), [
            if_(eq('depth', sub(shr('fr', I(4)), I(1))), [retN(add('p', litLen(e.holeOpen)), I(0), I(lidE(e.holeOpen)), I(14), I(0), 'angle', ...LK)]),
            tok(add('p', litLen(e.holeOpen)), 0, lidE(e.holeOpen), 'fr', 1, 'angle'),
          ]),
          NO,
        ]),
      ] : [if_(eq('sb', I(0)), [...children, NO])]),
      ...tag,
      NO,
    ],
  });
  if (innerInArm(e)) fns.push({
    name: EL_INNER_FN, doc: 'An inner tag token at p in a name of a tag, right behind its unit: (end, kid, look), the end -1 without one.',
    params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }, { name: 'look0', ty: 'int' }], ret: ['int', 'int', 'int'],
    body: [let_('look', 'look0'), ...e.tagInner.map((t, i): Stmt => if_(and(gt('p', I(0)), eq(code(sub('p', I(1))), I(t.after))), [
      ...(tagLooks[e.tagTokens.indexOf(t.token)] ? [let_(`r${i}`, call(readEndName(t.token), 'p')), if_(gt(`r${i}`, 'look'), [set('look', `r${i}`)])] : []),
      let_(`g${i}`, call(scannerName(t.token), 'p')), if_(gt(`g${i}`, 'p'), [retN(`g${i}`, I(kidE(t.token)), 'look')]),
    ])), retN(I(-1), I(0), 'look')],
  });
  const own = tagUnits(ir);
  if (own) {
    // (the frame's sub-state, bits 2-3: 1 and 2 a tag, 3 a directive; a few units are compared, more are looked up)
    const sb: Expr = { k: 'bin', op: 'band', a: x('fr'), b: I(12) };
    fns.push({ name: EL_PLAIN_FN, doc: 'Whether the element frame fr stands in a tag, at a unit c that begins nothing the frame step lexes there.', params: [{ name: 'fr', ty: 'int' }, { name: 'c', ty: 'int' }], ret: ['bool'],
      body: [{ k: 'return', es: [and(e.directives ? and(ne(sb, I(0)), ne(sb, I(12))) : ne(sb, I(0)), not(own.length <= 3 ? inRanges('c', own) : inSet(b.unitSet(own), 'c')))] }] });
  }
  if (e.entry === 'operand' && e.head) {
    // The type-parameter veto at a tagOpen at p where an operand may start: (EL_NOT: a type-parameter
    // list | EL_OPEN: an element, and where what decided it was read to (exclusive, len + 1 at the end).
    // One pass over the name (lex-match-plan.ts leadIn): most `<` stand before a name that no list's rest follows, and the
    // unit that shows it is the last one read (`no`: q is that unit's position, or the end of the text).
    const h = leadIn(e.head), rest = b.readEnd({ kind: 'pattern', name: 'ElHead', pattern: h.rest, skip: false });
    const no: Stmt = retN(I(EL_OPEN), add('q', I(1)));
    // (the longest range first: the letters)
    const is = (c: string, rs: CSet): Expr => inRanges(c, [...rs].sort((m, n) => n[1] - n[0] - (m[1] - m[0]) || n[0] - m[0]));
    const unit = (c: string, rs: CSet): Stmt[] => [if_(ge('q', len('s')), [no]), let_(c, code('q')), if_(not(is(c, rs)), [no])];
    const step = (s: { k: 'run' | 'unit'; set: CSet }, i: number): Stmt[] => (s.k === 'unit' ? [...unit(`c${i}`, s.set), set('q', add('q', I(1)))]
      : [while_(lt('q', len('s')), [let_('c', code('q')), if_(not(is('c', s.set)), [BREAK]), set('q', add('q', I(1)))])]);
    fns.push(rest, {
      name: EL_HEAD_FN, doc: 'Whether a type-parameter list goes on from its name at p0, and how far that was read.', params: [{ name: 's', ty: 'str' }, { name: 'p0', ty: 'int' }], ret: ['int', 'int'],
      body: [let_('q', 'p0'), ...h.walk.flatMap(step), ...unit('cn', h.then),
        let_('re', call(rest.name, 'q')), if_(ge(call(b.exact(h.rest), 'q'), I(0)), [retN(I(EL_NOT), 're')]), retN(I(EL_OPEN), 're')],
    });
    const body: Stmt[] = [];
    // (the second of two adjacent ones, `x << y` or `f<<T>() => T>(y)`: decided by the unit before it, a token's own)
    if (e.doubled) { if (e.tagOpen.length !== 1) throw new Error('portable: elements: a composed double tagOpen of more than one unit'); body.push(if_(and(gt('p', I(0)), eq(code(sub('p', I(1))), I(e.tagOpen.charCodeAt(0)))), [retN(I(EL_NOT), I(0))])); }
    body.push(let_('q', add('p', L)), ...h.lead.flatMap(step));
    const headAt = (names: [string, string], at: Ex): Stmt => ({ k: 'letCall', names, call: { k: 'call', fn: EL_HEAD_FN, args: [x('s'), x(at)] } });
    // (with the optional word taken, then as a name itself: the second pass reads what the word's test read)
    if (h.opt !== null) body.push(let_('m', call(b.exact(h.opt), 'q')), if_(ge('m', I(0)), [
      headAt(['v0', 'r0'], 'm'), if_(eq('v0', I(EL_NOT)), [retN(I(EL_NOT), 'r0')]),
      headAt(['v1', 'r1'], 'q'), if_(gt('r0', 'r1'), [retN('v1', 'r0')]), retN('v1', 'r1'),
    ]));
    body.push(headAt(['v', 're'], 'q'), retN('v', 're'));
    fns.push({ name: EL_OPENS_FN, doc: 'Whether a tagOpen at p where an operand may start opens an element, and how far that was read.', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int', 'int'], body });
  }
  const cuts = open && hasCut(ir);
  if (e.rawText.length || e.root?.raw) fns.push(rawEndsFn(e), ...(cuts ? cutFns(e, b) : []));
  if (e.rawText.length) {
    // An open tag whose name token is s[a, b) ended at p: its raw body (end, kid, look), kid 0 when the
    // name is no raw-text name. The body runs to tagOpen + closeMarker + name, or to the end; finding
    // that close read through its name, past the body token's end + 1: `look` (from look0) records it.
    const close = e.tagOpen + e.closeMarker;
    const body: Stmt[] = [let_('look', 'look0')];
    // a root region keeps no element frame over a raw element, so its tokens are restart points: a read
    // of the body condition (which may end where no token does) is not recorded
    if (e.root && e.rawText.some((r) => r.unless !== null)) throw new Error('portable: elements.rawText unlessBodyStarts in a root region: the body condition\'s read is not recorded for the relex');
    for (const r of e.rawText) {
      for (const tag of r.tags) {
        if ([...tag].some((ch) => ch.charCodeAt(0) > 127)) throw new Error(`portable: elements.rawText: tag ${JSON.stringify(tag)} is not ASCII`);
        const kid = I(kidOf(ids, r.token));
        const named = and(eq(sub('b', 'a'), litLen(tag)), r.ignoreCase ? foldAt('a', tag) : hasAt('a', tag));
        // the body condition: when it matches at the body's start the children are ordinary
        const unless = r.unless === null ? [] : [if_(ge(call(b.exact(r.unless), 'p'), I(0)), [retN(I(-1), I(0), 'look')])];
        body.push(if_(named, [...unless, ...(r.ignoreCase ? [
          // the target's find routine walks to each tagOpen + closeMarker; only there the name is folded
          let_('q', b.find('p', close)),
          while_(and(lt('q', len('s')), not(and(foldAt(add('q', litLen(close)), tag), rawNameEnds(add('q', litLen(close + tag)))))), [set('q', b.find(add('q', I(1)), close))]),
          ...rawRet(e, kid),
        ] : [...rawFind(b, close + tag), ...rawRet(e, kid)])]));
      }
    }
    body.push(retN(I(-1), I(0), 'look'));
    fns.push({ name: EL_RAW_FN, doc: 'The raw body after an open tag named s[a, b) that ended at p: (end, kid, look), kid 0 when it has none.', params: [{ name: 's', ty: 'str' }, { name: 'a', ty: 'int' }, { name: 'b', ty: 'int' }, { name: 'p', ty: 'int' }, { name: 'look0', ty: 'int' }], ret: ['int', 'int', 'int'], body });
  }
  if (e.signature) {
    // THE GUESS at the text s[p..] after a tag `<Name>` opened from code (interpreter lexer.ts lxSigGuess): 0 no
    // parameter list can begin there; 1 one can, but it is taken for text; 2 it is taken for a signature, 3 the same with neither its closer nor a
    // close tag in the rest of the text (no element can stand there). And how far that was read. It reads a bounded stretch, and a wrong guess costs a demand (trail.algo.ts), never a reading.
    const sg = e.signature, L1 = litLen(sg.open), W1n = sg.open.charCodeAt(0), W1 = I(W1n), W2 = I(sg.close.charCodeAt(0));
    if (sg.open.length !== 1 || sg.close.length !== 1) throw new Error('portable: elements.typeParameters.signature: brackets of one unit only');
    const rd = b.readEnd({ kind: 'pattern', name: 'ElSure', pattern: sg.certain, skip: false }), rb = b.readEnd({ kind: 'pattern', name: 'ElBegin', pattern: sg.begin, skip: false });
    const ru = b.readEnd({ kind: 'pattern', name: 'ElUnclosed', pattern: sg.unclosed, skip: false });
    fns.push(rd, rb, ru);
    const triv = (names: [string, string], at: Ex, look: Ex): Stmt => ({ k: 'letCall', names, call: { k: 'call', fn: EL_TRIVIA_FN, args: [x('s'), x(at), x(look)] } });
    const more = (r: Ex): Stmt => if_(gt(r, 're'), [set('re', r)]);
    fns.push({ name: EL_GUESS_FN, doc: 'What the text at p after a tag `<Name>` is taken for: 0 text (no parameter list can begin there), 1 text, 2 a\nsignature, 3 one that nothing in the rest of the text closes; and how far it was read.', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int', 'int'], body: [
      // (most texts are an indentation before a child: told by the first unit that is no blank)
      let_('q0', 'p'), blankRun('q0', [if_(and(gt('c', I(Math.max(W1n, ...codeSkips()))), lt('c', I(128))), [retN(I(0), add('q0', I(1)))]), BREAK]),
      triv(['q', 're'], 'q0', I(0)),
      more(add('q', L1)),
      if_(not(hasAt('q', sg.open)), [retN(I(0), 're')]),
      triv(['a', 'l2'], add('q', L1), 're'),
      set('re', 'l2'),
      let_('r0', call(rb.name, 'a')), more('r0'),
      if_(lt(call(b.exact(sg.begin), 'a'), I(0)), [retN(I(0), 're')]),
      let_('i', 'q'), let_('d', I(0)), let_('to', I(-1)), let_('end', add('q', I(SIGNATURE_LOOK))),
      if_(gt('end', len('s')), [set('end', len('s'))]),
      while_(and(lt('i', 'end'), lt('to', I(0))), [
        let_('c', code('i')),
        if_(hasAt('i', e.tagOpen + e.closeMarker), [more(add('i', litLen(e.tagOpen + e.closeMarker))), retN(I(1), 're')]),
        if_(eq('c', W1), [set('d', add('d', I(1)))]),
        if_(eq('c', W2), [set('d', sub('d', I(1))), if_(eq('d', I(0)), [set('to', add('i', I(1)))])]),
        set('i', add('i', I(1))),
      ]),
      more(add('i', litLen(e.tagOpen + e.closeMarker))),
      if_(ge('to', I(0)), [
        set('to', call(ws, 'to')),
        more(add('to', litLen(sg.then, 1))),
        if_(any(sg.then.map((t) => hasAt('to', t))), [retN(I(2), 're')]),
        if_(and(lt('to', len('s')), not(any([...SIGNATURE_ENDS].map((ch) => eq(code('to'), I(ch.charCodeAt(0))))))), [retN(I(1), 're')]),
      ]),
      // no closer and no close tag in the stretch: unfinished code or unfinished text, told by how it begins
      if_(lt('to', I(0)), [
        if_(ge('i', len('s')), [retN(I(3), 're')]),
        let_('r2', call(ru.name, 'a')), more('r2'),
        if_(ge(call(b.exact(sg.unclosed), 'a'), I(0)), [retN(I(2), 're')]),
        retN(I(1), 're'),
      ]),
      let_('r1', call(rd.name, 'a')), more('r1'),
      if_(ge(call(b.exact(sg.certain), 'a'), I(0)), [retN(I(2), 're')]),
      retN(I(1), 're'),
    ] });
  }
  return fns;
}

// The root's own raw list (ElementPlan.root.raw; the interpreter's lxTagEnd, lxRootRaw and
// lxRootAttrHolds are the oracle). The root frame word is EL_ROOT_FRAME + count * EL_ROOT_STEP in
// the children.
function rootRawFns(ir: ParserIR, e: ElementPlan, b: LexScan): Fn[] {
  const R = e.root!, raw = R.raw!, ids = buildLexIdPlan(ir), fns: Fn[] = [];
  const close = e.tagOpen + e.closeMarker, S = EL_ROOT_STEP;
  const kidE = (n: string) => kidOf(ids, n);
  const callLook2 = (names: string[], fn: string, args: string[]): Stmt => ({ k: 'letCall', names, call: { k: 'call', fn, args: args.map((v) => x(v)) } });
  // a literal's id, or one no token has (the interpreter's test is false for a literal the grammar lacks)
  const lidOr = (l: string) => (ids.lids.includes(l) ? lidOf(ids, l) : -1);
  const textIs = (a: Ex, bb: Ex, t: string): Expr => and(eq(sub(bb, a), litLen(t)), hasAt(a, t));
  const unless = raw.find((r) => r.unless)?.unless ?? null;
  const nullIn = !!unless?.values.includes(null);
  // The body of the first entry holding the name s[a, b), opened at p: (end, kid, look); (-1, 0, look) for none.
  // Finding the close read through its name (`rawRet`).
  const body: Stmt[] = [let_('look', 'look0')];
  for (const r of raw) {
    const kid = I(kidE(r.token));
    if (r.tags) {
      for (const tag of r.tags) body.push(if_(textIs('a', 'b', tag), [...rawFind(b, close + tag), ...rawRet(e, kid)]));
      continue;
    }
    // every name: the first tagOpen + closeMarker followed by the name's own units
    body.push(
      let_('q', b.find('p', close)),
      while_(lt('q', len('s')), [
        let_('j', add('q', litLen(close))), let_('i', 'a'),
        while_(and(and(lt('i', 'b'), lt('j', len('s'))), eq(code('j'), code('i'))), [set('i', add('i', I(1))), set('j', add('j', I(1)))]),
        if_(and(eq('i', 'b'), rawNameEnds('j')), [BREAK]),
        set('q', b.find(add('q', I(1)), close)),
      ]),
      ...rawRet(e, kid),
    );
    break;
  }
  if (raw.every((r) => r.tags)) body.push(retN(I(-1), I(0), 'look'));
  fns.push({ name: EL_ROOT_RAW_FN, doc: 'The root\'s raw body after an open tag named s[a, b) that ended at p: (end, kid, look), kid 0 when no entry holds the name.', params: [str, int('a'), int('b'), int('p'), int('look0')], ret: ['int', 'int', 'int'], body });
  // The condition over the tag's tokens, one token s[a, b) (literal id l, the one before it ending
  // at pe) at a time: st = state (0, 1 a candidate name, 2 after its assign) + 8 when an
  // attribute was found + 16 when one had a value outside the list.
  if (unless) {
    const lEq = lidOr(unless.assign), lMark = lidOr(e.closeMarker), lClose = lidOr(e.tagClose);
    const valueIn = any(unless.texts.map((v) => textIs('a', 'b', v)));
    const found = (ok: Expr): Stmt[] => [if_(ok, [if_(lt('m', I(8)), [set('m', I(8))])], [set('m', I(24))])];
    fns.push({
      name: EL_ATTR_FN, doc: 'The attribute condition after one more token of a tag: s[a, b), literal id l, the token before it ending at pe.',
      params: [str, int('st'), int('a'), int('b'), int('pe'), int('l')], ret: ['int'],
      body: [
        let_('m', shl(shr('st', I(3)), I(3))), let_('q', sub('st', 'm')),
        if_(eq('q', I(2)), [if_(eq('l', I(lClose)), found(nullIn ? T : F), found(valueIn)), boolRet(x('m'))]),
        if_(eq('q', I(1)), [
          if_(eq('l', I(lEq)), [boolRet(add('m', I(2)))]),
          if_(and(eq('a', 'pe'), and(ne('l', I(lMark)), ne('l', I(lClose)))), [boolRet(x('m'))]),
          ...found(nullIn ? T : F),
        ]),
        if_(and(ne('a', 'pe'), textIs('a', 'b', unless.name)), [boolRet(add('m', I(1)))]),
        boolRet(x('m')),
      ],
    });
  }
  // A root tag ended: its frame word was fr (the children's, count kept) and its sub-state sb (1
  // open, 2 close); k: the kind of its name token s[a, b) (0: none); ml: the literal id of the
  // token before its tagClose; st: the attribute condition; p: where the body would begin.
  // (frame, push, look): the root word, the raw frame to push (0 none), and look0 widened over what finding a raw
  // body's close read (an empty body pushes no frame, so only the look end keeps the tag from being a restart point).
  const named = R.voids ? or(eq('k', I(kidE(R.tagName))), eq('k', I(kidE(R.voids.token)))) : eq('k', I(kidE(R.tagName)));
  const regionRaw: Stmt[] = e.rawText.length ? [
    callLook2(['re', 'rk', 'lk'], EL_RAW_FN, ['s', 'a', 'b', 'p', 'look']), set('look', 'lk'),
    if_(and(ne('rk', I(0)), gt('re', 'p')), [retN(add('fr', I(S)), I(3), 'look')]),
  ] : [];
  const rootBody: Stmt[] = [];
  for (const r of raw) {
    const holds = r.tags ? any(r.tags.map((t) => textIs('a', 'b', t))) : T;
    rootBody.push(if_(holds, [
      ...(r.unless ? [if_(ge('st', I(8)), [if_(lt('st', I(16)), [retN(add('fr', I(S)), I(0), 'look')])], nullIn ? [retN(add('fr', I(S)), I(0), 'look')] : [])] : []),
      callLook2(['re', 'rk', 'lk'], EL_ROOT_RAW_FN, ['s', 'a', 'b', 'p', 'look']), set('look', 'lk'),
      if_(and(ne('rk', I(0)), gt('re', 'p')), [retN(add('fr', I(S)), I(EL_ROOT_RAW), 'look')]),
      retN(add('fr', I(S)), I(0), 'look'),
    ]));
    if (!r.tags) break;
  }
  // with inert elements: the raw body is decided without the inert bit (the subtree's own count is above 0 where the
  // root's is), then the word from what the tag was (lexElInertEnd; the interpreter's lxTagEnd around its lxTagEnd0)
  const rootName = R.inert ? `${EL_ROOT_FN}0` : EL_ROOT_FN;
  if (R.inert) fns.push({
    name: EL_ROOT_FN, doc: 'A root tag ended, as lexElRoot0, with inert elements (lexElInertEnd): the word, the raw frame, the look end, and the root word outside the inert subtree (-1: none).',
    params: [str, int('fr'), int('sb'), int('k'), int('a'), int('b'), int('ml'), int('st'), int('p'), int('look0'), int('back')], ret: ['int', 'int', 'int', 'int'],
    body: [
      if_(lt('fr', I(EL_INERT)), [
        callLook2(['w', 'push', 'look'], rootName, ['s', 'fr', 'sb', 'k', 'a', 'b', 'ml', 'st', 'p', 'look0']),
        retN('w', 'push', 'look', 'back'),
      ]),
      let_('lo_', sub('fr', I(EL_INERT))),
      callLook2(['_', 'push', 'look'], rootName, ['s', 'lo_', 'sb', 'k', 'a', 'b', 'ml', 'st', 'p', 'look0']),
      callLook2(['w', 'out'], EL_INERT_END_FN, ['fr', 'sb', 'k', 'ml', 'back']),
      retN('w', 'push', 'look', 'out'),
    ],
  });
  fns.push({
    name: rootName, doc: 'A root tag ended (the root word fr, sub-state sb, its name s[a, b) of kind k, the literal id ml before its tagClose, the attribute condition st, the body at p, the look end look0): (the root word, the raw frame to push or 0, the look end).',
    params: [str, int('fr'), int('sb'), int('k'), int('a'), int('b'), int('ml'), int('st'), int('p'), int('look0')], ret: ['int', 'int', 'int'],
    body: [
      let_('look', 'look0'),
      if_(not(named), [retN('fr', I(0), 'look')]),
      if_(eq('sb', I(2)), [if_(ge('fr', I(S)), [retN(sub('fr', I(S)), I(0), 'look')]), retN('fr', I(0), 'look')]),
      ...(R.voids ? [if_(eq('k', I(kidE(R.voids.token))), [retN('fr', I(0), 'look')])] : []),
      if_(eq('ml', I(lidOr(e.closeMarker))), [retN('fr', I(0), 'look')]),
      if_(ge('fr', I(S)), [...regionRaw, retN(add('fr', I(S)), I(0), 'look')]),
      ...rootBody,
      retN(add('fr', I(S)), I(0), 'look'),
    ],
  });
  return fns;
}

// ---- a root region's name tests and the markup container's (ElementPlan.root, ContainerPlan) ----
// A tag name is compared as the interpreter compares it: exactly, or by toLowerCase: the ASCII fold, and U+212A
// (KELVIN SIGN), the one character beyond ASCII that lowercases into ASCII (k).
export const MK_FOLD_FN = 'lexMkFold', MK_SAME_FN = 'lexMkSame', MK_OPTIONAL_FN = 'lexMkOptional', MK_TRIGGER_FN = 'lexMkTrigger';
const KELVIN = String.fromCharCode(0x212a);
const str = { name: 's', ty: 'str' as const }, int = (name: string) => ({ name, ty: 'int' as const });
const boolRet = (e: Expr): Stmt => ({ k: 'return', es: [e] });
// s[a, b) is the (lowercase ASCII) name, whatever its ASCII case.
const isName = (a: Ex, bb: Ex, name: string): Expr => and(eq(sub(bb, a), litLen(name)), [...name].reduce<Expr>((acc, ch, i) => {
  const c = code(add(a, I(i)));
  const one = ch.toLowerCase() === ch.toUpperCase() ? eq(c, I(ch.charCodeAt(0))) : or(eq(c, I(ch.toLowerCase().charCodeAt(0))), eq(c, I(ch.toUpperCase().charCodeAt(0))));
  return i === 0 ? one : and(acc, one);
}, T));
const isAny = (a: Ex, bb: Ex, names: string[]): Expr => any(names.map((n) => isName(a, bb, n)));
const lowUnit = (v: string, at: Ex): Stmt[] => [let_(v, code(at)), if_(and(ge(v, I(65)), le(v, I(90))), [set(v, add(v, I(32)))])];

// The root's inert elements (ElementPlan.root.inert; docs/REGIONS.md "Inert elements").
function inertFns(ir: ParserIR, e: ElementPlan, b: LexScan): Fn[] {
  const R = e.root!, N = R.inert!, ids = buildLexIdPlan(ir), fns: Fn[] = [];
  const n = len('s');
  // a blank of the text read (the interpreter's: a space, or U+0009 to U+000D)
  const ws = (at: Ex): Expr => and(lt(at, n), or(eq(code(at), I(32)), and(ge(code(at), I(9)), le(code(at), I(13)))));
  const skipWs: Stmt = while_(ws('q'), [set('q', add('q', I(1)))]);
  // the attribute's name, whole: the pattern's match of the name's own text, to its end
  const whole = b.exact({ type: 'seq', items: [N.name, { type: 'anchor', kind: 'end' }] });
  const isAttr: Expr = ge({ k: 'call', fn: whole, args: [{ k: 'substr', s: x('s'), a: x('a'), b: x('q') }, I(0)] }, I(0));
  // the units a test at q reads: the longest of the literals tried there
  const reach = litLen([e.tagClose, e.closeMarker, N.assign]);
  const nameStop = (at: Ex): Expr => any([ws(at), hasAt(at, e.tagClose), hasAt(at, e.closeMarker), hasAt(at, N.assign)]);
  // A start tag read as text from its name at p: a name runs to a blank, the closeMarker, the tagClose or the assign
  // (one unit at the least); a value after the assign is quoted (to the same quote) or runs to a blank or the
  // tagClose. (1, end) at the first name the attribute's pattern matches whole, (0, end) at the tag's end; end: where
  // the reads stopped (exclusive; past the text's end when they met it).
  fns.push({
    name: EL_INERT_FN,
    doc: 'Whether the open tag whose name begins at p carries the inert attribute (1), and where reading that ended.',
    params: [str, int('p')], ret: ['int', 'int'],
    body: [
      let_('q', call(scannerName(R.tagName), 'p')),
      if_(le('q', 'p'), [retN(I(0), add('p', I(1)))]),
      let_('going', I(1)),
      while_(ne('going', I(0)), [
        skipWs,
        if_(ge('q', n), [retN(I(0), add(n, I(1)))]),
        if_(hasAt('q', e.tagClose), [retN(I(0), add('q', litLen(e.tagClose)))]),
        if_(hasAt('q', e.closeMarker), [set('q', add('q', litLen(e.closeMarker)))], [
          let_('a', 'q'),
          while_(and(lt('q', n), not(nameStop('q'))), [set('q', add('q', I(1)))]),
          if_(eq('q', 'a'), [set('q', add('q', I(1)))]),
          if_(isAttr, [retN(I(1), add('q', reach))]),
          skipWs,
          if_(hasAt('q', N.assign), [
            set('q', add('q', litLen(N.assign))),
            skipWs,
            if_(ge('q', n), [retN(I(0), add(n, I(1)))]),
            let_('quoted', I(0)),
            ...N.quotes.map((u) => if_(and(eq('quoted', I(0)), eq(code('q'), I(u))), [
              set('q', b.find(add('q', I(1)), String.fromCharCode(u))),
              if_(lt('q', n), [set('q', add('q', I(1)))]),
              set('quoted', I(1)),
            ])),
            if_(eq('quoted', I(0)), [while_(and(lt('q', n), not(or(ws('q'), hasAt('q', e.tagClose)))), [set('q', add('q', I(1)))])]),
          ]),
        ]),
      ]),
      retN(I(0), I(0)),
    ],
  });
  // A tag ended while the root word w had the inert bit: sb the tag's sub-state (1 open, 2 close), k the kind of its name
  // token (0: none), ml the literal id of the token before its tagClose, back the root word outside the subtree (-1: the
  // tag is the one that carries the attribute). (the root word, back) after it. The tag
  // that carries the attribute opens the subtree unless it is void or self-closed; inside one a named open tag that
  // is neither adds an open element and a named close tag removes one. (A raw-text open tag that ignores a
  // self-close has no closeMarker token before its tagClose: EL_NO_SELF_FN.)
  const kidE = (name: string) => kidOf(ids, name);
  const named = R.voids ? or(eq('k', I(kidE(R.tagName))), eq('k', I(kidE(R.voids.token)))) : eq('k', I(kidE(R.tagName)));
  const lMark = ids.lids.includes(e.closeMarker) ? lidOf(ids, e.closeMarker) : -1;
  fns.push({
    name: EL_INERT_END_FN,
    doc: 'The root word after a tag ended inside an inert element or carrying the inert attribute (sub-state sb, name token kind k, literal id ml before its tagClose), and the one outside the inert element (-1: none).',
    params: [int('w'), int('sb'), int('k'), int('ml'), int('back')], ret: ['int', 'int'],
    body: [
      let_('opens', I(0)),
      if_([eq('sb', I(1)), named, ne('ml', I(lMark)), ...(R.voids ? [ne('k', I(kidE(R.voids.token)))] : [])].reduce((a, c) => and(a, c)), [set('opens', I(1))]),
      if_(lt('back', I(0)), [
        if_(ne('opens', I(0)), [retN(I(EL_INERT + EL_ROOT_STEP + EL_ROOT_FRAME), sub('w', I(EL_INERT)))]),
        retN(sub('w', I(EL_INERT)), I(-1)),
      ]),
      if_(ne('opens', I(0)), [retN(add('w', I(EL_ROOT_STEP)), 'back')]),
      if_(and(eq('sb', I(2)), named), [
        if_(lt('w', I(EL_INERT + 2 * EL_ROOT_STEP)), [retN('back', I(-1))]),
        retN(sub('w', I(EL_ROOT_STEP)), 'back'),
      ]),
      retN('w', 'back'),
    ],
  });
  return fns;
}

function rootFns(ir: ParserIR, e: ElementPlan, b: LexScan): Fn[] {
  const R = e.root!, ids = buildLexIdPlan(ir), fns: Fn[] = [];
  if (R.voids && !R.voids.ignoreCase) {
    // s[a, b) is a void name, exactly (voidTags.ignoreCase false)
    const body: Stmt[] = [...R.voids.tags.map((name) => if_(and(eq(sub('b', 'a'), litLen(name)), hasAt('a', name)), [boolRet(T)])), boolRet(F)];
    fns.push({ name: EL_VOID_FN, doc: 'Whether s[a, b) is a void element\'s name.', params: [str, int('a'), int('b')], ret: ['bool'], body });
  } else if (R.voids) {
    // s[a, b) lowercases to a void name: each unit folded, a `k` also as U+212A
    // Each name is folded only where the name's first unit is (and its length, with no `k`): a tag
    // name is read once per tag, so the names that cannot match cost one test each.
    const body: Stmt[] = [if_(ge('a', 'b'), [boolRet(F)]), ...lowUnit('c0', 'a')];
    R.voids.tags.forEach((name, n) => {
      // a name with no `k` has one length: one test of its folded units after the first
      if (!name.includes('k')) { body.push(if_(and(eq('c0', I(name.charCodeAt(0))), isName('a', 'b', name)), [boolRet(T)])); return; }
      const j = `j${n}`, ok = `ok${n}`, inner: Stmt[] = [];
      const firstOk = name[0] === 'k' ? or(eq('c0', I(107)), hasAt('a', KELVIN)) : eq('c0', I(name.charCodeAt(0)));
      inner.push(let_(j, 'a'), let_(ok, I(1)));
      for (const ch of name) {
        const one = ch.toLowerCase() === ch.toUpperCase() ? eq(code(j), I(ch.charCodeAt(0))) : or(eq(code(j), I(ch.charCodeAt(0))), eq(code(j), I(ch.toUpperCase().charCodeAt(0))));
        inner.push(if_(ne(ok, I(0)), [
          ...(ch === 'k' ? [if_(hasAt(j, KELVIN), [set(j, add(j, litLen(KELVIN)))], [if_(and(lt(j, 'b'), one), [set(j, add(j, I(1)))], [set(ok, I(0))])])]
            : [if_(and(lt(j, 'b'), one), [set(j, add(j, I(1)))], [set(ok, I(0))])]),
        ]));
      }
      inner.push(if_(and(ne(ok, I(0)), eq(j, 'b')), [boolRet(T)]));
      body.push(if_(firstOk, inner));
    });
    body.push(boolRet(F));
    fns.push({ name: EL_VOID_FN, doc: 'Whether s[a, b) is a void element\'s name (lowercased as toLowerCase folds it).', params: [str, int('a'), int('b')], ret: ['bool'], body });
  }
  if (R.raw) fns.push(...rootRawFns(ir, e, b));
  if (R.inert) fns.push(...inertFns(ir, e, b));
  if (R.noSelf.length) {
    // at p: the closeMarker right before an open tag's tagClose (the tag's whitespace between),
    // in the open tag of a raw-text element that ignores a self-close: its end, else -1
    const blank = (at: Ex) => and(lt(at, len('s')), inRanges(code(at), e.tagBlank ?? []));
    if (!e.tagBlank) throw new Error('portable: rawText.ignoreSelfClose needs a tag whitespace of its own (grammar-analysis tagBlankOf)');
    fns.push({
      name: EL_NO_SELF_FN, doc: 'In the open tag named s[a, b): the end of a closeMarker at p that is no token (a raw-text element ignores a self-close), or -1.',
      params: [str, int('a'), int('b'), int('p')], ret: ['int'],
      body: [
        if_(not(and(isAny('a', 'b', R.noSelf), hasAt('p', e.closeMarker))), [NONE]),
        let_('q', add('p', litLen(e.closeMarker))), while_(blank('q'), [set('q', add('q', I(1)))]),
        if_(hasAt('q', e.tagClose), [ret(add('p', litLen(e.closeMarker)))]), NONE,
      ],
    });
  }
  // The keyword literals a tag token of ElementPlan.tagKw may be: the interpreter gives it the id of
  // its text when that text is a keyword literal (lexKwT). Looked up among the keywords alone.
  const kws = e.tagKw.length ? ids.lids.slice(1).filter(isKeywordLiteral) : [];
  if (e.tagKw.length) fns.push({
    name: EL_KW_FN, doc: 'The literal id of the keyword s[a, b) is, or 0 (a tag token\'s).',
    params: [str, int('a'), int('b')], ret: ['int'],
    body: [...kws.map((kw) => if_(and(eq(sub('b', 'a'), litLen(kw)), hasAt('a', kw)), [boolRet(I(lidOf(ids, kw)))])), boolRet(I(0))],
  });
  return fns;
}

// The regex-or-division rule (grammar regexContext): whether a token is a value, after which a slash divides; written once, as the
// one expression every target prints, from the target's own spelling of its parts (each a test, `member` one that `not` can stand
// before). Each lexer prints it over its running state
// (prevIsValue; an element lexer adds the tokens of its tags), and VALUE_FN is it as a function over the state a document's tokens
// keep, which the relex asks (relex-family.ts rxTriedFn). `member`, the one part that reads a second token, is asked last of its
// three. A postfix operator that followed no value falls through to `kind` and `text`, which are false for it (valueTables), so
// its table is read once. The interpreter has its own rule (lexer.ts), the oracle.
export type ValueParts = {
  postfix: string; lb: string;                  // the token is a postfix-or-prefix operator (`++`, `!`); that followed a value
  ident: string; word: string; member: string;  // a name; its text is a word before an expression (`return`); a member accessor stands before it (`a.return`)
  close: string; lc: string;                    // a `)`; that closed a head (`if (x)`)
  kind: string; text: string;                   // a value by its kind; by its text (no postfix operator is either)
};
export function valueRule(L: Lowering, p: ValueParts): string {
  const part = (r: Printed): R => ({ ...r, ty: 'bool', nat: 'bool' }), of = (c: string): R => part({ c, prec: ATOM });
  const no = (a: R): R => part(L.expr.not(a)), both = (a: R, b: R): R => part(L.expr.bin('and', a, b)), either = (a: R, b: R): R => part(L.expr.bin('or', a, b));
  const wordHere = both(both(of(p.ident), of(p.word)), no(of(p.member)));
  const value = both(both(no(wordHere), no(both(of(p.close), of(p.lc)))), either(of(p.kind), of(p.text)));
  return either(both(of(p.postfix), of(p.lb)), value).c;
}
/** The rule's tables by literal id and by token kind (each target prints them as it prints a flag table). */
export function valueTables(ir: ParserIR, ids: LexIdPlan): { divT: boolean[]; divK: boolean[]; rxT: boolean[] } {
  const c = ir.regexCtx!, divK = ids.kids.map(() => false);
  for (const k of kidsIn(ids, c.divisionTypes)) divK[k] = true;   // (TypeScript lists a kind it does not have, JavaScript's LegacyNumber)
  // A postfix operator is punctuation, which is no value by its kind: what lets the rule read their table once.
  const other = ir.tokens.find((t) => c.divisionTypes.includes(t.name) && tokenLiterals(ir, t, c.postfixAfterValue).length > 0);
  if (other) throw new Error(`the regexContext of this grammar needs a rule that is not written: a ${other.name} token may be a postfix operator`);
  if (divK[0]) throw new Error('the regexContext of this grammar needs a rule that is not written: punctuation is a value by its kind');
  const divT = lidFlagTable(ids, c.divisionTexts), pav = lidFlagTable(ids, c.postfixAfterValue);
  return { divT: divT.map((v, i) => v && !pav[i]), divK, rxT: lidFlagTable(ids, c.regexTexts) };
}

function containerFns(c: NonNullable<ParserIR['container']>): Fn[] {
  const same = { name: MK_SAME_FN, params: [str, int('a'), int('b'), int('c'), int('d')], ret: ['bool' as const] };
  const exactly = (a: Ex, bb: Ex, names: string[]): Expr => any(names.map((k) => and(eq(sub(bb, a), litLen(k)), hasAt(a, k))));
  const named = c.ignoreCase ? isAny : exactly;
  // (a rule's name is compared by the target's own equality of its tokens' texts: cursor.algo.ts mkText)
  return c.back !== null ? [] : [...(!c.ignoreCase ? [{
    ...same, doc: 'Whether the end tag name s[c, d) is the start tag name s[a, b).',
    body: [
      if_(ne(sub('d', 'c'), sub('b', 'a')), [boolRet(F)]),
      let_('i', 'a'), let_('j', 'c'),
      while_(lt('i', 'b'), [if_(ne(code('i'), code('j')), [boolRet(F)]), set('i', add('i', I(1))), set('j', add('j', I(1)))]),
      boolRet(T),
    ],
  }] as Fn[] : [{
    name: MK_FOLD_FN,
    doc: 'Where the text at c that equals s[a, b) once both are lowercased ends, or -1 (s[a, b) is ASCII).',
    params: [str, int('a'), int('b'), int('c')], ret: ['int'],
    body: [
      let_('i', 'a'), let_('j', 'c'),
      while_(lt('i', 'b'), [
        if_(ge('j', len('s')), [NONE]),
        ...lowUnit('u', 'i'),
        if_(hasAt('j', KELVIN), [if_(ne('u', I(107)), [NONE]), set('j', add('j', litLen(KELVIN)))], [
          ...lowUnit('v', 'j'), if_(ne('u', 'v'), [NONE]), set('j', add('j', I(1))),
        ]),
        set('i', add('i', I(1))),
      ]),
      ret('j'),
    ],
  }, {
    ...same, doc: 'Whether the end tag name s[c, d) is the start tag name s[a, b), whatever their case.',
    body: [boolRet(eq({ k: 'call', fn: MK_FOLD_FN, args: [x('s'), x('a'), x('b'), x('c')] }, 'd'))],
  }] as Fn[]), ...(c.optionalEnd.length === 0 ? [] : [{
    name: MK_OPTIONAL_FN, doc: 'Whether the element named s[a, b) may omit its end tag.',
    params: [str, int('a'), int('b')], ret: ['bool'],
    body: [boolRet(named('a', 'b', c.optionalEnd.map(([k]) => k)))],
  }, {
    name: MK_TRIGGER_FN, doc: 'Whether a start tag named s[c, d) ends the element named s[a, b) (its optional end).',
    params: [str, int('a'), int('b'), int('c'), int('d')], ret: ['bool'],
    body: [...c.optionalEnd.map(([k, ts]) => if_(named('a', 'b', [k]), [boolRet(named('c', 'd', ts))])), boolRet(F)],
  }] as Fn[])];
}

// Whether some identifier-like token has a prefix (`#name`): its scanner falls back to the prefix
// then a Unicode IdentifierName (UNI_IDENT, which the target then prints).
const hasUniPrefix = (ir: Pick<ParserIR, 'identLike' | 'identPrefix'>): boolean => ir.identLike.some((n) => ir.identPrefix[n]);
// Whether a shared function calls UNI_IDENT: that scanner, or the indent lexer (indent-family.ts `names`).
export const readsUniIdent = (ir: Pick<ParserIR, 'identLike' | 'identPrefix' | 'indent'>): boolean => (ir.indent ? ir.identLike.length > 0 : hasUniPrefix(ir));

// The prefixed fallback is taken in tok's scanner (escScan), where the interpreter takes it after
// every token and punct failed. The two agree when no other token and no punct can match a text
// that begins with the prefix and then a unit beyond ASCII (every IdentifierStart the fallback
// takes is one): each must begin with a literal run that leaves the prefix within ASCII (`#!`
// against `#`). Anything else is refused here, loudly, rather than lexed in another order.
function uniPrefixAlone(ir: ParserIR, tok: string, prefix: string): void {
  // a match that begins with run r may begin with prefix + a unit beyond ASCII
  const may = (r: string): boolean => {
    const n = Math.min(r.length, prefix.length);
    if (r.slice(0, n) !== prefix.slice(0, n)) return false;
    return r.length <= prefix.length || r.charCodeAt(prefix.length) >= 128;
  };
  const c0 = prefix.charCodeAt(0);
  const reaches = (fb: { bytes: number[]; nonAscii: boolean } | null): boolean => fb === null || (c0 < 128 ? fb.bytes.includes(c0) : fb.nonAscii);
  // the literal runs a match of t begins with ('' when it may begin with no literal)
  const runsOf = (t: LexTok): string[] => {
    switch (t.kind) {
      case 'string': return [t.delim];
      case 'line': return [t.prefix];
      case 'block': return [t.open];
      case 'run': return [''];
      case 'runBail': case 'pattern': return tokenPatternLiteralRuns(t.pattern);
    }
  };
  const clash = [
    ...scannedTokens(ir).filter((t) => t.name !== tok && reaches(lexTokFirstBytes(t)) && runsOf(t).some(may)).map((t) => `token ${t.name}`),
    ...ir.puncts.filter((v) => reaches(punctFirstBytes(v)) && may(v)).map((v) => `punct ${JSON.stringify(v)}`),
  ];
  if (clash.length) throw new Error(`lex-family: ${tok}'s Unicode fallback (${JSON.stringify(prefix)} then an IdentifierName beyond ASCII) is taken in its scanner, but ${clash.join(', ')} may also match there; the interpreter would try it first`);
}

// ── An unterminated token (the emit option `recovery`) ──
// A delimited token whose closer is missing still ends, at a point its own declaration gives: its
// pattern with the closer taken away, every repeat greedy. A block comment (`block`) or a `string`
// (delim..delim) runs from its opener to the end of input; a `pattern` token of the form
// seq(opener, body..., closer, nullable tail) (a literal opener and closer) ends where its body
// stops: JavaScript's string before a line terminator (its body excludes them), a regex before a
// line terminator. An alternation has the forms of its branches. A `line` or `run` token always
// terminates. The recovery lexer tries these forms where no token matched, before punctuation,
// and delivers the match as a token of its kind with one diagnostic (recovery-family.ts DK_UNTERM).
export const openScannerName = (tok: string): string => scannerName(`${tok}_open`);
const greedy = (p: TokenPattern): TokenPattern => (typeof p === 'string' ? p : p.type === 'repeat' ? { ...p, greedy: true, body: greedy(p.body) } : p.type === 'seq' || p.type === 'alt' ? { ...p, items: p.items.map(greedy) } : p);
function openPattern(p: TokenPattern): TokenPattern | null {
  if (typeof p === 'string') return null;
  if (p.type === 'alt') {
    const fs = p.items.map(openPattern).filter((f): f is TokenPattern => f !== null);
    return fs.length === 0 ? null : fs.length === 1 ? fs[0]! : { type: 'alt', items: fs };
  }
  if (p.type !== 'seq' || typeof p.items[0] !== 'string' || p.items[0] === '') return null;
  let c = p.items.length - 1;
  while (c > 0 && typeof p.items[c] !== 'string' && minUnits(p.items[c]!) === 0) c--;
  if (c === 0 || typeof p.items[c] !== 'string' || p.items[c] === '') return null;
  return { type: 'seq', items: p.items.slice(0, c).map(greedy) };
}
// A skip token (a comment) has a form only where it runs to the end of input (a block comment):
// an unterminated comment swallows the rest of the text, and so it is the lex's last error.
export function openForm(t: LexTok): TokenPattern | null {
  if (t.skip && t.kind !== 'block' && t.kind !== 'string') return null;
  const toEnd = (open: string, guard: TokenPattern | null): TokenPattern => ({ type: 'seq', items: [open, ...(guard ? [guard] : []), { type: 'repeat', body: { type: 'anyChar' }, min: 0, greedy: true }] });
  switch (t.kind) {
    case 'block': return toEnd(t.open, t.guard);
    case 'string': return toEnd(t.delim, null);
    case 'pattern': return openPattern(t.pattern);
    default: return null;
  }
}
// The scanned tokens that have an unterminated form, in the lexer's order. A regex with a context
// (RegexCtx) has none: where the lexer's guess says a regex may begin and none closes, its strict
// lex reads the slash as division, and a valid text relies on that (`/x//a`, a regex divided by
// `a`: the guess calls the position after a regex one where a regex may begin). Which one it is,
// only the parse knows (tsc rescans the slash from its parser); so an unclosed regex stays the
// division and the parse's repairs.
// An indent grammar has none either: its lexer (indent-family.ts) takes a token from its scanner
// alone, and where none matches the character is the total lex's token of no kind.
export const openTokens = (ir: Pick<ParserIR, 'tokens' | 'tpl' | 'regexCtx'> & { elements?: ElementPlan | null; indent?: unknown }): LexTok[] =>
  (ir.indent ? [] : scannedTokens(ir).filter((t) => openForm(t) !== null && t.name !== ir.regexCtx?.regexToken));

// How many characters before the token's start p's lookbehinds and line-start anchors can read,
// `done` characters of the token being consumed before p for certain (counted along a sequence's
// one-character items and literals; anything else counts none).
function charsBefore(p: TokenPattern, done: number): number {
  if (typeof p === 'string') return 0;
  switch (p.type) {
    case 'anchor': return p.kind === 'lineStart' ? Math.max(0, 1 - done) : 0;
    case 'lookbehind': { const items = typeof p.body !== 'string' && p.body.type === 'seq' ? p.body.items : [p.body]; return Math.max(0, items.reduce<number>((n, it) => n + (typeof it === 'string' ? [...it].length : 1), 0) - done); }
    case 'seq': { let d = done, n = 0; for (const it of p.items) { n = Math.max(n, charsBefore(it, d)); d += typeof it === 'string' ? [...it].length : it.type === 'charClass' || it.type === 'anyChar' ? 1 : 0; } return n; }
    case 'alt': return Math.max(0, ...p.items.map((it) => charsBefore(it, done)));
    case 'repeat': case 'lookahead': return charsBefore(p.body, done);
    default: return 0;
  }
}

type Family = { sets: CharSet[]; fns: Fn[]; runs: boolean; finds: boolean; lids: boolean; stopSets: number[][] };
const families = new WeakMap<ParserIR, Family>();
const openFamilies = new WeakMap<ParserIR, Family>();
// The scanners of ir's tokens; with `open` (the recovery lexer), the unterminated forms' too,
// after them (so every scanner of the default family is the same function under the same name).
export function lexScanFamily(ir: ParserIR, open = false): Family {
  const cache = open ? openFamilies : families;
  let f = cache.get(ir);
  if (!f) {
    const b = new LexScan(buildLexIdPlan(ir).lids);
    // (an indent grammar's scanners are called by the shared indent lexer, never spliced)
    // A skip token's scanner (a comment's) runs once per comment, not per token, and its loop over
    // the comment is its cost: it is kept out of the dispatch loop (cold: out of line, no branch
    // hint; comments are not rare in every text), whose registers are then allocated for the
    // tokens. (Measured in the Rust lexer, lane elemspeed jobs r2-2 and profile 50633587853: inlined,
    // a comment arm shifted the loop's allocation by about one instruction per token; `rare`'s
    // #[cold] hint left typescript.js +0.4%.)
    for (const t of scannedTokens(ir)) {
      const hot = !ir.indent && !t.skip;
      b.fns.push({ ...b.scanner(t, readsEscapes(ir, t) ? ir.identPrefix[t.name] ?? '' : null), inline: hot, ...(!ir.indent && t.skip ? { cold: true } : {}) });
    }
    // Only a scanner that checks an escape (escScan) calls the escape check, and only it the class.
    if (b.escCalled) {
      b.fns.push({ name: UNI_CLASS, doc: '', params: [{ name: 'cp', ty: 'int' }], ret: ['int'], body: [], extern: true });
      if (ir.noteEscapes) b.fns.push({ name: ESC_NOTE, doc: '', params: [], ret: [], body: [], extern: true });
      b.fns.push(b.identEsc(ir.noteEscapes === true));
    }
    // (the shared indent lexer extends a name and reads one that begins beyond ASCII itself: indent-family.ts)
    if (ir.indent && ir.identLike.length) b.fns.push({ name: UNI_EXT, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'e', ty: 'int' }], ret: ['int'], body: [], extern: true });
    if (readsUniIdent(ir)) {
      if (!ir.indent) for (const n of ir.identLike) if (ir.identPrefix[n]) uniPrefixAlone(ir, n, ir.identPrefix[n]!);
      b.fns.push({ name: UNI_IDENT, doc: '', params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['int'], body: [], extern: true });
    }
    if (ir.tpl) b.fns.push(b.tplSpan(ir.tpl));
    b.fns.push(...punctNotBeforeFns(ir));
    if (ir.elements) b.fns.push(...elementFns(ir, ir.elements, b, open));
    // A token that reads before its start (a lookbehind, a line-start anchor), under a windowed
    // relex: after an edit the old tokens past a resync token are adopted unread, and every one
    // of them starts at least one character after that token's start, so a read of ONE character
    // before a token's start stays in unchanged text; a longer one could reach the edit.
    if (relexMode(ir).window) for (const t of scannedTokens(ir)) {
      const n = t.kind === 'pattern' || t.kind === 'runBail' ? charsBefore(t.pattern, 0) : 0;
      if (n > 1) throw new Error(`lex-family: token ${t.name} reads ${n} characters before its start; an incremental document of this lexer mode keeps tokens after an edit that such a read could reach (one character is the limit)`);
    }
    if (ir.indent) b.fns.push(...indentFns(ir, ir.indent, { scanner: (name, pattern, skip) => b.scanner({ kind: 'pattern', name, pattern, skip }, null), matcher: (pattern) => b.exact(pattern), tokenLiterals: (t) => lexerLiterals(ir, t, buildLexIdPlan(ir).lids.slice(1)), mayBePunct: (t) => signLiterals(ir, t, buildLexIdPlan(ir).lids.slice(1)).length > 0 }, open));
    if (ir.elements?.root) b.fns.push(...rootFns(ir, ir.elements, b));
    if (ir.container) b.fns.push(...containerFns(ir.container));
    const noted = new Set(lexLookPlan(ir).arms.flatMap((a) => a.cands.filter((c) => c.readEnd !== null && 'fn' in c.readEnd).map((c) => c.tok!)));
    // (a text token's read-end routine may be the frame step's already)
    for (const t of scannedTokens(ir)) if (noted.has(t.name) && !b.fns.some((f) => f.name === readEndName(t.name))) b.fns.push(b.readEnd(t, lineWalk(t, 'start')));
    for (const o of lexLookPlan(ir).over) if (o.fn !== null) { const t = scannedTokens(ir).find((d) => d.name === o.tok)!; b.fns.push(b.readOver(t, lineWalk(t, 'end')!)); }
    // the total relex's (relex-family.ts relexTotalFns): its plan notes more failed scans, the unterminated forms' too
    if (open) {
      const tot = lexLookPlan(ir, true).arms.flatMap((a) => a.cands.filter((c) => c.readEnd !== null && 'fn' in c.readEnd));
      for (const t of scannedTokens(ir)) if (tot.some((c) => !c.open && c.tok === t.name) && !b.fns.some((f) => f.name === readEndName(t.name))) b.fns.push(b.readEnd(t, lineWalk(t, 'start')));
      for (const t of openScans(ir)) if (tot.some((c) => c.open && c.tok === t.name)) b.fns.push(b.readEnd(openTok(t), lineWalk(openTok(t), 'start')));
    }
    if (open && cutQuotes(ir).length) b.fns.push(quoteCutFn(ir, b), ...quoteEndFns(ir, (name) => b.fns.find((f) => f.name === name)!));
    if (open) for (const t of openScans(ir)) {
      const doc = `${t.name} without its closer (an unterminated ${t.name}): where it ends.`;
      // A form that runs to the end of input needs only its opener (and guard) matched.
      const toEnd = (lead: Stmt[]): Fn => ({ ...sig(openScannerName(t.name), doc, [if_(lt('p', I(0)), [NONE]), ...lead, ret(len('s'))]), cold: true });
      if (t.kind === 'block') {
        const guard = t.guard === null ? [] : [if_(lt(call(b.exact(t.guard), add('p', litLen(t.open))), I(0)), [NONE])];
        b.fns.push(toEnd([if_(not(hasAt('p', t.open)), [NONE]), ...guard]));
      } else if (t.kind === 'string') b.fns.push(toEnd([if_(not(hasAt('p', t.delim)), [NONE])]));
      else b.fns.push({ ...b.scanner({ kind: 'pattern', name: `${t.name}_open`, pattern: openForm(t)!, skip: t.skip }, null), cold: true, doc });
    }
    if (b.wideUnits) b.fns.push(wideUnitFn());
    f = { sets: b.sets, fns: b.fns, runs: b.runs, finds: b.finds, lids: b.lids, stopSets: [...b.stopSets.values()] };
    cache.set(ir, f);
  }
  return f;
}

export function emitLexScan(ir: ParserIR, lowering: Lowering, open = false): string {
  const { sets, fns, runs, finds, stopSets } = lexScanFamily(ir, open);
  return [...(runs ? [lowering.runEndFn] : []), ...(finds ? [lowering.findFn] : []), ...stopSets.map((st) => lowering.findAnyFn(st)), printFns(lowering, lowering.spliceInline ? fns.filter((f) => !f.inline) : fns, sets)].join('\n');
}

// A punctuation literal's declared lookahead (ParserIR.punctNotBefore): `(s, p) -> bool`, whether the
// unit at p (the one right after the literal) is in the class after which the lexer does not form
// it; false at the end of s. Each target's punctuation line tests it after the literal matched.
export const punctNotBeforeName = (ir: Pick<ParserIR, 'puncts'>, lit: string): string => `lexNotBefore${ir.puncts.indexOf(lit)}`;
const punctNotBeforeFns = (ir: ParserIR): Fn[] => Object.entries(ir.punctNotBefore).map(([lit, rs]) => sig2(punctNotBeforeName(ir, lit),
  `Whether the unit at p keeps ${JSON.stringify(lit)} from being formed before it.`,
  [if_(ge('p', len('s')), [ret(F)]), let_('c', code('p')), ret(inRanges('c', rs))]));
const sig2 = (name: string, doc: string, body: Stmt[]): Fn => ({ name, doc, params: [{ name: 's', ty: 'str' }, { name: 'p', ty: 'int' }], ret: ['bool'], body });

// Scanners return -1 or a position, never this.
const UNSET = -2;

// The scanner for `token` as statements in the caller's scope: `out` is declared and left holding
// what the scanner returns for source `s` at position `p` (the caller's variables). A scanner kept
// out of line (a skip token's: lexScanFamily) is called there, the others are spliced.
export function emitScanInline(ir: ParserIR, lowering: Lowering, token: string, at: { s: string; p: string; out: string }): string[] {
  const { sets, fns } = lexScanFamily(ir);
  const f = fns.find((g) => g.name === scannerName(token));
  if (!f) throw new Error(`lex-family: no scanner for ${token}`);
  const body = f.inline ? inlineFn(f, [at.s, at.p], at.out, UNSET) : [let_(at.out, { k: 'call', fn: f.name, args: [x(at.s), x(at.p)] })];
  return printStmts(lowering, fns, sets, [{ name: at.s, ty: 'str' }, { name: at.p, ty: 'int' }], body);
}

// ---- trivia: where the skip tokens (comments) of a gap between tokens are ----
// The lexer keeps no skip token: between two consecutive tokens it read only whitespace and skip
// tokens. The trivia walk derives them from the token stream instead of the lexer recording them:
// over a gap [a, b) it tries the skip scanners in the lexer's order at each unit and steps one
// unit where none matches (whitespace). That is the lexer's own answer, since at a gap position
// every candidate the lexer tried before the skip token that matched there failed, and a skip
// token never starts with a whitespace unit (checked below). So the spans of a document follow
// its tokens: an incremental edit that keeps its tokens right keeps them right, with nothing
// stored. The emitted module prints it only when asked (EmitOptions.trivia); the default lexer
// pays nothing.
export const TRIVIA_FN = 'lexTrivia';
// The skip tokens a trivia span can be, in the lexer's order: a span's kind is an index here.
export const triviaKinds = (ir: ParserIR): string[] => scannedTokens(ir).filter((t) => t.skip).map((t) => t.name);
// ASCII units the lexers skip as whitespace (JS_WS's and the line terminators).
const WS_UNITS = new Set([9, 10, 11, 12, 13, 32]);

// The tries of a gap walk at unit p (once `moved` is set, the rest are skipped): the skip tokens in
// the lexer's order, then, with `open` (the recovery lexer), the unterminated forms of the skip
// tokens, as the lexer tries them where no token matched. `found(i, m, opened)` is what a match of
// skip token i (its index in the trivia kinds) ending at m does, before p moves to m.
type GapFound = (i: number, m: string, opened: boolean) => Stmt[];
function gapTries(ir: ParserIR, fns: Fn[], open: boolean, p: string, moved: string, tag: string, found: GapFound): Stmt[] {
  const skips = scannedTokens(ir).filter((t) => t.skip);
  if (!skips.length) throw new Error('lex-family: trivia: the grammar declares no skip token (nothing lies between its tokens but whitespace)');
  const tried = [...skips.map((t, i) => ({ t, i, fn: scannerName(t.name), opened: false })), ...(open ? openTokens(ir).filter((t) => t.skip).map((t) => ({ t, i: skips.indexOf(t), fn: openScannerName(t.name), opened: true })) : [])];
  return tried.map(({ t, i, fn: fname, opened }, j) => {
    const fb = lexTokFirstBytes(t);
    // A token that may begin beyond ASCII is tried at every non-ASCII unit: only one that begins
    // with a literal (a line or block comment), not whitespace, whose first unit in any encoding is
    // where its character begins, so it never matches inside a character or inside whitespace.
    const lead = t.kind === 'line' ? t.prefix : t.kind === 'block' ? t.open : null;
    const wide = !!fb?.nonAscii;
    if (!fb || fb.bytes.some((u) => WS_UNITS.has(u)) || (wide && (lead === null || /^\s/u.test(lead))))
      throw new Error(`lex-family: trivia: skip token '${t.name}' may begin with whitespace, or beyond ASCII without a literal (the gap walk could start it inside whitespace or a character)`);
    const f = fns.find((g) => g.name === fname);
    if (!f) throw new Error(`lex-family: no scanner for ${t.name}`);
    const m = `${tag}${j}`;
    return if_(and(eq(moved, I(0)), any([...fb.bytes.map((u) => eq(code(p), I(u))), ...(wide ? [ge(code(p), I(128))] : [])])), [
      // (a gated token is rare, and its test is the scanner's own: called)
      ...(ir.gates?.[t.name] ? [let_(m, call(fname, p))] : inlineFn(f, ['s', p], m, UNSET)),
      if_(gt(m, p), [...found(i, m, opened), set(p, m), set(moved, I(1))]),
    ]);
  });
}
const pushTriple = (out: string, a: Ex, b: Ex, c: Ex): Stmt[] => [{ k: 'push', list: out, e: x(a) }, { k: 'push', list: out, e: x(b) }, { k: 'push', list: out, e: x(c) }];

// With `open` (the recovery lexer), a gap may end in an unterminated skip token: its span has the
// token's kind.
export function emitLexTrivia(ir: ParserIR, lowering: Lowering, open = false): string {
  const { sets, fns } = lexScanFamily(ir, open);
  const p = 'tv_p', out = 'tv_out', moved = 'tv_moved';
  const tries = gapTries(ir, fns, open, p, moved, 'tv_m', (i, m) => pushTriple(out, p, m, I(i)));
  const body: Stmt[] = [
    { k: 'let', name: out, ty: 'ints', init: { k: 'newList', ty: 'ints' } },
    let_(p, 'a'),
    while_(lt(p, 'b'), [let_(moved, I(0)), ...tries, if_(eq(moved, I(0)), [set(p, add(p, I(1)))])]),
    ret(out),
  ];
  const fn: Fn = {
    name: TRIVIA_FN, doc: 'The skip tokens of the gap [a, b) between two tokens of s: (start, end, kind) triples, kind an index into the trivia kinds.',
    params: [{ name: 's', ty: 'str' }, { name: 'a', ty: 'int' }, { name: 'b', ty: 'int' }], ret: ['ints'], body,
  };
  return printFns(lowering, [...fns, fn], sets, [], [], (f) => f === fn, false);
}

// ---- a total lex's diagnostics: its unterminated tokens ----
// A total lex keeps one error, its last (total parsing needs only whether there was one); the
// tokens say the rest. A token of a kind with an unterminated form is unterminated exactly when its
// own scanner does not end it where it ends (the lexer took the form because that scanner failed).
// An unterminated skip token runs to the end of input (openForm): it ends the gap after the last
// token, and the trivia walk of that gap (gapTries, with the unterminated forms) finds it as the
// lexer did. So the diagnostics follow the tokens, with nothing stored beside them: an incremental
// document whose tokens equal a fresh total lex's has its diagnostics too.
// A token is FLAGGED when it is a character no token begins with (kind and literal 0) or carries a
// diagnostic (lexDiagOf): a total document keeps the indices of its flagged tokens (lexFlags; the
// total relex keeps the list, relex-family.ts relexFlagSplice), and its diagnostics are those of the
// listed tokens and of the gap after the last token (lexDiags), so an edit does not ask every token.
export const LEX_DIAGS_FN = 'lexDiags';
export const LEX_FLAGS_FN = 'lexFlags';
export const LEX_DIAG_OF_FN = 'lexDiagOf';
export const LEX_FLAGGED_FN = 'lexFlagged';
// (a cut raw body, lexElCut) whether the raw body before or at token i was cut; the token that carries the answer is flagged:
// the body, or, where the body is empty (a region entered from code: `<style></sty`), the open tag's tagClose. In a root
// region its diagnostic is an unterminated token's; in the other the parser says what the close tag lacks.
export const LEX_CUT_FN = 'lexCutBody';
export const LEX_CUT_TAG_FN = 'lexCutTag';
function cutBodyFns(ir: ParserIR, fnOf: (name: string) => Fn): Fn[] {
  const e = ir.elements!, ids = buildLexIdPlan(ir), root = !!e.root;
  const tok = (i: Ex, f: 'off' | 'end' | 'kid' | 'lid'): Expr => ({ k: 'tokInt', t: { k: 'at', list: x('toks'), i: x(i) }, f });
  const raw = any(rawKinds(ir).map((n) => eq(tok('i', 'kid'), I(kidOf(ids, n)))));
  const is = (t: string): Expr => eq('l', I(lidOf(ids, t)));
  const back: Stmt = set('j', sub('j', I(1)));
  const name = (n: Ex): Stmt[] => [let_('a', tok(n, 'off')), let_('b', tok(n, 'end'))];
  return [{
    name: LEX_CUT_TAG_FN, doc: root ? 'The name token of the open tag before the raw body i of toks (-1: none).' : 'The name token of the open tag before the raw body i of toks, or whose tagClose i is (-1: none).',
    params: [{ name: 'toks', ty: 'toks' }, { name: 'i', ty: 'int' }], ret: ['int'],
    body: [
      let_('j', sub('i', I(1))),
      if_(raw, [back]),
      let_('n', I(-1)),
      ...(root ? [] : [let_('d', I(0))]),
      while_(ge('j', I(0)), [
        let_('l', tok('j', 'lid')),
        // (in a root region a tagOpen inside an open tag begins no tag: the name is the first one's)
        ...(root ? [if_(is(e.tagClose), [BREAK]), if_(is(e.tagOpen), [set('n', add('j', I(1)))])] : [
          // past the holes and the tags inside it
          if_(or(is(e.tagClose), is(e.holeClose)), [set('d', add('d', I(1)))], [if_(or(is(e.tagOpen), is(e.holeOpen)), [
            if_(eq('d', I(0)), [set('n', add('j', I(1))), BREAK]),
            set('d', sub('d', I(1))),
          ])]),
        ]),
        back,
      ]),
      ret('n'),
    ],
  }, {
    name: LEX_CUT_FN, doc: root ? `Whether token i is a cut raw body (lexElCut)${cutQuotes(ir).length ? ', or an open quote with a second one behind it (lexQuoteCut)' : ''}.` : 'Whether token i is a cut raw body (lexElCut), or the tagClose before an empty one.',
    params: [{ name: 's', ty: 'str' }, { name: 'toks', ty: 'toks' }, { name: 'i', ty: 'int' }], ret: ['bool'],
    body: [
      let_('e', tok('i', 'end')),
      // (an open quote: a strict lex ends it at its second one)
      ...quoteToks(ir).map((n) => if_(eq(tok('i', 'kid'), I(kidOf(ids, n))), [let_('sp', tok('i', 'off')), ...inlineFn(fnOf(scannerName(n)), ['s', 'sp'], 'se', UNSET), ret(and(ge('se', I(0)), ne('se', 'e')))])),
      if_(not(raw), [
        ...(root ? [ret(F)] : [
          if_(or(ne(tok('i', 'lid'), I(lidOf(ids, e.tagClose))), not(hasAt('e', e.tagOpen + e.closeMarker))), [ret(F)]),
          let_('n', call4(LEX_CUT_TAG_FN, 'toks', 'i')),
          if_(or(lt('n', I(0)), ge('n', 'i')), [ret(F)]),
          ...name('n'),
          { k: 'letCall', names: ['_', 'rk', '_'], call: call4(EL_RAW_FN, 's', 'a', 'b', 'e', I(0)) } as Stmt,
          if_(or(eq('rk', I(0)), not(call4(EL_CUT_AT_FN, 's', 'a', 'b', 'e'))), [ret(F)]),
          { k: 'letCall', names: ['re', '_'], call: call4(EL_CUT_FN, 's', 'a', 'b', 'e', I(0)) } as Stmt,
          ret(eq('re', 'e')),
        ]),
      ]),
      if_(ge('e', len('s')), [ret(F)]),
      // (with no closeMarker tag behind the body it was cut; with one, the names decide)
      if_(not(hasAt('e', e.tagOpen + e.closeMarker)), [ret(T)]),
      let_('t', call4(LEX_CUT_TAG_FN, 'toks', 'i')),
      if_(lt('t', I(0)), [ret(F)]),
      ret(call4(EL_CUT_AT_FN, 's', tok('t', 'off'), tok('t', 'end'), 'e')),
    ],
  }];
}
// `dk`: the diagnostic kinds (recovery-family.ts DK_*) of an unterminated token and of an invalid escape.
export function emitLexDiags(ir: ParserIR, lowering: Lowering, dk: { unterm: number; badEscape: number }): string {
  const { sets, fns } = lexScanFamily(ir, true);
  const ids = buildLexIdPlan(ir);
  const out = 'ld_out';
  const fnOf = (name: string): Fn => {
    const f = fns.find((g) => g.name === name);
    if (!f) throw new Error(`lex-family: no scanner ${name}`);
    return f;
  };
  const tok = (i: Ex, f: 'off' | 'end' | 'kid' | 'lid'): Expr => ({ k: 'tokInt', t: { k: 'at', list: x('toks'), i: x(i) }, f });
  const push = (a: Ex, b: Ex, kid: Ex, kind: Ex): Stmt[] => [...pushTriple(out, a, b, kid), { k: 'push', list: out, e: x(kind) }];
  const diag = (kind: number, kid: Ex): Stmt => ({ k: 'return', es: [I(kind), x(kid)] });
  // What a diagnostic reads: the scanner of its own kind at the token's start (or the template
  // span after its lead), forward from there; nothing before the start, no other token.
  const checks: Stmt[] = openTokens(ir).filter((t) => !t.skip).map((t, j) => if_(eq('ld_kid', I(kidOf(ids, t.name))), [
    ...inlineFn(fnOf(scannerName(t.name)), ['s', 'ld_a'], `ld_m${j}`, UNSET),
    if_(ne(`ld_m${j}`, 'ld_b'), [diag(dk.unterm, 'ld_kid')]),
  ]));
  // A tag's quoted token that the mending lex ended in front of its closing quote (mendQuote).
  [...new Set(mendQuotes(ir).map((q) => q.token))].forEach((name, j) => checks.push(if_(eq('ld_kid', I(kidOf(ids, name))), [
    ...inlineFn(fnOf(scannerName(name)), ['s', 'ld_a'], `ld_q${j}`, UNSET),
    if_(ne(`ld_q${j}`, 'ld_b'), [diag(dk.unterm, 'ld_kid')]),
  ])));
  // A template piece that ends the input without its closer (the whole template, or the tail after
  // a hole; a zero-width tail closes a hole still open at the end of input): its span has no end.
  // The diagnostic names the template ("unterminated Template"), whichever piece it is.
  const tpl = ir.tpl;
  if (tpl) {
    const [whole, tail] = tplEndKids(ir, ids);
    for (const [kid, lead] of [[whole!, tpl.open], [tail!, tpl.interpClose]] as const) {
      const span: Expr = call4(TPL_SPAN, 's', add('ld_a', litLen(lead)), ...(tplSpanStrict(tpl) ? [F] : []));
      checks.push(if_(eq('ld_kid', I(kid)), [if_(lt(span, I(0)), [diag(dk.unterm, I(whole!))])]));
    }
  }
  // An identifier whose escapes spell no IdentifierName (its scanner's lexer error).
  // (an indent grammar's names have no escapes: parser-ir.ts indentPlanOf)
  if (!ir.indent) scannedTokens(ir).filter((t) => ir.identLike.includes(t.name)).forEach((t, j) => checks.push(if_(eq('ld_kid', I(kidOf(ids, t.name))), [
    ...inlineFn(fnOf(scannerName(t.name)), ['s', 'ld_a'], `ld_e${j}`, UNSET),
    if_(lt(`ld_e${j}`, I(-1)), [diag(dk.badEscape, 'ld_kid')]),
  ])));
  // The gap after the last token: whitespace and skip tokens, and an unterminated one where it ends.
  const skipKinds = triviaKinds(ir);
  const p = 'ld_p', moved = 'ld_moved';
  const gap: Stmt[] = !openTokens(ir).some((t) => t.skip) ? [] : [
    let_(p, I(0)),
    if_(gt(len('toks'), I(0)), [set(p, tok(sub(len('toks'), I(1)), 'end'))]),
    while_(lt(p, len('s')), [
      let_(moved, I(0)),
      // (an unterminated one runs to the end of input: the walk ends there)
      ...gapTries(ir, fns, true, p, moved, 'ld_g', (i, m, opened) => (opened ? push(p, m, I(kidOf(ids, skipKinds[i]!)), I(dk.unterm)) : [])),
      if_(eq(moved, I(0)), [set(p, add(p, I(1)))]),
    ]),
  ];
  // (a grammar with nothing to diagnose (no unterminated token, template or escape) has no lexDiagOf and reads no text)
  const checked = checks.length > 0, cuts = hasCut(ir);
  // a flagged raw body was cut (lexFlagged): in a root region an unterminated token
  const cutKinds = cutEnds(ir) ? rawKinds(ir).map((n) => kidOf(ids, n)) : [];
  const diagOf: Fn = {
    name: LEX_DIAG_OF_FN, doc: 'The lexer diagnostic of the token of kind ld_kid at [ld_a, ld_b) of s, lexed totally: (its diagnostic kind, the kind it names), (-1, 0) when it has none.',
    // (only an unterminated token's check reads its end)
    params: [{ name: 's', ty: 'str' }, { name: 'ld_a', ty: 'int' }, { name: openTokens(ir).some((t) => !t.skip) || mendQuotes(ir).length ? 'ld_b' : '_ld_b', ty: 'int' }, { name: 'ld_kid', ty: 'int' }],
    ret: ['int', 'int'], body: [...checks, { k: 'return', es: [I(-1), I(0)] }],
  };
  const flagged: Fn = {
    name: LEX_FLAGGED_FN, doc: 'Whether token i of s, lexed totally as toks, is flagged: a character no token begins with, or a token with a diagnostic (lexDiagOf).',
    params: [{ name: checked || cuts ? 's' : '_s', ty: 'str' }, { name: 'toks', ty: 'toks' }, { name: 'i', ty: 'int' }], ret: ['bool'],
    body: [
      ...(cuts ? [
        // (asked of every token: a literal has no diagnostic)
        if_(eq(tok('i', 'kid'), I(0)), [ret(cutEnds(ir) ? eq(tok('i', 'lid'), I(0)) : or(eq(tok('i', 'lid'), I(0)), and(eq(tok('i', 'lid'), I(lidOf(ids, ir.elements!.tagClose))), call4(LEX_CUT_FN, 's', 'toks', 'i'))))]),
        if_(and(any(rawKinds(ir).map((n) => eq(tok('i', 'kid'), I(kidOf(ids, n))))), call4(LEX_CUT_FN, 's', 'toks', 'i')), [ret(T)]),
      ] : [if_(and(eq(tok('i', 'kid'), I(0)), eq(tok('i', 'lid'), I(0))), [ret(T)])]),
      ...(checked ? [
        { k: 'letCall', names: ['ld_d', '_'], call: call4(LEX_DIAG_OF_FN, 's', tok('i', 'off'), tok('i', 'end'), tok('i', 'kid')) } as Stmt,
        ret(ge('ld_d', I(0))),
      ] : [ret(F)]),
    ],
  };
  const flags: Fn = {
    name: LEX_FLAGS_FN, doc: 'The flagged tokens of s, lexed totally as toks (lexFlagged): their indices, in order.',
    params: [{ name: 's', ty: 'str' }, { name: 'toks', ty: 'toks' }], ret: ['ints'],
    body: [
      { k: 'let', name: out, ty: 'ints', init: { k: 'newList', ty: 'ints' } },
      { k: 'for', v: 'i', from: I(0), to: len('toks'), body: [if_(call4(LEX_FLAGGED_FN, 's', 'toks', 'i'), [{ k: 'push', list: out, e: x('i') }])] },
      ret(out),
    ],
  };
  const body: Stmt[] = [
    { k: 'let', name: out, ty: 'ints', init: { k: 'newList', ty: 'ints' } },
    ...(checked || cutKinds.length ? [{ k: 'for', v: 'ld_j', from: I(0), to: len('flags'), body: [
      let_('ld_i', { k: 'at', list: x('flags'), i: x('ld_j') }),
      let_('ld_a', tok('ld_i', 'off')), let_('ld_b', tok('ld_i', 'end')),
      ...cutKinds.map((k) => if_(eq(tok('ld_i', 'kid'), I(k)), push('ld_a', 'ld_b', I(k), I(dk.unterm)))),
      ...(checked ? [
        { k: 'letCall', names: ['ld_d', 'ld_k'], call: call4(LEX_DIAG_OF_FN, 's', 'ld_a', 'ld_b', tok('ld_i', 'kid')) } as Stmt,
        if_(ge('ld_d', I(0)), push('ld_a', 'ld_b', 'ld_k', 'ld_d')),
      ] : []),
    ] } as Stmt] : []),
    ...gap,
    ret(out),
  ];
  const fn: Fn = {
    name: LEX_DIAGS_FN, doc: 'The lexer diagnostics of s, lexed totally as toks, whose flagged tokens are flags (lexFlags): its unterminated tokens and its identifiers with an invalid escape, (start, end, kid, diagnostic kind) quads, in order.',
    params: [{ name: checked || cutKinds.length || gap.length ? 's' : '_s', ty: 'str' }, { name: checked || cutKinds.length || gap.length ? 'toks' : '_toks', ty: 'toks' }, { name: checked || cutKinds.length ? 'flags' : '_flags', ty: 'ints' }], ret: ['ints'], body,
  };
  // (nothing to diagnose: nothing calls lexDiagOf)
  const own = [...(checked ? [diagOf] : []), ...(cuts ? cutBodyFns(ir, fnOf) : []), flagged, flags, fn];
  return printFns(lowering, [...fns, ...own], sets, [], [], (g) => own.includes(g), false);
}
