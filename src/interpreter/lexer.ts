// The interpreter's lexer: the plain definition of the grammar's lexical semantics. It reads the
// grammar's facts as they are declared, at run time: per first character the tokens in declaration
// order, each by its own sticky regex, then the punctuation literals longest first. It is also the
// oracle the emitted lexers (src/ir/lex-family.ts) are checked against, so it shares none of their
// tables, loops or decisions. The opt-in modes are steps of the one main loop (lexText), each absent
// unless the grammar declares it: element regions (elementMode: text / tag / raw text), indentation
// (indentMode: INDENT / DEDENT / NEWLINE, block scalars, raw blocks, flow collections, compact
// notation, tag-handle scope) and newline tokens.
//
// A token's text is always its source span (the indentation tokens are zero-width; a newline-mode
// NEWLINE spans its line break). test/lexer-verify.ts gates it against the golden token streams.
import { markupOf, codeRegionOf, rootRawTextOf, attributeAssignOf, attributeValueTexts, innerTagTokenPlan, inertPlanOf, type CodeElementRegion, type InertPlan } from '../grammar/markup-view.ts';
import type { Grammar, ElementRegion, IndentConfig, NewlineConfig, TokenDecl, TokenPattern } from '../grammar/types.ts';
import { collectLiterals, gtComposites, isKeywordLiteral, punctNotBeforeOf, tokenGates, type TokenGate } from '../grammar/grammar-utils.ts';
import { type Directives, SIGNATURE_ENDS, SIGNATURE_LOOK, directivesOf, signatureStart, triviaPattern, tagBlankOf, tagOpenInTag, tagOpenOnlyOpensTags, textStopInRun } from '../grammar/grammar-analysis.ts';
import { identifierClassesOf } from '../grammar/uni-ident.ts';
import { type CSet, info as patternInfo, oneChar } from '../grammar/lex-match-plan.ts';
import {
  tokenBlockPatternFirstCharSet, tokenBlockPatternSource,
  tokenPatternAnchorKinds, tokenPatternFirstCharSet, tokenPatternSource, tokenPatternToRegex,
} from '../grammar/token-pattern.ts';

// The public token model: fresh objects owned by the caller.
// type = the token decl name, '' for a punctuation literal, or one of the synthetic template
// piece types `$templateHead/$templateMiddle/$templateTail`; text = source.slice(offset, end).
export interface Token {
  type: string;
  text: string;
  offset: number;
  k: number;      // interned TYPE kind
  t: number;      // interned LITERAL kind: keyword int for a named token's text, punct int for a '' token's
  newlineBefore: boolean;        // a line terminator preceded this token (ASI / "no LineTerminator here")
  commentBefore: boolean;        // a comment was skipped before this token (a comment ENDS a plain scalar)
  multilineFlowBefore: boolean;  // the flow collection that closed right before this token spanned >1 line
}

// Everything the lexer reads from a grammar: the token declarations, the literal vocabulary
// (rule literals + operator values — the punctuation table), and the mode configs.
export interface LexSpec {
  tokens: TokenDecl[];
  literals: string[];
  // Literals the lexer never forms (they keep their ids): the parser composes them (gtComposites).
  composed?: string[];
  // Punctuators not formed before a unit of a class (Grammar.punctNotBefore, read by punctNotBeforeOf).
  punctNotBefore?: Readonly<Record<string, TokenPattern>>;
  elements?: ElementRegion | null;
  // How code enters an element region (derived: grammar-analysis.ts tagOpenOnlyOpensTags):
  // 'always' = every `tagOpen` in code opens an element; ABSENT = only one where an operand
  // may start (`!prevIsValue()` and the `typeParameters` vetoes).
  elementEntry?: 'always';
  // Whether a tagOpen can stand in a tag (derived: grammar-analysis.ts tagOpenInTag): then it is code there.
  elementTagOpenInTag?: true;
  // A tag's whitespace when it is not the engine's (derived: grammar-analysis.ts tagBlankOf).
  elementTagBlank?: [number, number][];
  // Whether a text token can start inside a text run (derived: grammar-analysis.ts textStopInRun).
  elementTextStopInRun?: true;
  // The region's directives (derived: grammar-analysis.ts directivesOf); ABSENT when it has none.
  elementDirectives?: Directives;
  // What the lexer reads of the root region's inert elements (derived: markup-view.ts inertPlanOf); ABSENT without `elements.inert`.
  elementInert?: InertPlan;
  indent?: IndentConfig | null;
  newline?: NewlineConfig | null;
  // Whitespace is read by the tokens, not skipped (Grammar.whitespace).
  whitespace?: 'token';
  // The skip tokens read in some goals or at a line's start only (grammar-utils.ts tokenGates); ABSENT when it has none.
  gates?: Record<string, TokenGate>;
}

export function lexSpecOf(grammar: Grammar): LexSpec {
  const lits = new Set<string>();
  for (const rule of grammar.rules) for (const l of collectLiterals(rule.body)) lits.add(l);
  for (const level of grammar.precs) for (const op of level.operators) lits.add(op.value);
  // a root region (a markup file) is lexed as it is declared; a region entered from code also gets
  // its derived entry and directives
  const root = grammar.elements?.entry === 'root' ? grammar.elements : undefined;
  if (grammar.markup && !root) markupOf(grammar);  // refuses markup facts without a root region, by name
  if (root) rootRawTextOf(grammar);  // the root's own raw list, checked
  const region = root ? undefined : codeRegionOf(grammar);
  return { tokens: grammar.tokens, literals: [...lits], composed: gtComposites(grammar),
    ...(grammar.punctNotBefore ? { punctNotBefore: grammar.punctNotBefore } : {}),
    ...(tokenGates(grammar) ? { gates: tokenGates(grammar)! } : {}),
    ...(grammar.elements && tagOpenInTag(grammar, grammar.elements) ? { elementTagOpenInTag: true as const } : {}),
    ...(grammar.elements && tagBlankOf(grammar, grammar.elements) ? { elementTagBlank: tagBlankOf(grammar, grammar.elements)! } : {}),
    ...(grammar.elements && textStopInRun(grammar, grammar.elements) ? { elementTextStopInRun: true as const } : {}),
    ...(root ? { elements: root } : {}),
    ...(root && inertPlanOf(grammar) ? { elementInert: inertPlanOf(grammar)! } : {}),
    ...(region ? { elements: { ...region, ...(region.tagTokens ? { tagTokens: grammar.elements!.tagTokens } : {}) }, ...(tagOpenOnlyOpensTags(grammar, region) ? { elementEntry: 'always' as const } : {}), ...directivesSpec(grammar, region) } : {}), indent: grammar.indent, newline: grammar.newline, ...(grammar.whitespace ? { whitespace: grammar.whitespace } : {}) };
}
// The derived directives, or a loud refusal of every arm the lexer could not find in text.
function directivesSpec(grammar: Grammar, region: CodeElementRegion): { elementDirectives?: Directives } {
  const d = directivesOf(grammar, region);
  if (d === null) return {};
  if (d.refused.length) throw new Error(`elements: ${d.refused.length} directive arm(s) the lexer cannot find in text (docs/REGIONS.md, "Directives"):\n${d.refused.map(r => `  ${r.arm}: ${r.reason}`).join('\n')}`);
  return d.openers.length || d.blocks.length ? { elementDirectives: d } : {};
}

// The interned id spaces: '' = 1, the three template pieces 2..4, declared token names from 5,
// '$error' (a recovered unexpected character, and any name no token has) one past them; literal ids
// keyword-first, punctuation after (0: the text is no literal).
const K_PUNCT = 1, K_HEAD = 2, K_MIDDLE = 3, K_TAIL = 4;
function idsOf(spec: LexSpec) {
  const names = ['', '', '$templateHead', '$templateMiddle', '$templateTail'], kinds = new Map(names.map((n, k) => [n, k] as const));
  for (const t of spec.tokens) if (!kinds.has(t.name)) { kinds.set(t.name, names.length); names.push(t.name); }
  const error = names.length;
  names.push('$error');
  kinds.set('$error', error);
  const kw = new Map<string, number>(), pu = new Map<string, number>();
  for (const l of spec.literals) if (isKeywordLiteral(l) && !kw.has(l)) kw.set(l, kw.size + 1);
  for (const l of spec.literals) if (!isKeywordLiteral(l) && !pu.has(l)) pu.set(l, kw.size + pu.size + 1);
  const longest = Math.max(0, ...[...kw.keys()].map((l) => l.length));
  const k = (name: string): number => kinds.get(name) ?? error;
  const t = (lit: string): number => (isKeywordLiteral(lit) ? kw : pu).get(lit) ?? 0;
  return {
    names, error, k, t,
    // the id of a punctuation literal, and of a named token's text (a keyword's)
    punct: (lit: string): number => pu.get(lit) ?? 0,
    keyword: (text: string): number => (text.length > longest ? 0 : kw.get(text) ?? 0),
    // Which of some lists hold a literal / a token name: one number per id, bit i for the i-th list. What the grammar does
    // not have is left out. The lists of one call are written out in this file, each bit with a name: at most 7, whatever the grammar.
    litsIn: (...lists: (Iterable<string> | undefined)[]): readonly number[] => bitsOf(kw.size + pu.size + 1, lists, t),
    kindsIn: (...lists: (Iterable<string> | undefined)[]): readonly number[] => bitsOf(names.length, lists, (n) => kinds.get(n) ?? 0),
  };
}
type Ids = ReturnType<typeof idsOf>;
// The bits by name. Of a sign: the flow delimiters (indentation and newline mode), then the lists of the regex context;
const OPENS = 1, CLOSES = 2, EXPR = 4, HEAD = 8, MEMBER = 16, POSTFIX = 32, VALUE = 64;
// in the indentation mode, whose table is its own, its further signs. Of a kind there; from DIRECTIVE on for a tag handle's scope.
const COMPACT = 4, INDICATOR = 8, VALUE_LEAD = 16;
const STRUCTURAL = 1, FOLD = 2, SEP_AFTER = 4, DIRECTIVE = 8, ACTIVATE = 16, RESET = 32, TAG = 64;
// (id 0 is no literal and no kind: it is in no list)
function bitsOf(size: number, lists: (Iterable<string> | undefined)[], idOf: (name: string) => number): number[] {
  const bits = new Array<number>(size).fill(0);
  for (let i = 0; i < lists.length; i++) if (lists[i] !== undefined) for (const x of lists[i]!) bits[idOf(x)]! |= 1 << i;
  bits[0] = 0;
  return bits;
}

// The state of one tokenize call. It is one object because the steps of the main loop and the two modes are
// separate functions that all read and move it: `s.pos` is where the next step begins, and a step that returns true
// has moved it (or changed the frame it stands in). A step that reads `source` or `pos` often takes them out of `s`
// first; `pos` is then where the step BEGAN, also after a push or a call has moved `s.pos`. A mode's own state
// (columns, tag positions) stays inside the mode.
interface Lexing {
  source: string; n: number; pos: number;
  toks: Token[];
  pendingNl: boolean;            // a line terminator was skipped since the last token
  pendingComment: boolean;       // a comment was skipped since the last token (indentation mode)
  pendingMultilineFlow: boolean; // a flow collection of more than one line has just closed (indentation mode)
  flowDepth: number;             // > 0 inside flow delimiters: line structure suspended
  // Template holes and element regions, innermost last. One frame is a number: low 2 bits = kind (0 template
  // hole, 1 element hole, 2 element text frame, 3 raw text); a hole keeps its brace count in the bits above
  // (step 4); a text frame keeps its sub-state in bits 2-3 (0 children text, 1 open tag, 2 close tag,
  // 3 directive) and its open-element count above (step 16); the root's also the bit INERT.
  frames: number[];
  parenHeads: boolean[];         // per open '(': whether it heads a control group
  // The parser's demanded forms (offset -> true: a regex, false: division, or code at a tagOpen), or null: the
  // context rule alone decides.
  forced: ReadonlyMap<number, boolean> | null;
  goal: number;                  // the goal word of the parse (grammar-utils.ts goalWord)
  // t: the literal id of the text, or KEYWORD: the keyword's the text is, if any
  // (a push also settles what waits for the next token: the three `pending` flags, the mode's own state)
  push(k: number, t: number, off: number, text: string): void;
  prevIsValue(): boolean;
}
const lexFail = (message: string, offset: number): Error => Object.assign(new Error(message), { offset });
const KEYWORD = -1;
const INERT = 1 << 30;   // a bit of the root region's frame (elementMode, "inert elements"), above any count of open elements
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const endOf = (tok: Token): number => tok.offset + tok.text.length;
function inSet(c: number, set: CSet): boolean {
  for (let i = 0; i < set.length; i++) if (c >= set[i]![0] && c <= set[i]![1]) return true;
  return false;
}
const isBlank = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);
// The white space beyond ASCII (the non-ASCII members of JS \s).
const isWideBlank = (c: number): boolean => c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
// The codes of the one-character strings of a list.
const codesOf = (chars: readonly string[] = []): CSet => chars.filter((c) => c.length === 1).map((c) => [c.charCodeAt(0), c.charCodeAt(0)]);
const sticky = (pattern: TokenPattern, flags = 'y'): RegExp => new RegExp(`(?:${tokenPatternSource({ pattern })})`, flags);
// Whether `re` (sticky) matches at `at`; its end is then re.lastIndex.
const matches = (re: RegExp, source: string, at: number): boolean => { re.lastIndex = at; return re.test(source); };
// A token that is one class of characters and then, as often as they come, characters of a class (a plain name, a number):
// a table over ASCII, bit 1 a character it begins with, bit 2 one it goes on with, or null for any other pattern. Nothing
// follows the repeat and nothing bounds it, so there is nothing to give back. The pattern says whether a token is one; the
// table is what `re`, the token's own regex, answers about each character. That is some 300 questions, more than a short
// text asks: the lexer has the table made at a token's RUN_FROM-th try, not when the parser is built.
const RUN_FROM = 500;
function isRunToken(pattern: TokenPattern): boolean {
  const isClass = (p: TokenPattern | undefined): boolean => typeof p === 'object' && p.type === 'charClass';
  const isRun = (p: TokenPattern | undefined, min: number): boolean => typeof p === 'object' && p.type === 'repeat' && p.greedy && p.min === min && p.max === undefined && isClass(p.body);
  return isRun(pattern, 1) || (typeof pattern === 'object' && pattern.type === 'seq' && pattern.items.length === 2 && isClass(pattern.items[0]) && isRun(pattern.items[1], 0));
}
export function runOf(pattern: TokenPattern, re: RegExp): Uint8Array | null {
  if (!isRunToken(pattern)) return null;
  const ascii = Array.from({ length: 128 }, (_, c) => String.fromCharCode(c)), first = ascii.find((c) => matches(re, c, 0));
  return first === undefined ? null : Uint8Array.from(ascii, (c) => (matches(re, c, 0) ? 1 : 0) | (matches(re, first + c, 0) && re.lastIndex === 2 ? 2 : 0));
}
// The end of the run at `at`, or -1: none begins there, or a character beyond ASCII is in it or right behind it, which only
// the regex can tell.
export function runEnd(run: Uint8Array, source: string, at: number): number {
  let c = source.charCodeAt(at);
  if (!(c < 128 && (run[c]! & 1) !== 0)) return -1;
  do c = source.charCodeAt(++at); while (c < 128 && (run[c]! & 2) !== 0);
  return c > 127 ? -1 : at;
}
const declOf = (spec: LexSpec, name: string, what: string): TokenDecl => {
  const d = spec.tokens.find((t) => t.name === name);
  if (d === undefined) throw new Error(`${what}: no token named '${name}'`);
  return d;
};
// A tag token's name; an entry with `after` is tried only right after that literal.
type TagToken = string | { token: string; after: string; inner?: true };
const tagTokName = (e: TagToken): string => (typeof e === 'string' ? e : e.token);

/**
 * The tokenizer of a lex spec.
 * `forced` (offset -> true: a regex, false: division) replaces the regex context rule at those
 * offsets: the parser's demand where it reads a slash (interpreter.ts reslash). False at a tagOpen's
 * offset: it opens no element there (interpreter.ts recode).
 * `recovering`: a character no token begins with is a one-character token of no kind (and an
 * unterminated template ends at the end of the text) instead of an error.
 * `goal`: the goal word the text is read in (none: 0, no goal).
 */
export function compileTokenizer(spec: LexSpec, recovering = false): (source: string, forced?: ReadonlyMap<number, boolean>, goal?: number) => Token[] {
  if ((spec as { markup?: unknown }).markup) throw new Error('lexer: markup mode is gone: a markup file is a root element region (elements.entry: \'root\', docs/REGIONS.md)');
  const ids = idsOf(spec);
  const indent = spec.indent ?? undefined, newline = spec.newline ?? undefined, el = spec.elements ?? undefined;
  const template = spec.tokens.find((t) => t.template), tpl = template?.template;
  const regexCtx = spec.tokens.find((t) => t.regexContext)?.regexContext;

  const s: Lexing = {
    source: '', n: 0, pos: 0, toks: [], pendingNl: false, pendingComment: false, pendingMultilineFlow: false,
    flowDepth: 0, frames: [], parenHeads: [], forced: null, goal: 0, push, prevIsValue,
  };
  let lastPostfixAfterValue = false;    // the last postfix-ambiguous operator stood after a value
  let lastCloseWasHead = false;         // the last ')' closed a control head

  // ── The scanned tokens, in declaration order ──
  // Region tokens (a root list's raw token included) are lexed only inside their element region, the line
  // tokens by the engine.
  const regionTokens = new Set(el === undefined ? [] : [el.text, el.closeTag, el.selfClose, ...(el.tagTokens ?? []).map(tagTokName),
    ...(el.rawText ?? []).map((r) => r.token), ...(el.entry === 'root' ? el.root?.rawText ?? [] : []).map((r) => r.token), el.voidTags?.token, el.tagName, ...(el.entry === 'root' ? spec.elementInert?.only ?? [] : [])]);
  const rootRegion = el?.entry === 'root';
  const lineTokens = new Set<string>(indent ? [indent.indentToken, indent.dedentToken, indent.newlineToken] : newline ? [newline.token] : []);
  const identName = spec.tokens.find((t) => t.identifier)?.name, kIdent = identName === undefined ? 0 : ids.k(identName);
  const prefixed = spec.tokens.filter((t) => t.identifierPrefix).map((t) => ({ k: ids.k(t.name), prefix: t.identifierPrefix as string }));
  const identPrefix = new Map<number, number>([...(identName === undefined ? [] : [[kIdent, 0] as const]), ...prefixed.map((p) => [p.k, p.prefix.length] as const)]);
  const matchers = spec.tokens.filter((t) => t.name !== template?.name && !lineTokens.has(t.name) && !regionTokens.has(t.name)).map((t) => {
    // A regex's `^` is the start of the text (start()) without the multiline flag and the start of a
    // line (lineStart()) with it; one regex cannot hold both.
    const anchors = tokenPatternAnchorKinds(t.pattern);
    if (anchors.has('start') && anchors.has('lineStart')) throw new Error(`lexer: token ${t.name} has both a start() and a lineStart() anchor`);
    const flags = anchors.has('lineStart') ? 'ym' : 'y', block = tokenBlockPatternSource(t);
    return {
      name: t.name, k: ids.k(t.name), pattern: t.pattern, re: new RegExp(`(?:${tokenPatternSource(t)})`, flags), run: null as Uint8Array | null, tries: !block && isRunToken(t.pattern) ? RUN_FROM : 0, first: tokenPatternFirstCharSet(t),
      // the pattern outside flow delimiters, where the token has one of its own
      blockRe: block ? new RegExp(`(?:${block})`, flags) : null, blockFirst: block ? tokenBlockPatternFirstCharSet(t) : null, blockOnly: !!t.blockOnly,
      prefix: identPrefix.get(ids.k(t.name)), skip: t.flags.includes('skip'), isRegex: t.flags.includes('regex'), isString: !!t.string, gate: spec.gates?.[t.name] ?? null,
    };
  });
  type Matcher = (typeof matchers)[number];
  const region = el === undefined ? null : elementMode(s, spec, el, ids, matchers);
  const lines = indent === undefined ? null : indentMode(s, spec, indent, ids);
  const childrenOnly = region?.childrenOnly ?? new Set<string>();

  // ── The punctuation literals, longest first ──
  const composed = new Set(spec.composed ?? []);
  const punctLits = [...new Set(spec.literals)].filter((l) => !isKeywordLiteral(l) && !composed.has(l)).sort((a, b) => b.length - a.length);
  const notBefore = punctNotBeforeOf(spec, punctLits), postfixLits = new Set(regexCtx?.postfixAfterValueTexts ?? []);
  const puncts = punctLits.map((lit) => ({ lit, t: ids.t(lit), notBefore: notBefore.get(lit) ?? null, postfix: postfixLits.has(lit), lead: lines?.leads(lit) ?? false }));

  // What can begin at a character: the tokens whose first-character set admits it, each with its regex
  // outside and inside flow delimiters (null: not there), and the literals. Asked once per character.
  type Start = { word: boolean; tokens: { m: Matcher; block: RegExp | null; flow: RegExp | null }[]; puncts: typeof puncts };
  const starts: Start[] = [], beyondAscii = new Set(puncts.map((p) => p.lit.charCodeAt(0)).filter((c) => c > 127));
  let beyond: Start | null = null;   // every character beyond ASCII that begins no literal: there the sets say only whether they admit any
  function startsAt(cc: number): Start {
    if (cc > 127 && !beyondAscii.has(cc)) return beyond ??= startOf(cc);
    return starts[cc] ??= startOf(cc);
  }
  function startOf(cc: number): Start {
    const admits = (f: Matcher['first']): boolean => !f || (cc > 127 ? f.nonAscii : f.ascii.has(cc));
    return {
      word: cc > 127 || spec.literals.some((l) => isKeywordLiteral(l) && l.charCodeAt(0) === cc),   // whether a keyword may begin with it
      tokens: matchers.filter((m) => !childrenOnly.has(m.name)).map((m) => ({
        m,
        block: m.blockRe !== null ? (admits(m.blockFirst) ? m.blockRe : null) : admits(m.first) ? m.re : null,
        flow: !m.blockOnly && admits(m.first) ? m.re : null,
      })).filter((c) => c.block !== null || c.flow !== null),
      puncts: puncts.filter((p) => p.lit.charCodeAt(0) === cc),
    };
  }

  // ── Identifiers beyond the token's own pattern ──
  // `ident` begins only at a character beyond ASCII: an ASCII one is the token pattern's to take or
  // refuse (`$` is an ECMAScript IdentifierStart, not every grammar's). `cont` extends an identifier the
  // ASCII pattern cut short: it begins only at a unit BEYOND ASCII, then takes the whole IdentifierPart
  // run, ASCII included (`na|ïve` is one identifier).
  let unicode: { ident: RegExp; cont: RegExp; full: RegExp } | null = null;
  function uni() {
    if (unicode === null) {
      const c = identifierClassesOf(spec.tokens);
      unicode = { ident: new RegExp(`${c.start}${c.continue}*`, 'uy'), cont: new RegExp(`(?![\\0-\\x7f])${c.continue}+`, 'uy'), full: new RegExp(`^${c.start}${c.continue}*`, 'u') };
    }
    return unicode;
  }
  // An identifier's `\u` escapes must decode to a well-formed IdentifierName (asked of a name that has one).
  function escapesValid(text: string, prefix: number): boolean {
    let bad = false;
    const decoded = text.slice(prefix).replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (_m, braced?: string, fixed?: string) => {
      const cp = parseInt((braced ?? fixed)!, 16);
      if (cp > 0x10FFFF) { bad = true; return ''; }
      return String.fromCodePoint(cp);
    });
    return !bad && uni().full.exec(decoded)?.[0].length === decoded.length;
  }

  // ── The regex-or-division context ──
  const tClose = ids.t(')'), litIn = ids.litsIn(newline?.flowOpen, newline?.flowClose, regexCtx?.regexAfterTexts, regexCtx?.regexAfterParenKeywords, regexCtx?.memberAccessTexts, regexCtx?.postfixAfterValueTexts, regexCtx?.divisionAfterTexts);
  const valueKind = ids.kindsIn([...(regexCtx?.divisionAfterTypes ?? []), ...spec.tokens.filter((t) => t.flags.includes('regex')).map((t) => t.name), '$templateTail']);
  const afterMember = (): boolean => s.toks.length >= 2 && (litIn[s.toks[s.toks.length - 2]!.t]! & MEMBER) !== 0;
  // Whether the last token ends a value: a slash after it is division.
  function prevIsValue(): boolean {
    if (region !== null && region.endsValue()) return true;
    const prev = s.toks[s.toks.length - 1];
    if (prev === undefined) return false;
    const lit = litIn[prev.t]!;
    if ((lit & POSTFIX) !== 0) return lastPostfixAfterValue;
    // an expression-head keyword heads an expression, except as a member name (`a.new / 2`)
    if (prev.k === kIdent && (lit & EXPR) !== 0 && !afterMember()) return false;
    if (prev.t === tClose && lastCloseWasHead) return false;
    return valueKind[prev.k] !== 0 || (lit & VALUE) !== 0;
  }

  function push(k: number, t: number, off: number, text: string): void {
    if (t === KEYWORD) t = ids.keyword(text);
    if (region !== null) k = region.kindAtName(k, t, text);
    s.toks.push({
      type: ids.names[k]!, text, offset: off, k, t,
      newlineBefore: s.pendingNl, commentBefore: s.pendingComment, multilineFlowBefore: s.pendingMultilineFlow,
    });
    s.pendingNl = false; s.pendingComment = false; s.pendingMultilineFlow = false;
    if (lines !== null) lines.pushed(k, t, off, text);
    else if (newline !== undefined && k === K_PUNCT) {
      if ((litIn[t]! & OPENS) !== 0) s.flowDepth++;
      else if ((litIn[t]! & CLOSES) !== 0 && s.flowDepth > 0) s.flowDepth--;
    }
  }
  // A token of the span from the position to `end`, with the keyword id of its text.
  function take(k: number, end: number): void {
    push(k, KEYWORD, s.pos, s.source.slice(s.pos, end));
    s.pos = end;
  }

  // ── White space ── (a line-sensitive grammar: spaces and tabs here, a line break by its mode)
  const kNewline = newline === undefined ? 0 : ids.k(newline.token);
  function whiteSpace(cc: number): boolean {
    if (indent !== undefined) return lines!.whiteSpace(cc);
    const { source } = s;
    if (newline !== undefined) {
      if (cc === 32 || cc === 9) { s.pos++; return true; }
      if (cc !== 10 && cc !== 13) return false;
      const from = s.pos;
      s.pos += cc === 13 && source.charCodeAt(from + 1) === 10 ? 2 : 1;
      if (s.flowDepth === 0) push(kNewline, 0, from, source.slice(from, s.pos));
      s.pendingNl = true;
      return true;
    }
    if (spec.whitespace === 'token' || !(isBlank(cc) || (cc > 127 && isWideBlank(cc)))) return false;
    let c = cc;
    do {
      if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) s.pendingNl = true;
      c = source.charCodeAt(++s.pos);
    } while (isBlank(c) || (c > 127 && isWideBlank(c)));
    return true;
  }

  // ── Templates ──
  // The end of the template piece whose text begins at `from`. A backslash takes the next unit, whatever
  // follows it: whether the escape is well formed is the parser's question (a `cooked` template reference).
  function templatePiece(from: number): { hole: boolean; end: number } {
    const { source, n } = s;
    let p = from;
    while (p < n) {
      if (source.startsWith(tpl!.interpOpen, p)) return { hole: true, end: p + tpl!.interpOpen.length };
      if (source.charCodeAt(p) === 92) { p += 2; continue; }
      if (source.startsWith(tpl!.open, p)) return { hole: false, end: p + tpl!.open.length };
      p++;
    }
    if (recovering) return { hole: false, end: n };
    throw lexFail('Unterminated template literal at offset ' + n, n);
  }
  const holeBrace = tpl === undefined ? -1 : tpl.interpOpen.slice(-1).charCodeAt(0);
  function templateStep(cc: number): boolean {
    const { source, frames } = s, top = frames.length - 1;
    if (top >= 0 && (frames[top]! & 3) === 0) {
      if (source.startsWith(tpl!.interpClose, s.pos)) {
        if (frames[top] === 0) {
          const r = templatePiece(s.pos + tpl!.interpClose.length);
          if (!r.hole) frames.pop();
          take(r.hole ? K_MIDDLE : K_TAIL, r.end);
          return true;
        }
        frames[top]! -= 4;
      } else if (cc === holeBrace) frames[top]! += 4;
    }
    if (!source.startsWith(tpl!.open, s.pos)) return false;
    const r = templatePiece(s.pos + tpl!.open.length);
    if (r.hole) frames.push(0);
    take(r.hole ? K_HEAD : ids.k(template!.name), r.end);
    return true;
  }

  // ── The ordinary scan ──
  function scan(cc: number): boolean {
    const { source, pos } = s, start = startsAt(cc);
    for (let i = 0; i < start.tokens.length; i++) {
      const c = start.tokens[i]!, { m } = c, re = s.flowDepth === 0 ? c.block : c.flow;
      if (re === null) continue;
      if (m.isRegex) {
        const demand = s.forced?.get(pos);
        if (!(demand ?? !prevIsValue())) continue;
      } else if (m.gate !== null && !((s.goal & m.gate.mask) === m.gate.val && (!m.gate.first || s.pendingNl || s.toks.length === 0))) continue;
      if (m.tries > 0 && --m.tries === 0) m.run = runOf(m.pattern, re);
      let end = m.run === null ? -1 : runEnd(m.run, source, pos);
      if (end < 0) {
        if (!matches(re, source, pos)) continue;
        end = re.lastIndex;
      }
      let text = source.slice(pos, end);
      if (matched !== null) {
        const r = matched(m, text);
        if (r === 'taken') return true;
        if (r === 'glued') break;
      }
      const { prefix } = m;
      if (prefix !== undefined && !recovering && text.includes('\\') && !escapesValid(text, prefix)) throw lexFail('Invalid identifier escape at offset ' + pos + ": '" + text + "'", pos);
      // An identifier the ASCII pattern cut short goes on in the same match, before another token or literal is asked at
      // that place. Not in a root region: its scan runs in tags, whose own tokens take what is beyond ASCII first
      // (parser-ir.ts elementPlanOf).
      if (prefix !== undefined && !rootRegion && source.charCodeAt(end) > 127 && matches(uni().cont, source, end)) { end = uni().cont.lastIndex; text = source.slice(pos, end); }
      if (m.skip) {
        if (LINE_BREAK.test(text)) s.pendingNl = true;
        if (lines !== null && lines.isComment(text)) s.pendingComment = true;
      } else push(m.k, start.word ? KEYWORD : 0, pos, text);
      s.pos = end;
      return true;
    }
    for (let i = 0; i < start.puncts.length; i++) {
      const p = start.puncts[i]!;
      if (p.lit.length > 1 && !source.startsWith(p.lit, pos)) continue;   // (its first character is `cc`)
      if (p.notBefore !== null && inSet(source.charCodeAt(pos + p.lit.length), p.notBefore)) continue;
      if (p.lit === '(') {
        const prev = s.toks[s.toks.length - 1];
        s.parenHeads.push(prev !== undefined && prev.k === kIdent && (litIn[prev.t]! & HEAD) !== 0 && !afterMember());
      } else if (p.lit === ')') lastCloseWasHead = s.parenHeads.pop() ?? false;
      if (p.postfix) lastPostfixAfterValue = prevIsValue();
      if (p.lead) lines!.indicator(p.lit, p.t);
      else { push(K_PUNCT, p.t, pos, p.lit); s.pos = pos + p.lit.length; }
      return true;
    }
    return false;
  }

  // Where the ordinary scan finds nothing: the rest of a name in a root region, an identifier beyond ASCII, a prefixed one.
  function identifierBeyondAscii(cc: number): boolean {
    const { source, pos } = s, prev = s.toks[s.toks.length - 1];
    if (rootRegion && cc > 127 && prev !== undefined && identPrefix.has(prev.k) && endOf(prev) === pos && matches(uni().cont, source, pos)) {
      s.pos = uni().cont.lastIndex;
      prev.text = source.slice(prev.offset, s.pos);
      prev.t = ids.keyword(prev.text);
      return true;
    }
    if (cc > 127 && identName !== undefined && matches(uni().ident, source, pos)) { take(kIdent, uni().ident.lastIndex); return true; }
    for (const p of prefixed) {
      if (source.startsWith(p.prefix, pos) && matches(uni().ident, source, pos + p.prefix.length)) { take(p.k, uni().ident.lastIndex); return true; }
    }
    return false;
  }

  // The steps a grammar need not have, each with every declaration it reads: without one of them the step is null and the
  // loop goes past it. A step that comes to read a further declaration gets it added here.
  const block = indent?.blockScalar || indent?.rawBlock ? lines!.block : null;
  const flowSeparator = indent?.flowSeparatorAfterTokens?.length ? lines!.flowSeparator : null;
  const matched = indent?.comment || indent?.blockScalar ? lines!.matched : null;   // a comment glued to a token, a quoted scalar over several lines
  const hole = el?.hole ? region!.hole : null;
  function lexText(): void {
    while (s.pos < s.n) {
      const cc = s.source.charCodeAt(s.pos);
      if (region !== null && region.frame(cc)) continue;
      if (lines !== null && lines.lineStart()) continue;
      if (whiteSpace(cc)) continue;
      if (block !== null && block(cc)) continue;
      if (hole !== null && hole()) continue;
      if (tpl !== undefined && templateStep(cc)) continue;
      if (flowSeparator !== null && flowSeparator()) continue;
      if (region !== null && region.enter()) continue;
      if (scan(cc)) continue;
      if (identifierBeyondAscii(cc)) continue;
      if (lines !== null && lines.insidePlain()) continue;
      if (!recovering) throw lexFail('Unexpected character at offset ' + s.pos + ": '" + String.fromCodePoint(s.source.codePointAt(s.pos)!) + "'", s.pos);
      push(ids.error, 0, s.pos, s.source[s.pos]!);
      s.pos++;
    }
    if (lines !== null) lines.end();
  }

  return (source, forced, goal) => {
    Object.assign(s, { source, n: source.length, pos: 0, toks: [], pendingNl: false, pendingComment: false, pendingMultilineFlow: false, flowDepth: 0, frames: [], parenHeads: [], forced: forced ?? null, goal: goal ?? 0 });
    lastPostfixAfterValue = lastCloseWasHead = false;
    region?.begin();
    lines?.begin();
    // (the tokenizer lives as long as its parser: it must not keep the last text and its tokens)
    try { lexText(); return s.toks; } finally { s.source = ''; s.toks = []; s.forced = null; }
  };
}

// ── Indentation ──
// INDENT / DEDENT / NEWLINE from the leading columns, and what stands between them in YAML's manner: plain
// scalars over several lines, block scalars, raw blocks, compact notation, explicit keys, tag handles.
function indentMode(s: Lexing, spec: LexSpec, indent: IndentConfig, ids: Ids) {
  const kIndent = ids.k(indent.indentToken), kDedent = ids.k(indent.dedentToken), kNewline = ids.k(indent.newlineToken);
  const kv = indent.keyValueSeparator ?? ':', kvT = ids.punct(kv), comment = indent.comment, compact = codesOf(indent.compactIndicators), compactLits = indent.compactIndicators ?? [];
  const docMarkers = indent.blockScalar?.documentMarkers ?? [];
  // The structural (non-content) token types: a push of one leaves `emittedContent` / `atLineLead` untouched. A raw block
  // is content, so the line after one that begins the text gets its Newline.
  const structural = [indent.indentToken, indent.dedentToken, indent.newlineToken, ...(indent.blockScalar ? [indent.blockScalar.token] : [])];
  const flowCloseCodes = codesOf(indent.flowClose);
  // The plain scalar's types; the last is that of a further line, whose own pattern goes on inside flow delimiters.
  const foldTokens = indent.foldTokens ?? [], plainName = foldTokens[foldTokens.length - 1], plainDecl = plainName === undefined ? undefined : spec.tokens.find((t) => t.name === plainName);
  const litIn = ids.litsIn(indent.flowOpen, indent.flowClose, compactLits, [...compactLits, kv], [kv, '-']);
  const scope = indent.tagScope, kindIn = ids.kindsIn(structural, foldTokens, indent.flowSeparatorAfterTokens, scope?.directiveTokens, scope?.activateTokens, scope?.resetTokens, scope && [scope.tagToken]);
  const plainRe = plainDecl === undefined ? null : new RegExp(`^(?:${tokenPatternSource(plainDecl)})`);

  let flowSawNewline = false;      // the outermost flow collection has had a line break
  let lineStart = true;            // at a block-context line boundary (file start counts)
  let emittedContent = false;      // a content token was emitted (suppresses a leading NEWLINE)
  let atLineLead = false;          // the next content token is the first of its line
  let lineCol = 0;                 // leading-space column of the current logical line
  let explicitKeyCols: number[] = [];   // columns of the line-lead `?`s awaiting their `:` value half, the innermost last
  let stack: number[] = [0];       // the open levels' columns
  let nodeParent = -1;             // the column of the node that holds the one begun last: its further lines are indented more (-1: none)
  let foldOpen = false;            // the last token is a further line of a plain scalar
  let flowValueIndent = -1;        // §7.4: a value/item-position flow's enclosing block column
  const top = (): number => stack[stack.length - 1]!;
  // (index -1 of an empty list is no element but a property looked up by name, which is slow)
  const keyCol = (): number => (explicitKeyCols.length === 0 ? -1 : explicitKeyCols[explicitKeyCols.length - 1]!);
  const lastTok = (back = 1): Token | undefined => s.toks[s.toks.length - back];
  const isPunct = (tok: Token | undefined, list: number): boolean => tok !== undefined && tok.k === K_PUNCT && (litIn[tok.t]! & list) !== 0;

  // Tag handles: a directive stages its handle, an activating token (`---`) declares the staged ones, a
  // resetting one (`...`) leaves the builtins; a tag's named handle must be declared.
  const builtin = new Set(scope?.builtinHandles);
  const tagHandle = scope && new RegExp(`^(${tokenPatternSource({ pattern: scope.handle })})`);
  // (the directive's lead is matched on its own: the lookahead and its back-reference, no backing up into it)
  const tagDirective = scope && new RegExp(`(?=(${tokenPatternSource({ pattern: scope.directiveLead })}))\\1(${tokenPatternSource({ pattern: scope.handle })})`);
  let declared = new Set(builtin), pending = new Set<string>();
  function tagScoped(kind: number, off: number, text: string): void {
    if ((kind & DIRECTIVE) !== 0) {
      const m = tagDirective!.exec(text);
      if (m?.[2]) pending.add(m[2]);
    } else if ((kind & ACTIVATE) !== 0) { declared = new Set([...builtin, ...pending]); pending = new Set(); }
    else if ((kind & RESET) !== 0) { declared = new Set(builtin); pending = new Set(); }
    else if ((kind & TAG) !== 0) {
      const handle = tagHandle!.exec(text)?.[1];
      if (handle && !declared.has(handle)) throw lexFail("Undeclared tag handle '" + handle + "' at offset " + off, off);
    }
  }

  // ── What a line holds ──
  const isInline = (c: number): boolean => c === 32 || c === 9;
  const isBreak = (c: number): boolean => c === 10 || c === 13;
  const sepAfter = (i: number): boolean => i >= s.n || isInline(s.source.charCodeAt(i)) || isBreak(s.source.charCodeAt(i));
  const markerAt = (i: number): boolean => docMarkers.some((m) => s.source.startsWith(m, i) && sepAfter(i + m.length));
  const lineEnd = (p: number): number => { const e = s.source.indexOf('\n', p); return e < 0 ? s.n : e; };
  const nextLine = (p: number): number => Math.min(s.n, lineEnd(p) + 1);
  const pastBreak = (p: number): number => (s.source.charCodeAt(p) === 13 && s.source.charCodeAt(p + 1) === 10 ? p + 2 : p + 1);
  const skipBlanks = (p: number): number => { while (isInline(s.source.charCodeAt(p))) p++; return p; };
  const skipSpaces = (p: number): number => { while (s.source.charCodeAt(p) === 32) p++; return p; };
  // The key/value separator followed by white space, the line's end or a flow indicator `,[]{}`.
  const keySepAt = (i: number): boolean => s.source.startsWith(kv, i) && (sepAfter(i + kv.length) || ',[]{}'.includes(s.source[i + kv.length]!));
  // The end of the text a line holds from `start` as a further line of a plain scalar: a comment and the white space
  // before it or the line break are left out. -1: the line is none, it is a comment or a key separator stands in it.
  function foldEnd(start: number): number {
    const { source, n } = s;
    if (comment !== undefined && source.startsWith(comment, start)) return -1;
    let end = start;
    for (let i = start; i < n; i++) {
      const c = source.charCodeAt(i);
      if (isBreak(c)) break;
      if (isInline(c)) { if (comment !== undefined && source.startsWith(comment, i + 1)) break; continue; }
      if (source.startsWith(kv, i) && sepAfter(i + kv.length)) return -1;
      end = i + 1;
    }
    return end;
  }
  // Does the line content at `start` begin a BLOCK-STRUCTURAL node (whose leading whitespace is
  // its indentation)? `allowProperty`: a node property counts (not after a `:`).
  function startsBlock(start: number, allowProperty: boolean): boolean {
    const { source, n } = s, c0 = source[start];
    if (c0 === '[' || c0 === '{' || c0 === '*') return false;
    if (start < n && inSet(source.charCodeAt(start), compact) && sepAfter(start + 1)) return true;
    if (source.startsWith(kv, start) && sepAfter(start + kv.length)) return true;
    if (c0 === '&' || c0 === '!') return allowProperty;
    for (let i = start; i < n; i++) {
      const c = source[i];
      if (c === '\n' || c === '\r') break;
      if (c === '"') { i++; while (i < n && source[i] !== '"' && source[i] !== '\n') { if (source[i] === '\\') i++; i++; } continue; }
      if (c === "'") { i++; while (i < n && source[i] !== '\n') { if (source[i] === "'") { if (source[i + 1] !== "'") break; i++; } i++; } continue; }
      if ((c === ' ' || c === '\t') && source[i + 1] === '#') break;
      if (keySepAt(i)) return true;
    }
    return false;
  }
  // For a compact indicator: does its inline content begin a nested block collection (looking
  // through up to two property prefixes; a property alone on the line does not nest)?
  function compactNests(start: number): boolean {
    const { source, n } = s;
    let i = start;
    for (let k = 0; k < 2 && (source[i] === '&' || source[i] === '!'); k++) {
      i++;
      while (i < n && !sepAfter(i) && source[i] !== ',') i++;
      i = skipBlanks(i);
    }
    if (i >= n || isBreak(source.charCodeAt(i))) return false;
    if (inSet(source.charCodeAt(i), compact) && sepAfter(i + 1)) return true;
    // a flow collection or an alias on this line begins a mapping when it is a key
    const c = source[i]!;
    if (c === '[' || c === '{' || c === '*') {
      let depth = 0, first = false;   // first: a quote here opens a quoted scalar
      for (; i < n; i++) {
        const ch = source[i]!;
        if (ch === '\n' || ch === '\r') return false;
        const blank = ch === ' ' || ch === '\t';
        if (c === '*') { if (blank) break; continue; }
        if (blank) continue;
        if (first && (ch === '"' || ch === "'")) {
          i++;
          while (i < n && source[i] !== ch && !isBreak(source.charCodeAt(i))) i += ch === '"' && source[i] === '\\' && !isBreak(source.charCodeAt(i + 1)) ? 2 : 1;
          if (source[i] !== ch) return false;
          continue;
        }
        if (ch === '[' || ch === '{') depth++;
        else if ((ch === ']' || ch === '}') && --depth === 0) { i++; break; }
        first = '[{,:'.includes(ch);
      }
      return keySepAt(skipBlanks(i));
    }
    return startsBlock(i, false);
  }

  // ── The steps of the main loop ──
  // A block-context line start: blank / comment lines are skipped; the content line's leading-space column drives
  // INDENT / DEDENT / NEWLINE, unless the line is text of the plain scalar before it. `nodeParent` is what a further
  // line of a node is measured against: a line that opens a deeper level goes on with the node begun before it (`k:`,
  // `- &x`, `---`), any other begins one of its level.
  function atLineStart(): boolean {
    if (s.flowDepth !== 0 || !lineStart) return false;
    const { source, n } = s, p = skipSpaces(s.pos), col = p - s.pos, text = skipBlanks(p);
    if (p >= n) { s.pos = p; lineStart = false; return true; }
    if (isBreak(source.charCodeAt(text))) { s.pos = pastBreak(text); return true; }
    if (text >= n) { s.pos = n; return true; }
    if (comment !== undefined && comment !== '' && source.startsWith(comment, p) && !(indent.commentExcept && source.startsWith(indent.commentExcept, p + comment.length))) {
      s.pos = lineEnd(p);
      s.pendingComment = true;
      return true;
    }
    s.pos = p;
    lineCol = col;
    lineStart = false;
    if (plainName !== undefined) {
      // A line right after a plain scalar, indented more than the node that holds the scalar, is text of the scalar whatever
      // it begins with (YAML 1.2.2 [134], [135]): the line's text is one token, after an INDENT where the scalar's second
      // line is deeper than the block's column, else after a NEWLINE; the scalar's further lines leave the stack as it is.
      const prev = lastTok();
      if (col > nodeParent && prev !== undefined && (kindIn[prev.k]! & FOLD) !== 0 && !s.pendingComment && !(col === 0 && markerAt(p))) {
        const end = foldEnd(text);
        if (end >= 0) {
          if (!foldOpen && col > top()) { stack.push(col); s.push(kIndent, 0, p, ''); } else s.push(kNewline, 0, p, '');
          s.push(ids.k(plainName), KEYWORD, text, source.slice(text, end));
          foldOpen = true;
          s.pos = end;
          return true;
        }
      }
      foldOpen = false;
    }
    // §6.1: a tab is illegal where the leading whitespace is a block-structural node's indentation.
    if (source[p] === '\t' && startsBlock(text, true)) throw lexFail('Tab character used in indentation at offset ' + p, p);
    if (col > top()) {
      stack.push(col);
      s.push(kIndent, 0, p, '');
    } else {
      while (stack.length > 1 && top() > col) { stack.pop(); s.push(kDedent, 0, p, ''); }
      while (col < keyCol()) explicitKeyCols.pop();
      nodeParent = stack.length > 1 ? stack[stack.length - 2]! : -1;
      if (emittedContent && top() === col) s.push(kNewline, 0, p, '');
    }
    atLineLead = true;
    return true;
  }
  // A template's hole suspends the indentation: a line break is white space there and no block construct begins.
  const inHole = (): boolean => s.frames.length > 0 && (s.frames[s.frames.length - 1]! & 3) === 0;
  function whiteSpace(cc: number): boolean {
    const { source, n, pos } = s;
    if (isInline(cc)) {
      // A TAB between a block indicator and the nested block-structural node it introduces is
      // the nested node's indentation (§6.1).
      const prev = lastTok();
      if (s.flowDepth === 0 && !inHole() && isPunct(prev, INDICATOR)) {
        const q = skipBlanks(pos);
        if (source.slice(pos, q).includes('\t') && startsBlock(q, prev!.t !== kvT)) throw lexFail('Tab character used in indentation at offset ' + pos, pos);
      }
      s.pos++;
      return true;
    }
    if (!isBreak(cc)) return false;
    s.pos = pastBreak(pos);
    if (inHole()) return true;
    if (s.flowDepth === 0) { lineStart = true; return true; }
    flowSawNewline = true;
    // §7.4: inside a value/item-position flow a CONTENT line must be indented more
    // than the enclosing block column (blank / comment / closer lines exempt)
    if (flowValueIndent >= 0) {
      const col = skipSpaces(s.pos) - s.pos, q = skipBlanks(s.pos + col), c = source.charCodeAt(q);
      if (q < n && !isBreak(c) && !(comment !== undefined && source.startsWith(comment, q)) && !inSet(c, flowCloseCodes) && col <= flowValueIndent) {
        throw lexFail('Flow collection line is not sufficiently indented at offset ' + q, q);
      }
    }
    return true;
  }

  // Block scalar (YAML | / >), its header: introducer + indicators + optional ` #` comment to EOL. From the
  // introducer line, all following lines more indented than the parent node (or at/above an explicit indentation
  // indicator's pinned column) form ONE verbatim token; a col-0 document marker ends it.
  const introducers = codesOf(indent.blockScalar?.introducers), scalarHeader = /[|>](?:[1-9][+-]?|[+-][1-9]?|[+-]|)[ \t]*(?:(?<=[ \t])#[^\n]*)?(?:\r?\n|$)/y;
  function blockScalar(): void {
    const { source, n } = s, digit = /^[+-]?([1-9])/.exec(source.slice(s.pos + 1, s.pos + 3)), pinned = digit !== null && nodeParent >= 0 ? nodeParent + Number(digit[1]) : -1;
    let p = nextLine(s.pos), blankCol = -1, sawContent = false;
    while (p < n) {
      const q = skipSpaces(p), col = q - p;
      if (q >= n) { p = q; break; }
      const t = source[q] === '\t' ? skipBlanks(q) : q;
      if (t >= n || isBreak(source.charCodeAt(t))) {
        if (t > q && col <= nodeParent) throw lexFail('Tab character used in indentation at offset ' + q, q);
        if (!sawContent && col > blankCol) blankCol = col;
        p = pastBreak(t);
        continue;
      }
      if ((col === 0 && markerAt(q)) || !(pinned >= 0 ? col >= pinned : col > nodeParent)) break;
      if (!sawContent && blankCol > col && digit === null) throw lexFail('Block scalar leading empty line is more indented than content at offset ' + q, q);
      sawContent = true;
      p = nextLine(q);
    }
    p = Math.min(p, n);
    s.push(ids.k(indent.blockScalar!.token), KEYWORD, s.pos, source.slice(s.pos, p));
    s.pos = p;
    lineStart = true;
  }
  // Raw content block: a line-TRAILING introducer glued to the line's content (or at the line
  // lead) captures the following more-indented lines as ONE verbatim token.
  const raw = indent.rawBlock, rawHeader = raw && new RegExp(raw.signature ?? ':(?:[A-Za-z][A-Za-z0-9-]*)?[ \\t]*(?:\\r?\\n|$)', 'y'), rawIntro = codesOf(raw && [raw.introChar ?? ':']);
  function rawBlock(): boolean {
    const { source, n, pos } = s, before = source.slice(source.lastIndexOf('\n', pos - 1) + 1, pos);
    if (/\S/.test(before)) {
      let depth = 0, quote = '';
      for (const c of before.replace(/^[ \t]*/, '')) {
        if (quote) { if (c === quote) quote = ''; }
        else if (c === '"' || c === "'" || c === '`') quote = c;
        else if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if ((c === ' ' || c === '\t') && depth === 0) return false;
      }
    } else if (!/^[ \t]*$/.test(before)) return false;
    let p = nextLine(pos);
    while (p < n) {
      const q = skipSpaces(p);
      if (q >= n) p = q;
      else if (isBreak(source.charCodeAt(q))) p = pastBreak(q);
      else if (q - p > top()) p = nextLine(q);
      else break;
    }
    s.push(ids.k(raw!.token), KEYWORD, pos, source.slice(pos, p));
    s.pos = p;
    lineStart = true;
    return true;
  }
  function block(cc: number): boolean {
    if (s.flowDepth !== 0 || inHole()) return false;
    if (inSet(cc, introducers) && matches(scalarHeader, s.source, s.pos)) { blockScalar(); return true; }
    return inSet(cc, rawIntro) && matches(rawHeader!, s.source, s.pos) && rawBlock();
  }
  // A flow `key: value` separator glued to a quoted key or a flow close.
  function flowSeparator(): boolean {
    const prev = lastTok();
    if (s.flowDepth === 0 || prev === undefined || !s.source.startsWith(kv, s.pos) || !((kindIn[prev.k]! & SEP_AFTER) !== 0 || isPunct(prev, CLOSES))) return false;
    s.push(K_PUNCT, kvT, s.pos, kv);
    s.pos += kv.length;
    nodeParent = top();
    return true;
  }
  // An indicator of the block structure: the key/value separator, a compact one (`-`), an explicit key's `?`.
  function indicator(lit: string, t: number): void {
    const { source, n } = s, lead = atLineLead, isKv = lit === kv, isCompact = (litIn[t]! & COMPACT) !== 0;
    if (lit === '?' && s.flowDepth === 0 && lead && keyCol() !== lineCol) explicitKeyCols.push(lineCol);
    s.push(K_PUNCT, t, s.pos, lit);
    s.pos += lit.length;
    if (!isKv && !isCompact) return;
    nodeParent = top();
    // The explicit-value half of a line-lead `? key` (same column) whose value is a `-`
    // sequence on the same line gets the compact push; the pairing is used up once.
    const valueHalf = isKv && lead && lineCol === keyCol();
    if (valueHalf) explicitKeyCols.pop();
    if (s.flowDepth !== 0 || !(valueHalf || (isCompact && lead))) return;
    // Compact notation: a line-lead indicator whose nested node begins inline with block-
    // structural content nests at that content's column (push + INDENT).
    const q = skipSpaces(s.pos), col = lineCol + (q - (s.pos - lit.length)), c = source.charCodeAt(q);
    if (q === s.pos || q >= n || c === 9 || isBreak(c) || (comment !== undefined && source.startsWith(comment, q)) || col <= top() || !compactNests(q)) return;
    stack.push(col);
    s.push(kIndent, 0, q, '');
    atLineLead = true;
    lineCol = col;
  }
  // What a match of the ordinary scan is here: 'glued': a comment indicator that opens no comment, being neither at a
  // line's start nor after white space (§6.6): the literals are tried; 'taken': a quoted scalar cut short; null: as anywhere.
  function matched(m: { k: number; isString: boolean }, text: string): 'glued' | 'taken' | null {
    const { source, pos } = s;
    if (m.isString && indent.blockScalar && text.includes('\n')) {
      // A col-0 document marker inside a multi-line quoted scalar is a document boundary: the scalar ends just before that
      // line. Each other line that is not blank must be indented more than the scalar's parent node.
      let bad = -1;
      for (let k = text.indexOf('\n'); k >= 0; k = text.indexOf('\n', k + 1)) {
        if (markerAt(pos + k + 1)) { s.push(m.k, KEYWORD, pos, text.slice(0, k)); s.pos = pos + k; return 'taken'; }
        const next = text.indexOf('\n', k + 1), line = text.slice(k + 1, next < 0 ? text.length : next);
        if (bad < 0 && line.trim() !== '' && /^ */.exec(line)![0].length <= nodeParent) bad = pos + k + 1;
      }
      if (bad >= 0 && s.flowDepth === 0) throw lexFail('Multi-line quoted scalar continuation is not sufficiently indented at offset ' + bad, bad);
    }
    if (isComment(text) && pos > 0) { const b = source.charCodeAt(pos - 1); if (!isInline(b) && !isBreak(b)) return 'glued'; }
    return null;
  }
  const isComment = (text: string): boolean => !!comment && text.startsWith(comment);
  // A char no token can START here, right after a plain scalar inside a flow collection, is
  // mid-scalar content: consume it plus the plain body that follows (`end` joins the two).
  function insidePlain(): boolean {
    const prev = lastTok();
    if (plainRe === null || s.flowDepth === 0 || prev === undefined || (kindIn[prev.k]! & FOLD) === 0) return false;
    const { source, pos } = s, end = pos + 1 + (plainRe.exec(source.slice(pos + 1))?.[0].length ?? 0);
    s.push(ids.k(plainName!), KEYWORD, pos, source.slice(pos, end));
    s.pos = end;
    return true;
  }
  function pushed(k: number, t: number, off: number, text: string): void {
    const kind = kindIn[k]!;
    if ((kind & STRUCTURAL) === 0) { emittedContent = true; atLineLead = false; }
    if (k === K_PUNCT) {
      const lit = litIn[t]!;
      if ((lit & OPENS) !== 0) {
        // Entering the OUTERMOST flow right after a `:` / `-` block indicator arms the §7.4
        // indent rule with the enclosing block column.
        if (s.flowDepth === 0) { flowValueIndent = isPunct(lastTok(2), VALUE_LEAD) ? top() : -1; flowSawNewline = false; }
        s.flowDepth++;
      } else if ((lit & CLOSES) !== 0) {
        if (s.flowDepth > 0) s.flowDepth--;
        if (s.flowDepth === 0) { flowValueIndent = -1; if (flowSawNewline) s.pendingMultilineFlow = true; flowSawNewline = false; }
      }
    }
    if (kind >= DIRECTIVE) tagScoped(kind, off, text);
  }
  function end(): void {
    while (stack.length > 1) { stack.pop(); s.push(kDedent, 0, s.pos, ''); }
    if (foldTokens.length === 0) return;
    // A plain scalar folded across a flow-internal newline arrives as ADJACENT plain tokens; merge each run into one
    // token over the raw span, typed by its LAST token (a comment between them ends the scalar).
    const { source, toks } = s;
    let w = 0, depth = 0;
    for (const tok of toks) {
      const prev = toks[w - 1], { k, t } = tok;
      if (depth > 0 && prev !== undefined && !tok.commentBefore && (kindIn[prev.k]! & kindIn[k]! & FOLD) !== 0) {
        prev.text = source.slice(prev.offset, endOf(tok));
        prev.k = k; prev.type = tok.type; prev.t = ids.keyword(prev.text);
      } else toks[w++] = tok;
      if (k === K_PUNCT) { if ((litIn[t]! & OPENS) !== 0) depth++; else if ((litIn[t]! & CLOSES) !== 0 && depth > 0) depth--; }
    }
    toks.length = w;
  }
  return {
    begin(): void {
      flowSawNewline = emittedContent = atLineLead = foldOpen = false;
      lineStart = true;
      lineCol = 0; explicitKeyCols = []; stack = [0]; nodeParent = -1; flowValueIndent = -1;
      declared = new Set(builtin); pending = new Set();
    },
    lineStart: atLineStart, whiteSpace, block, flowSeparator, insidePlain, end, indicator, matched, isComment, pushed,
    leads: (lit: string): boolean => lit === kv || lit === '?' || compactLits.includes(lit),
  };
}

// ── Element regions ──
// Tags and children text inside code (JSX), or a file that is one region (`entry: 'root'`: the file is the children of a
// frame that never pops). `matchers`: the ordinary scan's tokens.
function elementMode(s: Lexing, spec: LexSpec, el: ElementRegion, ids: Ids, matchers: readonly { name: string; k: number; re: RegExp; skip: boolean; pattern: TokenPattern }[]) {
  const root = el.entry === 'root', rootRaw = root ? el.root?.rawText ?? [] : [], inert = root ? spec.elementInert : undefined;
  const tp = el.typeParameters, sig = tp?.signature, dirs = spec.elementDirectives ?? null, hole = el.hole, tagStart = el.tagStart;
  if (root && (tp || dirs)) throw new Error('elements (root): type parameters and directives are read only in a region entered from code');
  if (!root && (el.closeTag === undefined || el.selfClose === undefined || hole === undefined)) throw new Error('elements: a region entered from code needs closeTag, selfClose and hole');
  if (el.voidTags && el.tagName === undefined) throw new Error('elements.voidTags: needs elements.tagName (the void test reads the tag name)');
  // every tagOpen in code opens an element (the grammar uses it for nothing else)
  const always = spec.elementEntry === 'always';
  if (always && tp) throw new Error(`elements.typeParameters: this grammar uses '${el.tagOpen}' only to open tags, so no '${el.tagOpen}' can begin a type-parameter list`);
  if (tagStart !== undefined && !oneChar(tagStart)) throw new Error('elements.tagStart: must be a one-unit class');
  const { tagOpen, tagClose, closeMarker } = el, L = tagOpen.length, close = tagOpen + closeMarker;
  const tOpen = ids.punct(tagOpen), tClose = ids.punct(tagClose), tMarker = ids.punct(closeMarker), tHole = ids.punct(hole?.open ?? ''), tHoleEnd = ids.punct(hole?.close ?? ''), kCloseTag = ids.k(el.closeTag ?? '$error'), kText = ids.k(el.text ?? '$error'), assign = attributeAssignOf(el);
  const reOf = (name: string, what: string): RegExp => sticky(declOf(spec, name, what).pattern);
  const textRe = el.text === undefined ? null : reOf(el.text, 'elements.text');
  const nameRe = el.tagName === undefined ? null : reOf(el.tagName, 'elements.tagName'), kName = ids.k(el.tagName ?? '$error');
  const lower = (on: boolean | undefined, name: string): string => (on ? name.toLowerCase() : name);
  const voids = new Set(el.voidTags?.tags.map((t) => lower(el.voidTags!.ignoreCase, t))), kVoid = el.voidTags === undefined ? -1 : ids.k(el.voidTags.token);
  const isName = (tok: Token | undefined): boolean => tok !== undefined && (tok.k === kName || tok.k === kVoid);
  const tagStarts = tagStart === undefined ? null : patternInfo(tagStart).first;
  // a tagOpen opens a tag only when the unit after it is one of the tag-start class
  const opensTag = (p: number): boolean => s.source.startsWith(tagOpen, p) && (tagStarts === null || (p + L < s.n && inSet(s.source.charCodeAt(p + L), tagStarts)));
  // the children's text tokens (ElementRegion.textTokens): each is an ordinary scan matcher, tried
  // first in the children; `after` bounds where it may stop a run
  const textTokens = (el.textTokens ?? []).map(({ token, after }) => {
    if (el.text === undefined) throw new Error('elements.textTokens: needs a text token (elements.text)');
    const m = matchers.find((x) => x.name === token);
    if (!m) throw new Error(`elements.textTokens: no scanned token named '${token}'`);
    if (after !== undefined && !oneChar(after)) throw new Error(`elements.textTokens: '${token}'.after must be a one-unit class`);
    return { ...m, first: patternInfo(m.pattern).first, after: after === undefined ? null : patternInfo(after).first, inert: !inert || inert.textTokens.includes(token) };
  });
  // a tag's own tokens, tried in order; an `after` entry only right after its literal. An `inner` one: the literal is the
  // last token, and the token before it touches it and is a name's piece (innerTagTokenPlan)
  const tagTokens = (el.tagTokens ?? []).map((e) => {
    const inner = typeof e !== 'string' && e.inner ? innerTagTokenPlan(el, spec.tokens, e) : null;
    return { k: ids.k(tagTokName(e)), t: KEYWORD, re: reOf(tagTokName(e), 'elements.tagTokens'), after: typeof e === 'string' ? null : ids.punct(e.after), inner: inner && { notAfter: ids.litsIn(inner.notAfter), values: ids.kindsIn(inner.values) } };
  });
  // the tokens an inert element's attributes are read with (InertPlan.tagTokens); one of the region's own carries the
  // literal id it carries in any tag, another none
  const inertTokens = (inert?.tagTokens ?? []).map((e) => ({ k: ids.k(e.token), t: el.tagTokens?.some((t) => tagTokName(t) === e.token) ? KEYWORD : 0, re: reOf(e.token, 'elements.inert'), after: e.after === undefined ? null : ids.punct(e.after), inner: null }));
  const inertAttr = inert && new RegExp(`^(?:${tokenPatternToRegex(inert.attributeName)})$`);
  // raw-text tag names: exact ones, and ASCII-case-folded ones
  type Raw = { k: number; unless: RegExp | null; noSelf: boolean; fold: boolean };
  const rawExact = new Map<string, Raw>(), rawFold = new Map<string, Raw>();
  for (const r of el.rawText ?? []) {
    if (!spec.tokens.some((t) => t.name === r.token)) throw new Error(`elements.rawText: no token named '${r.token}'`);
    // unless: the body-start pattern under which its body is ordinary children, not raw. noSelf: its open tag ignores a
    // self-close. fold: the name of its close tag may stand in any ASCII case.
    for (const tag of r.tags) (r.ignoreCase ? rawFold : rawExact).set(lower(r.ignoreCase, tag), { k: ids.k(r.token), unless: r.unlessBodyStarts === undefined ? null : sticky(r.unlessBodyStarts), noSelf: !!r.ignoreSelfClose, fold: !!r.ignoreCase });
  }
  const noSelfCases = new Set((el.rawText ?? []).filter((r) => r.ignoreSelfClose).map((r) => !!r.ignoreCase));
  if (noSelfCases.size > 1) throw new Error('elements.rawText: ignoreSelfClose on declarations of both cases is not carried');
  const rawOf = (name: string): Raw | undefined => rawExact.get(name) ?? rawFold.get(name.toLowerCase());
  const ignoresSelfClose = (name: string): boolean => noSelfCases.size > 0 && !!(noSelfCases.has(true) ? rawFold.get(name.toLowerCase()) : rawExact.get(name))?.noSelf;
  // the root's own raw list (ElementRegion.root.rawText), in order: the first entry holding the name decides
  const rootAttr = rootRaw.find((r) => r.unlessAttribute)?.unlessAttribute, rootValues = new Set(rootAttr ? attributeValueTexts(el, rootAttr.values) : []);
  const tagBlank = spec.elementTagBlank ?? null;
  const isBlankInTag = (c: number): boolean => (tagBlank !== null ? inSet(c, tagBlank) : isBlank(c) || (c > 127 && isWideBlank(c)));

  let tagAngle = 0;               // type-argument depth inside the current tag (`<List<string>>`)
  let tagAt: number[] = [];       // per element frame: the index of its current tag's tagOpen token
  let nameAt = -1;                // the index the tag's name takes (the tag-name position), or -1
  let regionEnd = -1;             // the index of the token that ended an element entered from code: a value
  let inertRoot = -1;             // the root frame outside the inert element the position is in, or -1
  const topFrame = (): number => (s.frames.length === 0 ? 0 : s.frames[s.frames.length - 1]!);
  const lastTok = (back = 1): Token | undefined => s.toks[s.toks.length - back];
  const isPunct = (tok: Token | undefined, t: number): boolean => tok !== undefined && t > 0 && tok.k === K_PUNCT && tok.t === t;
  function punct(t: number, lit: string): void { s.push(K_PUNCT, t, s.pos, lit); s.pos += lit.length; }
  function take(k: number, t: number, end: number): void { s.push(k, t, s.pos, s.source.slice(s.pos, end)); s.pos = end; }

  // The kind of the token at a tag's name position: a further closeMarker keeps the position (`<//a>`);
  // in an open tag a void name is of the void type.
  function kindAtName(k: number, t: number, text: string): number {
    if (nameAt !== s.toks.length) return k;
    nameAt = k === K_PUNCT && t === tMarker ? s.toks.length + 1 : -1;
    return nameAt < 0 && k === kName && ((topFrame() >> 2) & 3) === 1 && voids.has(lower(el.voidTags?.ignoreCase, text)) ? kVoid : k;
  }
  // Inside a tag nothing is a regex (a directive's head is code); the token that ends an element entered from code is a value.
  function endsValue(): boolean {
    const f = topFrame(), sub = f & 12;
    return ((f & 3) === 2 && sub !== 0 && !(dirs !== null && sub === 12)) || (regionEnd >= 0 && regionEnd === s.toks.length - 1);
  }

  // ── Entering an element from code ──
  const memberLits = (spec.tokens.find((t) => t.regexContext)?.regexContext?.memberAccessTexts ?? []).map(ids.t);
  const headRe = tp?.head ? sticky(tp.head) : null, doubled = !!spec.composed?.includes(tagOpen + tagOpen);
  // Whether the tagOpen at the position opens an element: where an operand may start (not after a value, nor after a
  // member accessor (`.`, `?.`), which a name follows: `a?.<T>(x)` opens none), unless it begins a type-parameter list.
  function opensElement(): boolean {
    const { source, pos } = s, prev = lastTok();
    if (s.prevIsValue() || (prev !== undefined && prev.t > 0 && memberLits.includes(prev.t))) return false;
    // one right after another is the second half of an operator the parser composes (`x << y`) or a type argument's
    // own list (`f<<T>() => T>(y)`)
    if (doubled && pos >= L && source.startsWith(tagOpen, pos - L)) return false;
    // The parser's demand (interpreter.ts recode): the tagOpen begins a type-parameter list.
    if (sig && s.forced?.get(pos) === false) return false;
    return headRe === null || !matches(headRe, source, pos + L);
  }
  // None opens in a hole of a tag's type arguments (`<a<`${<T>() => T}`>>`): types hold no element, and one would lose
  // the arguments' depth.
  function enter(): boolean {
    if ((topFrame() & 3) === 2 || !opensTag(s.pos) || !(always || ((!sig || tagAngle === 0) && opensElement()))) return false;
    openTag();
    return true;
  }
  function openTag(): void {
    s.frames.push(6);   // a text frame (2) in its open tag (1 << 2), no element open yet
    tagAt[s.frames.length - 1] = s.toks.length;
    s.push(K_PUNCT, tOpen, s.pos, tagOpen);
    s.pos += L;
    tagAngle = 0;
  }
  // The guess at the text after `<Name>`: whether it is code (a type-parameter list was opened, not an element).
  const sigStart = sig && new RegExp(signatureStart(spec.tokens, sig), 'y'), trivia = sig && sticky(triviaPattern(spec.tokens)), sure = sig && sticky(sig.certain), unclosed = sig && sticky(sig.unclosed);
  const pastTrivia = (p: number): number => (matches(trivia!, s.source, p) ? trivia!.lastIndex : p);
  function signatureFollows(at: number): boolean {
    const { source, n } = s;
    if (!matches(sigStart!, source, at)) return false;
    const from = pastTrivia(at), end = Math.min(n, from + SIGNATURE_LOOK);
    let depth = 0, i = from, to = -1;
    for (; i < end && to < 0; i++) {
      if (source.startsWith(close, i)) return false;
      if (source[i] === sig!.open) depth++;
      else if (source[i] === sig!.close && --depth === 0) to = i + 1;
    }
    if (to >= 0) {
      while (to < n && /\s/.test(source[to]!)) to++;
      if (sig!.then.some((t) => source.startsWith(t, to))) return true;
      if (to < n && !SIGNATURE_ENDS.includes(source[to]!)) return false;
    } else if (i >= n) return true;
    return matches(to < 0 ? unclosed! : sure!, source, pastTrivia(from + sig!.open.length));
  }

  // ── Directives (grammar-analysis.ts directivesOf) ── [the literal, whether it is a word, whether it opens a code
  // block, the literal sequences one of which must follow]
  const wordChars = dirs === null ? [] : patternInfo(spec.tokens.find((t) => t.identifier)?.pattern ?? '').chars;
  const isWord = (l: string): boolean => inSet(l.charCodeAt(l.length - 1), wordChars);
  type Directive = { lit: string; word: boolean; block: boolean; nexts: string[][] };
  const row = (d: { lit: string; nexts: string[][] }): Directive => ({ ...d, word: isWord(d.lit), block: false });
  const openers: Directive[] = dirs === null ? [] : [...dirs.openers.map(row), ...dirs.blocks.map((lit) => ({ lit, nexts: [[]], word: false, block: true }))];
  const continuations = dirs === null ? [] : dirs.continuations.map(row);
  const skips = dirs === null ? [] : matchers.filter((m) => m.skip);
  const literalAt = (l: string, word: boolean, p: number): boolean => s.source.startsWith(l, p) && !(word && p + l.length < s.n && inSet(s.source.charCodeAt(p + l.length), wordChars));
  const pastSpace = (p: number): number => { while (/\s/.test(s.source[p] ?? '')) p++; return p; };
  // Past the code trivia after a directive literal: whitespace and the grammar's skip tokens.
  function pastSkips(p: number): number {
    for (;;) {
      p = pastSpace(p);
      const m = skips.find(({ re }) => matches(re, s.source, p) && re.lastIndex > p);
      if (m === undefined) return p;
      matches(m.re, s.source, p);
      p = m.re.lastIndex;
    }
  }
  // The directive of `list` whose literal stands at p, not running on into an identifier, followed by one of its
  // required literal sequences (trivia between).
  function directiveAt(p: number, list: Directive[]): Directive | undefined {
    return list.find((d) => literalAt(d.lit, d.word, p) && d.nexts.some((next) => {
      let q = p + d.lit.length;
      return next.every((l) => { q = pastSkips(q); const ok = literalAt(l, isWord(l), q); q += l.length; return ok; });
    }));
  }
  // The frame of a directive: a text frame in sub-state 3, over it the paren depth of its head + 1 (0: its body).
  const directiveHead = (): number => 14 | ((s.parenHeads.length + 1) << 4);

  // ── Raw text, and a tag's end ──
  function pushRaw(k: number, end: number): void {
    if (end <= s.pos) return;
    s.frames.push(3);
    take(k, 0, end);
    s.frames.pop();
  }
  // Where the raw body at the position ends: at the first tagOpen + closeMarker + name whose name ends there, that is, with
  // an ASCII blank of the tag, the closeMarker or the tagClose after it (`</title-x>` and `</titles>` are body); else at the
  // end of the text.
  function rawEnd(name: string, fold: boolean): number {
    const { source, n } = s, cased = (t: string): string => (fold ? t.replace(/[A-Z]/g, (c) => c.toLowerCase()) : t), want = cased(name);
    for (let at = source.indexOf(close, s.pos); at >= 0; at = source.indexOf(close, at + 1)) {
      const from = at + close.length, to = from + name.length, c = source.charCodeAt(to);
      if (cased(source.slice(from, to)) === want && ((isBlank(c) && isBlankInTag(c)) || source.startsWith(closeMarker, to) || source.startsWith(tagClose, to))) return at;
    }
    return n;
  }
  // An open tag just ended: when its name (the token after its tagOpen, if that is not the tagClose itself) is a
  // raw-text name, the body up to its close tag (rawEnd) is ONE raw token, pushed inside a raw frame; the close
  // tag is lexed next, in the children, as any close tag.
  function rawText(top: number): void {
    const { source } = s, i = tagAt[top]! + 1;
    if (!(i < s.toks.length - 1)) return;
    const name = s.toks[i]!.text, r = rawOf(name);
    if (r === undefined || (r.unless !== null && matches(r.unless, source, s.pos))) return;
    if (r.noSelf) dropMarker();
    pushRaw(r.k, rawEnd(name, r.fold));
  }
  // A closeMarker right before the tagClose of a name that ignores a self-close is no token (`<script/>` opens script data).
  function dropMarker(): void {
    if (isPunct(lastTok(2), tMarker)) s.toks.splice(s.toks.length - 2, 1);
  }
  // The root's list: the first entry holding the name decides; its body runs to its close tag (rawEnd, the name exact),
  // unless its attribute condition holds.
  function rootRawText(at: number): void {
    const name = s.toks[at]!.text, r = rootRaw.find((x) => x.tags === '*' || x.tags.includes(name));
    if (r === undefined || (r.unlessAttribute && attributeHolds(at))) return;
    pushRaw(ids.k(r.token), rawEnd(name, false));
  }
  // ElementRegion.root.rawText unlessAttribute, over the tag's tokens after its name (the last is its tagClose): an
  // attribute is a token of the name's text not touching the one before it, followed by the assign (its value: the next
  // token, whole), a token it does not touch, or the closeMarker / tagClose (no value).
  function attributeHolds(at: number): boolean {
    const { toks } = s, tAssign = ids.punct(assign!), none = rootAttr!.values.includes(null);
    let state: 'between' | 'name' | 'value' = 'between', found = false, bad = false, end = endOf(toks[at]!);
    const value = (v: string | null): void => { found = true; if (v === null ? !none : !rootValues.has(v)) bad = true; };
    for (let j = at + 1; j < toks.length; j++) {
      const tok = toks[j]!, touches = tok.offset === end;
      end = endOf(tok);
      if (state === 'value') { value(j === toks.length - 1 ? null : tok.text); state = 'between'; continue; }
      if (state === 'name') {
        if (isPunct(tok, tAssign)) { state = 'value'; continue; }
        if (touches && !isPunct(tok, tMarker) && !isPunct(tok, tClose)) { state = 'between'; continue; }
        value(null);
        state = 'between';
      }
      if (!touches && tok.text === rootAttr!.name) state = 'name';
    }
    return found ? !bad : none;
  }
  // A tag ended (its tagClose or self-close token was just pushed): an open tag adds an open element, a close tag removes
  // one; at none the frame pops and that token is a value. The root frame never pops: it holds no count (a void or
  // optional-end element has no close tag), or with its own raw list that of the named elements, an open tag at count 0
  // being decided by the root's list, deeper ones by the region's.
  function tagEnd(selfClosed: boolean): void {
    const { frames } = s, top = frames.length - 1, fr = frames[top]!, sub = (fr >> 2) & 3, count = fr >> 4;
    tagAngle = 0;
    if (!root) {
      const open = selfClosed ? count : count + (sub === 1 ? 1 : -1);
      if (open <= 0) { frames.pop(); regionEnd = s.toks.length - 1; } else frames[top] = (open << 4) | 2;
    } else if (rootRaw.length === 0) frames[top] = 2;
    else {
      frames[top] = (count << 4) | 2;
      const at = tagAt[top]! + sub, name = s.toks[at];
      if (at >= s.toks.length - 1 || !isName(name)) return;
      if (sub === 2) { if (count > 0) frames[top] = ((count - 1) << 4) | 2; return; }
      if (name!.k === kVoid) return;
      // (at any depth: the tag of a name that ignores a self-close is not self-closed)
      if (ignoresSelfClose(name!.text)) dropMarker();
      if (isPunct(lastTok(2), tMarker)) return;
      frames[top] = ((count + 1) << 4) | 2;
      if (count === 0) rootRawText(at); else rawText(top);
      return;
    }
    if (!selfClosed && sub === 1) rawText(top);
  }

  // ── The root region's inert elements (LexSpec.elementInert; docs/REGIONS.md "Inert elements") ──
  // The root text frame has the bit INERT while the open tag being lexed carries the attribute (its attributes are the
  // inert ones, before the attribute too) and inside the inert element. There it counts that element's own open
  // elements, itself included, and the frame from outside waits in `inertRoot` (-1: none, also in that open tag). One
  // is enough: inside an inert element the attribute is an ordinary one.
  const isInert = (): boolean => inert !== undefined && topFrame() >= INERT;
  // Whether the open tag whose name begins at p carries the inert attribute. It reads the tag as text: a name runs to a
  // blank, the closeMarker, the tagClose or the assign; a value after the assign is quoted (one of attributeQuotes, to
  // the same quote) or runs to a blank or the tagClose.
  function carriesInert(p: number): boolean {
    const { source, n } = s, at = (lit: string): boolean => source.startsWith(lit, p), blank = (): boolean => isBlank(source.charCodeAt(p));
    if (!matches(nameRe!, source, p) || nameRe!.lastIndex === p) return false;
    p = nameRe!.lastIndex;
    for (;;) {
      while (blank()) p++;
      if (p >= n || at(tagClose)) return false;
      if (at(closeMarker)) { p += closeMarker.length; continue; }
      const from = p;
      while (p < n && !(blank() || at(tagClose) || at(closeMarker) || at(assign!))) p++;
      if (p === from) p++;
      if (inertAttr!.test(source.slice(from, p))) return true;
      while (blank()) p++;
      if (!at(assign!)) continue;
      p += assign!.length;
      while (blank()) p++;
      if (p >= n) return false;
      if ((el.attributeQuotes ?? []).includes(source[p]!)) { const e = source.indexOf(source[p]!, p + 1); p = e < 0 ? n : e + 1; continue; }
      while (p < n && !(blank() || at(tagClose))) p++;
    }
  }
  // The tag's end as without inert elements, then the inert element's own: the tag that carries the attribute opens the
  // element unless it is void or self-closed; inside one a named open tag that is neither adds an open element, a named
  // close tag removes one, and the last one gives the frame from outside back.
  function endTag(selfClosed: boolean): void {
    if (!isInert()) return tagEnd(selfClosed);
    const { frames } = s, top = frames.length - 1, fr = frames[top]!, sub = (fr >> 2) & 3, at = tagAt[top]! + sub, name = s.toks[at];
    const named = at < s.toks.length - 1 && isName(name);
    const self = (selfClosed || isPunct(lastTok(2), tMarker)) && !(named && ignoresSelfClose(name!.text));
    const opens = sub === 1 && named && !self && name!.k !== kVoid, closes = sub === 2 && named;
    frames[top] = fr - INERT;   // (a raw body the tag opens is decided without the bit)
    tagEnd(selfClosed);
    const count = (fr - INERT) >> 4, plain = (count << 4) | 2;
    if (inertRoot < 0) {
      if (opens) { inertRoot = plain; frames[top] = INERT + 18; } else frames[top] = plain;   // 18: the children, one element open
    } else if (closes && count === 1) { frames[top] = inertRoot; inertRoot = -1; } else frames[top] = INERT + plain + (opens ? 16 : closes ? -16 : 0);
  }

  // ── The children ──
  const textHere = (t: (typeof textTokens)[number]): boolean => t.inert || !isInert();
  // Inside a text run (p past its first unit): whether a text token or a directive opener starts at p, so the run stops
  // before it.
  const stopsText = (p: number): boolean => textTokens.some((t) => textHere(t) && (t.after === null || inSet(s.source.charCodeAt(p - 1), t.after)) && inSet(s.source.charCodeAt(p), t.first) && matches(t.re, s.source, p))
    || directiveAt(p, openers) !== undefined;
  // A text token can stop a run of the class only at a unit both share: tokens whose first units are outside the class
  // (HTML's `<!--`) are tried at the run's start and at a joined tagOpen only.
  const stopsInRun = !!spec.elementTextStopInRun || dirs !== null;
  // The end of the text run at the position: runs of the text token's class, joined by every tagOpen that opens no tag
  // (`tagStart`), up to the first text token after its first unit.
  function textRun(): number {
    const { source, pos } = s;
    let end = pos;
    for (;;) {
      const to = matches(textRe!, source, end) ? textRe!.lastIndex : end;
      if (stopsInRun) for (let q = Math.max(end, pos + 1); q < to; q++) if (stopsText(q)) return q;
      end = to;
      if (tagStart === undefined || !source.startsWith(tagOpen, end) || opensTag(end) || (end > pos && stopsText(end))) return end;
      end += L;
    }
  }
  function enterHole(): void { s.frames.push(1); punct(tHole, hole!.open); }
  function pushClose(): void {
    // the close tag: one token, or (no closeTag token) its two literals
    if (el.closeTag !== undefined) take(kCloseTag, 0, s.pos + close.length);
    else { punct(tOpen, tagOpen); punct(tMarker, closeMarker); }
  }
  // `body`: a directive's body, whose tags open frames of their own.
  function children(top: number, body: boolean): boolean {
    const { source, frames, pos } = s, fr = frames[top]!, cc = source.charCodeAt(pos);
    for (let i = 0; i < textTokens.length; i++) {
      const t = textTokens[i]!;
      // tried before the tag test, since one may begin with the tagOpen (HTML's `<!--`)
      if (!textHere(t) || !inSet(cc, t.first) || !matches(t.re, source, pos) || t.re.lastIndex === pos) continue;
      const end = t.re.lastIndex;
      if (t.skip) { if (LINE_BREAK.test(source.slice(pos, end))) s.pendingNl = true; s.pos = end; } else take(t.k, 0, end);
      return true;
    }
    if (opensTag(pos)) {
      const closes = source.startsWith(closeMarker, pos + L);
      if (body && !closes) { openTag(); return true; }
      // (a close tag in a body closes no element of it: a frame of its own, 10 = in a close tag, that pops at its tagClose)
      if (body) frames.push(10); else tagAt[top] = s.toks.length;
      if (closes) { pushClose(); if (!body) frames[top] = fr | 8; } else {
        punct(tOpen, tagOpen);
        frames[top] = fr | 4 | (inert && fr < INERT && carriesInert(s.pos) ? INERT : 0);
      }
      tagAngle = 0;
      if (nameRe !== null && !body) nameAt = s.toks.length;
      return true;
    }
    if (hole !== undefined && source.startsWith(hole.open, pos)) { enterHole(); return true; }
    if (body && source.startsWith(hole!.close, pos)) {
      // the body's closer: a continuation after it returns the frame to a head (the ordinary scan lexes it and what
      // follows as code); otherwise the directive ends
      punct(tHoleEnd, hole!.close);
      if (directiveAt(pastSpace(s.pos), continuations) !== undefined) frames[top] = directiveHead(); else frames.pop();
      return true;
    }
    // a directive opener: its frame (a head, lexed as code) is pushed before its token, which the ordinary scan then
    // lexes in it (a word literal is a keyword of a scanned token, as in code); a code block opener pushes an element hole
    const d = openers.length > 0 ? directiveAt(pos, openers) : undefined;
    if (d !== undefined) { frames.push(d.block ? 1 : directiveHead()); return true; }
    if (sig && !body) {
      // The text of `<Name>` opened from code: where the guess (or the parser's demand) reads a type-parameter
      // list there, the element's frame goes and the text is code; its three tokens are the same in both.
      const [open, name, shut] = s.toks.slice(-3);
      if (shut !== undefined && isPunct(shut, tClose) && endOf(shut) === pos && isPunct(open, tOpen) && name!.k === kIdent && (top === 0 || (frames[top - 1]! & 3) !== 2)) {
        const demand = s.forced?.get(open!.offset);
        if (demand !== undefined ? !demand : signatureFollows(pos)) { frames.pop(); return true; }
      }
    }
    // without a text token the children are code: the ordinary scan
    if (textRe === null) return false;
    const end = textRun();
    if (end > pos) take(kText, 0, end);
    return end > pos;
  }
  const kIdent = ids.k(spec.tokens.find((t) => t.identifier)?.name ?? '$error');

  // ── Inside a tag ──
  function tagToken(list: readonly { k: number; t: number; re: RegExp; after: number | null; inner: { notAfter: readonly number[]; values: readonly number[] } | null }[]): boolean {
    const prev = lastTok(), before = lastTok(2);
    for (const { k, t, re, after, inner } of list) {
      if (after !== null && !isPunct(prev, after)) continue;
      if (inner !== null && !(before !== undefined && endOf(prev!) === s.pos && endOf(before) === prev!.offset && !(before.k === K_PUNCT && inner.notAfter[before.t] !== 0) && inner.values[before.k] === 0)) continue;
      if (matches(re, s.source, s.pos) && re.lastIndex > s.pos) { take(k, t, re.lastIndex); return true; }
    }
    return false;
  }
  const tAssigns = ids.punct('=');
  // Anything a tag's own steps leave goes on to the ordinary scan (no regex there: prevIsValue).
  function tag(cc: number, sub: number): boolean {
    const { source, pos } = s;
    if (nameRe !== null && nameAt === s.toks.length) {
      // the tag-name position (right after tagOpen, or tagOpen closeMarker): the tagName token alone, by its own pattern;
      // where it does not match the tag has no name and goes on as anywhere in a tag (a closeMarker keeps the position)
      if (matches(nameRe, source, pos) && nameRe.lastIndex > pos) { take(kName, 0, nameRe.lastIndex); return true; }
      if (!source.startsWith(closeMarker, pos)) nameAt = -1;
    }
    const blank = isBlankInTag(cc);
    if (blank && tagBlank !== null) {
      // a tag's whitespace when its own tokens take some of the engine's (grammar-analysis.ts tagBlankOf)
      for (let c = cc; inSet(c, tagBlank); c = source.charCodeAt(++s.pos)) if (c === 10 || c === 13) s.pendingNl = true;
      return true;
    }
    if (!blank && tagAngle === 0 && (nameRe === null || nameAt !== s.toks.length)) {
      if (isInert() && tagToken(inertTokens)) return true;
      if (tagToken(tagTokens)) return true;
    }
    if (el.selfClose !== undefined && sub === 1 && tagAngle === 0 && source.startsWith(closeMarker + tagClose, pos)) {
      take(ids.k(el.selfClose), 0, pos + closeMarker.length + tagClose.length);
      endTag(true);
      return true;
    }
    if (source.startsWith(tagClose, pos)) {
      s.push(K_PUNCT, tClose, pos, tagClose);
      s.pos += tagClose.length;
      if (tagAngle > 0) tagAngle--; else endTag(false);
      return true;
    }
    if (spec.elementTagOpenInTag && opensTag(pos)) {
      // after the attribute assign an element is a value (`a=<b/>`); elsewhere type arguments
      if (isPunct(lastTok(), tAssigns)) openTag();
      else { tagAngle++; punct(tOpen, tagOpen); }
      return true;
    }
    if (hole !== undefined && tagAngle === 0 && source.startsWith(hole.open, pos)) { enterHole(); return true; }
    return false;
  }

  return {
    begin(): void { tagAngle = 0; tagAt = []; nameAt = regionEnd = inertRoot = -1; if (root) s.frames.push(2); },
    childrenOnly: new Set(textTokens.filter((t) => !t.skip).map((t) => t.name)),   // a text token that is no skip token is lexed in the children alone
    kindAtName, endsValue, enter,
    // The region's part of the main loop, where a text frame is the innermost.
    frame(cc: number): boolean {
      const { frames } = s, top = frames.length - 1;
      if (top < 0 || (frames[top]! & 3) !== 2) return false;
      const fr = frames[top]!, sub = (fr >> 2) & 3;
      if (sub === 0) return children(top, false);
      if (sub !== 3 || dirs === null) return tag(cc, sub);
      if (fr >> 4 === 0) return children(top, true);
      // a directive's head (its count = its paren depth + 1): code, by the ordinary scan; a hole opener at that depth
      // opens the body, a deeper one an element hole
      if (!s.source.startsWith(hole!.open, s.pos)) return false;
      if (s.parenHeads.length === (fr >> 4) - 1) { frames[top] = 14; punct(tHole, hole!.open); } else enterHole();
      return true;
    },
    // An element hole: its closer at brace count 0 ends it (the token is pushed inside the frame).
    hole(): boolean {
      const { frames, source, pos } = s, top = frames.length - 1;
      if (top < 0 || (frames[top]! & 3) !== 1) return false;
      if (source.startsWith(hole!.close, pos)) {
        if (frames[top] === 1) { punct(tHoleEnd, hole!.close); frames.pop(); return true; }
        frames[top]! -= 4;
      } else if (source.startsWith(hole!.open, pos)) frames[top]! += 4;
      return false;
    },
  };
}
