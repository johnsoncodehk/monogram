import { identifierClassesOf } from '../grammar/uni-ident.ts';
import { declarationWords, markupOf, noScope } from '../grammar/markup-view.ts';
import { generateInjections, INERT_ELEMENT_KEY, languageOf, loweredRules, markupRulePatterns, markupTokenPattern, rootBlockScope, scopeLanguage, suffixed } from './tm-rule-lowering.ts';
import type { ContextualScope, Grammar, MarkupConfig, RuleExpr, TokenDecl, TokenPattern, ContributesManifest } from '../grammar/types.ts';
import { anyTagEmbeds, contentEmbeds, embedsOf, rawTextDialects, rawTextEmbed } from '../grammar/embeds.ts';
import { collectLiterals, escapeRegex, isKeywordLiteral, punctRegexOf, table } from '../grammar/grammar-utils.ts';
import { directivesOf, findEntryRule } from '../grammar/grammar-analysis.ts';
import { regionView, operandEntry, attributePlan, joinedParts, tagNameContextualScope, type RegionView } from './region-view.ts';
import {
  tokenEscapePatternSource,
  tokenBlockPatternSource,
  tokenPatternBlockDelimiterSources,
  tokenPatternBlockDelimiters,
  tokenPatternCanStartWith,
  tokenPatternEqualsPattern,
  tokenPatternIdentifierExtraChars,
  tokenPatternLeadingSource,
  tokenPatternLiteralPrefix,
  tokenPatternPrefixBeforeTrailingLookahead,
  tokenPatternIsNever,
  tokenPatternLineRun,
  tokenPatternQuoteDelimAndEscape,
  tokenPatternSource,
  tokenPatternStringDelimiters,
  tokenPatternToRegex,
} from '../grammar/token-pattern.ts';
import { tokenRole, quoteScope, propertyOverrideName, contextualScopeRefusal } from './highlight-roles.ts';
import type { HighlighterRefusal } from './define-highlighter.ts';
import { beginsWithWord, joinMatchRules } from './join-match-rules.ts';
import { type ContextualPattern, commentOpeners, getScope, isModifier, detectTypeParamConstraintKeywords, type AngleBracketAmbiguity, type RegexLiteralInfo, type ScopedWords, highlightedGrammar, highlightFacts } from './highlight-facts.ts';
import { typeArgumentText } from './highlight-facts.ts';
import { contributorsNote, type NoticeId } from './tm-header.ts';

interface TmPattern {
  name?: string;
  contentName?: string;
  match?: string;
  begin?: string;
  end?: string;
  applyEndPatternLast?: boolean;
  while?: string;
  captures?: Record<string, TmCapture>;
  beginCaptures?: Record<string, TmCapture>;
  endCaptures?: Record<string, TmCapture>;
  patterns?: (TmPattern | { include: string })[];
  include?: string;
  // What the rule, or the pattern list it holds, IS, said by the code that builds it: the words of its repository key
  // when `shareRepeatedRules` puts it in the repository. Never written out: that pass removes both.
  role?: string;
  patternsRole?: string;
  // What a joined run of rules is, when each of them says the same (join-match-rules.ts): not written out either.
  runRole?: string;
}

// A literal matched in any ASCII case, as an Oniguruma pattern: runs of it in `(?i:…)`, which is shorter than a class per
// letter (`(?i:text/html)` for `[Tt][Ee][Xx][Tt]/[Hh][Tt][Mm][Ll]`). Oniguruma's `(?i)` also folds characters beyond ASCII
// onto ASCII text: U+212A KELVIN SIGN onto `k`, U+017F LONG S onto `s` (no other letter: checked over the BMP), and the
// one-character ligatures onto `ss` (ß, ẞ), `st` (ﬅ, ﬆ), `ff` `fi` `fl` `ffi` `ffl` (ﬀ-ﬄ), which no `[Xx]` sequence
// matches. So `s` and `k` keep their class, and an `f` before `f`, `i` or `l` too: no run holds a sequence a
// non-ASCII character folds onto.
function caseFoldOnigSource(s: string): string {
  const cls = (ch: string) => { const lo = ch.toLowerCase(), up = ch.toUpperCase(); return lo !== up ? `[${up}${lo}]` : escapeRegex(ch); };
  const out: string[] = [];
  let run = '';
  const flush = () => { if ([...run].filter(ch => ch.toLowerCase() !== ch.toUpperCase()).length >= 2) out.push(`(?i:${escapeRegex(run)})`); else out.push(...[...run].map(cls)); run = ''; };
  const chars = [...s];
  chars.forEach((ch, i) => {
    const lo = ch.toLowerCase(), next = chars[i + 1]?.toLowerCase();
    if (!/^[\x00-\x7f]$/.test(ch) || lo === 's' || lo === 'k' || (lo === 'f' && next !== undefined && 'fil'.includes(next))) { flush(); out.push(cls(ch)); return; }
    run += ch;
  });
  flush();
  return out.join('');
}

// A capture is itself a rule (vscode-textmate maps IRawCaptures → IRawRule): besides
// carrying a scope `name`, it may RE-TOKENIZE its span via `patterns`/`include`
// (capture-embed). Used to scope `<script>`'s start-tag attributes (#attribute) and to
// embed a single-line raw-text body (e.g. `<script>const x</script>` → source.js).
interface TmCapture {
  name?: string;
  patterns?: (TmPattern | { include: string })[];
  patternsRole?: string;
  include?: string;
}

interface TmGrammar {
  /** What the file says about itself (tm-header.ts). */
  information_for_contributors: string[];
  $schema: string;
  name: string;
  scopeName: string;
  // Usually a flat include list; an indentation grammar with a block scalar wraps these in a
  // line-spanning `meta.stream` region (a `TmPattern` with begin/while/patterns) — see the grammar
  // root return — so the top level admits region wrappers too, like `TmPattern.patterns` does.
  patterns: (TmPattern | { include: string })[];
  repository: Record<string, TmPattern>;
}
type TmRules = Omit<TmGrammar, 'information_for_contributors'>;

// ── Helpers ──

/** A keyword literal as a regex bounded by its OWN edge characters: `\b` goes on an edge only
 *  where that edge's character is a word character. `\b` before a non-word character (the `@` of
 *  `@if`) holds only after a word character, so a blanket `\b(@if)\b` never matches `@if` at line
 *  start or after a space; the lexer begins the token at `@` whatever precedes it, and so does this. */
function boundedKeyword(lit: string): string {
  const word = /\w/;
  return `${word.test(lit[0]) ? '\\b' : ''}${escapeRegex(lit)}${word.test(lit[lit.length - 1]) ? '\\b' : ''}`;
}

/** An alternation of keyword literals, each bounded by `boundedKeyword`. When every literal is
 *  word-edged on both sides (every committed grammar's word keywords) this is the shared-boundary
 *  form `\b(a|b)\b`, the same regex. */
function keywordAlternation(lits: string[]): string {
  const word = /\w/;
  return lits.every(l => word.test(l[0]) && word.test(l[l.length - 1]))
    ? `\\b(${lits.map(escapeRegex).join('|')})\\b`
    : `(${lits.map(boundedKeyword).join('|')})`;
}

/** One regex matching exactly the given words, as a trie: words sharing a prefix share its text (`a(?:b|c(?:d)?)`),
 *  and a word that is a prefix of another makes the rest optional (greedy: the longest is tried first). */
function wordsRegex(words: string[]): string {
  type Node = Map<string, Node> & { end?: true };
  const root: Node = new Map();
  for (const w of words) { let n = root; for (const ch of w) { if (!n.has(ch)) n.set(ch, new Map()); n = n.get(ch)!; } n.end = true; }
  const re = (n: Node): string => {
    const alts = [...n.keys()].sort().map(ch => escapeRegex(ch) + re(n.get(ch)!));
    if (!alts.length) return '';
    const body = alts.length === 1 ? alts[0] : `(?:${alts.join('|')})`;
    return n.end ? `(?:${body})?` : body;
  };
  return re(root);
}

/** Escape a character for use inside a regex character class `[...]`.
 *  Inside `[...]`, the special chars are `[` (nested class in Oniguruma), `]`, `\\`, `^` (at start), and `-` (as range). */
function escapeForCharClass(s: string): string {
  return s.replace(/[\[\]\\^-]/g, '\\$&');
}

// An INDENT-BOUNDED region: capture the line's leading indent into `\1`, then stay open while each
// following line is BLANK or matches a `\1`-relative continuation condition (`cont`), releasing at a
// sibling/dedent. This is the shared shape of every YAML block-scalar and plain-fold region — the
// depth-bearing "indent region" (a TextMate rule-stack frame that remembers ONE nesting level's indent
// via the `\1` backref). The `^([ \t]*)` capture and the blank-line arm are standard; the caller passes
// the begin `lookahead` (+ optional `beginCaptures`), the `\1`-relative `cont` arm, and the `patterns`.
// `blankFirst` chooses the order of the blank vs `cont` arms in the `while` (block scalars list `cont`
// first; the plain folds list blank first) — kept as a knob so the emitted regex stays byte-identical
// to the prior hand-written regions. (The document-root block scalar uses a doc-marker bound, not a
// `\1`-indent bound, so it is NOT built through this helper.)
// The indent is POSSESSIVE: given back one space at a time, each shorter capture runs the lookahead again over the
// rest of the line, so a line that fails it costs indent x length. That changes no match as long as `lookahead`
// cannot succeed from inside the indentation and fail after it: every one begins with a non-space, or with a scan
// (`[^\n]*?:`) that reaches from the whole indent everything it reaches from a part of it.
function emitIndentRegion(o: { lookahead: string; cont: string; blankFirst?: boolean; beginCaptures?: Record<string, TmCapture>; patterns: (TmPattern | { include: string })[] }): TmPattern {
  const blank = '[ \\t]*$';
  return {
    begin: `^([ \\t]*+)${o.lookahead}`,
    ...(o.beginCaptures ? { beginCaptures: o.beginCaptures } : {}),
    while: `\\G(?=${o.blankFirst ? `${blank}|${o.cont}` : `${o.cont}|${blank}`})`,
    patterns: o.patterns,
  };
}

/**
 * Emit the shared "bracket-pair → begin/end region" skeleton.
 *
 * A bracket-delimited rule (`OPEN … CLOSE`) becomes a begin/end TextMate region so depth
 * nests on the scope stack: `begin: OPEN`, `end: CLOSE`, both delimiters scoped via a single
 * `'0'`-capture, and `patterns: bodyPatterns` (the body — which RE-INCLUDES the region itself
 * for nesting). This is the ONLY thing factored out: the structural begin/end + body wiring.
 *
 * Every construct-specific choice stays at the call site and is passed in: the literal brackets
 * (`{ }`, or YAML's bare `{`/`[`), the delimiter scope names, the body patterns (which decide the
 * recurse target — `$self`, `#code-block`, `#flow-node`, …), and the optional region `name`.
 * The CALLER decides "this rule IS a bracket region" with its own predicate; this helper only
 * lays down the skeleton once that decision is made (it never auto-fires on any `[OPEN,…,CLOSE]`).
 *
 * Key INSERTION ORDER is load-bearing — the grammar is `JSON.stringify`'d verbatim — so `name`
 * (when given) is emitted first, then always `begin, beginCaptures, end, endCaptures, patterns`.
 */
function emitBracketRegion(opts: {
  openLit: string;                                       // begin regex (already escaped)
  closeLit: string;                                      // end regex (already escaped)
  beginCapName: string;                                  // scope for the open delimiter ('0' capture)
  endCapName: string;                                    // scope for the close delimiter ('0' capture)
  bodyPatterns: (TmPattern | { include: string })[];     // region body (includes the recurse target)
  name?: string;                                         // optional region scope (emitted first)
}): TmPattern {
  const region: TmPattern = {};
  if (opts.name !== undefined) region.name = opts.name;
  region.begin = opts.openLit;
  region.beginCaptures = { '0': { name: opts.beginCapName } };
  region.end = opts.closeLit;
  region.endCaptures = { '0': { name: opts.endCapName } };
  region.patterns = opts.bodyPatterns;
  return region;
}

/**
 * Emit the shared "keyword → begin/end scope region" skeleton.
 *
 * A keyword-anchored rule opens on a single word and scopes a body until some lookahead/
 * lookbehind end: `begin: \b(kw)`, the keyword scoped via a single `'1'`-capture, `end` (a
 * caller-supplied boundary — almost always a lookahead), and `patterns: bodyPatterns`. This
 * centralizes the ONE footgun shared across these sites: the `\b(${escapeRegex(kw)})` begin
 * spelling and the `'1'` keyword capture. Everything construct-specific stays at the call
 * site and is passed in: the `end` boundary (each region computes its own terminator set),
 * the body patterns, the region `name`, and two begin tweaks —
 *   - `wordEnd`  : append a trailing `\b` after the captured keyword (`\b(kw)\b`). Most sites
 *                  want it; a site whose keyword is immediately followed by `(`/whitespace it
 *                  matches separately (e.g. `constructor` → `\b(kw)`) omits it.
 *   - `guard`    : an extra suffix after the (optionally word-ended) keyword — e.g. a
 *                  contextual-operator lookahead that keeps `as`/`is` off identifier uses.
 *
 * The CALLER decides "this rule IS a keyword region"; this helper only lays the structural
 * skeleton once that decision is made. Key INSERTION ORDER is load-bearing — the grammar is
 * `JSON.stringify`'d verbatim — so `name` (when given) is emitted first, then always
 * `begin, beginCaptures, end, patterns`.
 */
function emitKeywordRegion(opts: {
  kw: string;                                            // keyword literal (escaped by the helper)
  kwScope: string;                                       // scope for the keyword ('1' capture)
  end: string;                                           // end boundary (usually a lookahead)
  patterns: (TmPattern | { include: string })[];        // region body
  name?: string;                                         // optional region scope (emitted first)
  wordEnd?: boolean;                                     // append `\b` after the keyword (default false)
  guard?: string;                                        // extra begin suffix after the keyword (default '')
  notAfter?: string[];                                   // texts the keyword may not follow (a member access: `o.new` names a property)
}): TmPattern {
  const region: TmPattern = {};
  if (opts.name !== undefined) region.name = opts.name;
  const notAfter = opts.notAfter?.length ? `(?<!${opts.notAfter.map(escapeRegex).join('|')})` : '';
  region.begin = `${notAfter}\\b(${escapeRegex(opts.kw)})${opts.wordEnd ? '\\b' : ''}${opts.guard ?? ''}`;
  region.beginCaptures = { '1': { name: opts.kwScope } };
  region.end = opts.end;
  region.patterns = opts.patterns;
  return region;
}

/**
 * Return escaped non-\w characters that are valid in identifiers, derived from the Ident token IR.
 */
function identExtraClass(token: TokenDecl | undefined): string {
  return token ? [...tokenPatternIdentifierExtraChars(token)].map(escapeForCharClass).join('') : '';
}

// Unicode identifier classes, as Oniguruma class CONTENTS (start; continue): the lexer's own
// (uni-ident.ts identifierClassesOf: the identifier token's declared classes, else ECMAScript's
// ID_Start / ID_Continue with `$`, `_`, ZWNJ, ZWJ) when the grammar declares an identifier token.
// A grammar without one has no Unicode identifier in its lexer; its name tokens are widened by the
// older letter classes (`\p{L}\p{Nl}`, `+ \p{Nd}\p{Mn}\p{Mc}\p{Pc}`), a TextMate convention.
function unicodeIdentClasses(grammar: Grammar): { start: string; cont: string } {
  if (!grammar.tokens.some(t => t.identifier)) return { start: '\\p{L}\\p{Nl}', cont: '\\p{L}\\p{Nl}\\p{Nd}\\p{Mn}\\p{Mc}\\p{Pc}' };
  const c = identifierClassesOf(grammar.tokens);
  const inner = (cls: string) => {
    const m = /^\[([^\]]*)\]$/.exec(cls);
    if (!m || m[1].startsWith('^')) throw new Error(`identifier class ${cls}: TextMate widens a name class by the contents of one positive class`);
    return m[1];
  };
  return { start: inner(c.start), cont: inner(c.continue) };
}

// Every character beyond ASCII but controls, spaces and line ends, the punctuation among those, and arrows, mathematical signs and shapes. The engine compiles
// these ranges at a 60th of the cost of a Unicode property (170k instructions each, in 58 patterns), and its own tables of
// properties are older than the lexer's.
const BEYOND_ASCII = '\\x{A1}-\\x{1FFF}\\x{200C}\\x{200D}\\x{203F}-\\x{205E}\\x{2060}-\\x{218F}\\x{2C00}-\\x{2FFF}\\x{3001}-\\x{FEFE}\\x{FF00}-\\x{10FFFF}';

/**
 * Widen an ASCII-only identifier regex so the emitted TextMate (Oniguruma) pattern
 * also scopes non-ASCII identifiers (e.g. `Ω`, Cyrillic `А`). The parser's lexer
 * already accepts these via a Unicode fallback; this gives the highlighter parity.
 *
 * An identifier character class is recognised by containing `_` or `$` (the
 * always-allowed identifier punctuation) — this avoids touching hex classes like
 * `[0-9a-fA-F]` used by embedded `\uXXXX`/`\u{...}` escape alternatives. The class is
 * widened in place: it gains the Unicode letter classes, plus the Unicode continue
 * classes when it ALSO contains digits (`0-9`, i.e. the identifier-CONTINUE class).
 * ASCII stays a strict subset, so existing matches are unchanged. This widened form feeds
 * ONLY the TextMate emitter, never the lexer (which compiles the original ASCII token
 * pattern). If no identifier class is found, the pattern is returned unchanged.
 * Where the lexer has an identifier token, every other character beyond ASCII is an error for it,
 * so the classes are all characters but the spaces (BEYOND_ASCII).
 */
function unicodeWidenIdentPattern(identRegex: string, grammar: Grammar): string {
  const classes = unicodeIdentClasses(grammar), beyond = (cls: string) => (cls && grammar.tokens.some(t => t.identifier) ? BEYOND_ASCII : cls);
  const uni = { start: beyond(classes.start), cont: beyond(classes.cont) };
  return identRegex.replace(/\[[^\]]*\]/g, cls => {
    if (!/[_$]/.test(cls)) return cls;                   // not an identifier class (e.g. hex) — leave alone
    const add = /0-9/.test(cls) ? uni.cont : uni.start;
    return cls.slice(0, -1) + add + ']';                 // insert before the closing `]`
  });
}

/**
 * Build a lookbehind that matches the end of an identifier, ] or ).
 * Derives extra identifier characters (e.g., `$`) from the Ident token IR
 * instead of hardcoding them.
 */
function buildIdentLookbehind(identToken: TokenDecl | undefined): string {
  const extra = identExtraClass(identToken);
    return `(?<=[\\w${extra}\\]\\)])`;
}

/**
 * Build an Oniguruma character class matching the first character of any TYPE
 * or VALUE operand: identifier-start chars, string/template delimiters, the
 * grouping/opening brackets used in types & values (`(`, `{`, `[`), a digit,
 * and `-` (negative numeric literal types). Derived from the grammar's tokens
 * and rule literals — no hardcoded language keywords.
 *
 * A contextual operator keyword (see findContextualOperatorKeywords) is a
 * keyword exactly when followed by whitespace then one of these — distinguishing
 * `x as T` / `keyof U` (keyword) from `const as = 1` / `as()` / `as.x` (identifier:
 * the next char is `=` / `(` / `.`, none of which start an operand).
 */
function buildOperandStartClass(grammar: Grammar, identToken: TokenDecl | undefined): string {
  const chars = new Set<string>();
  // Identifier-start: $/_ plus the non-\w extras from the Ident token.
  chars.add('_');
  if (identToken) for (const ch of tokenPatternIdentifierExtraChars(identToken)) chars.add(ch);
  // String / template delimiters (first char of any string/template token).
  for (const tok of grammar.tokens) {
    if (tok.string || tok.template) {
      for (const [first] of tokenPatternStringDelimiters(tok)) if (!/[a-zA-Z0-9]/.test(first)) chars.add(first);
    }
  }
  // Grouping/opening brackets that begin a grouped type or value.
  const allLits = new Set<string>();
  for (const rule of grammar.rules) for (const l of collectLiterals(rule.body)) allLits.add(l);
  for (const open of ['(', '{', '[']) if (allLits.has(open)) chars.add(open);
  // Negative numeric literal types (`-1`, `-2n`) appear as a `-` prefix in @type rules.
  const typeLits = new Set<string>();
  for (const rule of grammar.rules) {
    if (rule.flags.includes('type')) for (const l of collectLiterals(rule.body)) typeLits.add(l);
  }
  if (typeLits.has('-')) chars.add('-');
  const cls = [...chars].map(escapeForCharClass).join('');
  // `[:alpha:]` + `[:digit:]` cover the Unicode-agnostic letter/digit start.
  return `[[:alpha:][:digit:]${cls}]`;
}

function notAfterValueWithOptionalWhitespace(valueCharClass: string, maxWhitespace = 16): string {
  const assertions: string[] = [];
  for (let spaces = 0; spaces <= maxWhitespace; spaces++) {
    assertions.push(`(?<![${valueCharClass}]${'\\s'.repeat(spaces)})`);
  }
  return assertions.join('');
}


/**
 * The regex building-blocks used to disambiguate a `.tsx` generic-arrow type-param
 * list (`<T = X,>(…) =>`) from a JSX tag-open. Both #arrow-type-parameters' begin
 * guard AND its inverse (the carve-out appended to the JSX expression-start trigger
 * in generateElementPatterns) scan the same `<…>` span, so they MUST stay mutually
 * inverse — built once, here, from the grammar's own declarations:
 *
 *   • `<` / `>` — the generic delimiters. Confirmed by detectAngleBracketAmbiguity
 *     (which gates on `<`/`>` being prec operators); re-read straight from
 *     `grammar.precs` so the chars come from the grammar, not a literal here.
 *   • `sep` (`,`) — the type-param separator, from `sep(Type, ',')` (carried on the
 *     AngleBracketAmbiguity that this is only built alongside).
 *   • the constraint keyword(s) (`extends`) — the NO-COMMA disambiguating signal, read
 *     off the type-param rule's `opt('extends', Type)` constraint (detectTypeParamConstraintKeywords).
 *     `<T extends X>(…) =>` is a generic arrow with no trailing comma; the keyword is
 *     matched at top level and NOT immediately followed by `=` (to exclude a JSX attr
 *     named `extends`). A grammar whose constraint word differs yields THAT word; one
 *     with no such constraint falls back to the comma-only form (test/agnostic.ts proves it).
 *   • quote chars (`"` / `'`) — the attr-value string delimiters, from the
 *     `string`-flagged token's pattern (same primitive gen-vscode-config uses, so a
 *     `~…~`-string grammar would yield `~`, never a hardcoded `"`).
 *   • `(` `)` — the arrow PARAM-LIST delimiters in the `arrowParamShape` confirm,
 *     from the arrow rule's own `'(' sep(Param,',') ')' … '=>'` (detectArrowParamDelims).
 *     A grammar whose arrow params use a different bracket yields THAT bracket
 *     (test/agnostic.ts proves this with a `⟨…⟩`-param grammar).
 *
 * NOT derived (left as a structural literal — and PROVEN irreducible, see below):
 *   • `{` `}` — the comma-nesting brace skipped inside the `<…>` scan so a comma
 *     inside a `{…}` is not a top-level separator. This is the LAST hardcoded
 *     delimiter, and it was investigated hard (can it be derived from the grammar's
 *     bracket declarations like the parens/quotes are?). The answer is NO, for a
 *     reason deeper than output-byte-identity:
 *
 *     The obvious derivation — "skip the UNION of every declared balanced bracket
 *     pair (`{}`, `[]`, `()`), read off the `punctuation.bracket.*` scopes" — DERIVES
 *     the `{` but is WRONG. Measured against tsc as ground truth (ScriptKind.TSX),
 *     the union makes the highlighter LESS correct, not more: it fixes ZERO cases and
 *     REGRESSES one — `<T = [a, b]>(x: T) => x` (single type-param, tuple default, no
 *     trailing comma), which tsc parses as a generic arrow. The cases one might hope
 *     the union fixes (`<T = [a, b],>`, `<T = (a, b),>` — bracket defaults WITH a
 *     trailing comma) already work WITHOUT it, and the fn-type default
 *     `<T = (a: number) => b,>` is missed by a DIFFERENT mechanism (the `>` inside
 *     `=>` ends the top-level type-param head-scan early, so its trailing comma is
 *     unreachable), which this skip does not touch.
 *
 *     Why the union regresses: the disambiguation's "top-level comma ⇒ arrow"
 *     heuristic is itself an approximation of tsc's rule (tsc disambiguates a
 *     single-param `<T = X>(…)=>` by the trailing `(…)=>` shape, with no comma
 *     needed). With `[]`/`()` left TRANSPARENT (not in the skip), the scan walks INTO
 *     a bracket default and finds its inner comma, so the heuristic fires
 *     correctly-by-accident for `<T = [a, b]>`. Making `[]`/`()` opaque (the union)
 *     suppresses that inner comma — faithful to the heuristic, but now a valid
 *     generic-arrow is mis-highlighted as JSX. "Balanced bracket" and "bracket that
 *     must be OPAQUE here" are DIFFERENT sets: only `{` belongs to the latter.
 *
 *     And `{` is genuinely the only one that MUST be opaque: the scan terminates on
 *     `<`/`>`, and among the brackets only the JSX expression CONTAINER `{…}` can
 *     appear bare in a tag-open / attribute position AND contain `<`/`>` (e.g.
 *     `a={x > 1 ? y : z}`) — so a container's inner `>` would end the scan early
 *     unless `{…}` is skipped. `(…)`/`[…]` never appear bare there (nested in JSX
 *     they are already inside a `{…}` container), so they must stay transparent.
 *     This positional uniqueness is a fact about the JSX ELEMENT production's shape,
 *     not a property of the bracket pair, so it can't be read off `bracketPairs` —
 *     and identifying "the container rule" structurally needs either a hardcoded
 *     base-rule stoplist (a WORSE hardcode) or a token-keyed reachability that
 *     over-collects in TSX (the tag's `opt('<', sep(Type), '>')` type-args drag in
 *     `Type`'s `()`/`[]`). So the `{` stays a literal — the one irreducible glyph,
 *     skipped as "any single-level `{…}`".
 *   • the arrow-param-shape TAIL `\s*(?: … | \.\.\. | IDENT\s*[:,?] | [{\[] | $)` —
 *     the curated first-token shapes of an arrow parameter list. The parens `(`/`)`
 *     ARE derived (from the arrow rule, see below), but this tail is a deliberately
 *     NARROWED subset of FIRST(Param): the grammar's `Param` rule is shared with
 *     constructors/methods, so its real FIRST set also contains `@`-decorators and
 *     `public`/`private`/`readonly` parameter-property modifiers — forms that are
 *     valid in a constructor but NOT in an arrow. That arrow-only narrowing is a
 *     semantic fact the CFG does not carry, so a faithful FIRST(Param) derivation
 *     would BROADEN this regex; the curated tail stays literal on purpose.
 */
interface JsxDisambigDelims {
  /** The word(s) between a type parameter and its constraint (`extends`). */
  constraintKeywords: string[];
  topTypeParam: string;    // "is a type-param list" body: top-level comma OR constraint keyword
  arrowEndConfirm: string; // DEPTH-INDEPENDENT "…> ( arrow-params" end-confirm (no `\g<>`)
}

function jsxDisambigDelims(grammar: Grammar, identRegex: string, separator: string, paramParens: { open: string; close: string } | null, typeArgRule: string | null, closeTok: string | null): JsxDisambigDelims {
  // `<` / `>` from the prec table — the generic delimiters. detectAngleBracketAmbiguity
  // (the only caller's gate) already proved this grammar declares BOTH as prec
  // operators, so reading them back here sources the chars from the grammar's own
  // declarations rather than a literal in this generator. Falls back to the literal
  // pair only if a future caller bypasses that gate (keeps the regex well-formed).
  const precOps = new Set<string>();
  for (const level of grammar.precs) for (const op of level.operators) precOps.add(op.value);
  const [open, close] = precOps.has('<') && precOps.has('>') ? ['<', '>'] : ['<', '>'];
  // Attr-value string delimiters from the `string`-flagged token(s) (e.g. `"`, `'`).
  const quotes = new Set<string>();
  for (const t of grammar.tokens) if (t.string) for (const q of tokenPatternStringDelimiters(t)) quotes.add(q);
  const oc = `${escapeForCharClass(open)}${escapeForCharClass(close)}`;
  // Opaque alternatives in the comma scan: the `{…}` container and each `"…"`/`'…'`
  // attr string are skipped so a comma inside them is not a top-level separator.
  const opaqueStr = [...quotes].map(q => { const e = escapeRegex(q); return `${e}[^${escapeForCharClass(q)}]*${e}`; }).join('|');
  const negClass = `[^${oc}{}${[...quotes].map(escapeForCharClass).join('')}]`;  // none of < > { } " '
  // Shared top-level scan prefix: a run of (plain chars | opaque `{…}` | opaque
  // strings), so a comma / keyword inside a `{…}` container or a `"…"` attr string is
  // not seen as top-level.
  const skip = `(?:${negClass}|\\{[^{}]*\\}${opaqueStr ? '|' + opaqueStr : ''})*`;
  const topComma = `${skip}${escapeRegex(separator)}`;
  // The two NO-COMMA disambiguating signals are the constraint keyword(s) read off
  // the type-param rule (`extends`), matched at top level and — crucially — NOT
  // immediately followed by `=`. `<T extends X>` is a type-param (extends + a type);
  // `<Foo extends={x}>` is a JSX attr named `extends` (extends + `=`). The `(?!=)`
  // after optional whitespace is what tells them apart (verified vs tsc). Each keyword
  // is `\b`-bounded so it doesn't match inside a longer identifier. A grammar with no
  // such constraint keyword yields `topTypeParam === topComma` (comma-only) — output
  // unchanged for those (e.g. the agnostic test's bare `<T,>` generics).
  const constraintKeywords = detectTypeParamConstraintKeywords(grammar, typeArgRule);
  const constraintAlts = constraintKeywords.map(kw => `${skip}\\b${escapeRegex(kw)}\\b\\s*(?!=)`);
  const topTypeParam = constraintAlts.length ? `(?:${topComma}|${constraintAlts.join('|')})` : topComma;
  // Arrow-shaped param list after `>`: the `(`/`)` are the arrow rule's own param
  // delimiters (detectArrowParamDelims); the tail is the curated first-token shapes
  // (see doc comment for why the parens derive but the tail stays literal). The
  // `close` glyph appears twice — the empty list `( )` and the single-param `(x)`
  // confirm — so both read from the same derived delimiter.
  const [pOpen, pClose] = paramParens ? [paramParens.open, paramParens.close] : ['(', ')'];
  const arrowParamShape = `${escapeRegex(pOpen)}\\s*(?:${escapeRegex(pClose)}|\\.\\.\\.|${identRegex}\\s*[:,?${escapeForCharClass(pClose)}]|[{\\[]|$)`;
  // The "this `<…>` closes on a `>` that opens an arrow param list" end-confirm.
  //
  // The OLD form balanced the WHOLE `<…>` span with an Oniguruma `\g<>` subroutine
  // (`(?<B>[^<>]*(?:<\g<B>>[^<>]*)*)>arrowParamShape`) to land on the MATCHING `>` and
  // check its follow. Oniguruma caps `\g<>` recursion at ~20 levels, so a generic
  // arrow nested ≥20 deep (`<T extends W0<W1<…<X>…>>(p) =>`) FLIPPED to a JSX element
  // — a depth cliff with no analogue in the disambiguation question (the comma /
  // constraint signal that proves "type-param, not tag" lives at the HEAD, depth 0).
  //
  // Depth-INDEPENDENT replacement: the head signal (`topTypeParam`) already separates a
  // type-param list from a tag; this confirm only needs SOME later `>` followed by an
  // arrow-shaped `(`, found by a NON-recursive scan. The scan must not wander across a
  // JSX close-tag (`</`) into a following call — `<Foo extends>x</Foo>(z)` (a boolean
  // `extends` attr that `topTypeParam` matches, then an unrelated `(z)`) is NOT a
  // generic arrow, and the old balanced form rejected it because the `>` after `extends`
  // is followed by `x`, not `(`. Bounding the scan to stop at the close-tag `</` (which
  // a real type-param region can never contain — a type cannot begin with `/`) recovers
  // that discipline without recursion. The close glyph is the grammar's own JSX
  // close-token (detectJsx's `closeTok`), not a hardcoded literal; a non-JSX grammar
  // passes null and the bound degrades to the plain non-recursive scan (its source has
  // no `</`, so the bound is a no-op there anyway). This is STRICTLY ≥ the balanced
  // form's power: it additionally accepts arrows whose constraint/default contains an
  // inner `=>`/`(` (`<T extends Foo<() => R>>(p) =>`), which the old `[^<>]`-balance
  // mis-rejected (a known false-negative, see the doc comment above).
  const closeGuard = closeTok ? `(?:(?!${escapeRegex(closeTok)})[^${escapeForCharClass(close)}])` : `[^${escapeForCharClass(close)}]`;
  const arrowEndConfirm = `${closeGuard}*(?:${escapeRegex(close)}${closeGuard}*)*?${escapeRegex(close)}\\s*${arrowParamShape}`;
  return { topTypeParam, arrowEndConfirm, constraintKeywords };
}

/**
 * Generate the element-region TextMate repository entries from the grammar's DECLARED region
 * (`elements`, normalised by `regionView`, src/editor/region-view.ts). Nothing here is an element
 * vocabulary of its own: every delimiter, name shape and scope beyond the TextMate conventions
 * (`meta.tag`, `punctuation.definition.tag.begin/end`, `entity.name.tag`,
 * `entity.other.attribute-name`) comes from the region, its rules and its `highlight` data.
 * Repository keys carry the region's name (`jsx-element`, …).
 *
 * The hard part is the `<` disambiguation when code enters an element only where an operand may
 * start (`entry: 'operand'`, JS / TS): an element's `<` vs comparison `a < b` vs generic
 * `f<T>()`. As in the official TypeScriptReact grammar, an element is recognised only at an
 * EXPRESSION-START position via a lookbehind, followed by a tag-shaped lookahead. A comparison's
 * `<` always follows a value operand, so it never matches; a generic call's `<` follows an
 * identifier, so it never matches either. With `entry: 'always'` (a `tagOpen` only ever opens a
 * tag) there is no lookbehind.
 */
// The literals of each scope (a scope's literals in the `scopes` section's order).
function byScopeLiterals(overrides: Map<string, string[]>): Map<string, string[]> {
  const byScope = new Map<string, string[]>();
  for (const [lit, scopes] of overrides) for (const s of scopes) (byScope.get(s) ?? byScope.set(s, []).get(s)!).push(lit);
  return byScope;
}

/** The class of a unit that goes on an identifier. */
const identClass = (grammar: Grammar): string => `[${unicodeIdentClasses(grammar).cont}${identExtraClass(grammar.tokens.find(t => t.identifier))}]`;

function generateElementPatterns(langName: string, identRegex: string, view: RegionView, grammar: Grammar, disambig: JsxDisambigDelims | null, commentKeys: string[] = [], blockComments: { open: string; pattern: string }[] = [], codeBrackets: (close: string) => { include: string }[] = () => []): Record<string, TmPattern> {
  const result: Record<string, TmPattern> = {};
  const K = (s: string) => `${view.name}-${s}`;
  const region = view.region;
  const hl = view.highlight;
  // Comment includes (`#linecomment`, `#blockcomment`, … — whatever the grammar
  // named its comment tokens; the keys are DERIVED via commentRepoKeys, never
  // hardcoded). A `//` line or `/* */` block comment is legal inside a JSX open
  // tag between attributes (tsc/ScriptKind.TSX parses `<button\n // hi\n/>` as a
  // JsxSelfClosingElement with the comment skipped — #585). Listed FIRST in the
  // open-tag attribute patterns so a leading `//` is taken as a comment rather
  // than falling through to the tag body as plain `meta.tag` text.
  const commentIncludes: { include: string }[] = commentKeys.map(k => ({ include: `#${k}` }));

  // TextMate scope conventions, namespaced by langName.
  const tagBegin = `punctuation.definition.tag.begin.${langName}`;
  const tagEnd = `punctuation.definition.tag.end.${langName}`;
  // A dotted member-expression tag name (`comps.MyComp`, `a.b.C`): the leading
  // qualifier segment(s) are an object/namespace reference, the `.` a member
  // accessor, and the final segment the referenced name. Mirrors how the
  // grammar scopes a value member access `a.b` elsewhere (object identifier +
  // `punctuation.accessor` + member), and resolves #627.
  const tagObject = `variable.other.object.${langName}`;
  const tagAccessor = `punctuation.accessor.${langName}`;
  const attrName = `entity.other.attribute-name.${langName}`;
  const embeddedBegin = `punctuation.section.embedded.begin.${langName}`;
  const embeddedEnd = `punctuation.section.embedded.end.${langName}`;
  const strBegin = `punctuation.definition.string.begin.${langName}`;
  const strEnd = `punctuation.definition.string.end.${langName}`;
  // Generic type-arguments on a tag (`<Box<number> …>`): `meta.type.parameters`
  // wrapper with `punctuation.definition.typeparameters.begin/end` delimiters, the
  // same scopes a generic call / declaration type-param list uses elsewhere (#1033).
  const typeParamsMeta = `meta.type.parameters.${langName}`;
  const tpBegin = `punctuation.definition.typeparameters.begin.${langName}`;
  const tpEnd = `punctuation.definition.typeparameters.end.${langName}`;
  const o = escapeRegex(region.tagOpen), c = escapeRegex(region.tagClose);
  const closeTok = escapeRegex(view.closeTagText), selfCloseTok = escapeRegex(view.selfCloseText);
  // An open tag is terminated by EITHER `tagClose` (children follow) or the self-close token.
  // `tagEndAlt` matches both, `/?>` (the self-close
  // token's prefix before `tagClose` optional). This lets the open-tag body stop just before
  // the terminator, so the element's `end` can claim a self-close (no children) while a bare
  // `tagClose` opens the children region instead.
  const selfClosePrefix = view.selfCloseText.endsWith(region.tagClose) ? view.selfCloseText.slice(0, -region.tagClose.length) : view.selfCloseText;
  const tagEndAlt = view.selfCloseText.endsWith(region.tagClose) ? `${escapeRegex(selfClosePrefix)}?${c}` : `${selfCloseTok}|${c}`;

  // A tag name, from the tag-name rule's NAME SHAPE (region-view.ts): its identifier, and the
  // literals joining further identifiers. The declared prefix joiner (`highlight.nameJoiners`, an
  // XML namespace `:`) splits off a prefix; a member-access joiner (the grammar's
  // `memberAccessTexts`, `.`) forms a member expression (re-tokenized into object / accessor /
  // name); the others join within one name. The name's scope: the first `highlight.tagName` entry
  // whose pattern matches the whole name; without entries, `entity.name.tag` (or the
  // `contextualScopes` scope declared for the tag-name rule). Captures, in order: [prefix,
  // joiner], [dotted member], one per entry (or the one default).
  const tagShape = view.tagName;
  const tagPrefix = tagShape?.prefix ?? null;
  const memberJoiners = tagShape?.member ?? [];
  const hasMember = memberJoiners.length > 0;
  const inName = tagShape?.within ?? [];
  const joinerOf = (texts: readonly string[]): string => `(?:${texts.map(escapeRegex).join('|')})`;
  const nameBody = `${identRegex}${joinedParts(grammar, view, inName, joinerOf, identRegex)}`;
  const ctxTagScope = tagNameContextualScope(grammar, view)?.scope;
  // One alternative per `highlight.tagName` entry, its `match` a test at the name's start (an
  // entry without `match` takes every name), then, unless the last entry takes every name, the
  // default. The name's extent is the tag-name rule's (`nameBody`).
  const nameEntries = hl.tagName ?? [];
  if (nameEntries.some(e => e.withName)) throw new Error('elements.highlight.tagName: `withName` is drawn only by a markup grammar\'s TextMate grammar so far (a root region)');
  const nameAlts: { re: string; scope: string }[] = nameEntries.map(e => ({ re: `${e.match ? `(?=${tokenPatternToRegex(e.match)})` : ''}${nameBody}`, scope: `${e.scope}.${langName}` }));
  // Before them the names that are no identifier: a word of the rules with a scope of its own, and a one-token name.
  const head = view.tagHead;
  const nameEnd = `(?!${[identClass(grammar), ...(tagShape?.joiners ?? []).map(escapeRegex)].join('|')})`;
  nameAlts.unshift(
    ...head.tokens.map(t => ({ re: tokenPatternSource(grammar.tokens.find(x => x.name === t.text)!), scope: `${t.scope ?? 'entity.name.tag'}.${langName}` })),
    ...head.words.flatMap(w => w.scope ? [{ re: `${escapeRegex(w.text)}${nameEnd}`, scope: `${w.scope}.${langName}` }] : []));
  if (!nameEntries.length || nameEntries[nameEntries.length - 1].match) nameAlts.push({ re: nameBody, scope: `${ctxTagScope ?? 'entity.name.tag'}.${langName}` });
  const memberRe = memberJoiners.length === 1 ? escapeRegex(memberJoiners[0]) : `(?:${memberJoiners.map(escapeRegex).join('|')})`;
  // (white space may stand around a member access, `<obj. Member>`, as in code)
  const memberNameRe = `${identRegex}(?:\\s*${memberRe}\\s*${identRegex})+`;
  const nameRe =
    head.sigils.map(x => `(?:(${escapeRegex(x.text)})\\s*)?`).join('') +
    (tagPrefix ? `(?:(${identRegex})(${escapeRegex(tagPrefix.text)}))?` : '') +
    `(?:${hasMember ? `(${memberNameRe})|` : ''}${nameAlts.map(a => `(${a.re})`).join('|')})`;
  // The dotted-member capture is one name, scoped as the last name alternative (a component in JSX);
  // inside it a name before a `.` is an object reference too and the `.` an accessor (#627). Both
  // repeat the name's scope: they are drawn as the parts of the name they are.
  const memberName = nameAlts[nameAlts.length - 1].scope;
  const memberPatterns: TmPattern[] = [
    { match: `${identRegex}(?=\\s*${memberRe})`, name: `${tagObject} ${memberName}` },
    { match: memberRe, name: `${tagAccessor} ${memberName}` },
  ];
  const nameCaptures = (base: number): Record<string, TmCapture> => {
    const caps: Record<string, TmCapture> = {};
    let i = base;
    for (const x of head.sigils) caps[String(i++)] = { name: `${x.scope ?? ctxTagScope ?? 'entity.name.tag'}.${langName}` };
    if (tagPrefix) { caps[String(i++)] = { name: `${ctxTagScope ?? 'entity.name.tag'}.${tagPrefix.prefix}.${langName}` }; caps[String(i++)] = { name: `${tagPrefix.scope}.${langName}` }; }
    if (hasMember) caps[String(i++)] = { name: memberName, patterns: memberPatterns };
    for (const a of nameAlts) caps[String(i++)] = { name: a.scope };
    return caps;
  };

  // Generic-arrow carve-out (the inverse of #arrow-type-parameters' begin guard).
  // A `.tsx` generic-arrow type-param list (`<T = X,>(…) =>`, `<const T,>(…) =>`,
  // `<T extends X>(…) =>`) sits in expression position too, so its leading `<` also
  // satisfies the expression-start lookbehind below. Unlike a tag-open, it
  // carries a TOP-LEVEL comma inside `<…>` (treating `{…}` opaquely) OR a top-level
  // constraint keyword (`extends`, the no-comma signal) AND its `>` is followed
  // by an arrow-shaped `(`. We must NOT take such a `<` as a tag. The disambiguation
  // can't be left to pattern order: the expression-start prefix consumes leading
  // whitespace, so after `= <…` the element begin's match starts at that space — one
  // offset LEFT of #arrow-type-parameters' `<` — and vscode-textmate always keeps
  // the leftmost match regardless of order. So the carve-out is encoded locally as
  // a negative lookahead (checked at the `<`, after the ws is consumed) that mirrors
  // #arrow-type-parameters' positive guard exactly. Only a grammar whose `<…>` is also
  // a generic delimiter (so #arrow-type-parameters exists) needs it; `disambig` is null
  // otherwise. The building-blocks are derived by jsxDisambigDelims and SHARED with
  // #arrow-type-parameters' positive guard so the two can never drift.
  const notArrowTypeParams = disambig
    ? `(?!<(?=${disambig.topTypeParam})(?=${disambig.arrowEndConfirm}))`
    : '';

  // Expression-start lookbehind, only for `entry: 'operand'`: an element's `tagOpen` stands
  // where an operand may start, which is where the LEXER enters the region: after a text that
  // is not a value (`operandEntry`, src/editor/region-view.ts: the complement of the lexer's
  // regex / division decision, from the grammar's `regexContext`), or at a line start. Value
  // texts that end with such a text (`++` after `+`) and a block comment's closer are excluded
  // by a negative lookbehind. The lookbehind is ZERO-WIDTH and anchored on the operator/opener
  // BEFORE any leading comment, so the operand-vs-operator test is made at the real operator
  // — `a /**/ <b>` (an operand `a` precedes the comment) is NOT an element, while
  // `= /**/ <b/>` (an operator precedes) is. A grammar with no `regexContext` has no value
  // test in its lexer either (every `tagOpen` at an operand-entry position opens), so no
  // lookbehind. What a text before the `tagOpen` cannot decide (`operandEntry().dropped`:
  // a postfix-or-prefix `!`, a text whose last unit can end a value token) is left out.
  const oe = view.entry === 'operand' ? operandEntry(grammar) : null;
  const wordText = (t: string) => `${/^\w/.test(t) ? '\\b' : ''}${escapeRegex(t)}`;
  // A word text (`new`, `return`) is an operator only where no member access precedes it (the
  // lexer's LX_MEMBER rule, as for keywords): after `.` / `?.` the same word is a property name,
  // a value, so `x.new <b> c` is no element. Oniguruma's lookbehind takes alternatives of
  // different lengths only at its top level, so each (accessor, word) pair is an alternative.
  const members: string[] = highlightFacts(grammar).memberAccessTexts;
  const afterWords = oe ? oe.after.filter(t => /^\w/.test(t)) : [];
  const exprBehind = !oe ? '' : `${oe.notAfter.length ? `(?<!${oe.notAfter.map(escapeRegex).join('|')})` : ''}` + (members.length && afterWords.length
    ? `(?:(?<=${[...oe.after.filter(t => !/^\w/.test(t)).map(wordText), '^'].join('|')})|(?<=${afterWords.map(wordText).join('|')})(?<!${afterWords.flatMap(w => members.map(m => escapeRegex(m + w))).join('|')}))`
    : `(?<=${[...oe.after.map(wordText), '^'].join('|')})`);
  // The leading run skipped (inside a lookahead, so zero-width) between the
  // anchoring operator and the tag's `<`: whitespace plus any number of BLOCK
  // comments — an element may legally follow a `/* … */` on the same line
  // (#754; tsc/ScriptKind.TSX parses `= /**/ <X/>` as a JsxSelfClosingElement).
  // The block-comment regexes are DERIVED from the grammar (blockCommentMatchers).
  const leadComments = blockComments.length
    ? `(?:(?:${blockComments.map(c => c.pattern).join('|')})\\s*)*`
    : '';
  const leadSkip = `\\s*${leadComments}`;
  // What may stand first is asked for before the lookbehind, a long list of alternatives: nearly every position
  // fails there (without it, a 4,000-character minified line spent more in this lookbehind than in all other rules).
  const startsTag = `(?=${['\\s', o, ...blockComments.map(c => c.open)].join('|')})`;
  const exprStartLA = (tagBody: string) => `${exprBehind && startsTag}${exprBehind}(?=${leadSkip}${notArrowTypeParams}${tagBody})`;
  const exprEndLA = (tagBody: string) => `(?!${leadSkip}${tagBody})`;

  // ── text patterns: scope-only patterns inside the children's text run (`highlight.text`) ──
  // A pattern `lit … lit` with `delimiters` scopes its leading and trailing literal apart.
  const textKeys: string[] = [], inStrings: { include: string }[] = [];
  for (const t of hl.text ?? []) {
    const m = t.match;
    const parts = typeof m !== 'string' && m.type === 'seq' ? m.items : [];
    const first = parts[0], last = parts[parts.length - 1];
    const key = K(t.scope.split('.').pop()!);
    if (t.delimiters && parts.length >= 3 && typeof first === 'string' && typeof last === 'string') {
      const mid = parts.slice(1, -1);
      result[key] = {
        match: `(${escapeRegex(first)})(${tokenPatternToRegex(mid.length === 1 ? mid[0] : { type: 'seq', items: mid })})(${escapeRegex(last)})`,
        // the delimiters are part of what they delimit, and have its colour where a theme has none for them
        name: `${t.scope}.${langName}`,
        captures: { '1': { name: `${t.delimiters}.${langName}` }, '3': { name: `${t.delimiters}.${langName}` } },
      };
    } else result[key] = { match: tokenPatternToRegex(m), name: `${t.scope}.${langName}` };
    textKeys.push(key);
    if (t.inStrings) inStrings.push({ include: `#${key}` });
  }
  // ── text tokens (`textTokens`): scanned tokens tried in the children before the text run ──
  // Each is the token's own pattern under its own scope. With an `after` class it stops a run
  // only at the run's start or right after a unit of that class: a lookbehind of the class, of
  // `tagClose` and `hole.close` (a run starts after a tag or a hole), and of the other text
  // tokens' closing texts (or after another text token); a line start when the class holds `\n`.
  const textTokenKeys: string[] = [];
  for (const { token, after } of region.textTokens ?? []) {
    const tok = grammar.tokens.find(t => t.name === token);
    if (!tok) continue;
    const scope = tokenRole(tok).scope;
    let behind = '';
    if (after !== undefined) {
      const ends = [region.tagClose, region.hole.close];
      for (const o of region.textTokens ?? []) {
        const ot = o.token !== token ? grammar.tokens.find(t => t.name === o.token) : undefined;
        const close = ot ? tokenPatternBlockDelimiters(ot)?.[1] : undefined;
        if (close) ends.push(close);
      }
      const afterRe = tokenPatternToRegex(after);
      const lineStart = new RegExp(`^(?:${afterRe})$`).test('\n');
      behind = `(?:(?<=${afterRe})|${ends.map(e => `(?<=${escapeRegex(e)})`).join('|')}${lineStart ? '|^' : ''})`;
    }
    const block = tokenPatternBlockDelimiters(tok);
    const key = K(`text-${tok.name.toLowerCase()}`);
    result[key] = block && !behind
      ? { name: `${scope}.${langName}`, begin: escapeRegex(block[0]), end: escapeRegex(block[1]) }
      : { match: `${behind}${tokenPatternSource(tok)}`, name: `${scope}.${langName}` };
    textTokenKeys.push(key);
  }
  const childrenScope = hl.childrenScope ? `${hl.childrenScope}.${langName}` : undefined;

  // ── directives (derived: grammar-analysis.ts directivesOf): openers and continuations in the
  // children. An opener (or continuation) literal, then its required literals up to the head's
  // `(` or the body's `hole.open`: a keyword (its scope the grammar's `scopes` declaration, else
  // `keyword.control`). A head `( … )` is code; a body `hole.open … hole.close` is children
  // (after the head's `)`, on its line or the next when the `)` ends its line). The opener and its
  // required literals must stand on one line (a TextMate begin is one line); a code block
  // `@{ … }` is code. A continuation keyword is matched wherever an opener is: TextMate cannot
  // tell that it follows a body.
  const directiveKeys: string[] = [];
  const dirs = region.text !== undefined ? directivesOf(grammar, region) : null;
  if (dirs) {
    const kwScope = (lit: string) => `${getScope(grammar.scopeOverrides, lit) ?? 'keyword.control'}.${langName}`;
    const ho = escapeRegex(region.hole.open), hc = escapeRegex(region.hole.close);
    const bodyRegion = (begin: string, beginCaptures: Record<string, TmCapture>): TmPattern => ({
      begin, beginCaptures,
      end: `(${hc})`, endCaptures: { '1': { name: embeddedEnd } },
      ...childrenScope ? { contentName: childrenScope } : {},
      patterns: [{ include: `#${K('children')}` }],
    });
    let n = 0;
    for (const d of [...dirs.openers, ...dirs.continuations]) {
      for (const next of d.nexts) {
        const lits = [d.lit, ...next.slice(0, -1)];
        const last = next[next.length - 1];
        const lead = lits.map((l, i) => `(${boundedKeyword(l)})${i < lits.length - 1 ? '\\s*' : ''}`).join('');
        const caps: Record<string, TmCapture> = {};
        lits.forEach((l, i) => { caps[String(i + 1)] = { name: kwScope(l) }; });
        const key = K(`directive-${n++}`);
        if (last === region.hole.open) {
          result[key] = bodyRegion(`${lead}\\s*(${ho})`, { ...caps, [String(lits.length + 1)]: { name: embeddedBegin } });
        } else {
          // the directive: its head `( … )` (code), then its body; it ends after the body's
          // closer, or after the head when no body opener follows on the line
          result[key] = {
            begin: `(?=${lead}\\s*${escapeRegex(last)})`,
            end: `(?<=${hc})|(?<=\\))(?!\\s*(?:${ho}|$))`,
            patterns: [
              {
                begin: `${lead}\\s*(${escapeRegex(last)})`,
                beginCaptures: { ...caps, [String(lits.length + 1)]: { name: `meta.brace.round.${langName}` } },
                end: '(\\))', endCaptures: { '1': { name: `meta.brace.round.${langName}` } },
                patterns: [{ include: '$self' }],
              },
              bodyRegion(`(${ho})`, { '1': { name: embeddedBegin } }),
            ],
          };
        }
        directiveKeys.push(key);
      }
    }
    for (const b of dirs.blocks) {
      const key = K(`directive-block-${n++}`);
      result[key] = {
        begin: `(${escapeRegex(b)})`, beginCaptures: { '1': { name: kwScope(b) } },
        end: `(${hc})`, endCaptures: { '1': { name: embeddedEnd } },
        patterns: [{ include: '$self' }],
      };
      directiveKeys.unshift(key);
    }
  }

  result[K('children')] = {
    patterns: [
      ...textTokenKeys.map(k => ({ include: `#${k}` })),
      ...directiveKeys.map(k => ({ include: `#${k}` })),
      // A child element: the self-closing `<br/>`, the open `<span>…</span>`, a fragment and a dynamic tag alike.
      { include: `#${K('element')}` },
      // TEXT children (`region.text`): a hole, the scope-only text patterns, and plain text
      // (anything else falls through to the children's contentName). CODE children (no text
      // token: the lexer reads them by the ordinary scan): the code grammar itself, which holds
      // the element triggers, directives, strings and holes as code does.
      ...region.text !== undefined
        ? [{ include: `#${K('expression')}` }, ...textKeys.map(k => ({ include: `#${k}` }))]
        : [{ include: '$self' }],
    ],
  };

  // ── <name>-expression: the region's hole (attribute value & children) ──
  result[K('expression')] = {
    name: `meta.embedded.expression.${langName}`,
    begin: escapeRegex(region.hole.open),
    beginCaptures: { '0': { name: embeddedBegin } },
    end: escapeRegex(region.hole.close),
    endCaptures: { '0': { name: embeddedEnd } },
    patterns: [...codeBrackets(region.hole.close), { include: '$self' }],
  };

  // ── <name>-string-*: the tag tokens' quoted forms (own scope, no escapes / interpolation) ──
  // One begin/end per delimiter of each `tagTokens` string token (JSX's `"…"` / `'…'`), each
  // scoped by its quote (`quoteScope`, the convention code strings use; `string.quoted.other`
  // for any other delimiter).
  const stringKeys: string[] = [];
  for (const t of view.tagTokens) {
    for (const q of tokenPatternStringDelimiters(t)) {
      const qs = quoteScope(q) ?? 'string.quoted.other';
      const key = K(`string-${qs.split('.').pop()}-quoted`);
      result[key] = {
        name: `${qs}.${langName}`,
        begin: escapeRegex(q),
        beginCaptures: { '0': { name: strBegin } },
        end: escapeRegex(q),
        endCaptures: { '0': { name: strEnd } },
        ...inStrings.length ? { patterns: inStrings } : {},
      };
      stringKeys.push(key);
    }
  }

  // ── <name>-attributes: the items a tag holds after its name, from the rules (region-view.ts attributePlan) ──
  // Each item is told by its own text, or by the literal right before it: TextMate tries these patterns at every
  // position of the tag, whatever came before. A name is drawn by the attribute rule's NAME SHAPE (the declared prefix
  // joiner splits off a prefix; every other joiner, a member-access text too, joins within the name: an attribute name is
  // never an expression), after a sigil (`@click`) when the rule has one, or by a token that is a name.
  const plan = attributePlan(grammar, view);
  const aPrefix = view.attr?.prefix ?? null;
  const aIn = (view.attr?.joiners ?? []).filter(j => j !== aPrefix?.text);
  const attrNameRe = `${identRegex}${joinedParts(grammar, view, aIn, joinerOf, identRegex)}`;
  const nameScope = plan.name ? `${plan.name.scope}.${langName}` : attrName;
  // a literal's or token's scope: its `contextualScopes` entry within its rule, else its own declared scope, else `role`
  const itemScope = (text: string, rule: string, declared: string | undefined, role: string): string =>
    `${plan.contextual.find(e => ('token' in e ? e.token : e.literal) === text && e.within.includes(rule))?.scope ?? declared ?? role}.${langName}`;
  const anyOf = (texts: string[]) => texts.map(escapeRegex).join('|');
  const word = (t: string) => /\w/.test(t[0]);
  const afterName = `(?=\\s|${[...plan.afterName, ...commentOpeners(grammar)].map(t => `${escapeRegex(t)}|`).join('')}${tagEndAlt}|$)`;
  const literalScope = (t: string): string => {
    const lit = plan.literals.find(l => l.text === t);
    const declared = getScope(grammar.scopeOverrides, t);
    return plan.assigns.includes(t) || !lit ? itemScope(t, view.attrRule ?? '', declared, 'keyword.operator.assignment') : itemScope(t, lit.rule, declared, word(t) ? 'keyword.other' : 'punctuation');
  };
  const attrPatterns: (TmPattern | { include: string })[] = [...commentIncludes];
  // a value told by the literal before it: an element (`icon=<i/>`), or an identifier that is code, not a name (`x=foo`,
  // `...rest`): a region from that literal over the one value, on its line or (after a literal that is no word) a later one
  const elementIncludes = [...(region.rawText ?? []).flatMap(d => d.tags.map(t => K(`raw-element-${t}`))), K('element')].map(k => ({ include: `#${k}` }));
  const identCont = identClass(grammar);
  const access = highlightFacts(grammar).memberAccessTexts;
  for (const lit of new Set([...plan.elementAfter, ...plan.codeAfter])) {
    const element = plan.elementAfter.includes(lit), code = plan.codeAfter.includes(lit);
    const starts = [...element ? [o] : [], ...code ? [identRegex] : []].join('|');
    attrPatterns.push({
      begin: `${word(lit) ? '\\s*' : ''}(${word(lit) ? boundedKeyword(lit) : escapeRegex(lit)})(?=\\s*(?:${starts}${word(lit) ? '' : '|$'}))`,
      beginCaptures: { '1': { name: literalScope(lit) } },
      end: [...element ? [`(?<=${c})`] : [], ...code ? [`(?!\\G)(?<=${identCont})(?!${[identCont, ...access.map(escapeRegex)].join('|')})`] : [], `${code ? `(?<!${identCont})` : ''}(?=\\s*(?!${[starts, ...commentOpeners(grammar).map(escapeRegex)].join('|')})\\S)`].join('|'),
      patterns: [...commentIncludes, ...element ? elementIncludes : [], ...code ? [{ include: '$self' }] : []],
      ...element && !code ? { patternsRole: 'comments then element' } : {},
    });
  }
  // a keyword of the tag (`bind` in `bind:value`), where what follows it is what the rule has there: elsewhere it is a name
  for (const l of plan.literals) if (word(l.text) && !plan.codeAfter.includes(l.text)) {
    const next = l.next && [...l.next.map(t => `\\s*${word(t) ? boundedKeyword(t) : escapeRegex(t)}`), ...l.ident ? [`\\s+${identRegex}`] : [], ...l.last ? [`\\s*(?:${tagEndAlt}|$)`] : []];
    attrPatterns.push({ match: `\\s*(${boundedKeyword(l.text)})${next?.length ? `(?=${next.join('|')})` : ''}`, captures: { '1': { name: literalScope(l.text) } } });
  }
  const sigils = new Map<string, Set<string>>();
  for (const x of plan.sigils) {
    const scope = itemScope(x.text, x.rule, getScope(grammar.scopeOverrides, x.text), 'entity.other.attribute-name');
    (sigils.get(scope) ?? sigils.set(scope, new Set()).get(scope)!).add(x.text);
  }
  for (const [scope, texts] of sigils)
    attrPatterns.push({ match: `(${anyOf([...texts])})\\s*(${attrNameRe})${afterName}`, captures: { '1': { name: scope }, '2': { name: nameScope } } });
  for (const { token: name, rule } of plan.nameTokens) {
    const t = grammar.tokens.find(x => x.name === name)!;
    attrPatterns.push({ match: `\\s*(${tokenPatternSource(t)})`, captures: { '1': { name: itemScope(name, rule, t.scope, 'entity.other.attribute-name') } } });
  }
  attrPatterns.push({
    match: `\\s*${aPrefix ? `(?:(${identRegex})(${escapeRegex(aPrefix.text)}))?` : ''}(${attrNameRe})${afterName}`,
    captures: aPrefix
      ? { '1': { name: `entity.other.attribute-name.${aPrefix.prefix}.${langName}` }, '2': { name: `${aPrefix.scope}.${langName}` }, '3': { name: nameScope } }
      : { '1': { name: nameScope } },
  });
  // the assigns, before a value (its opening text, when every value has one)
  const openers = plan.valueOpeners.filter(t => !(t === region.tagOpen && plan.elementAfter.length));
  if (plan.assigns.length) attrPatterns.push({
    match: `${plan.assigns.length > 1 ? `(?:${anyOf(plan.assigns)})` : anyOf(plan.assigns)}${openers.length && !plan.openValue ? `(?=\\s*(?:${anyOf(openers)}))` : ''}`, name: literalScope(plan.assigns[0]),
  });
  for (const l of plan.literals) if (!word(l.text)) attrPatterns.push({ match: escapeRegex(l.text), name: literalScope(l.text) });
  attrPatterns.push(...stringKeys.map(k => ({ include: `#${k}` })), ...plan.tokens.map(t => ({ include: `#${t.toLowerCase()}` })));
  // a bracket pair of the rules is code (its own pair nested in it)
  for (const g of plan.groups) {
    const scope = (t: string) => `${getScope(grammar.scopeOverrides, t) ?? ({ '(': 'meta.brace.round', '[': 'meta.brace.square' } as Record<string, string>)[g.open] ?? 'punctuation'}.${langName}`;
    attrPatterns.push({ begin: escapeRegex(g.open), beginCaptures: { '0': { name: scope(g.open) } }, end: escapeRegex(g.close), endCaptures: { '0': { name: scope(g.close) } }, patterns: [...codeBrackets(g.close), { include: '$self' }] });
  }
  attrPatterns.push({ include: `#${K('expression')}` });
  result[K('attributes')] = { patterns: attrPatterns };

  // ── <name>-tag-type-arguments: `<…>` generic type args on a tag (#1033) ──
  // The list stands directly behind the name. A `tagOpen` behind white space or a string is the next tag, above which this
  // one is being typed (`tagBreak` below). (No `\G` for "right behind the name": it doubles what the tag's patterns cost to compile.)
  const quotes = view.tagTokens.flatMap(t => tokenPatternStringDelimiters(t));
  const behindName = `(?<=[^\\s${quotes.map(escapeForCharClass).join('')}])`;
  // It ends at a line that begins with an attribute too: `foo<Bar,` typed between the attributes of a tag.
  const tagTypeArgsInclude: { include: string }[] = [];
  const nameChar = `[${unicodeIdentClasses(grammar).cont}${identExtraClass(grammar.tokens.find(t => t.identifier))}\\\\]`;
  const attributeAtLine = plan.assigns.length ? `|^(?=\\s*(?:${nameChar}|-)+\\s*(?:${plan.assigns.map(escapeRegex).join('|')})(?!${c}))` : '';
  if (view.typeArgRule) {
    result[K('tag-type-arguments')] = {
      name: typeParamsMeta,
      begin: `${behindName}(${o})`,
      beginCaptures: { '1': { name: tpBegin } },
      end: `(${c})${attributeAtLine}`,
      endCaptures: { '1': { name: tpEnd } },
      patterns: [{ include: '#type-inner' }],
    };
    tagTypeArgsInclude.push({ include: `#${K('tag-type-arguments')}` });
  }

  // ── <name>-element: `<Tag …/>` (self-closing) OR `<Tag …> children </Tag>`, a fragment `<>…</>`, a dynamic
  // tag `<{expr} …>…</{expr}>` ──
  // Whether a tag closes itself is not told by a lookahead at its start (which cannot see a `>` buried in an attribute
  // value), and a TextMate begin and end are one line each, so a tag is read in three steps:
  //   • the inner region runs from `tagOpen` to the self-close (left for the element's end) or through the close tag's
  //     opening `</`: the head (name, attributes) up to the tag's end, then the children from the literal `tagClose`;
  //   • after it only the close tag's name (and attributes) stands before the element's end, the next tag end.
  // (Where a close tag is unfinished, the next one ends the element too, and closes the element around it.)
  // So each part may begin on a line of its own, and its name, a hole or a comment is drawn by the same patterns in both tags.
  // An unfinished tag ends where a tag cannot go on: at a text none of its items begins with, and at a name right after a
  // quote (`<a b="c` being typed: the quote that closed its string is the opening one of a later string).
  // It ends also at the next tag's `tagOpen` (`<Field id` being typed above `<Radio …/>`), which is then drawn as the tag it is; a
  // `tagOpen` with nothing behind it (yet) begins none.
  const tagTokenRes = [...plan.tokens, ...plan.nameTokens.map(t => t.token), ...head.tokens.map(t => t.text)].map(n => tokenPatternSource(grammar.tokens.find(t => t.name === n)!));
  const textsOf = (...texts: string[]) => [...new Set(texts)].filter((t, _, all) => !word(t) && !all.some(x => x !== t && t.startsWith(x))).map(escapeRegex);
  const joiners = [...tagPrefix ? [tagPrefix.text] : [], ...memberJoiners, ...inName, ...head.sigils.map(x => x.text)];
  const tagItems = ['\\s', '$', tagEndAlt, ...textsOf(region.hole.open, ...quotes, ...commentOpeners(grammar), ...joiners, ...aIn, ...aPrefix ? [aPrefix.text] : [], ...plan.assigns, ...plan.sigils.map(x => x.text), ...plan.literals.map(l => l.text), ...plan.groups.map(g => g.open), ...plan.afterName), ...tagTokenRes, nameChar];
  const inTag = [...tagItems, `${behindName}${o}`, `${o}(?=\\s|$)`];
  const inCloseTag = view.closeAttrs ? [...tagItems, o] : ['\\s', '$', tagEndAlt, o, ...textsOf(...commentOpeners(grammar), ...joiners, ...view.dynamicTag ? [region.hole.open] : []), ...head.tokens.map(t => tokenPatternSource(grammar.tokens.find(x => x.name === t.text)!)), nameChar];
  const afterQuote = quotes.length ? `|(?<=[${quotes.map(escapeForCharClass).join('')}])(?=${nameChar})` : '';
  const tagBreak = (held: string[]) => `|(?!${held.join('|')})${afterQuote}`;
  // (a close tag without attributes has one name)
  const secondName = view.closeAttrs ? '' : `|(?<=[^\\s${escapeForCharClass(view.closeTagText + head.sigils.map(x => x.text).join(''))}])(?=\\s+${nameChar})`;
  const tagStop = `(?=${tagEndAlt}|${closeTok})${tagBreak(inTag)}`;
  const elementRegion = (ahead: string, head: TmPattern[], close: (TmPattern | { include: string })[], body: TmPattern[]): TmPattern => ({
    name: `meta.tag.${langName}`,
    begin: `(?=${o}${ahead})`,
    end: `(${tagEndAlt})|(?=${closeTok})${tagBreak(inCloseTag)}${secondName}`,
    endCaptures: { '1': { name: tagEnd } },
    patterns: [
      ...commentIncludes,
      ...close,
      {
        begin: `(${o})`, beginCaptures: { '1': { name: tagBegin } },
        end: `(?=${selfCloseTok})|(${closeTok})${tagBreak(inTag)}`, endCaptures: { '1': { name: tagBegin } },
        patterns: [...commentIncludes, ...head, ...body] as TmPattern[],
      },
    ] as TmPattern[],
  });
  const tagRest = [...tagTypeArgsInclude, { include: `#${K('attributes')}` }];
  // What stands behind a tag's name is a content of its own: an editor maps it to the host language, whose line comment
  // may stand between attributes (the tag's own language has the comment of the children, `{/* */}` in JSX).
  const attributesScope = `meta.tag.attributes.${langName}`;
  /** The patterns of a close tag's name `re`, with its attributes when the rules give it any. */
  const closeNameOf = (re: string, captures: Record<string, TmCapture>): TmPattern =>
    view.closeAttrs ? { begin: re, beginCaptures: captures, end: `(?=${tagEndAlt})`, contentName: attributesScope, patterns: [{ include: `#${K('attributes')}` }] } : { match: re, captures };
  // What follows a tag's name on its line: white space, a comment, the tag's end, type arguments, or anything when a self-close follows before any tag close (the half-typed `<a: />`).
  const tagFollow = `(?:\\s|${commentOpeners(grammar).map(t => `${escapeRegex(t)}|`).join('')}${tagEndAlt}|${o}|[^${escapeForCharClass(region.tagClose)}]*${selfCloseTok})`;
  const childrenRegion = (begin: string): TmPattern => ({
    begin, beginCaptures: { '1': { name: tagEnd } },
    end: `(?=${closeTok})`,
    ...childrenScope ? { contentName: childrenScope } : {},
    patterns: [{ include: `#${K('children')}` }],
  });
  const hole = { include: `#${K('expression')}` };
  const starts = [`${nameRe}${tagFollow}`, ...view.fragment ? [c] : [], ...view.dynamicTag ? [escapeRegex(region.hole.open)] : []].join('|');
  // Inside the children a lone `tagOpen` at a line's end can only be a tag whose name is on a later line (#825).
  result[K('element')] = elementRegion(`\\s*(?:${starts}|$)`,
    [
      { begin: nameRe, beginCaptures: nameCaptures(1), end: tagStop, contentName: attributesScope, patterns: tagRest },
      ...view.dynamicTag ? [{ begin: `(?=${escapeRegex(region.hole.open)})`, end: tagStop, contentName: attributesScope, patterns: [hole, ...tagRest] }] : [],
    ],
    [...view.dynamicTag ? [hole] : [], closeNameOf(nameRe, nameCaptures(1))],
    [childrenRegion(`(${c})`)]);

  // ── Top-level entry (the disambiguated trigger) ──
  // The tag-shaped lookahead body (the part after the skip-run, starting at the tag's `tagOpen`) is shared by the begin
  // (zero-width) and the end (closes when the skip-run no longer reaches a tag). `commentIncludes` is prepended so a
  // leading block comment skipped by the lookahead is still scoped before the element takes the tag.
  const elementBody = `${o}\\s*(?:${starts})`;
  result[K('element-in-expression')] = {
    begin: exprStartLA(elementBody),
    end: exprEndLA(elementBody),
    patterns: [...commentIncludes, { include: `#${K('element')}` }], patternsRole: 'comments then element',
  };

  // ── <name>-raw-element: an element whose tag name a `rawText` declaration lists. Its open tag
  // ends with `tagClose`, then the body up to the close tag `tagOpen closeMarker name` is ONE
  // token for the lexer: here a region whose content is the embedded language (the grammar's
  // embed of the token and tag name, `rawTextEmbed`), else the raw token's own scope. A declaration's `unlessBodyStarts` is a
  // negative lookahead on the body's begin: when the body starts with it, the element takes
  // the ordinary children instead. Tried before the ordinary element in the children and the
  // triggers. Case: `ignoreCase` folds the name in the open and the close tag, as the lexer does.
  const rawKeys: string[] = [];
  const scopeOfName = (lit: string): string => {
    for (const e of nameEntries) if (!e.match || new RegExp(`^(?:${tokenPatternToRegex(e.match)})`).test(lit)) return `${e.scope}.${langName}`;
    return `${ctxTagScope ?? 'entity.name.tag'}.${langName}`;
  };
  for (const decl of region.rawText ?? []) {
    const tok = grammar.tokens.find(t => t.name === decl.token);
    for (const tag of decl.tags) {
      const tagRe = decl.ignoreCase ? caseFoldOnigSource(tag) : escapeRegex(tag);
      const embedScope = rawTextEmbed(grammar, decl.token, tag)?.language;
      const nameScope = scopeOfName(tag);
      const key = K(`raw-element-${tag}`);
      const unless = decl.unlessBodyStarts !== undefined ? `(?!${tokenPatternToRegex(decl.unlessBodyStarts)})` : '';
      const rawName = `(${tagRe})`, rawCaptures = { '1': { name: nameScope } };
      result[key] = elementRegion(`\\s*${tagRe}${tagFollow}`,
        [{ begin: rawName, beginCaptures: rawCaptures, end: tagStop, contentName: attributesScope, patterns: [{ include: `#${K('attributes')}` }] }],
        [closeNameOf(rawName, rawCaptures)],
        [
          {
            begin: `(${c})${unless}`,
            beginCaptures: { '1': { name: tagEnd } },
            end: `(?=${closeTok}\\s*${tagRe})`,
            contentName: embedScope ?? (tok?.scope ? `${tok.scope}.${langName}` : undefined),
            patterns: embedScope ? [{ include: embedScope }] : [],
          },
          ...unless ? [childrenRegion(`(${c})`)] : [],
        ]);
      rawKeys.push(key);
    }
  }
  if (rawKeys.length) {
    (result[K('children')].patterns as { include: string }[]).unshift(...rawKeys.map(k => ({ include: `#${k}` })));
    (result[K('element-in-expression')].patterns as { include: string }[]).splice(commentIncludes.length, 0, ...rawKeys.map(k => ({ include: `#${k}` })));
  }

  return result;
}

/**
 * Build a regex fragment that matches any of the confirm tokens.
 *   ['(']      → \(
 *   ['(', '`'] → [\(\`]
 */
function buildConfirmPattern(tokens: string[]): string {
  if (tokens.length === 1) return escapeRegex(tokens[0]);
  return `[${tokens.map(escapeRegex).join('')}]`;
}

/**
 * Generate all TM repository entries for the disambiguation, and what a callee may have between its
 * name and its `(`.
 *
 * Layer 1: generic-call       — < types > CONFIRM on the line, or < types > at its end, or a first
 *          line that can only be type arguments
 * Layer 3: generic-call-multiline — speculative scope, no balanced > on line
 *          + angle-bracket-continuation (nested, for continuation lines)
 * Layer 4: comparison         — flat [<>] as operator
 * Support: generic-type, simple-type — inner type patterns
 */
function generateAngleBracketPatterns(
  ambiguity: AngleBracketAmbiguity,
  grammar: Grammar,
  langName: string,
  identRegex: string,
  identToken: TokenDecl | undefined,
  scopeOf: (literal: string) => string | undefined,
): { patterns: Record<string, TmPattern>; callee: string; text: string; quotes: string[] } {
  const confirm = buildConfirmPattern(ambiguity.confirmTokens), ends = buildConfirmPattern([...ambiguity.confirmTokens, ...ambiguity.bareEnds]);

  // What the type arguments of a call look like on their own line. A `<` is one only when the text up
  // to a `>` is what the type rule can hold and the token after it confirms (`(`, a template), which
  // is how the parser decides too: `f(a < b, c > (d))` is a call with type arguments there as well.
  //  - Words, separators and angle brackets at ANY nesting depth: a flat class, not a recursion.
  //    Oniguruma caps `\g<>` at ~20 levels, and only a `>` before the confirm has to be found (the
  //    region and #type-inner read the structure).
  //  - What the type rule adds (facts.typeArgumentText): the punctuation that joins two types, where
  //    it does not begin a longer operator (`|`, not `||`); a literal a `>` belongs to (`=>`); a
  //    string; a bracket pair with its brackets balanced, a `(` only where no call can stand. A comment too.
  // Every other operator (`*`, `+`, `&&`, `;`, …) ends the text: `a<b*c>(d)` stays a comparison.
  const idExtra = identExtraClass(identToken);
  const text = typeArgumentText(grammar, ambiguity.innerRuleName), functionWords = highlightFacts(grammar).functionTypeWords;
  const literals = highlightFacts(grammar).allLiterals;
  const longer = (l: string): string => [...new Set([...literals].filter(o => o.length > l.length && o.startsWith(l)).map(o => o[l.length]))].map(escapeForCharClass).join('');
  const balanced = (open: string, close: string, depth: number): string => {
    const o = escapeRegex(open), c = escapeRegex(close), not = `[^${escapeForCharClass(open)}${escapeForCharClass(close)}]`;
    return depth ? `(?:${not}|${o}${balanced(open, close, depth - 1)}${c})*` : `${not}*`;
  };
  // Only a confirmation reads these, so every non-ASCII character counts as a name's.
  const nameChars = `a-zA-Z0-9_${idExtra}${unicodeIdentClasses(grammar).cont && '\\x{80}-\\x{10FFFF}'}`;
  const operand = `[${nameChars}\\]\\)]`;
  const plain = text.infix.filter(l => l.length === 1 && !longer(l)), guarded = text.infix.filter(l => !plain.includes(l));
  const words = (angles: string): string => `[${nameChars}${angles}${escapeForCharClass(ambiguity.separator)}\\s${plain.map(escapeForCharClass).join('')}]*`;
  const word = words('<>');
  const defaults = [...new Set(highlightFacts(grammar).declarations.flatMap(d => d.typeParamKeywords))].filter(l => !isKeywordLiteral(l));
  const more = [
    ...text.closing.map(escapeRegex),
    ...guarded.map(l => `${escapeRegex(l)}(?![${longer(l)}])`),
    // (a type parameter's default, in the list of an object's method: no operand of a comparison has a `=`)
    ...defaults.map(l => `${escapeRegex(l)}(?![${longer(l)}])`),
    ...(highlightFacts(grammar).regexLiteral?.blockComments ?? []).map(c => `${c.begin}[\\s\\S]*?${c.end}`),
    ...text.quotes.map(q => `${escapeRegex(q)}[^${escapeForCharClass(q)}]*${escapeRegex(q)}`),
    ...text.brackets.map(([o, c]) => `${o !== '(' ? '' : text.roundAfter.length ? `(?:(?<!${operand})|(?<=${text.roundAfter.map(w => `\\b${escapeRegex(w)}`).join('|')}))` : `(?<!${operand})`}${escapeRegex(o)}${balanced(o, c, 2)}${escapeRegex(c)}`),
  ];
  const typeArgText = more.length ? `${word}(?:(?:${more.join('|')})${word})*` : word;
  // Type arguments that go on over lines, where the first line decides: it ends at a `<`, inside a
  // second list (`f<Map<K,`), or in a bracket opened among them (`f<{`, `new Map<string, {`). A
  // comparison written tight against its `<` has no such operand. Anything else (`f<A,`) stays
  // speculative (layer 3).
  // (Every scan is linear in the line: a list's text is read once, never again from each `<` in it.)
  const open = text.brackets.map(([o, c]) => `${escapeRegex(o)}${balanced(o, c, 2)}`).join('|');
  const typeArgs = (after: string): string => `${typeArgText}(?:>\\s*${after}|${open ? `(?:<|${open})` : '<'}\\s*$)|${open && `(?:${words('')}<${word})?`}\\s*$`;

  // Lookbehind: generic '<' must follow identifier / ] / )
  // Derives extra ident chars (e.g. $) from the Ident token IR.
  const lookbehind = buildIdentLookbehind(identToken);

  // Bail-out: expression-only operators (from prec table) that cannot appear
  // in type context.  Derived from @type rule literals plus angle brackets.
  const typeChars = new Set<string>();
  typeChars.add('<');
  typeChars.add('>');
  for (const rule of grammar.rules) {
    if (rule.flags.includes('type')) {
      for (const lit of collectLiterals(rule.body)) {
        if (lit.length === 1 && !/[a-zA-Z]/.test(lit)) {
          typeChars.add(lit);
        }
      }
    }
  }
  const bailoutChars = new Set<string>();
  for (const level of grammar.precs) {
    for (const op of level.operators) {
      if (op.value.length === 1 && !typeChars.has(op.value) && !/[a-zA-Z]/.test(op.value)) {
        bailoutChars.add(op.value);
      }
    }
  }
  // Add statement terminator only if the grammar actually uses it
  const terminator = grammar.rules.some(r => collectLiterals(r.body).includes(';')) ? ';' : '';
  if (terminator) bailoutChars.add(terminator);
  const bailoutCharset = [...bailoutChars].map(escapeForCharClass).join('');
  const bailout = bailoutCharset ? `(?=[${bailoutCharset}])` : '';

  // Scope names
  const tpBegin = `punctuation.definition.typeparameters.begin.${langName}`;
  const tpEnd = `punctuation.definition.typeparameters.end.${langName}`;
  const typeScope = `entity.name.type.${langName}`;
  const commaScope = `punctuation.separator.comma.${langName}`;
  // A bare `<`/`>` operator (not a type-parameter bracket) is RELATIONAL, the
  // TextMate convention the official grammar uses (`< > <= >=` = relational;
  // `== != === !==` = comparison). Matches official so themes color them alike.
  const relScope = `keyword.operator.relational.${langName}`;
  const angleOpen = `punctuation.bracket.angle.open.${langName}`;

  // All confirmed-generic scopes share type-inner (resolved at tokenize time).
  // No shared mutable array — each entry gets its own single-element patterns list.
  const typeInnerRef = (): (TmPattern | { include: string })[] => [{ include: '#type-inner' }];

  const result: Record<string, TmPattern> = {};

  // ── Layer 1: a generic call whose list closes on the line (the confirm there, or on the next line
  // when `>` ends this one), or whose first line decides (where a list left open ends is added with the type regions' ends) ──
  result['generic-call'] = {
    name: `meta.generic.${langName}`,
    begin: `${lookbehind}(<)(?=${typeArgs(`(?:${ends}|$)`)})`,
    beginCaptures: { '1': { name: tpBegin } },
    end: '(>)',
    endCaptures: { '1': { name: tpEnd } },
    patterns: [...typeInnerRef(), ...defaults.map(l => ({ match: escapeRegex(l), name: `${scopeOf(l) ?? 'keyword.operator'}.${langName}` }))],
  };

  // ── Layer 3: multiline speculative scope ──
  // Fires when '<' has no balanced '>' on the same line and nothing behind it there says that it is a comparison (`i<10;`,
  // `a(b)<c && d`, `a<b) {`): a number first, or past whole brackets an operator of values, a bracket's end or the statement's.
  const doubled = [...new Set(grammar.precs.flatMap(l => l.operators.map(o => o.value)))].filter(o => /^([^\w\s])\1$/.test(o) && typeChars.has(o[0]) && !/[<>]/.test(o));
  const comparison = `(?!\\s*[0-9]|(?:[^()\\[\\]{}]|\\([^()]*\\)|\\[[^\\[\\]]*\\])*(?:[${escapeForCharClass(`${terminator})]}`)}]${doubled.map(o => `|${escapeRegex(o)}`).join('')}))`;
  const closed = '(?<B>[^<>]*(?:<\\g<B>>[^<>]*)*)';
  result['generic-call-multiline'] = {
    name: `meta.angle-brackets.${langName}`,
    begin: `${lookbehind}(<)${comparison}(?!${closed}>)`,
    beginCaptures: { '1': { name: angleOpen } },
    end: `(>)(?=\\s*${ends})|(>)(?=\\s*$)|(>)|${bailout}`,
    endCaptures: {
      '1': { name: tpEnd },
      '2': { name: tpEnd },
      '3': { name: relScope },
    },
    patterns: [
      { include: '#generic-type' },
      { match: `${identRegex}(?=\\s*[,>])`, name: typeScope },
      { match: ',', name: commaScope },
      { include: '#ident' },
      { include: '#angle-bracket-continuation' },
    ],
  };

  // ── Continuation scope (nested in multiline, activates at EOL) ──
  result['angle-bracket-continuation'] = {
    begin: '(?=\\s*$)',
    end: `(?=>)|${bailout}`,
    patterns: [
      { include: '#generic-type' },
      { match: `${identRegex}(?=\\s*[,>]|\\s*$)`, name: typeScope },
      { match: ',', name: commaScope },
      { include: '#ident' },
    ],
  };

  // ── Support: generic-type (begin/end for nested <> inside type args) ──
  result['generic-type'] = {
    name: `meta.type.generic.${langName}`,
    // (`new <A>() => B` is a function's type)
    begin: `(${identRegex})${functionWords.length ? `(?<!${functionWords.map(w => `\\b${escapeRegex(w)}`).join('|')})` : ''}(<)`,
    beginCaptures: {
      '1': { name: typeScope },
      '2': { name: tpBegin },
    },
    end: '(>)',
    endCaptures: { '1': { name: tpEnd } },
    patterns: typeInnerRef(),
  };

  // ── Support: simple-type (bare identifier as type name) ──
  result['simple-type'] = {
    match: identRegex,
    name: typeScope,
  };

  // ── Layer 4: flat relational fallback ──
  // A `<`/`>` that survives the generic/JSX/cast layers is a relational operator.
  result['comparison'] = {
    match: '[<>]',
    name: relScope,
  };

  return { patterns: result, callee: `<(?:${typeArgs(confirm)})`, text: typeArgText, quotes: text.quotes };
}

/**
 * Generate the prefix type-assertion (cast) pattern: `<Type>operand`.
 *
 * Disambiguation from a `a < b > c` comparison chain is structural and matches
 * how TS itself parses a prefix cast:
 *   1. The `<` is at an EXPRESSION-START position — NOT preceded by an
 *      identifier / `]` / `)` (those open a generic call or are an operand the
 *      `<` compares against). A bare `<` after `=`, `(`, `,`, `return`, etc.
 *   2. A balanced `<…>` whose inner content is type-shaped (identifiers,
 *      qualified `.`, nested generics, `[]`, union/intersection), beginning with
 *      a type-start char.
 *   3. The `>` is immediately followed by an operand — the value being cast.
 * The inner type is scoped via #type-inner (qualified names, generics, etc.).
 */
function generateTypeCastPattern(
  langName: string,
  operandStart: string,
  valueWords: string[],
  typeText: string,
  quotes: string[],
): TmPattern {
  const tpBegin = `punctuation.definition.typeparameters.begin.${langName}`;
  const tpEnd = `punctuation.definition.typeparameters.end.${langName}`;
  // `<` only at expression-start. A prefix cast's `<` is never preceded by a value
  // OPERAND; a comparison's `<` always is (`a < b`). Reject the cast when `<` is
  // preceded — across bounded whitespace — by an operand-ending char: an identifier
  // char, `)`, `]`, a numeric/quote tail. This keeps `a < b > c`, `f() < g`,
  // `x] < y` as comparisons while staying compatible with TextMate 2.0 Onigmo.
  // A word a value follows (`return <T>x`) ends no operand.
  const notAfter = notAfterValueWithOptionalWhitespace('\\w$)\\]');
  // Type-shaped inner content (what a type can hold, as in a call's type arguments), scanned FLAT to the closer (no `\g<>` recursion → no Oniguruma
  // ~20-level subroutine cap, which formerly FLIPPED a cast over a d>=20 nested generic to a
  // comparison). The begin only needs to FIND the `>operand` closer, not balance the type —
  // #type-inner parses the body — so a flat class star over the type alphabet (now including the
  // angle brackets so `<Array<Set<…>>>` is scanned, not balanced) suffices. Expression-only
  // operators (`*`, `+`, …) stay OUT of the class, so `a < b * c > d` is not swallowed —
  // discrimination identical to the recursive form. Mirrors the generic-call/arrow flat-confirm
  // migration (typeArgConfirm / arrowEndConfirm); the cast was the one confirmer it never reached.
  // Content must START with a type-start char (identifier / `(` paren-type /
  // `{` object-type / `[` tuple-type / a string) — never a digit or operator.
  const typeStart = `[[:alpha:]_$({\\[${quotes.map(escapeForCharClass).join('')}]`;
  return {
    name: `meta.cast.expr.${langName}`,
    begin: `(?=<)${valueWords.length ? `(?:${notAfter}|(?<=${valueWords.map(w => `\\b${w}\\s`).join('|')}))` : notAfter}(<)(?=\\s*(?=${typeStart})${typeText}>\\s*${operandStart})`,
    beginCaptures: { '1': { name: tpBegin } },
    end: '(>)',
    endCaptures: { '1': { name: tpEnd } },
    patterns: [{ include: '#type-inner' }],
  };
}

/**
 * Generate TM patterns for regex literal disambiguation.
 *
 * Strategy: Use lookbehind to detect "expression start" positions.
 * Regex literals appear after operators, punctuation openers, keywords, and at line start.
 * Division '/' appears after values (identifiers, numbers, ')', ']').
 *
 * Two patterns generated:
 * 1. regex-literal: begin/end with lookbehind for expression-start context
 * 2. The '/' in the operators pattern handles division (already exists)
 */
function generateRegexLiteralPatterns(
  info: RegexLiteralInfo,
  langName: string,
): Record<string, TmPattern> {
  const result: Record<string, TmPattern> = {};

  // Build lookbehind: regex can appear after these contexts
  // Punctuation chars that can precede an expression:
  //   = ( [ { , ; : ! ~ ? | & ^ + - * % <
  // Also after keywords inferred from rules
  // We use alternation of lookbehinds because each has different length

  // Build character lookbehind from grammar-derived preceding chars
  const charEsc = info.precedingChars.map(escapeForCharClass).join('');
  const charLookbehind = charEsc ? `(?<=[${charEsc}])` : '(?<=[=])';

  // A keyword is the keyword only where no member access precedes it (the lexer's LX_MEMBER
  // rule): after `.` / `?.` the same word is a property name, and a `/` after it divides.
  const notMember = (kw: string): string => info.memberAccessTexts.length
    ? `(?<!${info.memberAccessTexts.map((t) => escapeRegex(t + kw)).join('|')})` : '';
  const keywordLookbehinds = info.preceedingKeywords
    .map(kw => `(?<=\\b${escapeRegex(kw)})${notMember(kw)}`)
    .join('|');

  // Also match at start of line
  const startOfLine = '(?<=^)';

  const lbAlts = [charLookbehind, keywordLookbehinds, startOfLine]
    .filter(Boolean).join('|');
  const fullLookbehind = `(?:${lbAlts})`;

  // Build comment exclusion: after '/' these chars would start a comment
  const commentExclude = info.commentSecondChars.length > 0
    ? `(?![${info.commentSecondChars.map(escapeForCharClass).join('')}])`
    : '';

  // A block comment is transparent to regex-vs-division: `= /**/ /re/` is a
  // regex. The lookbehind anchors on the real context token BEFORE the comment,
  // so consume an optional leading block comment here (scoped as a comment) and
  // then the opening `/`. `#regex-literal` is tried before the comment token
  // patterns, so this wins for `= /**/ /re/` while a value-context comment
  // (`a /**/ / b`) — where the lookbehind fails — still falls through to the
  // comment token + division operator.
  const commentBody = info.blockComments
    .map(c => `${c.begin}[\\s\\S]*?${c.end}`)
    .join('|');
  const commentPrefix = commentBody ? `(?:((?:${commentBody})\\s*))?` : '';
  // The opening-slash capture group index shifts when a comment-prefix group is present.
  const slashGroup = commentBody ? '2' : '1';
  const beginCaptures: Record<string, { name: string }> = {
    [slashGroup]: { name: `punctuation.definition.string.begin.regexp.${langName}` },
  };
  if (commentBody) beginCaptures['1'] = { name: `comment.block.${langName}` };

  // Ambiguous postfix/prefix op chars (TS `!`): a `/` may follow one ONLY when the op-run is
  // the PREFIX form (`= !/re/`, `return !!/x/`), not postfix non-null (`x! / y`). TextMate 2.0's
  // Onigmo rejects the old variable-length lookbehind that looked past the whole op-run, so this
  // separate pattern anchors on the fixed-width expression-start context and consumes the op-run.
  const prefixOpClass = info.postfixAmbiguousChars.map(escapeForCharClass).join('');
  if (prefixOpClass) {
    const prefixSlashGroup = commentBody ? '3' : '2';
    const prefixCaptures: Record<string, { name: string }> = {
      '1': { name: `keyword.operator.logical.prefix.${langName}` },
      [prefixSlashGroup]: { name: `punctuation.definition.string.begin.regexp.${langName}` },
    };
    if (commentBody) prefixCaptures['2'] = { name: `comment.block.${langName}` };
    result['regex-literal-prefix-ops'] = {
      name: `string.regexp.${langName}`,
      begin: `${fullLookbehind}\\s*([${prefixOpClass}](?:\\s*[${prefixOpClass}])*)\\s*${commentPrefix}${info.literalAhead}(/)${commentExclude}`,
      beginCaptures: prefixCaptures,
      end: `(/)(${info.flagsPattern})`,
      endCaptures: {
        '1': { name: `punctuation.definition.string.end.regexp.${langName}` },
        '2': { name: `keyword.other.regexp.${langName}` },
      },
      patterns: [{ include: '#regexp' }],
    };
  }

  result['regex-literal'] = {
    name: `string.regexp.${langName}`,
    begin: `${fullLookbehind}\\s*${commentPrefix}${info.literalAhead}(/)${commentExclude}`,
    beginCaptures,
    end: `(/)(${info.flagsPattern})`,
    endCaptures: {
      '1': { name: `punctuation.definition.string.end.regexp.${langName}` },
      '2': { name: `keyword.other.regexp.${langName}` },
    },
    // The regex BODY is sub-highlighted by the regex-internals sub-grammar
    // (#regexp), which recurses into groups/assertions. A regex body's grammar
    // is universal — independent of the host language — so its scopes carry NO
    // language suffix (the de-facto convention that `*.regexp` syntax scopes are
    // language-neutral terminals, the way the official grammar emits them).
    patterns: [{ include: '#regexp' }],
  };

  // Emit the regex-internals sub-grammar (#regexp + #regex-character-class).
  Object.assign(result, generateRegexInternalPatterns());

  return result;
}

/**
 * Generate the regex-internals sub-grammar — a TM repository fragment that
 * sub-highlights the BODY of a regex literal. It is emitted because the grammar
 * declares a `regex`-flagged token (so the host advertises regex literals); the
 * body grammar itself is the universal ECMAScript-style regex syntax, so the
 * patterns are language-independent and their scopes carry NO language suffix.
 *
 * Two repository entries, mirroring how a hand-written grammar layers this:
 *   #regexp                — anchors (`^ $ \b`), back-references (`\1`, `\k<n>`),
 *                            quantifiers (`* + ? {n,m}`), alternation (`|`),
 *                            assertion groups (`(?=…)`/`(?<=…)`…), capture /
 *                            non-capture / named groups (`(…)`/`(?:…)`/`(?<n>…)`)
 *                            and character-class sets (`[…]`). Groups recurse via
 *                            `#regexp`.
 *   #regex-character-class — single-char escapes/classes shared between the body
 *                            and the inside of a `[…]` set: `\d \w …` classes,
 *                            the `.` wildcard, numeric escapes (`\0nn`/`\xHH`/
 *                            `\uHHHH`), control escapes (`\cX`) and the catch-all
 *                            backslash escape (`\.`).
 */
function generateRegexInternalPatterns(): Record<string, TmPattern> {
  // One escaped numeric code-unit: octal `\0nn`, hex `\xHH`, unicode `\uHHHH`.
  const numericEscape = '\\\\(?:[0-7]{3}|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})';
  // A range endpoint inside `[…]`. The leading endpoint may be `.` (any char);
  // the trailing one excludes `]`/`\` so the class can still close. Capture
  // groups split the escape KINDS so each endpoint escape keeps its own scope.
  const rangeStart = `(?:.|(${numericEscape})|(\\\\c[A-Z])|(\\\\.))`;
  const rangeEnd = `(?:[^\\]\\\\]|(${numericEscape})|(\\\\c[A-Z])|(\\\\.))`;
  // The `/` that closes the literal: outside a class and an escape (each drawn by its own pattern) a `/` is
  // nothing else, so a group still open there (`/(ab/`, a token all the same) ends with the literal.
  const literalEnd = '(?=/)';

  // The character-class set `[ … ]` (and negated `[^ … ]`). A range like `a-z`
  // is highlighted whole; anything else falls through to the shared single-char
  // escape patterns (#regex-character-class).
  const characterClassSet: TmPattern = {
    name: 'constant.other.character-class.set.regexp',
    begin: '(\\[)(\\^)?',
    beginCaptures: {
      '1': { name: 'punctuation.definition.character-class.regexp' },
      '2': { name: 'keyword.operator.negation.regexp' },
    },
    end: '(\\])',
    endCaptures: {
      '1': { name: 'punctuation.definition.character-class.regexp' },
    },
    patterns: [
      {
        name: 'constant.other.character-class.range.regexp',
        match: `${rangeStart}\\-${rangeEnd}`,
        captures: {
          '1': { name: 'constant.character.numeric.regexp' },
          '2': { name: 'constant.character.control.regexp' },
          '3': { name: 'constant.character.escape.backslash.regexp' },
          '4': { name: 'constant.character.numeric.regexp' },
          '5': { name: 'constant.character.control.regexp' },
          '6': { name: 'constant.character.escape.backslash.regexp' },
        },
      },
      { include: '#regex-character-class' },
    ],
  };

  const regexp: TmPattern = {
    patterns: [
      // Anchors: \b/\B word boundaries, ^ and $.
      { name: 'keyword.control.anchor.regexp', match: '\\\\[bB]|\\^|\\$' },
      // Back-references: numeric \1.. and named \k<name>.
      {
        match: '\\\\[1-9]\\d*|\\\\k<([a-zA-Z_$][\\w$]*)>',
        captures: {
          '0': { name: 'keyword.other.back-reference.regexp' },
          '1': { name: 'variable.other.regexp' },
        },
      },
      // Quantifiers: ? + * and {n,m}/{n,}/{,m}/{n} with an optional lazy `?`.
      {
        name: 'keyword.operator.quantifier.regexp',
        match: '[?+*]|\\{(\\d+,\\d+|\\d+,|,\\d+|\\d+)\\}\\??',
      },
      // Alternation.
      { name: 'keyword.operator.or.regexp', match: '\\|' },
      // Assertion groups: (?=…) (?!…) (?<=…) (?<!…). Recurses into #regexp.
      {
        name: 'meta.group.assertion.regexp',
        begin: '(\\()((\\?=)|(\\?!)|(\\?<=)|(\\?<!))',
        beginCaptures: {
          '1': { name: 'punctuation.definition.group.regexp' },
          '2': { name: 'punctuation.definition.group.assertion.regexp' },
          '3': { name: 'meta.assertion.look-ahead.regexp' },
          '4': { name: 'meta.assertion.negative-look-ahead.regexp' },
          '5': { name: 'meta.assertion.look-behind.regexp' },
          '6': { name: 'meta.assertion.negative-look-behind.regexp' },
        },
        end: `(\\))|${literalEnd}`,
        endCaptures: { '1': { name: 'punctuation.definition.group.regexp' } },
        patterns: [{ include: '#regexp' }],
      },
      // Capture / non-capture / named groups: (…) (?:…) (?<name>…). Recurses.
      {
        name: 'meta.group.regexp',
        begin: '\\((?:(\\?:)|(?:\\?<([a-zA-Z_$][\\w$]*)>))?',
        beginCaptures: {
          '0': { name: 'punctuation.definition.group.regexp' },
          '1': { name: 'punctuation.definition.group.no-capture.regexp' },
          '2': { name: 'variable.other.regexp' },
        },
        end: `\\)|${literalEnd}`,
        endCaptures: { '0': { name: 'punctuation.definition.group.regexp' } },
        patterns: [{ include: '#regexp' }],
      },
      // Character-class set `[ … ]`.
      characterClassSet,
      // Bare single-char escapes / classes / the `.` wildcard.
      { include: '#regex-character-class' },
    ],
  };

  const regexCharacterClass: TmPattern = {
    patterns: [
      // Built-in character classes (\d \w \s … and negations) plus `.`.
      { name: 'constant.other.character-class.regexp', match: '\\\\[wWsSdDtrnvf]|\\.' },
      // Numeric escapes: octal \0nn, hex \xHH, unicode \uHHHH.
      { name: 'constant.character.numeric.regexp', match: '\\\\([0-7]{3}|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})' },
      // Control escapes: \cX.
      { name: 'constant.character.control.regexp', match: '\\\\c[A-Z]' },
      // Catch-all backslash escape (\n \t \. \/ …).
      { name: 'constant.character.escape.backslash.regexp', match: '\\\\.' },
    ],
  };

  return { regexp, 'regex-character-class': regexCharacterClass };
}

/**
 * Generate a JSDoc-body sub-grammar (driven by a `@embed('jsdoc')` block token).
 *
 * JSDoc is a documentation convention layered ON a host language, not part of any
 * one language's syntax — `/** … *​/` blocks carry the same `@tag`/`{type}` grammar
 * whether they sit above JS, TS, or any other ECMAScript-family source. So the
 * sub-grammar is derived GENERICALLY from the `embed: 'jsdoc'` hint, not hardcoded
 * into a particular grammar: the only host-specific bit is the embedded-source scope
 * suffix (`source.embedded.<lang>`), which is woven in
 * from `langName`. The `.jsdoc` scope names themselves are the host-independent
 * vocabulary the construct owns.
 *
 * Produces three repository entries the block-comment region includes via
 * `#docblock`:
 *   - docblock     — block tags (`@param`/`@returns`/`@type`/…), access/symbol-type
 *                    tags, name/type tags, `@example` (embedded source), inline tags
 *   - jsdoctype    — `{ … }` brace type-expressions (`{string}`)
 *   - inline-tags  — `{@link …}` / `{@tutorial …}` inline references
 *
 * Returns the repository entries; the caller wires `#docblock` into the block region. Patterns mirror the official grammar
 * so the derived scopes are drop-in compatible.
 */
function generateJsdocPatterns(langName: string): Record<string, TmPattern> {
  const src = `source.embedded.${langName}`;
  // The full block-tag vocabulary (matched as a bare `storage.type.class.jsdoc`
  // fallback for any recognised tag that the structured patterns above did not
  // already consume). Kept verbatim so an unknown-but-valid tag still highlights.
  const allTags =
    '(?x) (@) (?:abstract|access|alias|api|arg|argument|async|attribute|augments|author|beta|borrows|bubbles ' +
    '|callback|chainable|class|classdesc|code|config|const|constant|constructor|constructs|copyright ' +
    '|default|defaultvalue|define|deprecated|desc|description|dict|emits|enum|event|example|exception ' +
    '|exports?|extends|extension(?:_?for)?|external|externs|file|fileoverview|final|fires|for|func ' +
    '|function|generator|global|hideconstructor|host|ignore|implements|implicitCast|inherit[Dd]oc ' +
    '|inner|instance|interface|internal|kind|lends|license|listens|main|member|memberof!?|method ' +
    '|mixes|mixins?|modifies|module|name|namespace|noalias|nocollapse|nocompile|nosideeffects ' +
    '|override|overview|package|param|polymer(?:Behavior)?|preserve|private|prop|property|protected ' +
    '|public|read[Oo]nly|record|require[ds]|returns?|see|since|static|struct|submodule|summary ' +
    '|suppress|template|this|throws|todo|tutorial|type|typedef|unrestricted|uses|var|variation ' +
    '|version|virtual|writeOnce|yields?) \\b';

  return {
    docblock: {
      patterns: [
        // @access / @api  →  private|protected|public
        {
          match: '(?x)\n((@)(?:access|api))\n\\s+\n(private|protected|public)\n\\b',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'constant.language.access-type.jsdoc' },
          },
        },
        // @author  →  name <email>
        {
          match:
            '(?x)\n((@)author)\n\\s+\n(\n  [^@\\s<>*/]\n  (?:[^@<>*/]|\\*[^/])*\n)\n(?:\n  \\s*\n  (<)\n  ([^>\\s]+)\n  (>)\n)?',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'entity.name.type.instance.jsdoc' },
            '4': { name: 'punctuation.definition.bracket.angle.begin.jsdoc' },
            '5': { name: 'constant.other.email.link.underline.jsdoc' },
            '6': { name: 'punctuation.definition.bracket.angle.end.jsdoc' },
          },
        },
        // @borrows <namepath> as <namepath>
        {
          match:
            '(?x)\n((@)borrows) \\s+\n((?:[^@\\s*/]|\\*[^/])+)    # <that namepath>\n\\s+ (as) \\s+              # as\n((?:[^@\\s*/]|\\*[^/])+)    # <this namepath>',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'entity.name.type.instance.jsdoc' },
            '4': { name: 'keyword.operator.control.jsdoc' },
            '5': { name: 'entity.name.type.instance.jsdoc' },
          },
        },
        // @example  →  embedded source until the next tag / end of comment
        {
          name: 'meta.example.jsdoc',
          begin: '((@)example)\\s+',
          end: '(?=@|\\*/)',
          beginCaptures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
          },
          patterns: [
            { match: '^\\s\\*\\s+' },
            {
              contentName: 'constant.other.description.jsdoc',
              begin: '\\G(<)caption(>)',
              beginCaptures: {
                '0': { name: 'entity.name.tag.inline.jsdoc' },
                '1': { name: 'punctuation.definition.bracket.angle.begin.jsdoc' },
                '2': { name: 'punctuation.definition.bracket.angle.end.jsdoc' },
              },
              end: '(</)caption(>)|(?=\\*/)',
              endCaptures: {
                '0': { name: 'entity.name.tag.inline.jsdoc' },
                '1': { name: 'punctuation.definition.bracket.angle.begin.jsdoc' },
                '2': { name: 'punctuation.definition.bracket.angle.end.jsdoc' },
              },
            },
            { match: '[^\\s@*](?:[^*]|\\*[^/])*', captures: { '0': { name: src } } },
          ],
        },
        // @kind  →  class|constant|event|…
        {
          match:
            '(?x) ((@)kind) \\s+ (class|constant|event|external|file|function|member|mixin|module|namespace|typedef) \\b',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'constant.language.symbol-type.jsdoc' },
          },
        },
        // @see  →  URL | namepath
        {
          match:
            '(?x)\n((@)see)\n\\s+\n(?:\n  # URL\n  (\n    (?=https?://)\n    (?:[^\\s*]|\\*[^/])+\n  )\n  |\n  # JSDoc namepath\n  (\n    (?!\n      # Avoid matching bare URIs (also acceptable as links)\n      https?://\n      |\n      # Avoid matching {@inline tags}; we match those below\n      (?:\\[[^\\[\\]]*\\])? # Possible description [preceding]{@tag}\n      {@(?:link|linkcode|linkplain|tutorial)\\b\n    )\n    # Matched namepath\n    (?:[^@\\s*/]|\\*[^/])+\n  )\n)',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'variable.other.link.underline.jsdoc' },
            '4': { name: 'entity.name.type.instance.jsdoc' },
          },
        },
        // @template [Name=Default]  →  TS-flavored default type-parameter
        // (microsoft/TypeScript-TmLanguage#994). The square-bracket form starts
        // with `[`, so the identifier-list / brace patterns below never match it;
        // the official VS Code TS grammar lacks this case entirely and leaves the
        // whole `[Name=Default]` as bare comment text. Mirror the `@param
        // [opt=default]` bracket scopes; color the declared param NAME (and its
        // default) as a type name — beating the official, which colors neither.
        {
          match:
            '(?x)\n((@)template)\n\\s+\n(\\[)\\s*\n(                                  # 4: the declared type-parameter name\n  [A-Za-z_$][\\w$]*\n)\n(?:\n  \\s* (=) \\s*                      # 5: the `=` of the default\n  (                                # 6: the default type expression\n    (?>\n      "(?:\\*(?!/)|\\\\(?!")|[^*\\\\])*?" |\n      \'(?:\\*(?!/)|\\\\(?!\')|[^*\\\\])*?\' |\n      \\[ (?:\\*(?!/)|[^*])*? \\] |\n      (?:\\*(?!/)|\\s(?!\\s*\\])|[^*\\s\\[\\]])\n    )*\n  )\n)?\n\\s* (\\])',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'punctuation.definition.optional-value.begin.bracket.square.jsdoc' },
            '4': { name: 'entity.name.type.jsdoc' },
            '5': { name: 'keyword.operator.assignment.jsdoc' },
            '6': { name: 'entity.name.type.jsdoc' },
            '7': { name: 'punctuation.definition.optional-value.end.bracket.square.jsdoc' },
          },
        },
        // @template  →  identifier list (no brace)
        {
          match:
            '(?x)\n((@)template)\n\\s+\n# One or more valid identifiers\n(\n  [A-Za-z_$]         # First character: non-numeric word character\n  [\\w$.\\[\\]]*        # Rest of identifier\n  (?:                # Possible list of additional identifiers\n    \\s* , \\s*\n    [A-Za-z_$]\n    [\\w$.\\[\\]]*\n  )*\n)',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'variable.other.jsdoc' },
          },
        },
        // @template {Type} — brace constraint
        {
          begin: '(?x)((@)template)\\s+(?={)',
          beginCaptures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
          },
          end: '(?=\\s|\\*/|[^{}\\[\\]A-Za-z_$])',
          patterns: [
            { include: '#jsdoctype' },
            { name: 'variable.other.jsdoc', match: '([A-Za-z_$][\\w$.\\[\\]]*)' },
          ],
        },
        // @param/@arg/@member/… name  (no brace type)
        {
          match:
            '(?x)\n(\n  (@)\n  (?:arg|argument|const|constant|member|namespace|param|var)\n)\n\\s+\n(\n  [A-Za-z_$]\n  [\\w$.\\[\\]]*\n)',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'variable.other.jsdoc' },
          },
        },
        // @typedef {Type} Name
        {
          begin: '((@)typedef)\\s+(?={)',
          beginCaptures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
          },
          end: '(?=\\s|\\*/|[^{}\\[\\]A-Za-z_$])',
          patterns: [
            { include: '#jsdoctype' },
            { name: 'entity.name.type.instance.jsdoc', match: '(?:[^@\\s*/]|\\*[^/])+' },
          ],
        },
        // @param {Type} name  (brace type + name, with [optional=default] form)
        {
          begin:
            '((@)(?:arg|argument|const|constant|member|namespace|param|prop|property|var))\\s+(?={)',
          beginCaptures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
          },
          end: '(?=\\s|\\*/|[^{}\\[\\]A-Za-z_$])',
          patterns: [
            { include: '#jsdoctype' },
            { name: 'variable.other.jsdoc', match: '([A-Za-z_$][\\w$.\\[\\]]*)' },
            {
              name: 'variable.other.jsdoc',
              match:
                '(?x)\n(\\[)\\s*\n[\\w$]+\n(?:\n  (?:\\[\\])?                                        # Foo[ ].bar properties within an array\n  \\.                                                # Foo.Bar namespaced parameter\n  [\\w$]+\n)*\n(?:\n  \\s*\n  (=)                                                # [foo=bar] Default parameter value\n  \\s*\n  (\n    # The inner regexes are to stop the match early at */ and to not stop at escaped quotes\n    (?>\n      "(?:(?:\\*(?!/))|(?:\\\\(?!"))|[^*\\\\])*?" |                      # [foo="bar"] Double-quoted\n      \'(?:(?:\\*(?!/))|(?:\\\\(?!\'))|[^*\\\\])*?\' |                      # [foo=\'bar\'] Single-quoted\n      \\[ (?:(?:\\*(?!/))|[^*])*? \\] |                                # [foo=[1,2]] Array literal\n      (?:(?:\\*(?!/))|\\s(?!\\s*\\])|\\[.*?(?:\\]|(?=\\*/))|[^*\\s\\[\\]])*   # Everything else\n    )*\n  )\n)?\n\\s*(?:(\\])((?:[^*\\s]|\\*[^\\s/])+)?|(?=\\*/))',
              captures: {
                '1': { name: 'punctuation.definition.optional-value.begin.bracket.square.jsdoc' },
                '2': { name: 'keyword.operator.assignment.jsdoc' },
                '3': { name: src },
                '4': { name: 'punctuation.definition.optional-value.end.bracket.square.jsdoc' },
                '5': { name: 'invalid.illegal.syntax.jsdoc' },
              },
            },
          ],
        },
        // @type/@returns/@throws/… {Type}  — brace type only
        {
          begin:
            '(?x)\n(\n  (@)\n  (?:define|enum|exception|export|extends|lends|implements|modifies\n  |namespace|private|protected|returns?|satisfies|suppress|this|throws|type\n  |yields?)\n)\n\\s+(?={)',
          beginCaptures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
          },
          end: '(?=\\s|\\*/|[^{}\\[\\]A-Za-z_$])',
          patterns: [{ include: '#jsdoctype' }],
        },
        // @alias/@augments/@extends/… <namepath>  (no brace)
        {
          match:
            '(?x)\n(\n  (@)\n  (?:alias|augments|callback|constructs|emits|event|fires|exports?\n  |extends|external|function|func|host|lends|listens|interface|memberof!?\n  |method|module|mixes|mixin|name|requires|see|this|typedef|uses)\n)\n\\s+\n(\n  (?:\n    [^{}@\\s*] | \\*[^/]\n  )+\n)',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'entity.name.type.instance.jsdoc' },
          },
        },
        // @default/@license/@version  →  quoted string value
        {
          contentName: 'variable.other.jsdoc',
          begin: '((@)(?:default(?:value)?|license|version))\\s+(([\'\'"]))',
          beginCaptures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'variable.other.jsdoc' },
            '4': { name: 'punctuation.definition.string.begin.jsdoc' },
          },
          end: '(\\3)|(?=$|\\*/)',
          endCaptures: {
            '0': { name: 'variable.other.jsdoc' },
            '1': { name: 'punctuation.definition.string.end.jsdoc' },
          },
        },
        // @default/@license/@version  →  bare value
        {
          match:
            '((@)(?:default(?:value)?|license|tutorial|variation|version))\\s+([^\\s*]+)',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
            '3': { name: 'variable.other.jsdoc' },
          },
        },
        // Any recognised tag name (bare) — fallback so the keyword still colors.
        {
          name: 'storage.type.class.jsdoc',
          match: allTags,
          captures: { '1': { name: 'punctuation.definition.block.tag.jsdoc' } },
        },
        // Inline `{@link …}` references anywhere in the body.
        { include: '#inline-tags' },
        // Unknown `@foo` tag followed by whitespace.
        {
          match: '((@)(?:[_$[:alpha:]][_$[:alnum:]]*))(?=\\s+)',
          captures: {
            '1': { name: 'storage.type.class.jsdoc' },
            '2': { name: 'punctuation.definition.block.tag.jsdoc' },
          },
        },
      ],
    },

    // `{ Type }` brace type-expression — the curly delimiters + the inner type.
    jsdoctype: {
      patterns: [
        {
          contentName: 'entity.name.type.instance.jsdoc',
          begin: '\\G({)',
          beginCaptures: {
            '0': { name: 'entity.name.type.instance.jsdoc' },
            '1': { name: 'punctuation.definition.bracket.curly.begin.jsdoc' },
          },
          end: '((}))\\s*|(?=\\*/)',
          endCaptures: {
            '1': { name: 'entity.name.type.instance.jsdoc' },
            '2': { name: 'punctuation.definition.bracket.curly.end.jsdoc' },
          },
          patterns: [{ include: '#brackets' }],
        },
      ],
    },

    // Inline `{@link …}` / `{@tutorial …}` references.
    'inline-tags': {
      patterns: [
        {
          name: 'constant.other.description.jsdoc',
          match:
            '(\\[)[^\\]]+(\\])(?={@(?:link|linkcode|linkplain|tutorial))',
          captures: {
            '1': { name: 'punctuation.definition.bracket.square.begin.jsdoc' },
            '2': { name: 'punctuation.definition.bracket.square.end.jsdoc' },
          },
        },
        {
          name: 'entity.name.type.instance.jsdoc',
          begin: '({)((@)(?:link(?:code|plain)?|tutorial))\\s*',
          beginCaptures: {
            '1': { name: 'punctuation.definition.bracket.curly.begin.jsdoc' },
            '2': { name: 'storage.type.class.jsdoc' },
            '3': { name: 'punctuation.definition.inline.tag.jsdoc' },
          },
          end: '}|(?=\\*/)',
          endCaptures: { '0': { name: 'punctuation.definition.bracket.curly.end.jsdoc' } },
          patterns: [
            {
              match: '\\G((?=https?://)(?:[^|}\\s*]|\\*[/])+)(\\|)?',
              captures: {
                '1': { name: 'variable.other.link.underline.jsdoc' },
                '2': { name: 'punctuation.separator.pipe.jsdoc' },
              },
            },
            {
              match: '\\G((?:[^{}@\\s|*]|\\*[^/])+)(\\|)?',
              captures: {
                '1': { name: 'variable.other.description.jsdoc' },
                '2': { name: 'punctuation.separator.pipe.jsdoc' },
              },
            },
          ],
        },
      ],
    },

    // `{ … }` brace-type body: nested brackets, kept shallow (matches the official
    // `#brackets` helper used inside `jsdoctype`).
    brackets: {
      patterns: [
        {
          begin: '{',
          beginCaptures: { '0': { name: 'punctuation.definition.bracket.curly.begin.jsdoc' } },
          end: '}|(?=\\*/)',
          endCaptures: { '0': { name: 'punctuation.definition.bracket.curly.end.jsdoc' } },
          patterns: [{ include: '#brackets' }],
        },
        {
          begin: '\\[',
          beginCaptures: { '0': { name: 'punctuation.definition.bracket.square.begin.jsdoc' } },
          end: '\\]|(?=\\*/)',
          endCaptures: { '0': { name: 'punctuation.definition.bracket.square.end.jsdoc' } },
          patterns: [{ include: '#brackets' }],
        },
      ],
    },
  };
}

// ── Generator ──

// ─────────────────────────────────────────────────────────────────────────────
//  Markup TextMate grammar (HTML/Vue). When a grammar declares `markup`, its
//  highlighter is a different shape from a token-stream language's: text between
//  tags is the (unscoped) root, and the colourable structure is tag regions,
//  attributes, comments, and raw-text element bodies. We derive those begin/end
//  regions from the markup config + the grammar's token/literal scopes — the same
//  "structural role → conventional scope" derivation the token-stream path uses,
//  just over markup roles. Nothing here hardcodes HTML: delimiters, raw-text tag
//  names, and comment delimiters are all grammar DATA.
// ─────────────────────────────────────────────────────────────────────────────
// A repository key says what its rule is, and no key holds a position in a list: a rule added to the definition renames
// no other rule. `keyWord`: a declared name (a token, a scope, an include target) as a key part; `keyHash`: letters
// standing for a text that has no name (a pattern), the same for the same text.
const keyWord = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const keyHash = (s: string, letters = 4): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  let out = '';
  for (let i = 0; i < letters; i++) { out += String.fromCharCode(97 + h % 26); h = Math.floor(h / 26); }
  return out;
};
// What a token pattern looks for, as a key part, when it says so itself: a literal (`template`), a character class of
// letters and digits (`A-Z`), the first item of a sequence.
const patternKeyWord = (p: TokenPattern): string | undefined => {
  if (typeof p === 'string') return /^[A-Za-z0-9_-]+$/.test(p) ? p : undefined;
  if (p.type === 'seq') return p.items.length ? patternKeyWord(p.items[0]) : undefined;
  if (p.type === 'charClass' && !p.negate) {
    const parts = p.items.map(i => i.type === 'char' ? i.value : `${i.from}-${i.to}`);
    return parts.every(x => /^[A-Za-z0-9]([-][A-Za-z0-9])?$/.test(x)) ? parts.join('') : undefined;
  }
  return undefined;
};

function generateMarkupTm(grammar: Grammar, grammarName: string, scopeName: string, notices: Set<NoticeId>): TmRules {
  const m = markupOf(grammar)!;
  const L = scopeLanguage(grammar);                        // scope suffix, e.g. 'html'
  const { scopeOverrides } = grammar;
  const tokScope = (name?: string) => grammar.tokens.find(t => t.name === name)?.scope;

  // Tag name pattern = the grammar's identifier token (widened for Unicode); without one, the root region's
  // tag-name token (`elements.tagName`, what the lexer reads at a tag's name position).
  const identTok = grammar.tokens.find(t => t.identifier);
  const tagNameTok = grammar.elements?.tagName === undefined ? undefined : grammar.tokens.find(t => t.name === grammar.elements!.tagName);
  const namePat = identTok ? unicodeWidenIdentPattern(tokenPatternSource(identTok), grammar) : tagNameTok ? tokenPatternSource(tagNameTok) : '[a-zA-Z][\\w:.-]*';
  // Punctuation scope for the tag delimiters is declared in the grammar (`<`,`>`,`/` →
  // punctuation.definition.tag); begin/end leaves follow the TextMate convention.
  const tagPunct = getScope(scopeOverrides, m.tagOpen) ?? 'punctuation.definition.tag';
  // The attribute syntax's scopes end with the language whose attribute syntax this is (markup.attributeLanguage),
  // which a dialect built on another markup's pieces inherits (Vue's block tags: HTML attributes → `.html`).
  const AL = m.attributeLanguage ?? L;
  // A tag's scopes: its delimiters, its name (`n`: the name's capture group, for a scope that holds the name as written)
  // and the language its other scopes end with. A tag whose name an entry of `highlight.tagName` takes is the grammar's
  // own: its scopes end with L. Another is the markup's: `entity.name.tag`, ending with the suffix of where it is drawn.
  type TagNameEntry = NonNullable<MarkupConfig['tagNames']>[number];
  interface TagScopes { sOpen: string; sClose: string; sName: (n: number | string) => string; sfx: string }
  const tagScopes = (sfx: string, e?: TagNameEntry): TagScopes => {
    const x = e ? L : sfx;
    // an entry's scope that is already complete (`suffixed`) is kept as written; the tag's name follows it
    const scope = e?.scope ?? 'entity.name.tag', complete = suffixed(scope, x, grammar) === scope;
    return { sOpen: `${tagPunct}.begin.${x}`, sClose: `${tagPunct}.end.${x}`, sName: n => `${scope}${e?.withName ? `.$${n}` : ''}${complete ? '' : `.${x}`}`, sfx: x };
  };
  // The entries of a place: the region's (`highlight.tagName`); at the top level, the root's own when declared.
  const regionNames = m.tagNames ?? [], rootNames = m.rootTagNames ?? regionNames;
  if (m.rootTagNames && !(m.rootRawText ?? []).some(r => r.tags === '*')) throw new Error("elements.root.highlight.tagName: the TextMate grammar tells a root tag from a nested one only when every root tag opens a block: it needs an `elements.root.rawText` entry with `tags: '*'`");
  // The entry a LITERAL tag name takes (a raw-text tag, a markup body's tag of its own name), decided here. `fold`: the
  // rule matches the name in every casing, so every casing must take the same entry (one rule draws them all).
  const entryOf = (entries: TagNameEntry[], tag: string, fold: boolean): TagNameEntry | undefined => {
    const pick = (name: string) => entries.find(e => !e.match || new RegExp(`^(?:${tokenPatternToRegex(e.match)})`).test(name));
    const casings = fold ? [...tag].reduce((acc, ch) => acc.flatMap(a => [...new Set([a + ch.toLowerCase(), a + ch.toUpperCase()])]), ['']) : [tag];
    const picked = new Set(casings.map(pick));
    if (picked.size > 1) throw new Error(`elements.highlight.tagName: the casings of the case-insensitive raw-text tag <${tag}> take different entries; the TextMate grammar draws them with one rule`);
    return pick(tag);
  };
  // A tag of ANY name: one rule per entry, its `match` a lookahead at the name (rules at one position are tried in
  // order, so the first entry that matches wins), then the markup's default unless an entry takes every name.
  const nameLooks = (entries: TagNameEntry[]): { ahead: string; e?: TagNameEntry }[] => {
    const out: { ahead: string; e?: TagNameEntry }[] = [];
    for (const e of entries) { out.push({ ahead: e.match ? `(?=${tokenPatternToRegex(e.match)})` : '', e }); if (!e.match) return out; }
    return [...out, { ahead: '' }];
  };
  // The key of the rule of one tag-name entry: the bare key for the default (an entry with no `match`), the key and what
  // the entry's `match` looks for otherwise (`body-tag-template`, `body-tag-A-Z`).
  const lookKey = (k: string, e?: TagNameEntry) => (e?.match ? `${k}-${patternKeyWord(e.match) ?? keyHash(tokenPatternToRegex(e.match))}` : k);
  const o = escapeRegex(m.tagOpen), c = escapeRegex(m.tagClose), slash = escapeRegex(m.closeMarker ?? '/');
  // Attribute syntax from config (DATA, like the tag delimiters above) — no HTML literal is
  // baked into the emitter; defaults mirror closeMarker's `?? '/'` convention.
  const assign = escapeRegex(m.attributeAssign ?? '=');
  const attrQuotes = m.attributeQuotes ?? ['"', "'"], quoteCc = attrQuotes.map(escapeForCharClass).join('');

  const repository = table<TmPattern>();
  const top: { include: string }[] = [];

  // Comment — `<!-- … -->`: its scope ends with the language of where it is drawn, and its delimiters are the comment's
  // punctuation in the language that scope ends with. The comment token's scope; at the top level, the entry rule's
  // contextual one when declared (`topCommentEntry`).
  const commentScope = m.comment && (tokScope(m.comment.token) ?? 'comment.block');
  const commentRule = (scope: string, sfx: string): TmPattern => {
    const name = suffixed(scope, sfx, grammar);
    return { name, begin: escapeRegex(m.comment!.open), end: escapeRegex(m.comment!.close), captures: { '0': { name: `punctuation.definition.comment.${languageOf(name, sfx, grammar)}` } } };
  };
  if (m.comment) {
    const plain = commentRule(topCommentEntry(grammar)?.scope ?? commentScope!, L);
    // A content embed of the top-level comment (the comment token within the entry rule): its content, when it begins
    // with the embed's `head`, is the embed's language, the head's pieces in their scopes; another comment is plain.
    const entry = findEntryRule(grammar), embeds = contentEmbeds(grammar).filter(e => e.token === m.comment!.token);
    for (const e of embeds) if (e.within !== entry || !e.head?.length || !drawsTopComment(grammar)) throw new Error(`embeds: the content embed of the comment token '${e.token}' is drawn only on the top-level comment (\`within\` the entry rule, beside an \`elements.root.rawText\` entry with \`tags: '*'\`) and with a \`head\` (a comment whose content begins with it)`);
    const punct = plain.captures!['0'];
    const headed = embeds.map((e): TmPattern => {
      const pieces = e.head!.map(h => h.scope === undefined ? `(?:${tokenPatternToRegex(h.pattern)})` : `(${tokenPatternToRegex(h.pattern)})`);
      const caps: Record<string, typeof punct> = { '1': punct };
      e.head!.filter(h => h.scope !== undefined).forEach((h, i) => { caps[String(i + 2)] = { name: suffixed(h.scope!, L, grammar) }; });
      return { name: plain.name, begin: `(${escapeRegex(m.comment!.open)})${pieces.join('')}`, beginCaptures: caps, end: `(${escapeRegex(m.comment!.close)})`,
        endCaptures: { '1': punct }, contentName: e.scope ?? e.language, patterns: [{ include: e.include ?? e.language }] };
    });
    repository['comment'] = headed.length ? { patterns: [...headed, plain] } : plain;
    top.push({ include: '#comment' });
  }

  // Markup declarations (`<!DOCTYPE html>`, TokenDecl.declaration) — drawn as a tag, as VS Code's HTML grammar draws the
  // doctype: under the token's scope, `open` / `close` the tag punctuation, the name the tag name, and in the body a
  // quoted run (the attribute quotes) a string, any other run of non-blank characters an attribute name. A region: the
  // body may span lines, and it ends at `close` (or runs to the end of the file, as the token).
  const ccTagClose = escapeForCharClass(m.tagClose);
  // A declaration with a `body` (DeclarationBody) is drawn by what it says instead: the attributes of a tag, or strings,
  // words, names, and the declarations its subset holds.
  const declarationKey = (d: { token: string }) => `declaration-${keyWord(d.token)}`;
  const textKey = (token: string) => `text-token-${keyWord(token)}`;
  // the text tokens read inside a quoted value (`markup.valueTokens`), drawn there by their own rules
  const valueTokens = m.valueTokens?.map(t => {
    if (!m.textTokens?.includes(t)) throw new Error(`markup.valueTokens: '${t}' is not a text token drawn by the rule lowering (elements.textTokens)`);
    return { include: `#${textKey(t)}` };
  });
  const declaresToken = (t: string) => (m.declarations ?? []).some(d => d.token === t);
  const heldInclude = (t: string) => ({ include: t === m.comment?.token ? '#comment' : `#${declaresToken(t) ? declarationKey({ token: t }) : textKey(t)}` });
  const bodyPatterns = (d: NonNullable<MarkupConfig['declarations']>[number], sfx: string): TmPattern[] => {
    const b = d.body!, scoped = (s: string) => suffixed(s, sfx, grammar);
    // (one line's pieces, each ended by the declaration's close: a processing instruction ends at the first `?>`, in quotes or not)
    if (b.attributes) return [
      ...(m.attributeNameToken ? [{ match: `${tokenPatternToRegex(grammar.tokens.find(t => t.name === m.attributeNameToken)!.pattern)}(?=\\s*(?:=|$))`, name: `entity.other.attribute-name.${sfx}` }] : []),
      ...attrQuotes.map(q => {
        const c = escapeRegex(q);
        return { match: `(=)\\s*((${c})(?:(?!${escapeRegex(d.close)})[^${escapeForCharClass(q)}])*(${c}))`, captures: {
          '1': { name: `punctuation.separator.key-value.${sfx}` }, '2': { name: `${quoteScope(q) ?? 'string.quoted.other'}.${sfx}` },
          '3': { name: `punctuation.definition.string.begin.${sfx}` }, '4': { name: `punctuation.definition.string.end.${sfx}` } } };
      }),
    ];
    const words = new Map<string, string[]>();
    for (const w of declarationWords(b)) { const s = getScope(scopeOverrides, w) ?? noScope(d.token, w); words.set(s, [...words.get(s) ?? [], w]); }
    const edge = (w: string) => (/\w$/.test(w) ? '(?![\\w:.-])' : '');
    return [
      ...(b.subset ? [{
        begin: escapeRegex(b.subset.open), end: escapeRegex(b.subset.close),
        beginCaptures: { '0': { name: scoped(getScope(scopeOverrides, b.subset.open) ?? 'punctuation.section.brackets.begin') } },
        endCaptures: { '0': { name: scoped(getScope(scopeOverrides, b.subset.close) ?? 'punctuation.section.brackets.end') } },
        name: scoped('meta.internalsubset'), patterns: b.subset.tokens.map(heldInclude),
      }] : []),
      ...attrQuotes.map(q => ({
        role: `declaration ${(quoteScope(q) ?? 'string.quoted.other').replace('string.quoted.', '')} quoted`,
        name: `${quoteScope(q) ?? 'string.quoted.other'}.${sfx}`, begin: escapeRegex(q), end: escapeRegex(q),
        beginCaptures: { '0': { name: `punctuation.definition.string.begin.${sfx}` } }, endCaptures: { '0': { name: `punctuation.definition.string.end.${sfx}` } },
        ...(valueTokens ? { patterns: valueTokens, patternsRole: 'value references' } : {}),
      })),
      ...(b.tokens ?? []).map(heldInclude),
      ...[...words].map(([s, ws]) => ({ match: ws.map(w => `${escapeRegex(w)}${edge(w)}`).join('|'), name: scoped(s) })),
      ...(b.names !== undefined ? [{ role: 'declaration name', match: namePat, name: scoped(b.names) }] : []),
    ];
  };
  const declarationRule = (d: NonNullable<MarkupConfig['declarations']>[number], sfx: string): TmPattern => d.body ? {
    ...(d.scope !== undefined ? { name: suffixed(d.scope, sfx, grammar) } : {}),
    // (the name right after the declaration's own is a name whatever its text: `<!ELEMENT ANY ANY>`)
    begin: `(${escapeRegex(d.open)})(${tokenPatternToRegex(d.name)})${d.body.names !== undefined ? `(?:\\s+(${namePat}))?` : ''}`,
    beginCaptures: {
      '1': { name: `${tagPunct}.begin.${sfx}` },
      '2': { name: suffixed((typeof d.name === 'string' ? getScope(scopeOverrides, d.name) : undefined) ?? 'entity.name.tag', sfx, grammar) },
      ...(d.body.names !== undefined ? { '3': { name: suffixed(d.body.names, sfx, grammar) } } : {}),
    },
    end: `(${escapeRegex(d.close)})`, endCaptures: { '1': { name: `${tagPunct}.end.${sfx}` } },
    patterns: bodyPatterns(d, sfx), ...d.body.attributes ? { patternsRole: 'declaration attributes' } : {},
  } : ({
    ...(d.scope !== undefined ? { name: suffixed(d.scope, sfx, grammar) } : {}),
    begin: `(${escapeRegex(d.open)})(${tokenPatternToRegex(d.name)})`,
    beginCaptures: { '1': { name: `${tagPunct}.begin.${sfx}` }, '2': { name: `entity.name.tag.${sfx}` } },
    end: `(${escapeRegex(d.close)})`, endCaptures: { '1': { name: `${tagPunct}.end.${sfx}` } },
    patterns: [
      ...attrQuotes.map(q => ({ match: `${escapeRegex(q)}[^${escapeForCharClass(q)}${ccTagClose}]*${escapeRegex(q)}`, name: `${quoteScope(q) ?? 'string.quoted.other'}.${sfx}` })),
      { match: `[^\\s${ccTagClose}${quoteCc}]+`, name: `entity.other.attribute-name.${sfx}` },
    ],
  });
  for (const d of m.declarations ?? []) { repository[declarationKey(d)] = declarationRule(d, L); top.push({ include: `#${declarationKey(d)}` }); }

  // Character entities (`&amp;` / `&#169;` / `&#xAB;`) in text and quoted attribute values. Driven by
  // `markup.entity` DATA (prefix / terminator / numeric+hex markers / the name table / scopes) — nothing
  // HTML-specific is baked in. NUMERIC (`#` then digits, or `#x` then hex) → numericScope; NAMED (a name of the
  // table, then the terminator; else the longest name of `unterminated`, without it) → namedScope. The prefix and
  // terminator are the entity punctuation, inside the reference's scope (the whole `&amp;` is the constant, as in VS
  // Code's HTML grammar, whose themes colour the `&` and `;` by it). Anything else (`&bogus;`, a lone `&`) matches
  // nothing → stays plain text. The table is one regex (a trie: shared prefixes written once), in one repository
  // entry that text (`#entities`) and attribute values (`#value-entities`, where `unterminated` has its own
  // follow condition) include. Highlight-only: the lexer/parser still see one text token.
  if (m.entity) {
    const e = m.entity;
    const pfx = escapeRegex(e.prefix), term = escapeRegex(e.terminator);
    const numM = escapeRegex(e.numericMarker), hexM = escapeForCharClass(e.hexMarker);
    const punct = { '1': { name: e.punctuationScope }, '2': { name: e.punctuationScope } };
    repository['entity-numeric'] = { match: `(${pfx})${numM}(?:[${hexM}${hexM.toUpperCase()}][0-9a-fA-F]+|[0-9]+)(${term})`, name: e.numericScope, captures: punct };
    repository['entity-named'] = { match: `(${pfx})${wordsRegex(e.names)}(${term})`, name: e.namedScope, captures: punct };
    const shared = [{ include: '#entity-numeric' }, { include: '#entity-named' }];
    const u = e.unterminated;
    // The longest unterminated name is the reference (atomic: a failed follow condition does not retry a shorter one).
    const bare = (follow: string): TmPattern => ({ match: `(${pfx})(?>${wordsRegex(u!.names)})${follow}`, name: e.namedScope, captures: { '1': punct['1'] } });
    // The table is long to compile, and it stands in every list that holds text: it is read behind the prefix, so a
    // file pays for it at its first `&`, once. The region ends one character on, or where the reference does.
    const atPrefix = (patterns: TmPattern[]): TmPattern => ({ begin: `(?=${pfx})`, end: '(?!\\G)', patterns });
    repository['entities'] = atPrefix([...shared, ...(u ? [bare('')] : [])]);
    if (u) repository['value-entities'] = atPrefix([...shared, bare(`(?!${tokenPatternToRegex(u.notBeforeInValue)})`)]);
    top.push({ include: '#entities' });
  }

  // Raw-text elements (script/style/…): the body is verbatim (CDATA-like), so it is a
  // single embedded region — `<`/`>` inside it never start a tag. The embedded grammar
  // comes from the grammar's embed of the tag (Vue SFC blocks: template→text.html.basic,
  // script→source.js, style→source.css); else the token's own scope. Nothing HTML-specific
  // is baked in — a grammar that wants script→JS declares it (html.ts does). An embed with `lang`
  // selects by a `lang="…"` start-tag attribute → one region per lang (first), then the default.
  // A line that begins with a tag, a comment or a declaration: a start tag still open there is one being typed, and so is an
  // element without tags in it whose text is no other language's (HTML's `<title>`): they end there, and what stands below
  // keeps its colours. (No finished start tag has such a line outside a quoted value, which is a region of its own.)
  const opensLine = [m.comment?.open, ...(m.declarations ?? []).map(d => d.open)].filter((x): x is string => !!x?.startsWith(m.tagOpen)).map(x => x.slice(m.tagOpen.length));
  // (of the name only its first character, where the pattern has one: a class and a repeated class)
  const nameHead = /^(\[(?:\\.|[^\]\\])+\])\[(?:\\.|[^\]\\])+\]\*$/.exec(namePat)?.[1] ?? namePat;
  const tagAtLine = `^(?=\\s*${o}(?:${[`${slash}?${nameHead}`, ...opensLine.filter((x, i) => !opensLine.some((y, j) => x.startsWith(y) && (x !== y || j < i))).map(escapeRegex)].join('|')}))`;
  const ccOpen = escapeForCharClass(m.tagOpen[0]), ccClose = escapeForCharClass(m.tagClose), ccSlash = escapeForCharClass(m.closeMarker ?? '/');
  // The ATTRIBUTE RUN of a start tag matched by one regex (a raw block's `<tag …>`): any char but the
  // tag close or a quote, or a whole quoted value — so a `>` INSIDE a quoted value (`generic="T extends
  // Record<K, V>"`, `data-x="a>b"`) does not end the tag (WHATWG: the attribute-value states consume
  // `>`). An unterminated quote does not match (the tag then has no `>` on this line: the multi-line
  // start-tag rule takes it). Built from `attributeQuotes` (DATA).
  const attrUnit = `(?:[^${ccClose}${quoteCc}]${attrQuotes.map(q => { const e = escapeRegex(q), cc = escapeForCharClass(q); return `|${e}[^${cc}]*${e}`; }).join('')})`;
  const attrRun = `${attrUnit}*`;
  // Capture-embed: the start-tag attributes (`lang="ts"`, …) are re-tokenized by #attribute
  // instead of being lumped; the body is re-tokenized by the embedded grammar.
  // An element's of a page carry `meta.tag`, as the attributes of any other tag do (its body, of the element's own scope, does
  // not). A root block's (Vue's `<script>`) do not: what a template's language injects into the tags of a page would stand there.
  const attrCap = (R: RawSet, sfx: string) => ({ ...(R.region ? { name: `meta.tag.${sfx}` } : {}), patterns: [{ include: '#attribute' }] });
  // An attribute value that is one of `vals`, in every form the attribute syntax gives a value: quoted (the same quote both
  // sides) or unquoted (non-empty, ending at whitespace, the tag close or the line end); `langAttr`: a `lang` attribute's.
  // `alternation`: the values as one alternation whose values sharing a first character share its branch
  // (`text/(?:javascript|jscript)`), so a long list of values stays a short pattern; in the values' order otherwise.
  const alternation = (vals: string[], lit: (s: string) => string): string => {
    const groups = new Map<string, string[]>();
    for (const v of vals) { const k = v.slice(0, 1); groups.set(k, [...groups.get(k) ?? [], v]); }
    return [...groups].map(([k, vs]) => {
      if (!k || vs.length === 1) return vs.map(lit).join('|');
      let n = 1;
      while (vs.every(v => v.length > n && v[n] === vs[0][n])) n++;
      const rest = vs.map(v => v.slice(n)), opt = rest.includes('');
      const inner = alternation(rest.filter(Boolean), lit);
      return `${lit(vs[0].slice(0, n))}${opt ? `(?:${inner})?` : `(?:${inner})`}`;
    }).join('|');
  };
  // A value that is one of `vals` in any quote or none, written once (a value list too long to repeat per quote form): the
  // quotes are not paired, which only a malformed tag (`type="module'`) tells apart.
  const listed = (vals: string[], fold = false) => {
    const q = `[${quoteCc}]`, alt = alternation(vals.filter(Boolean), fold ? caseFoldOnigSource : escapeRegex);
    return `(?:${vals.includes('') ? `${q}${q}|` : ''}${q}?(?:${alt})(?=${q}|[\\s${ccClose}]|$))`;
  };
  const valueIs = (vals: string[]) => {
    const alt = vals.map(escapeRegex).join('|'), bare = vals.filter(Boolean).map(escapeRegex).join('|');
    return `(?:${[...attrQuotes.map(q => `${escapeRegex(q)}(?:${alt})${escapeRegex(q)}`), ...(bare ? [`(?:${bare})(?=[\\s${ccClose}]|$)`] : [])].join('|')})`;
  };
  // The attribute's whole name is `lang`: after white space or the line start, as every attribute-name match here (a word
  // boundary would also hold after `-` or `:`, taking `data-lang` / `:lang` / `xml:lang`).
  const langAttr = (vals: string[]) => `(?<![^\\s])lang\\s*${assign}\\s*${valueIs(vals)}`;
  // A raw tag's DIALECT: a body selected by a start-tag attribute (`sel`, a pattern matched after an attribute run), its
  // language and verdict; `drawn`: its patterns when not the language's grammar (none: a body in no language).
  interface Dialect { key: string; sel: string; language: string; forceClose: boolean; drawn?: TmPattern[] }
  // The body patterns of an EMBEDDING region: the embed, then a pattern that never matches. TextMate drops a
  // begin/end (begin/while) rule whose ONLY pattern is an include it cannot resolve (an editor without the
  // embedded grammar), and then the region does not exist: its start tag falls to a sibling rule (the default
  // embed, the generic tag) and its body to the top level, where a `<` in it starts a tag. With a second
  // pattern the region stays, ends where its `end`/`while` says, and the body is plain text inside it. The
  // region's own `begin` decides what it claims; whether the embedded grammar loads does not.
  const keepRegion: TmPattern = { match: '(?!)' };
  // A raw body CAPTURED up to its close (a body that shares its line with the close: the embed cannot reach across it),
  // drawn by `patterns`. TextMate re-reads a capture from the capture's start with no anchor, so a construct of the embed
  // anchored at the body's start (`\G`, as a region begun after `>` has it: markdown's `(?:^|\G)` heading) would never
  // match. The capture is therefore read through a zero-width region begun at its start: inside it `\G` holds there, and
  // the region and the embed stop at the capture's end, the end of the text the capture is re-read in (`$`). One
  // repository rule per body (the captures of one embed share it).
  const capturedBodies = new Map<string, string>();
  const bodyCapture = (name: string | undefined, patterns: TmPattern[]) => {
    const id = JSON.stringify(patterns);
    let key = capturedBodies.get(id);
    if (!key) {
      // named by what draws the body: the one grammar or rule it includes (`captured-source-css`), nothing
      // (`captured-plain`), or its patterns
      const only = patterns.length === 1 && Object.keys(patterns[0]).length === 1 ? (patterns[0] as { include?: string }).include : undefined;
      key = `captured-${only !== undefined ? keyWord(only) : patterns.length ? keyHash(id) : 'plain'}`;
      if (key in repository) throw new Error(`TextMate repository key '${key}' is taken: a captured body cannot be named`);
      capturedBodies.set(id, key);
      repository[key] = { begin: '(?=[\\s\\S])', end: '$', patterns };
    }
    return { ...(name ? { name } : {}), patterns: [{ include: `#${key}` }] };
  };
  // A set of raw-text rules: `sfx` ends their scopes, `kp` prefixes their repository keys, `out` receives their
  // includes; `fold`: the tag name matches case-insensitively; `selfCloses`: a self-closed start tag opens no body.
  // `region`: the set draws the region's raw-text elements (not the root's own list); `meta`: the scope around an embedded
  // body (set per tag, below); `own`: the patterns of this document's own markup where the set's elements sit (read once
  // every rule is emitted).
  interface RawSet { sfx: string; kp: string; out: { include: string }[]; fold: boolean; selfCloses: boolean; region: boolean; names: TagNameEntry[]; own: () => TmPattern[]; meta?: string }
  // A raw tag's body in this document's own markup (`languageWhen.select` with `markup`): its repository key, the place's
  // markup and the tag's own rules, which that body leaves out (its raw text ends at the first close: no element of the
  // tag is in it, and the tag's close-line rules would take that close). Filled last.
  const ownMarkups: { key: string; R: RawSet; mine: Set<string> }[] = [];
  // A root tag's markup body, for its raw forms: the region's key, the body patterns' key, the lookahead of a
  // `lang` value that makes the body raw, the body's scope. The raw body of such a tag that no dialect selects is in the
  // same language (the embed's `language`), so it is drawn by the same body patterns.
  interface MarkupBody { key: string; body: string; rawLang: string; scope?: string }
  const startTagEnd = (R: RawSet) => `${R.selfCloses ? `(?<!${slash})` : ''}(${c})`;
  const embedPatterns = (embed: string, before: TmPattern[] = []): TmPattern[] => [...before, { include: embed }, keepRegion];
  // The scope of a raw body: its embed's language, inside `meta.embedded.block.<sfx>` for a region element whose body
  // is another language (HTML's <script>/<style>, as VS Code's HTML grammar scopes them; themes colour plain embedded
  // text by it). The root's own blocks (Vue's SFC blocks) are not region elements. A body in this document's own markup
  // (no `embed`: the language of where it sits) has the meta scope only.
  const bodyScope = (R: RawSet, embed: string) => [R.meta, embed].filter(Boolean).join(' ');
  // How a raw body over lines is bounded, whatever the start tag's shape: by the embed's verdict. A well-behaved embed
  // (no construct of it can hold the close: CSS) is a region with a lookahead `end` at `</tag`, so the close's line is
  // drawn by the same embed, in the state the earlier lines left. An embed that can swallow the close mid-line
  // (`forceClose`: JS) is a `begin/while` region: the `while` drops it at a line holding the close (popping any region
  // the embed left open), and that line's content before the close is drawn by a capture of its own.
  // (`\G`: in a list item or a quote of Markdown the outer region's `while` has read the line's start already.)
  const bodyBound = (R: RawSet, closeAhead: string, embed: string, forceClose: boolean, drawn?: TmPattern[], endsAtTag = false): TmPattern => ({
    ...(forceClose ? { while: `(?:^|\\G)(?!.*${closeAhead})${endsAtTag ? `(?!${tagAtLine.slice(4, -1)})` : ''}` } : { end: `(?=${closeAhead})` }),
    ...(bodyScope(R, embed) ? { contentName: bodyScope(R, embed) } : {}),   // a body no language reads and no scope names has none
    patterns: drawn ?? embedPatterns(embed),
  });
  // `drawn`: the patterns that draw the body when this grammar draws its language itself (a markup body), not the
  // embedded grammar.
  const emitRaw = (R: RawSet, key: string, tag: string, embed: string, sel: string | undefined, forceClose: boolean, claimed = '', drawn?: TmPattern[], endsAtTag = false) => {
    const { sOpen, sClose, sName, sfx } = tagScopes(R.sfx, entryOf(R.names, tag, R.fold));
    const cEnd = startTagEnd(R);
    // HTML tag names are CASE-INSENSITIVE; the lexer folds case (`.toLowerCase()`), so the
    // raw-text open/close PATTERNS must match `<SCRIPT>`/`<Script>` too — else the body falls
    // through to the generic #tag rule and the highlighter invents tags inside it (bug). We
    // case-fold the tag literal (`script`→`[Ss](?i:cript)`, `caseFoldOnigSource`: ASCII case only)
    // for every MATCH; repository keys and meta `name`s stay the canonical lowercase `tag`.
    const tagRe = R.fold ? caseFoldOnigSource(tag) : escapeRegex(tag);
    // The `lang` value matcher (`langAttr`) takes each quote on both sides, so a malformed `lang="ts'` is NOT a match,
    // and the unquoted value.
    // The DEFAULT region (no `sel`) must not take a start tag a dialect region claims (`claimed`: every dialect's
    // selector): a dialect region whose grammar the editor lacks is DROPPED by TextMate (its only pattern is an
    // unresolvable include), and the default, whose attribute run accepts anything, would draw that body as the default
    // language. So the default's start tag is guarded by a lookahead for exactly the shapes the dialect regions match
    // (for `lang`: listed values only: no `lang`, an unlisted value or a value naming the default itself keep the
    // default); with no grammar the body is then left plain, like the hand-written Vue grammar's.
    const attrs = sel
      ? `(${attrRun}${sel}${attrRun})`                           // the start tag carries the dialect's attribute value
      : `${claimed ? `(?!${attrRun}${claimed})` : ''}(${attrRun})`;
    const bodyCap = bodyCapture(bodyScope(R, embed), drawn ?? [{ include: embed }]); // capture re-tokenized as the embed
    // (1) single-line `<tag …>BODY</tag` — the start tag, the body and the close's `</tag` on one line; one regex bounds the
    //     body at the first `</tag` the close's `>` follows (so even a mid-construct embed can't escape), body + attrs
    //     re-tokenized via capture-embed. The `>` is on that line or DEFERRED to a later one (HTML allows white space,
    //     line feeds too, between an end tag's name and `>`: textmate/html.tmbundle#97); the region ends at it either way.
    //     A close whose `>` is on its line comes before one whose `>` is deferred (only white space follows that one), so
    //     the first close the lookahead accepts is the first with `>` when there is one. The close must be on the start
    //     tag's line (the `begin/while` (2) owns the open-then-later-lines case). Agnostic: keys on the tag +
    //     `<`/`/`/`>` delimiters only, like every other raw-text rule.
    repository[`${key}-inline`] = {
      name: `meta.${tag}.${sfx}`,
      begin: `(${o})(${tagRe})\\b${attrs}${cEnd}(.*?)(${o}${slash})(${tagRe})(?=\\s*(?:${c}|$))`,
      beginCaptures: {
        '1': { name: sOpen }, '2': { name: sName(2) }, '3': attrCap(R, sfx), '4': { name: sClose },
        '5': bodyCap, '6': { name: sOpen }, '7': { name: sName(7) },
      },
      end: `(${c})`, endCaptures: { '1': { name: sClose } },
    };
    R.out.push({ include: `#${key}-inline` });
    const closeAhead = `${o}${slash}${tagRe}(?:[\\s${ccClose}]|$)`;       // `</tag` then ws / `>` / EOL (a DEFERRED `>` on a later line, tmbundle#97)
    // (2) the body over lines, bounded by the embed's verdict (`bodyBound`). A `forceClose` body is a `begin/while`: the
    //     `while` re-checks each line and DROPS the region (popping any open embedded region) at the first line CONTAINING
    //     `</tag` (anywhere on the line), so the close wins even MID-LINE: after a JS `//` comment (tmbundle#85) or inside a
    //     string, as parse5 / the HTML tokenizer close at the first `</script>` whatever the embedded context; a still-open
    //     region (a trailing `type T =` that would read `</script>` as type arguments) is force-unwound, which a lookahead
    //     `end` cannot do (the innermost open region's patterns are tried before an outer `end`: #5538/#2060, #65/#74). The
    //     `$` alternative of the close test drops a line whose `</tag` has its `>` DEFERRED to a later line (tmbundle#97).
    //     A WELL-BEHAVED body (CSS) is a region with a LOOKAHEAD end: the embed stays active up to `</tag`, so a close line
    //     with content is drawn by THIS region's embed, in its dialect (issue #43) and in the state the earlier lines left;
    //     the `</tag` is left for the host `#tag` rule (the lookahead's ws / `$` alternatives cover a deferred `>`). This is
    //     the hand-written Vue grammar's `multi-line-style-tag-stuff` body shape.
    repository[key] = {
      name: `meta.${tag}.${sfx}`,
      begin: `(${o})(${tagRe})\\b${attrs}${cEnd}`,
      beginCaptures: { '1': { name: sOpen }, '2': { name: sName(2) }, '3': attrCap(R, sfx), '4': { name: sClose } },
      ...bodyBound(R, closeAhead, embed, forceClose, drawn, endsAtTag),
    };
    R.out.push({ include: `#${key}` });
    // (3) a forceClose body's CLOSE LINE with leading content: `BODY</tag>`, the start tag on an earlier line (so not the
    //     `-inline` shape), the line the `while` dropped. BODY is captured up to the close and run through the embed in
    //     ISOLATION, so the embed's greedy line comment / regex / unterminated construct cannot reach across the close.
    //     BODY is taken from the line start, its indentation included, so the embed's line-start constructs (`^`) hold.
    //     BODY needs >= 1 char (a bare close line stays on the force-unwind path) and stops at the tag's first close and at
    //     its start tag, so the rule cannot fire on a one-line `<tag>…</tag>` nor swallow a following block's start tag. The
    //     rule is tried at the start of every line of the document, so it walks the line once and gives nothing back: runs
    //     without a `<`, and a test at each `<`; where the walk stops, the close is there or the line is not this shape. The
    //     close-line rules key on the TAG only (a close line carries no `lang=`): emitted ONCE, on the lang-less call, with
    //     the default embed (monogram#43: per-dialect copies would be dead). A well-behaved body draws its close line itself. The
    //     close's `>` is on the line or DEFERRED to a later one (tmbundle#97), as in (1).
    if (forceClose && sel === undefined) {
      const closeFollows = `(?=\\s*(?:${c}|$))`;
      repository[`${key}-close`] = {
        name: `meta.${tag}.${sfx}`,
        begin: `^((?:[^${ccOpen}\\n]++|(?!${o}(?:${tagRe}\\b|${slash}${tagRe}${closeFollows})).)++)(${o}${slash})(${tagRe})${closeFollows}`,
        beginCaptures: { '1': bodyCap, '2': { name: sOpen }, '3': { name: sName(3) } },
        end: `(${c})`, endCaptures: { '1': { name: sClose } },
      };
      R.out.push({ include: `#${key}-close` });
    }
  };
  // Multi-line START TAG variant — `<script\n  lang="ts"\n>` (force-expand-multiline
  // formatting; vuejs/language-tools#3999). A TextMate `begin` is single-line, so the entries
  // above (which need `>` on the line) can't open a tag whose `>` is on a later line. This is
  // ONE region for the whole element; inside, an attr phase consumes the start tag until a
  // known `lang=` (handed to a per-lang region selected by a line-agnostic LOOKAHEAD) or `>`,
  // then the body, bounded as the single-line path bounds it (`bodyBound`). Mirrors the
  // official grammar's #multi-line-script-tag-stuff. Mutually exclusive with the single-line
  // begin (this requires NO `>` on the opening line), so the single-line path is untouched.
  // `el`: the element the rule draws: its repository key and scope, its tag scopes, the start of its begin (`<` and the name,
  // groups 1 and 2), the name its close tag repeats (`close`: the literal, or `\\2` for an element of any name) and the name
  // pattern the arms inside bound their body at (`inner`: the arms are sub-rules, which cannot read the begin's captures).
  interface MlElement { key: string; name: string; scopes: TagScopes; open: string; close: string; inner: string }
  const emitRawMultiline = (R: RawSet, el: MlElement, defaultEmbed: string, langs: Dialect[], claimed: string, forceClose: boolean, markup?: MarkupBody, defaultDrawn?: TmPattern[], endsAtTag = false) => {
    const { sOpen, sClose, sName } = el.scopes;
    const closeAhead = `${o}${slash}${el.inner}(?:[\\s${ccClose}]|$)`;   // `</tag` then ws / `>` / EOL (a DEFERRED `>` on a later line, tmbundle#97)
    // a start tag that closes itself (`/>`) opens no body where the set says so (the root's blocks): the attr phase takes the
    // `/`, and the element (and a dialect's region) ends right after it. Not at a close tag that follows a `/>`: the element
    // is innermost there when a body of any name ended at another element's close (`<br/></p>`), which is not its end
    const tagEnd = R.selfCloses ? `(${slash}?${c})` : `(${c})`, selfClosed = R.selfCloses ? `|(?<=${slash}${c})(?!${o}${slash})` : '';
    // … and it ends, as every start tag does, at a line that begins with a tag; not at the line that closes the body.
    const unfinished = `|${tagAtLine}(?!.*${closeAhead})`;
    // The body after `>`, bounded at `</tag`. Content on the `>` line that shares it with the close is CAPTURED and run
    // through the embed in isolation (the `-inline` twin), so a construct the embed leaves open there cannot reach across
    // the close: a region's lookahead `end` is not tried while the embed's own region is innermost. A body over lines is
    // the region `bodyBound` gives (an empty body, `></tag`, opens nothing); a forceClose body's `while` drops the close's
    // line, whose content before the close is then captured (the `-close` twin; from the line start, so the embed's `^` holds).
    // `drawn`: the patterns that draw the body when they are not the embed's grammar.
    const content = (embed: string, fc: boolean, drawn?: TmPattern[]): TmPattern[] => [
      { match: `(?<=${c})(.+?)(?=${closeAhead})`, captures: { '1': bodyCapture(bodyScope(R, embed), drawn ?? [{ include: embed }]) } },
      { begin: `(?<=${c})(?!${closeAhead})`, ...bodyBound(R, closeAhead, embed, fc, drawn, endsAtTag) },
      ...(fc ? [{ match: `^(\\s*\\S.*?)(?=${closeAhead})`, captures: { '1': bodyCapture(bodyScope(R, embed), drawn ?? [{ include: embed }]) } }] : []),
    ];
    // the attr phase stops at a dialect's attribute (`claimed`); for a MARKUP body's tag also at a `lang` whose value makes
    // the body raw (the default embed)
    const stop = [claimed, markup?.rawLang ?? ''].filter(Boolean).join('|');
    // the rest of a start tag from where a region began in it: its attributes up to its close
    const startTagRest = (): TmPattern => ({ role: `start tag rest ${el.scopes.sfx}`, ...(R.region ? { name: `meta.tag.${el.scopes.sfx}` } : {}), begin: '\\G', end: `${tagEnd}|${tagAtLine}`, endCaptures: { '1': { name: sClose } }, patterns: [{ include: '#attribute' }] });
    const pats: TmPattern[] = [
      // attr phase: consume the start tag until a recognised `lang=` (left for a lang region) or `>`
      { role: `start tag attributes ${el.scopes.sfx}`, name: `meta.tag.${el.scopes.sfx}`, begin: `\\G${stop ? `(?!${stop})` : ''}`, end: `${stop ? `(?=${stop})|` : ''}${tagEnd}|${tagAtLine}`, endCaptures: { '1': { name: sClose } }, patterns: [{ include: '#attribute' }] },
    ];
    for (const d of langs) {            // per-lang: lookahead-selected (works across lines)
      pats.push({
        begin: `(?=${d.sel})`,
        end: `(?=${closeAhead})${selfClosed}${unfinished}`,
        patterns: [startTagRest(), ...content(d.language, d.forceClose, d.drawn)], patternsRole: `start tag and body ${d.language}`,
      });
    }
    // default (no recognised lang). For a MARKUP body's tag: a `lang` the condition refuses is the raw default, drawn by the
    // markup body's patterns; the start tag's `>` reached without one opens the markup body (one lookahead-`end` region:
    // its nested regions of the tag's own name hold their close tags, so the first close the region meets is its own).
    if (markup) {
      pats.push({ begin: `(?=${markup.rawLang})`, end: `(?=${closeAhead})${selfClosed}${unfinished}`, patterns: [startTagRest(), ...content(defaultEmbed, forceClose, [{ include: `#${markup.body}` }])] });
      pats.push({ begin: `(?<=${c})`, end: `(?=${closeAhead})`, ...(markup.scope ? { contentName: markup.scope } : {}), patterns: [{ include: `#${markup.body}` }] });
    } else pats.push(...content(defaultEmbed, forceClose, defaultDrawn));
    repository[el.key] = {
      name: el.name,
      begin: `${el.open}\\b(?!${attrRun}${c})`,                    // `<tag` with NO `>` (outside quotes) on this line
      beginCaptures: { '1': { name: sOpen }, '2': { name: sName(2) } },
      // the close tag; one whose `>` is not on its line ends the element before it, and the host's tag rule draws it
      end: `(${o}${slash})(${el.close})\\s*(${c})|(?=${o}${slash}${el.close}(?:[\\s${ccClose}]|$))${selfClosed}${unfinished}`,
      endCaptures: { '1': { name: sOpen }, '2': { name: sName(2) }, '3': { name: sClose } },
      patterns: pats,
    };
    R.out.push({ include: `#${el.key}` });
  };
  // The raw-text elements: at the top level the root's own list decides (when declared: Vue's blocks), inside a root
  // tag's markup body the region's list (`rawText`); without a root list the region's list decides everywhere (HTML).
  const regionRaw = m.rawText, rootList = m.rootRawText ?? [];
  const regionShape = { fold: regionRaw?.ignoreCase !== false, selfCloses: regionRaw?.ignoreSelfClose === false };
  // A root block of ANY tag (the root's '*' entry): one begin/end per `lang` value of the '*' embeds, then one for
  // every other start tag, the default (its body: `rawBody`). The tag NAME is captured (group 2) and the close is
  // its BACKREFERENCE (`</\2>`), so a rule is tag-agnostic. Like the lexer, a void name and a self-closed start tag
  // open no block. The start-tag attrs re-tokenize via #attribute; the body is the language's grammar.
  const voids = m.voidTags?.length ? `(?!(?:${m.voidTags.map(v => m.voidTagsExact ? escapeRegex(v) : caseFoldOnigSource(v)).join('|')})(?:[\\s${ccSlash}${ccClose}]|$))` : '';
  // A tag name (with `after` what must follow it at once) where a lookahead reads the rest of the line next: given back a
  // character at a time, it would read the line once per character (`<a<a<a` is ONE name). Taken whole first; only a name
  // that holds a quote or a non-ASCII space, which the rest of a start tag reads otherwise, is then tried shorter.
  const tagNameOnce = (after = '') => `(?>${namePat}${after})|(?=${namePat})(?=[^\\s${ccSlash}${ccClose}"']*+(?![\\t\\n\\f\\r ${ccSlash}${ccClose}]|$))${namePat}${after}`;
  // `not`: the tags whose own rules read this `lang` value (`<script lang="ts">` beside a '*' `ts`). `forceClose`: the
  // block's body ends at its close tag whatever its language leaves open, as a named tag's does (emitRaw's `-inline` and
  // `while` forms, the name a backreference); content before the close on the close's line is then plain, the line names no `lang`.
  const anyBlock = (k: string, lang: string | undefined, scope: string, not: string[] = [], forceClose = false) => nameLooks(rootNames).flatMap(({ ahead, e }) => {
    const key = lookKey(k, e), { sOpen, sClose, sName } = tagScopes(L, e);
    const others = not.length ? `(?!(?:${not.map(escapeRegex).join('|')})(?:[\\s${ccSlash}${ccClose}]|$))` : '';
    const begin = `(${o})${ahead}${voids}${others}(${tagNameOnce('\\b')})${lang === undefined ? '' : `(?=${attrRun}${langAttr([lang])})`}(${attrRun})(?<!${slash})(${c})`;
    const beginCaptures = { '1': { name: sOpen }, '2': { name: sName(2) }, '3': { patterns: [{ include: '#attribute' }] }, '4': { name: sClose } };
    if (forceClose) {
      repository[`${key}-inline`] = {
        name: `meta.block.${L}`,
        begin: `${begin}(.*?)(${o}${slash})(\\2)(?=\\s*(?:${c}|$))`,
        beginCaptures: { ...beginCaptures, '5': bodyCapture(scope, [{ include: scope }]), '6': { name: sOpen }, '7': { name: sName(7) } },
        end: `(${c})`, endCaptures: { '1': { name: sClose } },
      };
      repository[key] = {
        name: `meta.block.${L}`, begin, beginCaptures,
        while: `^(?!.*${o}${slash}\\2(?:[\\s${ccClose}]|$))`, contentName: scope, patterns: embedPatterns(scope),
      };
      return [{ include: `#${key}-inline` }, { include: `#${key}` }];
    }
    repository[key] = {
      name: `meta.block.${L}`,
      begin,
      beginCaptures,
      // the close tag, with the content before it on its line (capture 1, the embed); one whose `>` is not on its line
      // ends the block before it, and the host's tag rule draws it. The end is tried only where the block is the innermost
      // region (the embed at its top level, the state a fresh read of the capture starts in), so the content is drawn as
      // the region would draw it, except that a construct the embed opens before the close on that line (a `{`, a
      // string) cannot reach across it: the block ends at its own close, as the raw text does.
      end: `(.*?)(?:(${o}${slash})(\\2)\\s*(${c})|(?=${o}${slash}\\2(?:[\\s${ccClose}]|$)))`,
      endCaptures: { '1': bodyCapture(scope, [{ include: scope }]), '2': { name: sOpen }, '3': { name: sName(3) }, '4': { name: sClose } },
      contentName: scope,
      patterns: embedPatterns(scope),
    };
    return [{ include: `#${key}` }];
  });
  // A root block of ANY tag whose start tag is across lines (its `>` on a later line), one rule per root name entry: the
  // multi-line rule with the name captured; the element ends at its own close (`\2`), and its `lang` dialects are the '*'
  // embeds'. The arms inside (a dialect's region, the body) are sub-rules, which cannot read the name: they end at the
  // first close tag their embed leaves to them (`</` and a name), and the element's own end decides whether that is its
  // close. A body in a language with no close tag at its top level (JSON, YAML, text) is drawn whole; one in a markup
  // language that meets another element's close at its top level is plain from there to the block's close.
  const anyBlockMultiline = () => {
    const dialects: Dialect[] = anyTagEmbeds(grammar).flatMap(e => Object.entries(e.lang ?? {}).map(([value, language]) => ({ key: value, sel: langAttr([value]), language, forceClose: !!e.forceClose })));
    const forceClose = !!anyTagEmbeds(grammar).find(e => e.language !== undefined)?.forceClose;
    const claimed = dialects.length ? langAttr(dialects.map(d => d.key)) : '';
    nameLooks(rootNames).forEach(({ ahead, e }) => emitRawMultiline(topSet,
      { key: lookKey('any-block-ml', e), name: `meta.block.${L}`, scopes: tagScopes(L, e), open: `(${o})${ahead}${voids}(${namePat})`, close: '\\2', inner: namePat },
      rawBody(any!.token), dialects, claimed, forceClose, undefined, rawDrawn(any!.token)));
  };
  const topSet: RawSet = rootList.length ? { sfx: L, kp: '', out: top, fold: false, selfCloses: true, region: false, names: rootNames, own: () => top } : { sfx: L, kp: '', out: top, ...regionShape, region: true, names: rootNames, own: () => top };
  // The body of a raw tag no embed of its own gives a language: a root block of any tag (the root's '*' entry) has the
  // '*' embed's `language`; else (and without one) the raw token's own scope, in the `begin/while` force-close shape.
  const any = rootList.find(r => r.tags === '*');
  const anyLanguage = anyTagEmbeds(grammar).find(e => e.language !== undefined)?.language;
  const rawBody = (token: string) => (token === any?.token ? anyLanguage : undefined) ?? tokScope(token) ?? '';
  // What draws such a body: the '*' embed's grammar; else nothing (the raw token's scope names no grammar to include).
  const rawDrawn = (token: string): TmPattern[] | undefined => (token === any?.token && anyLanguage !== undefined ? undefined : []);
  // One raw tag's rules in a set: its `lang` dialects first, then the default (`markup`: the tag's markup body, whose
  // rule the caller lists first: it takes the start tag when the root's attribute condition holds; the raw default, a
  // `lang` no dialect selects, is read raw up to the first close but its language is the markup body's: drawn by the body
  // patterns, not by an embedded grammar of the same scope, which the injections would not reach (Vue's
  // `<template lang="ejs">`: the preprocessor's output is the template).
  const emitRawTag = (R0: RawSet, tag: string, token: string, markup?: MarkupBody) => {
    const embed = rawTextEmbed(grammar, token, tag);
    const R: RawSet = { ...R0, meta: R0.region && embed?.language ? `meta.embedded.block.${R0.sfx}` : undefined };
    const language = embed?.language ?? rawBody(token), drawn = embed?.language === undefined ? rawDrawn(token) : undefined;
    // an element whose body is text with references (HTML's title and textarea), and no language's
    const textOnly = !!drawn && !!m.entity?.rawText?.includes(tag.toLowerCase());
    const plain = textOnly ? [...drawn!, { include: '#entities' }] : drawn;
    // Whether a body can swallow the close mid-line (script) or is well-behaved (style): the verdict of the entry that
    // gives the body (`forceClose`; a dialect may be listed by an entry with a verdict of its own). Absent = a
    // lookahead-`end` body whose close line keeps its dialect (issue #43); script opts in to the `while`.
    const forceClose = embed ? !!embed.forceClose : true;
    if (markup && forceClose) throw new Error(`elements.root.rawText: the markup body of <${tag}> needs a lookahead-end raw form for its other \`lang\` values: its embed must not be \`forceClose\` (the force-close drops the body at a line holding ANY close tag)`);
    // The dialects: each `lang` value (selected by `lang="<value>"`); with `languageWhen`, the body in no language (the
    // attribute with a value not listed: HTML's data block; nothing in it can hold the close, and no grammar draws it).
    const dialects: Dialect[] = rawTextDialects(grammar, token, tag).map(d => ({ key: d.value, sel: langAttr([d.value]), language: d.language, forceClose: d.forceClose }));
    // what the default's start tag must not carry: any listed `lang` value (one pattern), or (below) a selector of a
    // `languageWhen` dialect
    const claimed = dialects.length ? langAttr(dialects.map(d => d.key)) : '';
    // `languageWhen.select`: the bodies its value lists select, each a dialect: a named language (the entry's verdict), or
    // this document's own markup (drawn by the place's own rules, `R.own`; a lookahead-end body, as a markup body is)
    const w = embed?.languageWhen, ownKey = `${R.kp}own-markup-${tag}`;
    if (w) {
      const attr = `(?<![^\\s])${w.ignoreCase ? caseFoldOnigSource(w.attribute) : escapeRegex(w.attribute)}\\s*${assign}(?>\\s*)`;
      (w.select ?? []).forEach((s, i) => dialects.push(s.markup
        ? { key: `${w.attribute}-markup`, sel: `${attr}(?=${listed(s.values, w.ignoreCase)})`, language: '', forceClose: false, drawn: [{ include: `#${ownKey}` }] }
        : { key: `${w.attribute}-${i + 1}`, sel: `${attr}(?=${listed(s.values, w.ignoreCase)})`, language: s.language, forceClose }));
      const named = [...w.values, ...(w.select ?? []).flatMap(s => s.values)];
      dialects.push({ key: `${w.attribute}-other`, language: w.other ?? rawBody(token), forceClose: false, drawn: [], sel: `${attr}(?!${listed(named, w.ignoreCase)}|${c}|$)` });
    }
    const notDefault = w ? dialects.map(d => d.sel).join('|') : claimed;   // a tag has `lang` dialects or `languageWhen`, not both
    // dialect regions FIRST (they require their attribute value), default LAST.
    const first = R.out.length;
    for (const d of dialects) emitRaw(R, `${R.kp}raw-${tag}-${d.key}`, tag, d.language, d.sel, d.forceClose, '', d.drawn);
    emitRaw(R, `${R.kp}raw-${tag}`, tag, language, undefined, forceClose, notDefault, markup ? [{ include: `#${markup.body}` }] : plain, textOnly);
    const tagRe = R.fold ? caseFoldOnigSource(tag) : escapeRegex(tag);   // the tag-name pattern (see emitRaw)
    const scopes = tagScopes(R.sfx, entryOf(R.names, tag, R.fold));
    const el: MlElement = { key: `${R.kp}raw-${tag}-ml`, name: `meta.${tag}.${scopes.sfx}`, scopes, open: `(${o})(${tagRe})`, close: tagRe, inner: tagRe };
    emitRawMultiline(R, el, language, dialects, notDefault, forceClose, markup, plain, textOnly);   // multi-line start-tag variant (one per tag, all langs inside)
    if (w?.select?.some(s => s.markup)) ownMarkups.push({ key: ownKey, R, mine: new Set(R.out.slice(first).map(p => p.include)) });
  };
  // A root tag whose body is MARKUP when its attribute condition holds (`root.rawText` with `unlessAttribute`, Vue's
  // `<template>` without `lang`): a region whose content is the BODY patterns below, under the embed's `language` as its
  // scope; it ends at its own close, which nested regions of the same tag name (the tag may occur in the body: the
  // children take any tag) keep from ending it early.
  const markupTags = rootList.flatMap(r => r.unlessAttribute && r.tags !== '*' ? r.tags.map(tag => ({ tag, r })) : []);
  const bodySet: RawSet = { sfx: AL, kp: markupTags.length ? 'body-' : '', out: [], ...regionShape, region: true, names: regionNames, own: () => repository['markup-body'].patterns! };
  const markupRaw: { tag: string; token: string; markup: MarkupBody }[] = [];
  for (const { tag, r } of markupTags) {
    const u = r.unlessAttribute!;
    if (!u.values.includes(null)) throw new Error(`elements.root.rawText: <${tag}>'s unlessAttribute without null (the attribute required) is not rendered by the TextMate grammar`);
    const tagRe = escapeRegex(tag), nameEnd = `(?=[\\s${ccSlash}${ccClose}]|$)`;
    // a value the condition accepts: quoted or (non-empty) unquoted
    const vals = u.values.filter((v): v is string => v !== null);
    const ok = valueIs(vals);
    // the attribute with a value the condition refuses: the body is raw
    const rawLang = `(?<![^\\s])${escapeRegex(u.name)}\\s*${assign}\\s*(?!${ok})`;
    const embed = rawTextEmbed(grammar, r.token, tag);
    const key = `markup-${tag}`, body = 'markup-body', closeAhead = `${o}${slash}${tagRe}(?:[\\s${ccClose}]|$)`;
    const { sOpen, sClose, sName } = tagScopes(L, entryOf(rootNames, tag, false)), N = tagScopes(AL, entryOf(regionNames, tag, false));
    repository[key] = {
      name: rootBlockScope(tag, grammar),
      begin: `(${o})(${tagRe})${nameEnd}(?!${attrRun}${rawLang})(${attrRun})(?<!${slash})(${c})`,
      beginCaptures: { '1': { name: sOpen }, '2': { name: sName(2) }, '3': attrCap(topSet, L), '4': { name: sClose } },
      end: `(?=${closeAhead})`,
      ...(embed?.language ? { contentName: embed.language } : {}),
      patterns: [{ include: `#${body}` }],
    };
    // a nested element of the tag's own name: one level, ending at `/>` or its own close tag. Two regions, so the close's
    // `>` may be on a later line: the inner one holds the start tag and the body and ends at `/>` or by consuming `</tag`
    // (the close is consumed inside the nest: the enclosing region, which ends at a `</tag` lookahead, never sees it); the
    // outer one ends at the next `>` after it (its end is tried after the inner one's begin, which takes the start tag's
    // `>` right after the name: `<tag>`).
    repository[`${key}-nest`] = {
      begin: `(${o})(${tagRe})${nameEnd}`,
      beginCaptures: { '1': { name: N.sOpen }, '2': { name: N.sName(2) } },
      end: `(${slash}?${c})`,
      endCaptures: { '1': { name: N.sClose } },
      applyEndPatternLast: true,
      patterns: [{
        begin: `\\G(?!${slash}${c})`,
        end: `(?=${slash}${c})|(${o}${slash})(${tagRe})(?=[\\s${ccClose}]|$)`,
        endCaptures: { '1': { name: N.sOpen }, '2': { name: N.sName(2) } },
        patterns: [
          { name: `meta.tag.${N.sfx}`, begin: `\\G(?!${slash}?${c})`, end: `(?=${slash}?${c})`, patterns: [{ include: '#attribute' }] },
          { begin: `(${c})`, beginCaptures: { '1': { name: N.sClose } }, end: `(?=${closeAhead})`, patterns: [{ include: `#${body}` }] },
        ],
      }],
    };
    bodySet.out.push({ include: `#${key}-nest` });
    top.push({ include: `#${key}` });
    markupRaw.push({ tag, token: r.token, markup: { key, body, rawLang, scope: embed?.language } });
  }
  // The top level's raw tags in the lexer's order: a root entry naming the tag before the '*' entry. A markup body's
  // rule first (it takes only a start tag the lexer reads as markup), then the '*' entry's `lang` values: they win over
  // a named block's default, which lists no such `lang` (`<script lang="json">`), and leave a tag that lists the value
  // itself, or whose default is that language, to its own rules (`<script lang="ts">`). Then the named blocks' rules: the
  // root's named entries, then every tag a named embed or the region's list names (a '*' block, with a rule of its
  // own name for its embed and close shape). Last, the '*' default: a block no rule above takes.
  const namedBlocks = any ? [...new Set(embedsOf(grammar).flatMap(e => e.token === any.token && Array.isArray(e.tag) ? e.tag : []))] : [];
  for (const e of anyTagEmbeds(grammar)) for (const [lang, scope] of Object.entries(e.lang ?? {})) {
    const own = namedBlocks.filter(tag => rawTextDialects(grammar, any!.token, tag).some(d => d.value === lang) || (e.forceClose && rawTextEmbed(grammar, any!.token, tag)?.language === scope));
    top.push(...anyBlock(`block-${lang}`, lang, scope, own, !!e.forceClose));
  }
  for (const { tag, token, markup } of markupRaw) emitRawTag(topSet, tag, token, markup);
  const topRaw = rootList.length
    ? [...rootList.flatMap(r => r.tags !== '*' && !r.unlessAttribute ? r.tags.map(tag => ({ tag, token: r.token })) : []),
       ...(any ? [...embedsOf(grammar).flatMap(e => e.token === any.token && Array.isArray(e.tag) ? e.tag : []), ...(regionRaw?.tags ?? [])].map(tag => ({ tag, token: any.token })) : [])]
    : (regionRaw?.tags ?? []).map(tag => ({ tag, token: regionRaw!.token }));
  const seen = new Set(markupTags.map(t => t.tag));
  const topRawFrom = top.length;
  for (const { tag, token } of topRaw) if (!seen.has(tag)) { seen.add(tag); emitRawTag(topSet, tag, token); }
  // the region's raw-text elements where its elements are drawn: a markup body's, else (no root list) the top level's
  let regionRawRules = rootList.length ? [] : top.slice(topRawFrom);
  if (any) { top.push(...anyBlock('any-block', undefined, rawBody(any.token))); anyBlockMultiline(); }
  // inside a markup body: the region's raw tags
  if (markupTags.length) {
    const from = bodySet.out.length;
    for (const tag of regionRaw?.tags ?? []) emitRawTag(bodySet, tag, regionRaw!.token);
    regionRawRules = bodySet.out.slice(from);
  }

  // Text tokens of the root text besides the comment (a template's `{{ … }}`): the rule lowering's.
  const ruleParts = markupRulePatterns(grammar, AL, [...(m.comment ? [m.comment.token] : []), ...(m.declarations ?? []).map(d => d.token)], m.entity ? [{ include: m.entity.unterminated ? '#value-entities' : '#entities' }] : valueTokens);
  for (const t of ruleParts.text) { repository[textKey(t.token)] = t.rule as TmPattern; top.push({ include: `#${textKey(t.token)}` }); }
  // the tokens a declaration's body or subset holds that the text does not (XML's `%name;`)
  for (const t of new Set((m.declarations ?? []).flatMap(d => [...d.body?.tokens ?? [], ...d.body?.subset?.tokens ?? []])))
    if (t !== m.comment?.token && !declaresToken(t) && !repository[textKey(t)]) repository[textKey(t)] = markupTokenPattern(grammar, AL, t) as TmPattern;

  // A tag — open `<div …`, close `</div>`, self-close `<br/>`, or void `<br>`, all the
  // same shape: `<` + optional `/` + name, attributes, then optional `/` + `>`. One rule per tag-name entry of the place.
  const tagRules = (key: string, names: TagNameEntry[], sfx: string): { include: string }[] => nameLooks(names).map(({ ahead, e }) => {
    const S = tagScopes(sfx, e), k = lookKey(key, e);
    repository[k] = {
      name: `meta.tag.${S.sfx}`,
      begin: `(${o})(${slash}?)${ahead}(${namePat})`,
      beginCaptures: { '1': { name: S.sOpen }, '2': { name: S.sOpen }, '3': { name: S.sName(3) } },
      end: `(${slash}?)(${c})|${tagAtLine}`,
      endCaptures: { '1': { name: S.sClose }, '2': { name: S.sClose } },
      patterns: [{ include: '#attribute' }],
    };
    return { include: `#${k}` };
  });
  const topTags = tagRules('tag', rootNames, L);
  top.push(...topTags);
  let placeTags = topTags; // the tag rules where the region's elements are drawn (the inert element's continued start tags)
  // The BODY patterns of a root tag's markup body: the markup's own text constructs and tags, under the
  // attribute language's scopes (the body is the inherited markup's elements: Vue's `<template>` holds HTML's).
  if (markupTags.length) {
    // the body's comment: the top level's rule unless it differs (another suffix, the top level's own scope)
    const bodyComment = m.comment && commentRule(commentScope!, AL);
    if (bodyComment && JSON.stringify(bodyComment) !== JSON.stringify(repository['comment'])) repository['body-comment'] = bodyComment;
    // the body's tags: the top level's rules unless they differ (another suffix, the root's own tag names)
    const bodyTags = AL !== L || m.rootTagNames || m.inert ? tagRules('body-tag', regionNames, AL) : topTags;
    placeTags = bodyTags;
    repository['markup-body'] = { patterns: [
      ...(m.comment ? [{ include: repository['body-comment'] ? '#body-comment' : '#comment' }] : []),
      ...(m.declarations ?? []).map(d => {
        // the body's declaration: the top level's rule unless its scopes end with another language
        if (AL === L) return { include: `#${declarationKey(d)}` };
        repository[`body-${declarationKey(d)}`] = declarationRule(d, AL);
        return { include: `#body-${declarationKey(d)}` };
      }),
      ...(m.entity ? [{ include: '#entities' }] : []),
      ...ruleParts.text.map(t => ({ include: `#${textKey(t.token)}` })),
      ...bodySet.out,
      ...bodyTags,
    ] };
  }

  // An INERT element (`elements.inert`, Vue's `v-pre`): a start tag that carries the attribute opens a region that is the
  // plain markup up to the element's own close tag: its tags are the markup's (`entity.name.tag`, in the attribute
  // language, whatever `highlight.tagName` says), their attributes `inert.attributeRule`'s, its text tokens `inert.textTokens`.
  // Every non-void element inside is a region of the same shape, so a close tag ends the element it closes (nested
  // elements of the same name included). The begin reads one line: it finds the attribute on the line of the tag's name;
  // an attribute on a later line of the start tag is found by `inert-continued` below.
  if (m.inert) {
    const I = m.inert;
    const place = markupTags.length ? repository['markup-body'].patterns! : rootList.length ? null : top;
    if (!place) throw new Error('elements.inert: the TextMate grammar draws an inert element where the region\'s elements are drawn: a root tag\'s markup body, or the top level of a grammar without a root raw-text list');
    const S = tagScopes(AL), T = `meta.tag.${S.sfx}`, two = (s: string) => ({ name: `${T} ${s}` });
    const nameStop = `(?=[\\s${ccSlash}${ccClose}]|$)`;
    const attr = `(?<![^\\s])(?:${tokenPatternToRegex(I.attributeName)})(?=[\\s${ccSlash}${ccClose}${escapeForCharClass(m.attributeAssign ?? '=')}]|$)`;
    // the attribute anywhere in the rest of the start tag's line (a quoted value is skipped whole)
    const carries = `(?=${attrUnit}*?${attr})`;
    const alts = (tags: string[], fold: boolean) => tags.map(t => (fold ? caseFoldOnigSource(t) : escapeRegex(t))).join('|');
    const voidAlt = m.voidTags?.length ? alts(m.voidTags, !m.voidTagsExact) : '';
    const notRaw = regionRaw ? `(?!(?:${alts(regionRaw.tags, regionShape.fold)})${nameStop})` : '';
    const notVoid = voidAlt ? `(?!(?:${voidAlt})${nameStop})` : '';
    const closeAhead = `(?=${o}${slash}(?:${namePat}))`;
    const startTag: TmPattern = { role: 'inert start tag', name: T, begin: `\\G(?!${slash}?${c})`, end: `(?=${slash}?${c})`, patterns: [{ include: '#inert-attribute' }] };
    const opens = { '1': two(S.sOpen), '2': two(S.sName(2)) };
    // a void element: its start tag; another: its start tag, then (after its tagClose) its children up to a close tag,
    // which ends it when it is its own (`\2`) and also when it is another's (an element left open ends where its parent does)
    const voidEl = (ahead: string): TmPattern => ({ begin: `(${o})(${voidAlt})${nameStop}${ahead}`, beginCaptures: opens, end: `(${slash}?)(${c})`, endCaptures: { '1': two(S.sClose), '2': two(S.sClose) }, patterns: [startTag] });
    const element = (ahead: string): TmPattern => ({
      begin: `(${o})(${notVoid}${notRaw}${ahead ? `(?:${tagNameOnce()})` : namePat})${ahead}`, beginCaptures: opens,
      end: `(${slash})(${c})|(${o})(${slash})(\\2)(\\s*)(${c})|${closeAhead}`,
      endCaptures: { '1': two(S.sClose), '2': two(S.sClose), '3': two(S.sOpen), '4': two(S.sOpen), '5': two(S.sName(5)), '6': { name: T }, '7': two(S.sClose) },
      patterns: [startTag, { role: 'inert element content', begin: `(${c})`, beginCaptures: { '1': two(S.sClose) }, end: closeAhead, patterns: [{ include: '#inert-children' }] }],
    });
    const scope = I.highlight?.scope !== undefined ? { name: suffixed(I.highlight.scope, L, grammar) } : {};
    repository[INERT_ELEMENT_KEY] = { patterns: [...(voidAlt ? [{ ...scope, ...voidEl(carries) }] : []), { ...scope, ...element(carries) }] };
    // the children: the comment and the text tokens the inert element keeps, entities, the raw-text elements, elements
    const text = I.textTokens.map(t => {
      if (t.token === m.comment?.token) return { include: repository['body-comment'] && place !== top ? '#body-comment' : '#comment' };
      // a declaration (`<!DOCTYPE html>`): the rule the place draws it with
      const d = (m.declarations ?? []).find(x => x.token === t.token);
      if (d) return { include: `#${repository[`body-${declarationKey(d)}`] && place !== top ? 'body-' : ''}${declarationKey(d)}` };
      if (!ruleParts.text.some(x => x.token === t.token)) throw new Error(`elements.inert.textTokens: '${t.token}' is not a text token of the region (elements.textTokens), which the TextMate grammar draws`);
      return { include: `#${textKey(t.token)}` };
    });
    repository['inert-children'] = { patterns: [...text, ...(m.entity ? [{ include: '#entities' }] : []), ...regionRawRules, ...(voidAlt ? [voidEl('')] : []), element('')] };
    repository['inert-attribute'] = { patterns: ruleParts.inertAttribute as TmPattern[] };
    place.unshift({ include: `#${INERT_ELEMENT_KEY}` });
    // The attribute on a LATER line of a start tag (`<div⏎  v-pre⏎>`): inside the tag's region, a region from the start of
    // that line holds the rest of the start tag (plain attributes), then its tagClose and children, and ends at a
    // self-closing `/>` or at the first close tag no child took, the element's own: `</name` drawn as a close tag, its
    // tagClose left to the tag's region, which ends there. The attributes on the lines before stay as drawn. A void
    // element's tag (its own rule, the same scopes) holds only the rest of its start tag. An injection that contributes
    // `{ inert: 'start-tag' }` includes `inert-continued` in a host's start tags.
    const lineCarries = `^(?=${attrUnit}*?${attr})`;
    repository['inert-continued'] = { ...scope, begin: lineCarries,
      end: `(?=${slash}${c})|(${o})(${slash})(${namePat})(\\s*)(?=${c})`, endCaptures: { '1': { name: S.sOpen }, '2': { name: S.sOpen }, '3': { name: S.sName(3) } },
      patterns: [{ begin: `(${c})`, beginCaptures: { '1': { name: S.sClose } }, end: closeAhead, patterns: [{ include: '#inert-children' }] }, { include: '#inert-attribute' }] };
    repository['inert-continued-void'] = { ...scope, begin: lineCarries, end: `(?=${slash}?${c})`, patterns: [{ include: '#inert-attribute' }] };
    for (const { include } of placeTags) {
      const k = include.slice(1), t = repository[k], name = `(${namePat})`;
      // the void twin goes right before its rule: a void name the rule would take gets the same scopes
      // (none for a rule whose name lookahead no void name passes: `(?=[A-Z])` and exact void names)
      const ahead = t.begin!.slice(`(${o})(${slash}?)`.length, -name.length);
      const takesVoid = (() => { try { return m.voidTags!.some(v => new RegExp(`^${ahead}`, m.voidTagsExact ? '' : 'i').test(v)); } catch { return true; } })();
      if (voidAlt && t.begin!.endsWith(name) && takesVoid) {
        repository[`${k}-void`] = { ...t, begin: `${t.begin!.slice(0, -name.length)}(?=(?:${voidAlt})${nameStop})${name}`, patterns: [{ include: '#inert-continued-void' }, ...t.patterns!] };
        place.splice(place.findIndex(p => 'include' in p && p.include === include), 0, { include: `#${k}-void` });
      }
      t.patterns = [{ include: '#inert-continued' }, ...t.patterns!];
    }
  }

  for (const { key, R, mine } of ownMarkups) repository[key] = { patterns: R.own().filter(p => !('include' in p && mine.has(p.include!))) };

  // Attributes inside a tag: the grammar's attribute rules, lowered (tm-rule-lowering).
  repository['attribute'] = { patterns: ruleParts.attribute as TmPattern[] };

  // Injections (manifest.injections): their rule BODIES live in THIS grammar's repository, so the
  // injection files can `include` them as text.html.vue#vue-directives. Repo-only — NOT pushed to
  // `top`, so they fire via injection, not the main parse.
  Object.assign(repository, generateInjections(grammar).repository);

  if (m.entity?.notice) notices.add(m.entity.notice);

  // Repository-key NAMING CONSTRAINT (官方命名「限制器」): same projection as the token-stream path —
  // markup grammars may also declare canonical names (none today), so the path is symmetric.
  applyCanonicalRepoNames(grammar, repository, top);

  return {
    $schema: 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
    name: grammar.displayName ?? grammarName,
    scopeName,
    patterns: top,
    repository,
  };
}

// The grammar's name — its single source of truth (declared via `defineGrammar({ name })`, or set
// by the CLI from the filename for an unnamed grammar).
function nameOf(grammar: Grammar): string {
  return grammar.name;
}

// ─────────────────────────────────────────────────────────────────────────────
//  VS Code `contributes` — the packaging that wires the generated grammars into an editor. Assembled
//  from the grammar's declared `manifest` DATA + what the emitter already knows: the main scopeName,
//  the injections (manifest.injections), and the standard generated filenames (matching cli's
//  naming). It is written as `<name>.contributes.json` for a grammar that declares a manifest, and
//  into the `package.json` of an extension folder (vscode-extension.ts) for every grammar.
// ─────────────────────────────────────────────────────────────────────────────
type ScopePackaging = Pick<ContributesManifest, 'embeddedLanguages' | 'tokenTypes' | 'unbalancedBracketScopes'>;
export interface ContributesSnippet {
  languages: { id: string; aliases?: string[]; extensions?: string[]; filenames?: string[]; filenamePatterns?: string[]; configuration: string }[];
  grammars: ({ language?: string; scopeName: string; path: string; injectTo?: string[] } & ScopePackaging)[];
}
export function generateContributes(grammar: Grammar): ContributesSnippet {
  const man = grammar.manifest;
  const grammarName = nameOf(grammar);
  const scopeName = grammar.scopeName ?? `source.${grammarName}`;
  // What VS Code reads off the entry of the grammar it loads, so every name the grammar answers to
  // (its own and its aliases) carries it.
  const packaging: ScopePackaging = {
    ...(man?.embeddedLanguages ? { embeddedLanguages: man.embeddedLanguages } : {}),
    ...(man?.tokenTypes ? { tokenTypes: man.tokenTypes } : {}),
    ...(man?.unbalancedBracketScopes ? { unbalancedBracketScopes: man.unbalancedBracketScopes } : {}),
  };
  const grammars: ContributesSnippet['grammars'] = [
    { ...(grammar.aliasScopes?.some(a => a.language) ? {} : { language: grammarName }), scopeName, path: `./${grammarName}.tmLanguage.json`, ...packaging },
    // Each injection (thin stub) loads into its declared host grammars (injectTo).
    ...(man?.injections ?? []).map(inj => ({ scopeName: inj.scopeName, path: `./${inj.scopeName}.tmLanguage.json`, injectTo: inj.injectTo })),
    // Alias grammars (e.g. text.html.derivative): re-exports, no injectTo; one of them may be the language's.
    ...(grammar.aliasScopes ?? []).map(a => ({ ...(a.language ? { language: grammarName } : {}), scopeName: a.scope, path: `./${a.file}.tmLanguage.json`, ...packaging })),
  ];
  return {
    // File extensions are declared, never guessed for a grammar with no manifest.
    languages: [{ id: grammarName, ...(grammar.displayName !== undefined ? { aliases: [grammar.displayName] } : {}), ...(man ? { extensions: man.extensions ?? [`.${grammarName}`], ...(man.filenames ? { filenames: man.filenames } : {}), ...(man.filenamePatterns ? { filenamePatterns: man.filenamePatterns } : {}) } : {}), configuration: `./${grammarName}.language-configuration.json` }],
    grammars,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Alias grammar — a thin TextMate grammar that RE-EXPOSES a base grammar under another
//  scopeName by `include`-ing it wholesale. Monogram's `text.html.derivative` is exactly
//  this: the embedded-HTML-fragment scope that Vue/markdown/pug injections target, with the
//  same rules as text.html.basic. (VS Code ships html-derivative as a separate grammar for
//  the same reason; its body is also just the base's rules — for us there is no `invalid`
//  subset to strip, so a whole-grammar include is the faithful equivalent.)
// ─────────────────────────────────────────────────────────────────────────────
export function generateAliasGrammar(grammar: Grammar, aliasScope: string): { information_for_contributors: string[]; $schema: string; scopeName: string; patterns: ({ include: string })[] } {
  return {
    information_for_contributors: contributorsNote(nameOf(grammar)),
    $schema: 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
    scopeName: aliasScope,
    patterns: [{ include: grammar.scopeName ?? `source.${nameOf(grammar)}` }],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Rule-rooted `#expression` derivation
//
//  An expression-only embed (Vue `{{ }}`, directive values) must not treat a STATEMENT
//  keyword at its TOP level as a keyword — `{{ const x }}` / `{{ for(…) }}` / `{{ return x }}`
//  are invalid there. We derive the set of keywords that may appear in an EXPRESSION from
//  the grammar's DECLARED expression rule (`grammar.expressionRule` — gen-textmate stays agnostic,
//  it reads a ref, it doesn't know "Expr"), then build a `#expression` repository entry =
//  the top-level patterns with statement-starters removed and mixed keyword groups narrowed
//  to their expression members. Nested blocks (`{ }`) re-enter `$self`, so a statement INSIDE
//  a function/arrow body in an expression still highlights — only the top level is filtered.
// ─────────────────────────────────────────────────────────────────────────────

/** The leading keyword alternation a pattern is anchored on (`\b(const)…`, `\b(in|for|…)…`),
 *  or null if it doesn't start by matching a keyword (lexical / operator / member-access). */
function leadingKeywordAnchors(re: string | undefined): string[] | null {
  if (!re) return null;
  const m = re.match(/^\\b\(([A-Za-z][A-Za-z0-9_$|]*)\)/);
  return m ? m[1].split('|') : null;
}

/** Build a `#expression` repository entry from the final top-level pattern order: drop the
 *  includes anchored solely on statement keywords, narrow mixed keyword groups to their
 *  expression members, keep everything lexical/operator. Mutates `repository` (adds the
 *  `#expression` entry + any `#expr-*` narrowed-group copies). */
function deriveExpressionEntry(grammar: Grammar, orderedPatterns: { include: string }[], repository: Record<string, TmPattern>): void {
  const exprKw = highlightFacts(grammar).expressionKeywords;
  const exprPatterns: { include: string }[] = [];
  for (const { include } of orderedPatterns) {
    const key = include.slice(1);
    const entry = repository[key];
    const anchors = entry ? leadingKeywordAnchors(entry.begin ?? entry.match) : null;
    if (!entry || !anchors) { exprPatterns.push({ include }); continue; }  // lexical / operator / access → expression-level
    const kept = anchors.filter(a => exprKw.has(a));
    if (kept.length === 0) continue;                                       // pure statement-starter → drop
    if (kept.length === anchors.length) { exprPatterns.push({ include }); continue; }
    // MIXED keyword group (e.g. `in|for|while|…`) → narrow to its expression members. Only
    // safe for a plain match+name group (no begin/captures keyed to the alternation order).
    if (entry.match && !entry.begin && !entry.captures) {
      const narrowed = entry.match.replace(/^(\\b)\(([A-Za-z][A-Za-z0-9_$|]*)\)/, `$1(${kept.join('|')})`);
      if (narrowed !== entry.match) { repository[`expr-${key}`] = { ...entry, match: narrowed }; exprPatterns.push({ include: `#expr-${key}` }); continue; }
    }
    exprPatterns.push({ include });  // couldn't narrow safely → keep (conservative)
  }
  // A nested `{ }` (arrow/bare block) must re-enter the FULL grammar so statements INSIDE an
  // expression still highlight — `{{ (() => { const x = 1 })() }}`. #code-block re-includes
  // $self; without it an arrow body inherits #expression's top-level filtering and a statement
  // there would be dropped. (Function expressions already re-enter via #function-declaration.)
  // Put it first so a block `{` beats the bare-curly punctuation match.
  if (repository['code-block']) exprPatterns.unshift({ include: '#code-block' });
  repository['expression'] = { patterns: exprPatterns };
}

// Rewrite every `#oldKey` repository reference (in `include`, at any depth: nested `patterns`
// and `captures`/`beginCaptures`/`endCaptures`, since a capture IS a rule) to `#newKey`, per a
// rename map. `$self` and any non-`#` include (cross-grammar `source.x#key`) are left untouched.
// Pure string substitution on the reference NAME — no `match`/`begin`/`name` is read or changed.
function rewriteRepoRefs(node: unknown, rename: Map<string, string>): void {
  if (Array.isArray(node)) { for (const n of node) rewriteRepoRefs(n, rename); return; }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (typeof obj.include === 'string' && obj.include.startsWith('#')) {
    const to = rename.get(obj.include.slice(1));
    if (to !== undefined) obj.include = `#${to}`;
  }
  for (const k of ['patterns', 'captures', 'beginCaptures', 'endCaptures'] as const) {
    const v = obj[k];
    if (v && typeof v === 'object') {
      if (Array.isArray(v)) rewriteRepoRefs(v, rename);
      else for (const cap of Object.values(v as Record<string, unknown>)) rewriteRepoRefs(cap, rename);
    }
  }
}

// The repository-key NAMING CONSTRAINT ("限制器"): the grammar may declare `canonicalRepoNames`,
// a DATA map { OFFICIAL repo KEY NAME → the structural key(s) gen-textmate derived for the SAME construct }.
// For Monogram's source.ts to be a repository-level DROP-IN, the official NAMES that external grammars
// `#include` (`source.ts#type`, `#qstring-double`, `#comment`, …) must be the names Monogram NATIVELY
// emits. After the repository is built under structural names, this projects each structural identity
// through the constraint so the canonical official name is produced DIRECTLY:
//   • STRING value → 1:1 construct: RENAME the structural key to the official name and REWRITE every
//     `#…` reference to it (in the repository AND the top-level patterns). The structural name is gone
//     — there is ONE key, natively named (NOT a structural key + an additive alias).
//   • ARRAY value → a UNION the official grammar itself expresses as a `{patterns:[…]}` wrapper
//     (e.g. `#comment`, `#return-type`); Monogram derives the members as separate keys, so no single
//     rename carries the name. SYNTHESISE the wrapper `{patterns:[{include:#member}…]}` under the
//     official name. Members keep their structural names (referenced elsewhere) but are resolved
//     through the 1:1 renames first, so a renamed member is included by its FINAL name.
// An official name that already names a real Monogram key (e.g. `namespace-declaration`, `expression`)
// is LEFT ALONE — never clobbered. Purely a NAMING projection (no pattern bytes change), so emitted
// tokenization is byte-identical. The NAMES are language DATA in the grammar definition; gen-textmate only
// looks them up + substitutes, so the engine stays language-agnostic (a grammar declaring none is
// unaffected — the agnostic-test grammars declare none, so no TS names leak into the engine).
function applyCanonicalRepoNames(
  grammar: Grammar,
  repository: Record<string, TmPattern>,
  topPatterns: { include: string }[],
): void {
  const map = grammar.canonicalRepoNames;
  if (!map) return;

  // Pass 1 — collect the 1:1 renames (string values) into oldStructural → officialName, skipping any
  // whose source is missing or whose TARGET name already names a real key (don't clobber it).
  const rename = new Map<string, string>();
  for (const [official, source] of Object.entries(map)) {
    if (typeof source !== 'string') continue;
    if (!(source in repository)) continue;           // structural key not derived for this language
    if (official !== source && official in repository) continue;  // target name already taken — leave alone
    rename.set(source, official);
  }

  // Apply the renames: move each repository entry to its official key, then rewrite EVERY reference
  // (repository entries + top-level patterns) from the old structural name to the official one.
  for (const [from, to] of rename) {
    if (from === to) continue;
    repository[to] = repository[from];
    delete repository[from];
  }
  for (const entry of Object.values(repository)) rewriteRepoRefs(entry, rename);
  rewriteRepoRefs(topPatterns, rename);

  // Pass 2 — synthesise the UNION wrapper keys (array values). Members are resolved through the
  // renames from pass 1 (a member that was itself renamed is included by its final official name).
  for (const [official, source] of Object.entries(map)) {
    if (!Array.isArray(source)) continue;
    if (official in repository) continue;            // already a real key — never clobber
    const patterns = source
      .filter(m => repository[rename.get(m) ?? m])   // keep only members that exist post-rename
      .map(m => ({ include: `#${rename.get(m) ?? m}` }));
    if (patterns.length) repository[official] = { patterns };
  }
}

// Each rule once: a rule, or a pattern list of two or more rules, that the grammar has in two or more places goes into
// the repository once and every place includes it; a place equal to a repository entry includes that entry. Its key is
// what the rule itself says and nothing else (`sharedKey`): the scope it gives, or the rule it includes, and letters for
// its whole text where its producer named no role: a key with a role stays when its members change. An include of a repository rule is that rule in its place, so
// tokenization is unchanged. Largest saving first, while a repeat's include makes the file smaller (in lines and in
// bytes): a short rule stays written where it is when its include would be as long.
function shareRepeatedRules(tm: TmGrammar, roles = new Map<string, string>()): TmGrammar {
  const out: TmGrammar = JSON.parse(JSON.stringify(tm));   // no list or rule is shared by reference between places
  const repo = out.repository;
  type Rule = TmPattern | { include: string };
  const lines = (x: unknown) => JSON.stringify(x, null, 1).split('\n').length;
  const bytes = (x: unknown) => JSON.stringify(x).length;
  const includeOf = (key: string) => ({ include: `#${key}` });
  // The text of a rule or list with every shared rule written out again (what it was before any sharing), and its key.
  const whole = new Map<string, Rule[]>();
  const expand = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(expand);
    if (!x || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'patterns' && Array.isArray(v) ? (v as Rule[]).flatMap(r => {
      const inc = Object.keys(r).length === 1 ? (r as { include?: string }).include : undefined;
      const w = inc?.startsWith('#') ? whole.get(inc.slice(1)) : undefined;
      return w === undefined ? [expand(r)] : w;
    }) : expand(v)]));
  };
  // The roles the producers gave (`role` on a rule, `patternsRole` on the holder of a pattern list), by the text of the
  // rule or list without them, and taken out of the grammar: of several roles for one text, the first in order. `roles`:
  // the ones an earlier pass took out.
  const takeRoles = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(takeRoles); return; }
    if (!x || typeof x !== 'object') return;
    const o = x as { role?: string; patternsRole?: string; runRole?: string; patterns?: unknown };
    Object.values(o).forEach(takeRoles);
    const { role, patternsRole, runRole } = o;
    delete o.role; delete o.patternsRole; delete o.runRole;
    const say = (text: string, r: string | undefined) => { if (r !== undefined && (roles.get(text) ?? r) >= r) roles.set(text, r); };
    say(JSON.stringify(o), role);
    if (Array.isArray(o.patterns)) say(JSON.stringify(o.patterns), patternsRole);
    say(`run ${JSON.stringify(o)}`, runRole);
  };
  takeRoles(out);
  const own = tm.scopeName.split('.');
  // a scope as a key part: without the grammar's own ending, the filler words and, of three or more parts, the first
  // (`punctuation.definition.tag.end.html` in text.html.vue: `tag-end-html`; `entity.other.attribute-name.html.vue`:
  // `attribute-name`; `source.js`: `source-js`)
  const scopeWord = (scope: string): string => {
    const parts = scope.split(' ').pop()!.split('.');
    for (let n = own.length - 1; n > 0; n--) if (parts.length > n && own.slice(-n).every((o, i) => parts[parts.length - n + i] === o)) { parts.length -= n; break; }
    const words = parts.filter(x => x !== 'definition' && x !== 'other');
    return keyWord((words.length > 2 ? words.slice(1) : words).join('-'));
  };
  const firstOf = (x: unknown, pick: (o: Record<string, unknown>) => string | undefined): string | undefined => {
    if (Array.isArray(x)) { for (const v of x) { const r = firstOf(v, pick); if (r !== undefined) return r; } return undefined; }
    if (!x || typeof x !== 'object') return undefined;
    return pick(x as Record<string, unknown>) ?? firstOf(Object.values(x), pick);
  };
  const sharedKey = (x: Rule | Rule[]): { key: string; whole: Rule | Rule[] } => {
    const w = (Array.isArray(x) ? (expand({ patterns: x }) as { patterns: Rule[] }).patterns : expand(x)) as Rule | Rule[], text = JSON.stringify(w);
    // what its producer said it is: the key, with letters only when another rule was said to be the same thing
    const role = roles.get(text);
    if (role !== undefined && !(keyWord(role) in repo)) return { key: keyWord(role), whole: w };
    const scope = firstOf(w, o => (typeof o.name === 'string' ? o.name : typeof o.contentName === 'string' ? o.contentName : undefined));
    const include = scope === undefined ? firstOf(w, o => (typeof o.include === 'string' ? o.include : undefined)) : undefined;
    const says = role !== undefined ? keyWord(role) : `${scope !== undefined ? scopeWord(scope) : include !== undefined ? keyWord(include) : 'rule'}${Array.isArray(x) ? '-list' : ''}`;
    for (let n = 4; ; n++) {
      const key = `${says}-${keyHash(text, n)}`;
      if (!(key in repo)) return { key, whole: w };
      if (n > 6) throw new Error(`TextMate repository key '${key}' is taken: a shared rule cannot be named`);
    }
  };
  for (;;) {
    // every rule of a pattern list (a bare include excepted) and every pattern list of two or more rules, by its text
    const rules = new Map<string, { at: [Rule[], number][] }>();
    const lists = new Map<string, { at: { patterns?: Rule[] }[] }>();
    const walk = (x: unknown): void => {
      if (Array.isArray(x)) { for (const v of x) walk(v); return; }
      if (!x || typeof x !== 'object') return;
      const o = x as { patterns?: Rule[] };
      if (Array.isArray(o.patterns)) {
        o.patterns.forEach((r, i) => {
          if (Object.keys(r).length === 1 && 'include' in r) return;
          const k = JSON.stringify(r), e = rules.get(k) ?? { at: [] };
          e.at.push([o.patterns!, i]); rules.set(k, e);
        });
        if (o.patterns.length > 1) { const k = JSON.stringify(o.patterns), e = lists.get(k) ?? { at: [] }; e.at.push(o); lists.set(k, e); }
      }
      for (const v of Object.values(o)) walk(v);
    };
    walk(out);
    const entries = new Map(Object.entries(repo).map(([k, v]) => [JSON.stringify(v), k]));
    let best: { lines: number; bytes: number; apply: () => void } | undefined;
    const consider = (dl: number, db: number, apply: () => void) => {
      if (dl > 0 && db > 0 && (!best || dl > best.lines || (dl === best.lines && db > best.bytes))) best = { lines: dl, bytes: db, apply };
    };
    for (const [k, { at }] of rules) {
      const existing = entries.get(k), rule = JSON.parse(k) as TmPattern, l = lines(rule), b = bytes(rule);
      if (existing) {
        // a repository entry already is this rule: every place includes it
        const inc = includeOf(existing);
        consider(at.length * (l - lines(inc)), at.length * (b - bytes(inc)), () => at.forEach(([list, i]) => list[i] = inc));
      } else if (at.length > 1) {
        const { key, whole: w } = sharedKey(rule), inc = includeOf(key);
        consider(at.length * (l - lines(inc)) - l, at.length * (b - bytes(inc)) - b - key.length - 3,
          () => { repo[key] = rule; whole.set(key, [w as Rule]); at.forEach(([list, i]) => list[i] = inc); });
      }
    }
    for (const [k, { at }] of lists) {
      if (at.length < 2) continue;
      const list = JSON.parse(k) as Rule[], entry = { patterns: list }, { key, whole: w } = sharedKey(list), inc = [includeOf(key)];
      consider(at.length * (lines(list) - lines(inc)) - lines(entry), at.length * (bytes(list) - bytes(inc)) - bytes(entry) - key.length - 3,
        () => { repo[key] = entry; whole.set(key, w as Rule[]); at.forEach(o => o.patterns = inc.map(x => ({ ...x }))); });
    }
    if (!best) {
      // a rule that includes others is asked by this text for the run it belongs to (join-match-rules.ts)
      for (const entry of Object.values(repo)) {
        const run = roles.get(`run ${JSON.stringify(expand(entry))}`);
        if (run !== undefined) roles.set(`run ${JSON.stringify(entry)}`, run);
      }
      return out;
    }
    best.apply();
  }
}

// Followed by `text`, for the end of a pattern. The group after the lookahead never matches; it is there for Oniguruma, which
// looks for a text the pattern needs before it tries the pattern, but only where the text is no last lookahead. With it a
// line without `text` costs one search for `text` and not a try at every word: 1% of the search work of a large file.
const aheadOnLine = (text: string): string => `(?=${escapeRegex(text)})(?:(?!)${escapeRegex(text)})?`;

// A token that is another token with a condition after it (YAML: a mapping key is a plain scalar followed by `:`) becomes
// one rule with it. As two rules, the first reads the text, does not find what must follow and fails; Oniguruma then looks
// for it from the next character, and so on to the end of the line, where the second rule had matched at the first
// character all along. On a line over 1,000 characters, where vscode-oniguruma searches each rule by itself, that costs the
// square of the line. As one rule, `(key)|(plain)`, the search ends at the first character either matches at.
// The rule holds, in the order of the list and each in its own capture with its own scope, the two tokens and every token
// between them that can start where the second can (they are tried before it); it stands where the first stood. The rules
// between that start with other characters stay where they are; where one is not known to, the list keeps its rules.
// Its key names its tokens in order: `key-or-num-or-plain`.
function joinConditionedTokens(grammar: Grammar, repository: Record<string, TmPattern>, topPatterns: { include: string }[], leadsOf: Map<string, string>): void {
  const tokenOf = new Map(grammar.tokens.map(t => [t.name.toLowerCase(), t]));
  const flat = (key: string) => { const r = repository[key]; return r?.match !== undefined && r.name !== undefined && r.captures === undefined && tokenOf.has(key); };
  const starts = (key: string, code: number | undefined): boolean => {
    const leads = leadsOf.get(key), tok = tokenOf.get(key);
    return leads !== undefined ? code !== undefined && leads.includes(String.fromCharCode(code)) : tok === undefined || tokenPatternCanStartWith(tok.pattern, code) || (tok.blockPattern !== undefined && tokenPatternCanStartWith(tok.blockPattern, code));
  };
  const codes = [undefined, ...Array.from({ length: 128 }, (_, i) => i)];
  const meet = (a: string, b: string) => codes.some(c => starts(a, c) && starts(b, c));
  const pairs = grammar.tokens.flatMap(a => {
    const body = tokenPatternPrefixBeforeTrailingLookahead(a)?.body;
    return body === undefined ? [] : grammar.tokens.filter(b => b !== a && tokenPatternEqualsPattern(b, body)).map(b => [a.name.toLowerCase(), b.name.toLowerCase()] as const);
  }).filter(([a, b]) => flat(a) && flat(b) && repository[a].match!.startsWith(repository[b].match!));
  if (!pairs.length) return;
  const replaced = new Set<string>();
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(visit); return; }
    if (!x || typeof x !== 'object') return;
    Object.values(x).forEach(visit);
    const o = x as { patterns?: { include?: string }[] };
    if (Array.isArray(o.patterns)) join(o.patterns);
  };
  const join = (list: { include?: string }[]): void => {
    for (const [a, b] of pairs) {
      const at = list.findIndex(p => p.include === `#${a}`), end = list.findIndex(p => p.include === `#${b}`);
      if (at < 0 || end < at) continue;
      const between = list.slice(at, end + 1).map(p => p.include?.slice(1) ?? ''), members = between.filter(k => k === a || k === b || (flat(k) && meet(k, b)));
      if (between.some((k, i) => !members.includes(k) && between.slice(i).some(m => members.includes(m) && meet(k, m)))) continue;
      const key = members.join('-or-');
      repository[key] ??= { match: members.map(m => `(${repository[m].match})`).join('|'), captures: Object.fromEntries(members.map((m, i) => [String(i + 1), { name: repository[m].name! }])) };
      list.splice(at, end + 1 - at, { include: `#${key}` }, ...between.filter(k => !members.includes(k)).map(k => ({ include: `#${k}` })));
      members.forEach(m => replaced.add(m));
    }
  };
  visit(Object.values(repository));
  join(topPatterns);
  // a token's own rule that no list includes any more
  const left = JSON.stringify([repository, topPatterns]);
  for (const k of replaced) if (!left.includes(`"#${k}"`)) delete repository[k];
}

// What the TextMate renderer declines, per grammar (src/editor/highlighters.ts reads it): filled by
// generateTmLanguage.
const tmRefusalsOf = new WeakMap<Grammar, HighlighterRefusal[]>();
export function textmateRefusals(of: Grammar): HighlighterRefusal[] {
  const grammar = highlightedGrammar(of);
  if (!tmRefusalsOf.has(grammar)) generateTmLanguage(grammar);
  return tmRefusalsOf.get(grammar) ?? [];
}

// Whether a markup TextMate grammar draws the comments of its top level as the entry rule's: the comment token is a direct
// item of that rule (the file's top-level text is the entry rule's), and the flat TextMate grammar's top level holds only
// the entry rule's text, which it does when every root tag opens a block (an `elements.root.rawText` entry with
// `tags: '*'`, as `root.highlight.tagName` needs).
function drawsTopComment(grammar: Grammar): boolean {
  const m = markupOf(grammar), entry = findEntryRule(grammar), token = m?.comment?.token;
  if (token === undefined || !(m!.rootRawText ?? []).some(r => r.tags === '*')) return false;
  const direct = (x: RuleExpr): boolean => {
    switch (x.type) {
      case 'seq': case 'alt': return x.items.some(direct);
      case 'group': case 'quantifier': return direct(x.body);
      case 'ref': return x.name === token;
      default: return false;
    }
  };
  const body = grammar.rules.find(r => r.name === entry)?.body;
  return !!body && direct(body);
}
// The `contextualScopes` entry a markup TextMate grammar draws on the comments of its top level: the comment token within
// the entry rule alone.
function topCommentEntry(grammar: Grammar): ContextualScope | undefined {
  if (!drawsTopComment(grammar)) return undefined;
  const entry = findEntryRule(grammar), token = markupOf(grammar)!.comment!.token;
  return (grammar.contextualScopes ?? []).find(e => 'token' in e && e.token === token && e.within.length === 1 && e.within[0] === entry);
}

// The TextMate grammar: `generateTmRules`, with the match rules that stand together in its lists joined into one: every run
// of a list where the grammar then is no larger, else the rules that stand together in every list.
export function generateTmLanguage(grammar: Grammar): TmGrammar {
  const roles = new Map<string, string>(), rules = shareRepeatedRules(finishedRules(grammar), roles), exported = new Set(Object.keys(highlightedGrammar(grammar).canonicalRepoNames ?? {}));
  const joined = (whole: boolean) => shareRepeatedRules(joinMatchRules(rules, exported, whole, r => roles.get(`run ${JSON.stringify(r)}`)), roles), bytes = (tm: TmGrammar) => JSON.stringify(tm).length;
  const whole = joined(true);
  return bytes(whole) <= bytes(rules) ? whole : joined(false);
}

// The TextMate grammar with every rule by itself, under its own key: what a check of the rules reads.
export function generateTmRules(grammar: Grammar): TmGrammar {
  return shareRepeatedRules(finishedRules(grammar));
}

// A grammar's rules under its header: whoever puts material of others into the rules says so in `notices`.
function finishedRules(of: Grammar): TmGrammar {
  const notices = new Set<NoticeId>(), grammar = highlightedGrammar(of);
  const rules = drawnRules(grammar, notices);
  bracedLineSeparators(rules);
  return { information_for_contributors: contributorsNote(nameOf(grammar), notices), ...rules };
}

function drawnRules(grammar: Grammar, notices: Set<NoticeId>): TmRules {
  // Honour the grammar's DECLARED scopeName (e.g. source.ts) and derive every scope's
  // language suffix from it (ts / js / tsx) instead of the raw grammar name
  // (typescript / …). Themes key on `keyword.control.ts`, not `…​.typescript`, so this
  // is what makes the derived grammar a drop-in for the official one. The raw name is
  // kept only for the display `name` field below.
  const grammarName = nameOf(grammar);
  const scopeName = grammar.scopeName ?? `source.${grammarName}`;
  // Markup languages (HTML/Vue) derive a region-based grammar, not the token-stream one.
  if (markupOf(grammar)) {
    // The rule context is read in the lowered attribute rules (tm-rule-lowering) and nowhere else.
    const lowered = loweredRules(grammar);
    const topComment = topCommentEntry(grammar);
    tmRefusalsOf.set(grammar, (grammar.contextualScopes ?? []).filter(e => e !== topComment && !e.within.every(r => lowered.has(r)))
      .map(e => contextualScopeRefusal(e, 'the markup TextMate grammar reads rule context only in attribute rules and on a comment of the entry rule')));
    return generateMarkupTm(grammar, grammarName, scopeName, notices);
  }
  const langName = scopeName.replace(/^source\./, '');
  const repository = table<TmPattern>();
  const topPatterns: { include: string }[] = [];
  let decorated: { include: string } | undefined;   // a decorator with its arguments, in a language that has types
  // repository key of a keyword pattern → repository key of the token pattern it must precede.
  const keywordBeforeToken = new Map<string, string>();

  const facts = highlightFacts(grammar);
  const { scopeOverrides } = grammar;

  // ── Shared values ──
  // THE identifier token: prefer the one the grammar explicitly flags as the
  // identifier (`identifier: true`), the same token the parser's lexer uses for
  // its Unicode-identifier fallback. Falling back to the first `variable.other`-
  // classified token is unsafe when a grammar declares OTHER unrecognised
  // punctuation tokens (e.g. JSX's `/>` / `</`, which also classify as
  // `variable.other` and would otherwise be mistaken for the identifier pattern,
  // corrupting every ident-derived pattern).
  // The fallback (a token whose PATTERN classifies as variable.other) also requires the token's
  // RESOLVED scope to be variable.other — else a grammar with no identifier token (YAML) picks the
  // first punctuation token whose pattern is unrecognised (e.g. `---`, classified variable.other),
  // mis-tagging it as the identifier and appending `.readwrite` to its real scope. An explicitly
  // scoped token (entity.other.document, variable.other.alias, …) is excluded; a true bare
  // identifier (JS `Ident`, no explicit scope) still qualifies.
  const { identToken } = facts;
  // Widen the identifier pattern so non-ASCII names (`Ω`, Cyrillic `А`) are scoped,
  // matching the parser lexer's Unicode fallback. This widened form is used only in
  // TextMate (Oniguruma) output, never by the lexer.
  const identPattern = identToken ? unicodeWidenIdentPattern(tokenPatternSource(identToken), grammar) : '[a-zA-Z_]\\w*';

  // Contextual operator keywords (e.g. `as`/`keyof`/`is`/`satisfies`/`infer`):
  // operators (highlight-facts) that double as identifiers, so they are a
  // keyword ONLY in operator position — followed by whitespace then an operand.
  const contextualOps = facts.contextualOperatorKeywords;
  const operandStart = buildOperandStartClass(grammar, identToken);
  // Where a name begins: `\\b` is no start for one whose first character is no word character (`$x`).
  const nameStart = `(?<![\\w${identExtraClass(identToken)}])`;
  const nameEnd = `(?!${identClass(grammar)})`;
  // A name where nothing else can stand: far cheaper to compile than the identifier's own pattern.
  const nameChars = `a-zA-Z0-9_${identExtraClass(identToken)}${unicodeIdentClasses(grammar).cont && '\\x{80}-\\x{10FFFF}'}`, wholeName = `[${nameChars}]++`;
  // … also one written with an escape (`\\u0061b`), as the identifier's own pattern has them (`\\u`).
  const escapes = [...new Set(identPattern.match(/\\\\[a-zA-Z]/g))].join('|');
  const escapedName = `(?![0-9])${escapes ? `(?:${wholeName}|(?=${escapes}))(?:(?:${escapes})\\{?[0-9A-Fa-f]++\\}?[${nameChars}]*+)*+` : wholeName}`;
  // … and no member of what stands before it (`.default`), which `...` is not
  const noMember = '(?:(?<=\\.\\.\\.)|(?<!\\.))';
  // A name, or in its place one of `words` (highlight-facts' ScopedWords), which keeps its own scope:
  // the regex, and its captures from group `at` on (`size` of them).
  const nameOr = (words: ScopedWords | undefined, nameScope: string, at: number, wordAhead = '', name = identPattern) => ({
    source: words ? `(?:(${words.words.map(escapeRegex).join('|')})${nameEnd}${wordAhead}|(${name}))` : `(${name})`,
    captures: { ...words ? { [String(at)]: { name: `${words.scope}.${langName}` } } : {}, [String(words ? at + 1 : at)]: { name: nameScope } },
    size: words ? 2 : 1,
  });
  // A constant's word (`undefined`, `NaN`), or a name the rules do not know (`arguments`), is a member's name
  // like any other where one is declared: `NaN() {}`, and the field `NaN = 1`. (A key, `{ NaN: 1 }`, is read
  // before any word, by object-key.)
  // - Before a `(` always: none of them is called.
  // - A field's `=` is told by what stands before: a list's separator or bracket, the line's indentation,
  //   or a modifier (`static NaN = 1`).
  // The words are looked for first, so that no other word pays for the rest, and that stands once for all of
  // them. `\s` and `\w` stand in no class: there each writes out its Unicode ranges, which made this one
  // question a fifth of what the JavaScript grammar costs to compile.
  const constantAbstains = (scope: string, words: string[]): boolean =>
    !!facts.clauseKeys && words.every(w => /^\w+$/.test(w)) && (scope.startsWith('constant.language') || words.every(w => facts.builtinNames.has(w)));
  const constantMatch = (groups: string[][]): string => {
    const words = groups.map(g => g.join('|')), list = `[${facts.clauseKeys!.inList.filter(b => !b.endsWith('\\s')).join('')}]`;
    const noField = `(?:(?<=\\S|\\S\\s)(?<!${list}|${list}\\s)(?<!\\w\\s)|(?!\\w++\\s*=(?![=>])))`;
    return `\\b(?=(?:${words.join('|')})\\b)${noField}(?:${words.map(w => `(${w})`).join('|')})(?!\\s*\\()`;
  };
  // A name whose spelling says what it is (`MAX_SIZE`: TokenDecl.spelled), as the member after a `.` and as a value.
  // As a value it is told from a name that is only listed or declared: a list of names in braces (an import's, an
  // object's shorthand: `{ A }`, `{ A, b }`, and one on a line of its own) and a field (`static A = 1`).
  const spelled = identToken?.spelled, spelling = spelled && tokenPatternSource({ pattern: spelled.pattern }), spelledName = spelling && `${spelling}(?![${nameChars}])`;
  const memberOf = (group: string, n: number): { match: string; captures: Record<string, { name: string }> } => ({
    match: spelledName ? `(?:(${spelledName})|(${group}))` : `(${group})`,
    captures: { ...spelledName ? { [n]: { name: `${spelled!.scope}.property.${langName}` } } : {}, [spelledName ? n + 1 : n]: { name: `variable.other.property.${langName}` } },
  });
  // the name of a class's member, private ones included (`#a`)
  const memberName = `${facts.privateFields ? '#?' : ''}${escapedName}`;
  // Keyword iff followed by whitespace + an operand, OR at end of line (the
  // operand continues on the next line — a cast/operator split across lines,
  // e.g. `x as\n  Foo`). `const as = 1` / `as()` / `as.x` still fall through
  // to `variable` (next char is `=` / `(` / `.`, none start an operand and
  // none is end-of-line).
  const ctxOpGuard = `(?=\\s+${operandStart}|\\s*$)`;

  // Guard for a contextual LOOP-connector keyword (`of`): like ctxOpGuard, but the
  // iterable can also sit DIRECTLY after the keyword (no space) when it starts with
  // a non-identifier char — `for(x of[1])`, `for(x of(a))`, `for(x of/re/.exec())`
  // (a word-boundary already prevents an identifier iterable from fusing: `ofx`).
  // So the keyword fires on `\s+`+operand, EOL, or an optional-space non-identifier
  // operand opener (brackets / string-template delimiters / `-` / a regex `/`). It
  // still falls through to `variable` before `=`,`;`,`,`,`)`,`.`,`:` (`const of=1`,
  // an `of` binding name / iterable). Derived from the grammar — no hardcoded chars.
  const loopConnectors = facts.loopConnectorKeywords;
  const loopConnOpeners = facts.loopConnectorOpeners;
  const loopConnClass = [...loopConnOpeners].map(escapeForCharClass).join('');
  // Right before such an opener, or last on its line, the word is a name of its own (`of(1)`, `return of(1)`) unless a binding
  // stands before it: a name that is no keyword an operand follows, or a pattern's bracket.
  const loopGuard = (kw: string): string => {
    const k = escapeRegex(kw), operand = facts.regexLiteral?.preceedingKeywords ?? [];
    return loopConnClass ? `(?:(?=\\s+${operandStart})|(?=\\s*(?:$|[${loopConnClass}]))(?<=[)\\]}]${k}|[${nameChars})\\]}]\\s${k})${operand.length ? `(?<!${operand.map(w => `[^.]\\b${escapeRegex(w)}\\s${k}`).join('|')})` : ''})` : ctxOpGuard;
  };

  // Behind a bracket, a separator, an operator or a word a value follows no operand stands: a word that needs one is a
  // name there (`f(as)`, `x = as[0]`, `return as`). Asked once the word is found.
  // (`a.default as B`: behind a `.` the word before it is a member's name)
  const noOperandBefore = (words: string[], texts = '([{=,?:&|^~%'): string => {
    const operand = facts.regexLiteral?.preceedingKeywords ?? [], at = `[${escapeForCharClass(texts)}]`;
    return words.length ? `(?<!${words.map(escapeRegex).flatMap(w => [`${at}${w}`, `${at}\\s${w}`, ...allLiterals.has('=>') ? [`=>\\s${w}`] : [], ...operand.filter(o => !words.includes(o)).map(o => `[^.]\\b${escapeRegex(o)}\\s${w}`)]).join('|')})` : '';
  };

  // … and so is one with a sign behind it that no type begins with (`as,`, `as)`, `as.b`).
  const noTypeSigns = facts.typeBody ? [...new Set([...facts.allLiterals].filter(l => l && !isKeywordLiteral(l)).map(l => l[0]!))].filter(c => !facts.typeBody!.starts.some(l => l[0] === c)
    && !facts.commentOpeners.some(o => o[0] === c) && !/["'`#@$\w\\]/.test(c)) : [];
  const infixGuard = (words: string[]): string => `${noOperandBefore(words)}${words.length && noTypeSigns.length ? `(?!\\s*[${escapeForCharClass(noTypeSigns.join(''))}])` : ''}`;

  // Accessibility-style modifiers (`public`/`private`/`protected`/…) that also
  // double as identifiers / property names. They are scoped `storage.modifier`
  // ONLY in true modifier position — followed by whitespace then a member /
  // binding start: a spread `...`, `[` (computed member / array binding), `*`
  // (generator), `#` (private field), a string/number-literal member name, or
  // an identifier-start char (the member name, or the next modifier). Anything
  // else (`public = 1`, `public;`, `[public]`, `private[key]`, `x = private`)
  // falls through to the surrounding identifier scoping. The flat unconditional
  // match would otherwise mis-paint every such identifier use as a modifier.
  const contextualModifiers = facts.contextualAccessibilityModifiers;
  // Member/binding/block-start char class — the runtime mirror of the FOLLOW
  // test in findContextualAccessibilityModifiers (memberStart): identifier-start
  // (letters + the Ident token's non-\w extras like `$`) plus `[ * # @ { " '` and
  // a digit, with the spread `...` handled separately. Must stay in sync with
  // that predicate: a modifier is guarded iff EVERY follower begins here, so the
  // lookahead has to accept every such follower (`static {` block, `public ...`
  // rest, `public [e]` computed, `private #x`, the next modifier / member name).
  const modifierGuard = `(?=\\s+(?:\\.\\.\\.|[[:alpha:]_${identExtraClass(identToken)}\\[*#@{"'0-9]))`;

  // ── 1. Detect angle bracket ambiguity ──
  const angleBracket = facts.angleBracket;
  const angleBracketExclude = new Set(angleBracket ? ['<', '>'] : []);
  // The grammar's DECLARED element region (`elements`), normalised (src/editor/region-view.ts) —
  // read here (ahead of its own section below) so its close-tag token (`</`) can bound the
  // depth-independent generic-arrow end-confirm in jsxDisambigDelims. Null without a region.
  const view = regionView(grammar);
  // The `.tsx` generic-arrow ⇄ JSX-tag disambiguation building-blocks, derived ONCE
  // from the grammar's declarations (generic `<`/`>`, the `sep` `,`, the `string`
  // quotes, the JSX close-tag) and SHARED by both sides so they can't drift:
  // #arrow-type-parameters' positive begin guard (below) and its inverse — the
  // carve-out appended to the JSX expression-start trigger in generateElementPatterns.
  // Built only when `<…>` is a generic delimiter; null for a plain JS `.jsx` grammar
  // (no generics).
  const angleDisambig = angleBracket
    ? jsxDisambigDelims(grammar, identPattern, angleBracket.separator, facts.arrowParamDelims, angleBracket.innerRuleName, view?.closeTagText ?? null)
    : null;

  // What follows a called name: `(`, `?.(` or a tagged template, or type arguments and `(`; and before any of them the mark
  // that only a value has behind it (`a.b!(c)`).
  const calleeMark = (facts.regexLiteral?.postfixAmbiguousChars ?? []).map(c => `${escapeRegex(c)}?`).join('');
  const { access: callAccess, quotes: tagQuotes } = facts.callMarks;
  const callStart = `${callAccess.length ? `(?:(?:${callAccess.map(escapeRegex).join('|')})\\s*)?` : ''}\\(${tagQuotes.map(q => `|${escapeRegex(q)}`).join('')}`;
  // (a comment may stand between: `gql /* GraphQL */ \`…\``, `from /* a */ 'b'`)
  const aComment = (() => {   // (a comment whose begin only says more than another's, `/**` beside `/*`, is that one)
    const all = facts.regexLiteral?.blockComments ?? [], own = all.filter(c => !all.some(o => o !== c && o.end === c.end && c.begin.startsWith(o.begin))).map(c => `${c.begin}.*?${c.end}`);
    return own.length > 1 ? `(?:${own.join('|')})` : own[0] ?? '';
  })();
  const overComment = `\\s*${aComment && `(?:${aComment}\\s*)?`}`;
  // (for a name alone: a member with a comment behind it, `a.b /* c */ (d)`, is not worth the pattern in every rule of members)
  const overCommentAhead = aComment ? `(?=\\s*${aComment}\\s*(?:${callStart}))|` : '';
  let callAhead = `(?=${calleeMark}\\s*${tagQuotes.length ? `(?:${callStart})` : callStart})`;
  if (angleBracket) {
    const { patterns, callee, text, quotes } = generateAngleBracketPatterns(angleBracket, grammar, langName, identPattern, identToken, l => getScope(scopeOverrides, l));
    callAhead = calleeMark ? `(?=${calleeMark}(?:\\s*(?:${callStart})|${callee}))` : `(?=\\s*(?:${callStart})|${callee})`;
    for (const [key, pattern] of Object.entries(patterns)) {
      repository[key] = pattern;
    }
    // Prefix type-assertion (cast) `<Type>expr` — only if the grammar has a
    // `'<' <typeRef> '>' <operand>` alternative. Added BEFORE the generic-call
    // layers: the cast's `<` is at expression-start (negative ident lookbehind),
    // mutually exclusive with generic-call's ident lookbehind, but it must beat
    // the flat #comparison fallback so the inner type reaches #type-inner.
    const castTypeRule = facts.angleBracketCast;
    if (castTypeRule) {
      repository['type-cast'] = generateTypeCastPattern(langName, operandStart, facts.regexLiteral?.preceedingKeywords ?? [], text, quotes);
      topPatterns.push({ include: '#type-cast' });
    }
    // Add disambiguation layers to top patterns (order matters!)
    topPatterns.push({ include: '#generic-call' });
    topPatterns.push({ include: '#generic-call-multiline' });
    // comparison is added later in the ordering pass
  }

  // ── 1a. Emit the element region's patterns ──
  // Emitted only when the grammar declares an element region (`elements`); a grammar without
  // one gets no element layer, whatever its tokens or rules. The region's own tokens (text,
  // close tag, self-close, tag tokens, raw-text bodies) are lexed only inside the region, so
  // they get no flat token match in Section 2: the element patterns scope them.
  const regionOwnedTokens = view?.ownTokens ?? new Set<string>();
  const elementTriggerKeys = new Map<string, number>();
  // A region that ends at a closing bracket (a template literal's interpolation, an element region's
  // hole, a parameter's default value) ends at bracket depth 0: a bracket inside it (`${f({ a: 1 })}`,
  // `x = f(a, b)`) must not end it at its own closer. The bracket pair of a closer (a
  // `punctuation.bracket.*` scope naming exactly two literals, the pairs Monarch's `brackets` read; else
  // the bracket the rules write with that closer) becomes a region nested in itself, listed before
  // `$self`; no pair, no region.
  const nestedBracketKeys = new Map<string, string>();
  const arrowParamIncludes: { include: string }[] = facts.parenArrowParams ? [{ include: '#arrow-function-params-alone' }, { include: '#arrow-function-params-below' }, { include: '#arrow-function-params' }] : [];
  // (in a bracket, and in a value that ends with its line, a `(` is held up to its `)` whatever stands below it)
  const heldParamIncludes: { include: string }[] = facts.parenArrowParams ? [{ include: '#held-params-alone' }, { include: '#held-params-below' }, { include: '#arrow-function-params' }] : [];
  const nestedBracket = (close: string): { include: string }[] => {
    let key = nestedBracketKeys.get(close);
    if (!key) {
      const pair = [...byScopeLiterals(scopeOverrides)].find(([sc, lits]) => sc.startsWith('punctuation.bracket.') && lits.length === 2 && lits[1] === close);
      const [plain, kind] = ({ ')': ['(', 'round'], ']': ['[', 'square'], '}': ['{', 'curly'] } as Record<string, string[]>)[close] ?? [];
      const open = pair ? pair[1][0] : plain;
      if (open === undefined || !facts.allLiterals.has(open)) return [];
      const scope = pair ? pair[0] : getScope(scopeOverrides, open) ?? 'punctuation';
      key = `nested-brackets-${pair ? scope.slice('punctuation.bracket.'.length) : kind}`;
      nestedBracketKeys.set(close, key);
      repository[key] = {
        begin: escapeRegex(open),
        beginCaptures: { '0': { name: `${scope}.${langName}` } },
        // (no element of a list holds a `;` outside a bracket of its own: one never closed ends there)
        end: `${escapeRegex(close)}${close === ']' && facts.allLiterals.has(';') ? '|(?=;)' : ''}`,
        endCaptures: { '0': { name: `${scope}.${langName}` } },
        // (an arrow function's parameter list opens with a bracket of its own: tried first)
        patterns: [...open === facts.arrowParamDelims?.open ? heldParamIncludes : [], { include: `#${key}` }, ...close === ']' ? [')', '}'].flatMap(nestedBracket) : [], { include: '$self' }],
      };
    }
    return [{ include: `#${key}` }];
  };
  if (view) {
    // The grammar's comment repo keys (derived, not hardcoded) so a `//` / `/* */`
    // comment is recognised inside an open tag — legal between attributes (#585).
    const elPatterns = generateElementPatterns(langName, identPattern, view, grammar, angleDisambig, facts.commentRepoKeys, facts.blockCommentMatchers, nestedBracket);
    for (const [key, pattern] of Object.entries(elPatterns)) repository[key] = pattern;
    // The disambiguated, expression-position triggers go at the very top (before
    // #generic-call / #comparison): a `<` at expression-start with a tag-shaped
    // lookahead is an element, never a comparison/generic (those follow a value operand).
    const key = `${view.name}-element-in-expression`;
    topPatterns.push({ include: `#${key}` });
    elementTriggerKeys.set(key, -5.5);
  }

  // ── 1b. Detect regex literal disambiguation ──
  const regexInfo = facts.regexLiteral;
  if (regexInfo) {
    const rlPatterns = generateRegexLiteralPatterns(regexInfo, langName);
    notices.add('typescript-tmlanguage');
    for (const [key, pattern] of Object.entries(rlPatterns)) {
      repository[key] = pattern;
    }
    if (rlPatterns['regex-literal-prefix-ops']) topPatterns.push({ include: '#regex-literal-prefix-ops' });
    topPatterns.push({ include: '#regex-literal' });
  }

  // ── 2. Token patterns ──
  // Comment repository keys, collected in declaration order, so type contexts
  // (a multiline generic arg list spans several lines) can re-include them —
  // the official grammar allows a comment anywhere a type may appear.
  const commentIncludeKeys = facts.commentRepoKeys;
  const commentList = () => ({ patterns: commentIncludeKeys.map(k => ({ include: `#${k}` })), patternsRole: 'only comments' });
  // Repository keys of the grammar's STRING- and NUMBER-family literal tokens,
  // collected in declaration order as their repo entries are built below. These
  // are the leaf literals that can appear inside a TYPE expression (a literal
  // type — `type X = "foo" | 1`, a generic arg `Foo<"a">`, a literal param-type
  // annotation), so the type-context regions (#type-inner et al.) re-include them
  // to KEEP the string/number scope instead of letting the literal fall through
  // to the region's own `meta.type.*` name. The classification is the same
  // scope-family test the token loop already uses, so the set is fully derived
  // from the grammar's own token scopes — no hardcoded `"`/digit literals.
  // ── Contextual token-scope overrides (grammar.contextualScopes, highlight-only) ──
  // Token T carries scope S within rule R. The FLAT grammar approximates rule context with its
  // derived CONSTRUCT regions — call-argument lists and lineComment continuation brackets —
  // where these override rules are tried before the token's flat rule; top-level occurrences
  // keep the token's declared scope. (tree-sitter consumes the same declaration exactly, as
  // `(rule (token) @capture)` queries.)
  // A literal entry matches the literal's text. A KEYWORD's place is told by its neighbours instead
  // (highlight-facts' scopedPlaces), wherever a rule draws it.
  const ctxKeyOf = (entry: ContextualScope, i: number) => `ctx-scope-${i}-${'literal' in entry ? 'literal' : entry.token.toLowerCase()}`;
  const scopedPlaces = facts.scopedPlaces;
  const ctxOverrideIncludes = (grammar.contextualScopes ?? []).map((entry, i) => {
    if (scopedPlaces.some(w => w.entry === entry)) return null;
    const target = 'token' in entry ? grammar.tokens.find((t) => t.name === entry.token) : undefined;
    const match = 'literal' in entry ? escapeRegex(entry.literal)
      : target ? tokenPatternSource(target) : null;
    if (match === null) return null;
    const ctxKey = ctxKeyOf(entry, i);
    repository[ctxKey] ??= { match, name: `${entry.scope}.${langName}` };
    return { include: `#${ctxKey}` };
  }).filter((x): x is { include: string } => !!x);

  const literalLiteralKeys: string[] = [];
  const templateKeys = new Set<string>();
  const literalTokenNames = new Set<string>();
  const rememberLiteralKey = (scope: string, repoKey: string, tokName?: string) => {
    if (scope.startsWith('string.') || scope.startsWith('constant.numeric')) {
      literalLiteralKeys.push(repoKey);
      if (tokName) literalTokenNames.add(tokName);
    }
  };
  for (const tok of grammar.tokens) {
    // Skip @regex tokens — handled by regex literal disambiguation above
    if (tok.flags.includes('regex')) continue;
    // Skip the element region's own tokens (`/>`, `</`, the text, the tag tokens): lexed only
    // inside the region, scoped by the element patterns, never a flat token match.
    if (regionOwnedTokens.has(tok.name)) continue;
    // A token the lexer makes from indentation has no text to match: a rule for it is tried at every place and never holds.
    if (tokenPatternIsNever(tok)) continue;

    const classified = tokenRole(tok);
    const scope = classified.scope;  // the @scope override wins inside tokenRole
    const isBlock = classified.isBlock;
    const key = tok.name.toLowerCase();

    if (scope === 'string.quoted.other.template') {
      const tmplEscape = tokenEscapePatternSource(tok) ?? '\\\\.';
      const tmplDelimChar = escapeRegex(tok.template?.open ?? tokenPatternLiteralPrefix(tok) ?? '`');
      const tmplPatterns: (TmPattern | { include: string })[] = [
        { match: tmplEscape, name: `constant.character.escape.${langName}` },
      ];
      if (tok.template) {
        // A hole is code: it stands in no string, so the string's scope is on each piece of the text (the quotes, the
        // escapes and the hole's own signs with it) and not on the region. (The signs have a region name of their own, which a
        // grammar may name as its readers' themes know it: `textmateScopes`.) (A theme that gives `string` a colour and
        // `meta.embedded` none would draw the hole's signs as text.)
        const { interpOpen, interpClose } = tok.template, text = `${scope}.${langName}`, code = `meta.embedded.expression.${langName}`, sign = `meta.embedded.expression.sign.${langName}`;
        const opener = escapeRegex(interpOpen), stops = [...new Set([tok.template.open[0], '\\', interpOpen[0]])].map(escapeForCharClass).join('');
        const run = `(?:[^${stops}]++|(?!${opener})${escapeRegex(interpOpen[0])})++`, escape: TmPattern = { match: tmplEscape, name: `constant.character.escape.${langName}` };
        repository[key] = {
          // (the opening quote and the end of a hole take the text behind them along: a match of its own costs a scan)
          begin: `(${tmplDelimChar})(${run})?+`,
          beginCaptures: { '1': { name: `${text} punctuation.definition.string.template.begin.${langName}` }, '2': { name: text } },
          end: tmplDelimChar,
          endCaptures: { '0': { name: `${text} punctuation.definition.string.template.end.${langName}` } },
          patterns: [
            { match: tmplEscape, name: `${text} constant.character.escape.${langName}` },
            {
              begin: opener,
              beginCaptures: { '0': { name: `${text} ${sign} punctuation.definition.template-expression.begin.${langName}` } },
              end: `(${escapeRegex(interpClose)})(${run})?+`,
              endCaptures: { '1': { name: `${text} ${sign} punctuation.definition.template-expression.end.${langName}` }, '2': { name: text } },
              contentName: code,
              patterns: [...nestedBracket(interpClose), { include: '$self' }],
            },
            // (a text that ends in its line behind an escape, or a `\\` that begins none; one that goes on below is a region, so that no
            // line of it is asked for twice)
            { match: `${run}(?=[${stops}])|\\\\`, name: text },
            { role: 'template body', begin: run, end: `(?=${tmplDelimChar}|${opener})`, name: text, patterns: [escape] },
          ],
        };
        templateKeys.add(key);
        // The hole and the escape by themselves, for the grammar that gives them a name (canonicalRepoNames): another grammar
        // draws a template of its own with them. Inside the string the end of a hole takes the text behind it along; here that
        // text is the other grammar's.
        const named = new Set(Object.values(grammar.canonicalRepoNames ?? {}).flat());
        if (named.has(`${key}-hole`)) repository[`${key}-hole`] = {
          begin: opener, beginCaptures: { '0': { name: `${text} ${sign} punctuation.definition.template-expression.begin.${langName}` } },
          end: escapeRegex(interpClose), endCaptures: { '0': { name: `${text} ${sign} punctuation.definition.template-expression.end.${langName}` } },
          contentName: code, patterns: [...nestedBracket(interpClose), { include: '$self' }],
        };
        if (named.has(`${key}-escape`)) repository[`${key}-escape`] = escape;
      } else repository[key] = {
        name: `${scope}.${langName}`,
        begin: tmplDelimChar,
        beginCaptures: { '0': { name: `punctuation.definition.string.template.begin.${langName}` } },
        end: tmplDelimChar,
        endCaptures: { '0': { name: `punctuation.definition.string.template.end.${langName}` } },
        patterns: tmplPatterns,
      };
      topPatterns.push({ include: `#${key}` });

    } else if (tokenPatternLineRun(tok) && scope.startsWith('string.')) {
      // A value that runs to the end of its line and past it where a `\` takes the line break: a region, since a rule's
      // match ends with the line. The escape consumes the break, so the end (`before the break`) is not seen there.
      const { open, stops, escape, quotes } = tokenPatternLineRun(tok)!;
      const escapes = (source: string, run = 'string escape'): TmPattern[] => [
        { role: `${run} sequence`, runRole: run, match: source, name: `constant.character.escape.${langName}` },
        { role: `${run} invalid`, runRole: run, match: '\\\\.', name: `invalid.illegal.constant.character.escape.${langName}` },
      ];
      const lineEnd = '\\r?\\n';
      repository[key] = {
        begin: escapeRegex(open),
        beginCaptures: { '0': { name: `punctuation.separator.key-value.${langName}` } },
        end: `(?=${stops.length ? `[${stops.map(escapeForCharClass).join('')}]|` : ''}${lineEnd})`,
        contentName: `${scope}.${langName}`,
        patterns: [...escapes(escape), ...quotes.map((q): TmPattern => ({
          name: `${quoteScope(q.delim) ?? scope}.${langName}`,
          begin: escapeRegex(q.delim),
          beginCaptures: { '0': { name: `punctuation.definition.string.begin.${langName}` } },
          end: `${escapeRegex(q.delim)}|(?=${lineEnd})`,
          endCaptures: { '0': { name: `punctuation.definition.string.end.${langName}` } },
          patterns: escapes(q.escape, 'quoted string escape'),
        }))],
      };
      topPatterns.push({ include: `#${key}` });

    } else if (tokenEscapePatternSource(tok) && scope.startsWith('string.')) {
      // String with escape sequences: generate begin/end for each delimiter
      const escapePat: TmPattern = { role: 'string escape sequence', runRole: 'string escape', match: tokenEscapePatternSource(tok)!, name: `constant.character.escape.${langName}` };
      // Highlight-only interpolation regions (e.g. env-spec `${…}` / `$(…)`): each becomes a nested
      // begin/end region — the same shape a template literal's hole gets. `begin`/`end` are
      // author-supplied regex SOURCES (not literals), so they are NOT re-escaped here.
      const interpPats: TmPattern[] = (tok.interpolation ?? []).map((interp) => {
        const p: TmPattern = { begin: escapeRegex(interp.begin), end: escapeRegex(interp.end), patterns: [{ include: interp.include ?? '$self' }] };
        if (interp.beginScope) p.beginCaptures = { '0': { name: `${interp.beginScope}.${langName}` } };
        if (interp.endScope) p.endCaptures = { '0': { name: `${interp.endScope}.${langName}` } };
        if (interp.contentScope) p.name = `${interp.contentScope}.${langName}`;
        return p;
      });
      // A string left open ends with its line, but for one whose `\` may take the line break (`"a \`): a pattern takes both, and
      // two of them as a pair (`"a \\` ends with its line).
      const whole = new RegExp(`^(?:${tokenPatternSource(tok)})$`), goesOn = tokenPatternStringDelimiters(tok).some(q => whole.test(`${q}a\\\nb${q}`)), lineEnd = goesOn ? '(?<!\\n)$' : '$';
      const stringPats: (TmPattern | { include: string })[] = [escapePat, ...interpPats, ...goesOn ? [{ role: 'string line continuation', runRole: 'string escape', match: '\\\\[\\\\\\n]' }] : []];
      const delimiters: [string, string][] = [];
      // Drive the delimiter scope off the EXTRACTED delimiter generically: `"`/`'` keep their
      // canonical scopes; any other delimiter (e.g. a backtick string) takes the token's own scope
      // instead of the old loop's `"`-fallback (which mis-delimited backtick strings).
      const scopeForDelim = (d: string) => quoteScope(d) ?? scope;
      for (const delim of tokenPatternStringDelimiters(tok)) {
        delimiters.push([delim, scopeForDelim(delim)]);
      }
      if (delimiters.length === 0) delimiters.push(['"', scope]); // fallback: no delimiter extractable

      if (delimiters.length === 1) {
        const [delim, delimScope] = delimiters[0];
        repository[key] = {
          name: `${delimScope}.${langName}`,
          begin: escapeRegex(delim),
          beginCaptures: { '0': { name: `punctuation.definition.string.begin.${langName}` } },
          end: `${escapeRegex(delim)}|${lineEnd}`,
          endCaptures: { '0': { name: `punctuation.definition.string.end.${langName}` } },
          patterns: stringPats,
        };
        topPatterns.push({ include: `#${key}` });
        rememberLiteralKey(delimScope, key, tok.name);
      } else {
        // Multiple delimiters: generate separate entries
        for (const [delim, delimScope] of delimiters) {
          const subKey = delim === '"' ? `${key}-double` : `${key}-single`;
          repository[subKey] = {
            name: `${delimScope}.${langName}`,
            begin: escapeRegex(delim),
            beginCaptures: { '0': { name: `punctuation.definition.string.begin.${langName}` } },
            end: `${escapeRegex(delim)}|${lineEnd}`,
            endCaptures: { '0': { name: `punctuation.definition.string.end.${langName}` } },
            patterns: stringPats,
          };
          topPatterns.push({ include: `#${subKey}` });
          rememberLiteralKey(delimScope, subKey, tok.name);
        }
      }

    } else if (tok.string && scope.startsWith('string.') && tokenPatternQuoteDelimAndEscape(tok)) {
      // A quote-delimited string token that carries NO @escape declaration (e.g. YAML's
      // double/single-quoted scalars). A flat `match` is line-bounded, but such a string can
      // legally span newlines (a YAML flow scalar folds across lines). Emit a begin/end REGION
      // — which naturally spans lines — deriving the delimiter and the in-string escape SHAPE
      // (`\.` backslash-escape vs a doubled delimiter like `''`) straight from the token regex.
      // JS/TS strings declare an @escape and take the escapePattern branch above, so they are
      // untouched; this fires only for the otherwise-flat quoted-string token.
      const { delim, escape } = tokenPatternQuoteDelimAndEscape(tok)!;
      const isDoubledDelim = escape === escapeRegex(delim) + escapeRegex(delim);
      // A BACKSLASH-based escape string (e.g. YAML double-quoted): the valid escapes are scoped
      // constant.character.escape; any OTHER `\.` is an INVALID escape and must still be highlighted
      // (monogram#12 #5 — `"quoted \' scalar"`: `\'` is not a valid YAML escape but must not read as
      // plain string content). The invalid catch is listed AFTER the valid pattern (same start → the
      // valid escape wins the tie; only an unrecognised `\.` falls to it). NOT added for a doubled-
      // delimiter escape (`''`), where a lone `\` is literal content, not an escape.
      const escapePatterns: TmPattern[] = [{ match: escape, name: `constant.character.escape.${langName}` }];
      if (!isDoubledDelim) escapePatterns.push({ match: '\\\\.', name: `invalid.illegal.constant.character.escape.${langName}` });
      const region: TmPattern = {
        name: `${scope}.${langName}`,
        begin: escapeRegex(delim),
        beginCaptures: { '0': { name: `punctuation.definition.string.begin.${langName}` } },
        end: escapeRegex(delim),
        endCaptures: { '0': { name: `punctuation.definition.string.end.${langName}` } },
        patterns: escapePatterns,
      };
      // A doubled-delimiter escape (`''`) shares its first char with the region's `end`, so the
      // escape pattern must be tried BEFORE the end (else `'a''b'` closes at the inner pair).
      if (isDoubledDelim) region.applyEndPatternLast = true;
      repository[key] = region;
      topPatterns.push({ include: `#${key}` });
      rememberLiteralKey(scope, key, tok.name);

    } else if (tok.string && scope.startsWith('entity.name.tag')
        && tokenPatternPrefixBeforeTrailingLookahead(tok)
        && tokenPatternQuoteDelimAndEscape({ pattern: tokenPatternPrefixBeforeTrailingLookahead(tok)!.body })) {
      // A quoted KEY (`"a\nb": v` / `'a''b': v`) — scoped entity.name.tag, NOT string.*, so it skips
      // the value-string region above and would emit as a FLAT token, leaving its in-string escapes
      // un-sub-scoped. Emit a begin/end region so the escapes become constant.character.escape, but
      // GATE the begin on a lookahead that the close delim is followed by the key separator — the
      // token's OWN body + trailing key-sep lookahead, minus the opening delim — so a quoted VALUE
      // (no trailing separator) still falls through to its own string region. The delim/escape come
      // from the token's body (the 3-part `delim content delim`, after the key-sep lookahead is split
      // off); all derived from the token.
      const { delim, escape } = tokenPatternQuoteDelimAndEscape({ pattern: tokenPatternPrefixBeforeTrailingLookahead(tok)!.body })!;
      // The quote is not one an escape holds (`\"`, `''`): that one is inside a scalar. The scanner looks for this rule over the
      // whole rest of a line, and a value of embedded JSON has an escaped quote every few characters, each of which would
      // read on to the scalar's end.
      const escapeLead = /^(?:\\.|[^\\[(])/.exec(escape)?.[0];
      const region: TmPattern = {
        name: `${scope}.${langName}`,
        begin: `${escapeLead ? `(?<!${escapeLead})` : ''}${escapeRegex(delim)}(?=${tokenPatternSource(tok).slice(escapeRegex(delim).length)})`,
        beginCaptures: { '0': { name: `punctuation.definition.string.begin.${langName}` } },
        end: escapeRegex(delim),
        endCaptures: { '0': { name: `punctuation.definition.string.end.${langName}` } },
        patterns: [{ match: escape, name: `constant.character.escape.${langName}` }],
      };
      if (escape === escapeRegex(delim) + escapeRegex(delim)) region.applyEndPatternLast = true;
      repository[key] = region;
      topPatterns.push({ include: `#${key}` });
      rememberLiteralKey(scope, key, tok.name);

    } else if (isBlock) {
      const blockDelims = tokenPatternBlockDelimiters(tok);
      const blockSources = tokenPatternBlockDelimiterSources(tok);
      const beginDelim = blockSources?.[0] ?? escapeRegex(blockDelims?.[0] ?? tokenPatternLiteralPrefix(tok) ?? '');
      const endDelim = blockSources?.[1] ?? escapeRegex(blockDelims?.[1] ?? '');

      const blockEntry: TmPattern = {
        name: `${scope}.${langName}`,
        begin: beginDelim,
        end: endDelim,
      };
      // @embed(lang) — embedded language inside the block.
      if (tok.embed) {
        // For embeds we can DERIVE a sub-grammar for, emit one and inject it into
        // the block region instead of leaving the body a single flat token. The
        // dispatch is keyed on the language-agnostic `embed` hint, so the host
        // grammar (JS, TS, …) needn't know anything about the embedded language.
        if (tok.embed === 'jsdoc') {
          const jsdoc = generateJsdocPatterns(langName);
          notices.add('typescript-tmlanguage');
          for (const [jk, jv] of Object.entries(jsdoc)) repository[jk] = jv;
          // The comment delimiters get the punctuation scope (official parity);
          // the `#docblock` sub-grammar then highlights tags / type-expressions.
          const commentPunct = `punctuation.definition.comment.${langName}`;
          blockEntry.beginCaptures = { '0': { name: commentPunct } };
          blockEntry.endCaptures = { '0': { name: commentPunct } };
          blockEntry.patterns = [{ include: '#docblock' }];
        } else {
          // Another language: mark the body `meta.embedded.block.<lang>`, which themes reset to plain text (a
          // doc comment's body stays the comment's: it has no such mark). Avoid `include: source.X` since
          // vscode-textmate skips the entire begin/end rule when an included grammar fails to resolve.
          blockEntry.contentName = `meta.embedded.block.${tok.embed}`;
        }
      }
      repository[key] = blockEntry;
      topPatterns.push({ include: `#${key}` });

    } else if (tok.lineComment && scope.startsWith('comment.')) {
      // ── Line-comment INTRODUCER (declared, highlight-only) ──
      // The token matches only the marker (a bare `#`) while the comment runs to
      // end-of-line with content the PARSER still tokenizes (a structured-comment
      // dialect — env-spec decorator comments). A flat rule would leave the comment
      // PROSE scoped by the ordinary text tokens (string.unquoted…), so themes render
      // comments like code. Emit begin/end regions to `$` instead:
      //   1. a RICH region, gated on a lookahead that one of the declared
      //      `richStarters` opens the body (`# @decorator(...)`) — full token
      //      highlighting applies INSIDE (via $self) on top of the comment base
      //      scope, so structured comments keep their colors while stray text dims;
      //   2. a PLAIN region for every other comment — no inner patterns, so the
      //      whole body falls to the comment scope and dims like any comment.
      // Ordering: rich is registered first so the gated form wins; both sit at this
      // token's position in the top-level pattern list (declaration order preserved).
      const introducer = tokenPatternSource(tok);
      const commentPunct = `punctuation.definition.comment.${langName}`;
      // Declared doc-markup patterns (`**bold**`, `__italic__`, …) highlighted inside
      // PLAIN comment bodies — token-pattern IR, nothing language-specific.
      const markupPatterns: TmPattern[] = (tok.lineComment.markup ?? []).map((m) => ({
        match: tokenPatternToRegex(m.pattern),
        name: `${m.scope}.${langName}`,
      }));
      const richStarters = (tok.lineComment.richStarters ?? [])
        .map((n) => grammar.tokens.find((t) => t.name === n))
        .filter((t): t is TokenDecl => !!t);
      if (richStarters.length) {
        const startLookahead = richStarters.map((t) => `(?:${tokenPatternSource(t)})`).join('|');
        // ── Multi-line constructs (`continuationBrackets`) ──
        // A bracket left open in a rich comment continues the construct across consecutive
        // introducer-prefixed lines (`# @import(` … `#   KEY1,` … `# )`). Each pair becomes a
        // begin/end region nested INSIDE the line-scoped rich region — a TextMate child region
        // suspends its parent's `$` end, so the construct spans lines while the parent still
        // closes single-line comments. Inside a construct:
        //   - a line-start introducer is a CONTINUATION MARKER (comment punctuation, not a new
        //     comment) — matched first (anchored `^`, earliest-match wins);
        //   - any other introducer opens an embedded comment to end-of-line that dims
        //     (`#   KEY1, # note`), popping at `$` so the construct resumes next line;
        //   - brackets nest recursively; everything else highlights via $self.
        // An unclosed bracket runs the region to the next closer (the same hazard every
        // hand-written TextMate grammar with multi-line constructs has) — the parser is the
        // authority on validity, the highlighter degrades soft.
        const contBrackets = tok.lineComment.continuationBrackets ?? [];
        const bracketKeyOf = (open: string) => `${key}-rich-cont-${[...open].map((c) => c.charCodeAt(0).toString(16)).join('')}`;
        const bracketIncludes = contBrackets.map(([open]) => ({ include: `#${bracketKeyOf(open)}` }));
        // A CALL opening a construct (`# @dec=someFn(`) must get the marker-aware interior
        // too: a callee-anchored region (e.g. the contextualScopes call-args region reached
        // via $self) starts matching at the CALLEE — an earlier position than the bare `(`
        // — so without a call-aware variant here it would hijack the construct with an
        // interior that treats line-start `#` as a comment, eat the `# )` closer, and run
        // away past the comment block. Same interior as the paren construct, begin consumes
        // the callee (scoped like the grammar's callee token). Tried before $self.
        const calleeForCont = facts.calleeToken;
        const hasParenPair = contBrackets.some(([open]) => open === '(');
        const contCallInclude = (calleeForCont && hasParenPair) ? [{ include: `#${key}-rich-cont-call` }] : [];
        if (contBrackets.length) {
          repository[`${key}-rich-cont-marker`] = {
            match: `^[ \\t]*(${introducer})`,
            captures: { '1': { name: `${scope}.${langName} ${commentPunct}` } },
          };
          repository[`${key}-rich-cont-comment`] = {
            name: `${scope}.${langName}`,
            begin: `(${introducer})`,
            beginCaptures: { '1': { name: commentPunct } },
            end: '$',
            patterns: markupPatterns,
          };
          for (const [open, close] of contBrackets) {
            repository[bracketKeyOf(open)] = {
              begin: escapeRegex(open),
              end: escapeRegex(close),
              patterns: [
                { include: `#${key}-rich-cont-marker` },
                { include: `#${key}-rich-cont-comment` },
                ...ctxOverrideIncludes,
                ...contCallInclude,
                ...bracketIncludes,
                { include: '$self' },
              ],
            };
          }
          if (calleeForCont && hasParenPair) {
            repository[`${key}-rich-cont-call`] = {
              begin: `(${tokenPatternSource(calleeForCont)})\\s*(\\()`,
              beginCaptures: {
                '1': { name: `${(calleeForCont.scope ?? 'entity.name.function')}.${langName}` },
                '2': { name: `${getScope(grammar.scopeOverrides, '(') ?? 'punctuation.section.parens.begin'}.${langName}` },
              },
              end: '\\)',
              endCaptures: { '0': { name: `${getScope(grammar.scopeOverrides, ')') ?? 'punctuation.section.parens.end'}.${langName}` } },
              patterns: [
                { include: `#${key}-rich-cont-marker` },
                { include: `#${key}-rich-cont-comment` },
                ...ctxOverrideIncludes,
                ...bracketIncludes,
                { include: '$self' },
              ],
            };
          }
        }
        repository[`${key}-rich`] = {
          name: `${scope}.${langName}`,
          begin: `(${introducer})(?=[ \\t]*(?:${startLookahead}))`,
          beginCaptures: { '1': { name: commentPunct } },
          end: '$',
          patterns: [...contCallInclude, ...bracketIncludes, { include: '$self' }],
        };
        topPatterns.push({ include: `#${key}-rich` });
      }
      repository[key] = {
        name: `${scope}.${langName}`,
        begin: `(${introducer})`,
        beginCaptures: { '1': { name: commentPunct } },
        end: '$',
        patterns: markupPatterns,
      };
      topPatterns.push({ include: `#${key}` });

    } else {
      // The bare-identifier catch-all is scoped `variable.other.readwrite` — the
      // TextMate convention for a mutable variable *reference* (what hand-written
      // grammars use as their identifier default). `variable.other` alone is the
      // internal sentinel that *identifies* the identifier token (see identToken
      // above); the EMITTED scope refines it to the readwrite leaf so themes that
      // key on the full path color it like the official grammar. Same family
      // (`variable`) → correctness is unchanged; only the path is finer.
      const emittedScope = tok === identToken ? `${scope}.readwrite` : scope;
      // A decorator that is one token with its mark (`@name`): the scope names what follows the mark.
      const mark = scope.startsWith('entity.name.function.decorator') ? tokenPatternLiteralPrefix(tok) : undefined, source = tokenPatternSource(tok);
      if (mark && !isKeywordLiteral(mark) && source.startsWith(escapeRegex(mark))) repository[key] = {
        match: `(${escapeRegex(mark)})(${source.slice(escapeRegex(mark).length)})`,
        captures: { '1': { name: `punctuation.decorator.${langName}` }, '2': { name: `${scope}.${langName}` } },
      };
      else repository[key] = {
        // A space-separated scope (e.g. `string.unquoted constant.language` for a YAML plain
        // scalar that resolves to a constant) becomes a multi-scope TM name — each part namespaced
        // with `langName` independently. No-op for the common single-scope case.
        name: emittedScope.split(' ').map(s => `${s}.${langName}`).join(' '),
        // The bare-identifier rule must scope non-ASCII names too (`Ω`, Cyrillic `А`), and so must a
        // prefixed identifier (`#℘`: `identifierPrefix`, whose name the lexer reads as the identifier).
        match: tok === identToken ? identPattern : tok.identifierPrefix ? unicodeWidenIdentPattern(tokenPatternSource(tok), grammar) : tokenPatternSource(tok),
      };
      topPatterns.push({ include: `#${key}` });
      // Numeric-literal tokens (decimal/hex/octal/binary/bigint) land here — record
      // them so a literal type (`type X = 1 | 2`) keeps its `constant.numeric` scope.
      if (tok !== identToken) rememberLiteralKey(emittedScope, key, tok.name);
    }
  }

  // ── 2a. Block scalar (`|` / `>`) — a region ──
  // The BlockScalar token is emitted by the lexer's indentation state machine (its pattern is a
  // `never()` placeholder), so the flat token loop above has no rule for it. In TextMate the construct
  // is a REGION: the `|`/`>` introducer (+ optional indentation / chomping indicators) opens it and
  // the more-indented lines below are opaque string content, NEVER re-scanned. Everything is DERIVED
  // from `indent.blockScalar`: the introducer chars and the header signature, which mirrors the
  // lexer's `blockScalarSig` so the highlighter opens a region at EXACTLY the positions the parser
  // tokenises a BlockScalar — and never on a `|`/`>` that is plain-scalar content (`a: b | c`),
  // since the lookahead requires the rest of the header line to be only indicators + an optional
  // ` #comment`.
  const blockScalar = grammar.indent?.blockScalar;
  // Block-scalar helpers shared with §2b (the `? |` explicit-key block scalar): the introducer
  // sub-pattern, the funky body builder, the inner introducer rule, and the header-prefix includes.
  // Assigned inside §2a; reused in §2b so both block-scalar shapes use one portable structure.
  let bsIntro = '';
  let bsFunkyIntroRule: ((indicatorScope: string, contentScope: string) => TmPattern) | null = null;
  let bsHeaderIncludes: { include: string }[] = [];
  let bsIndicatorScope = '';
  let bsContentScope = '';
  if (blockScalar) {
    // YAML structural literals DERIVED from the indent config (kept data-driven, NOT hardcoded in the
    // generator) — used by the block-scalar value-prefix (`bsVp`) and the multi-line plain-scalar fold
    // regions (§2a′/§2a″): the comment introducer, the compact indicators (`-`/`?`) as an alternation
    // and a char class, the document markers (`---`/`...`), and the mapping key/value separator (`:`). The one structural literal WITHOUT a
    // dedicated field — node-property `&`/`!` in `bsProp` below — is anchor/tag-specific (it comes from
    // the Anchor/Tag tokens, not the indent config) and stays inline.
    const ind = grammar.indent!;
    const cmtLit = escapeRegex(ind.comment ?? '#');
    const cmtCc = escapeForCharClass(ind.comment ?? '#');  // the comment introducer, char-class-escaped
    const compactAlt = (ind.compactIndicators ?? []).map((c) => `${escapeRegex(c)}[\\t ]`).join('|');
    const compactCls = `[${(ind.compactIndicators ?? []).map(escapeForCharClass).join('')}]`;
    const docAlt = (blockScalar.documentMarkers ?? []).map(escapeRegex).join('|');
    const kvSep = escapeRegex(ind.keyValueSeparator ?? ':');
    // What stands before the `:` of a block mapping's entry: node properties, then a key as the grammar's own key
    // tokens read it in block context: quoted, or plain up to the first `: ` and never into a ` #` comment. Every
    // region below that asks whether a line is an entry asks with this. It is ATOMIC, because a key has one reading:
    // a scan that may go on past the first `: ` takes `a: 'b' # c: d` for the key `a: 'b' # c`, and one that may read
    // `'a''b'` as two scalars tries every split of a run of escapes.
    const keyScopeName = facts.explicitKey?.keyScope ?? facts.flowCollections?.keyScope;
    const keyDelims: string[] = [];
    const keyShapes = grammar.tokens.filter(t => t.scope === keyScopeName)
      .map(t => {
        const key = tokenPatternPrefixBeforeTrailingLookahead({ pattern: t.blockPattern ?? t.pattern }), quote = key && tokenPatternQuoteDelimAndEscape({ pattern: key.body });
        if (!quote) return key?.bodySource;
        keyDelims.push(quote.delim);
        // up to its closing quote: which escapes are legal inside makes no difference here
        const q = escapeForCharClass(quote.delim), esc = quote.escape.startsWith('\\\\') ? '\\\\' : '';
        return `${escapeRegex(quote.delim)}(?:${esc ? `${esc}.` : quote.escape}|[^${q}${esc}])*${escapeRegex(quote.delim)}`;
      }).filter(k => k !== undefined);
    const keyHead = keyShapes.length ? `(?:[&!*][^\\t\\n\\f\\r \\[\\]{},]*[\\t ]+)*+(?>${keyShapes.join('|')})?[\\t ]*` : '[^\\n]*?';
    // The same question about a line BELOW an open node, for a `while`: a scanner is compiled for it every time a region
    // opens, so it is short. A line of text has no `: `, so whatever stands before one is a key, unless a comment is first.
    const quoteRuns = keyDelims.map(q => `${escapeRegex(q)}[^${escapeForCharClass(q)}]*${escapeRegex(q)}`).join('|');
    const entryBelow = `(?>${quoteRuns ? `(?:${quoteRuns})*+` : ''}.*?(?:${kvSep}(?=[\\t ]|$)|[\\t ]${cmtLit}))(?<!${cmtLit})`;
    const bsTok = grammar.tokens.find(t => t.name === blockScalar.token);
    const bsKey = blockScalar.token.toLowerCase();
    const bsScope = bsTok?.scope ?? 'string.unquoted.block';
    const introClass = `[${blockScalar.introducers.map(escapeForCharClass).join('')}]`;
    // introducer + indentation/chomping indicators (a digit and a `+`/`-`, in either order, or a
    // lone `+`/`-`), then a lookahead requiring the rest of the header line to be blank or a comment.
    const indicators = '(?:[1-9][-+]?|[-+][1-9]?|[-+])?';
    const intro = `${introClass}${indicators}`;
    const commentIncs = commentIncludeKeys.map(k => ({ include: `#${k}` }));
    const bsContent = `${bsScope}.${langName}`;
    // The introducer (`|`/`>` + chomping/indent) is a structural control sigil, not body content. Every
    // OTHER YAML indicator (`:`/`[`/`{`/`,`/`?`/`&`/`*`/`!`) is scoped non-string; the block-scalar
    // introducer was the lone exception (it inherited the body's string scope). Re-scope it via the
    // grammar's opt-in indicatorScope; absent → the body scope (legacy, introducer reads as content).
    const bsIndicator = blockScalar.indicatorScope ? `${blockScalar.indicatorScope}.${langName}` : bsContent;
    // A block scalar BODY must scope `string.unquoted.block` across EMPTY lines. A flat `begin`/`end`
    // region (the old textmate/yaml.tmbundle shape) collapses at the first LEADING empty line: the
    // inner indent rule has not opened yet, nothing is consumed, and the `(?!\G)` arm of the `end`
    // fires (vscode-textmate#114 — a top-level region's `\G` anchor dies once a line is not contiguous
    // with the begin's captured EOL). The maintained RedCMD grammar survives empties only because its
    // block scalar sits many `while: \G` regions deep and each parent re-anchors `\G` at every line,
    // blank ones included. We replicate the MINIMAL slice of that nesting, in three PORTABLE pieces
    // (no variable-length lookbehind — those are rejected by TextMate 2.0/Onigmo and GitHub-Linguist):
    //   1. a `meta.stream` parent (`begin: ^(?!\G)`/`while: ^`) wraps ALL top patterns (added at the
    //      grammar root below) so `\G` is re-anchored every line — the empty-line survival lever.
    //   2. the BODY is RedCMD's "funky wrapper" (`begin: $`/`while: \G`): three sub-rules auto-detect
    //      the content indent `\1`, scope it `string.unquoted.block`, and — via the middle rule's
    //      `end: \G(?!\1)(?=[\t ]*#)` — release at a SHALLOWER comment line (so a dedented `# c` is a
    //      real comment, not swallowed). Empty-line-proof.
    //   3. the OUTER region bounds SIBLINGS by the NODE indentation, captured by a FORWARD group: the
    //      begin starts AT LINE START `^([ \t]*)` and CONSUMES the indent into `\1`, with a lookahead
    //      (the value-prefix `bsVp` below) confirming the line actually carries a value-position block
    //      scalar. `while: \G(?=\1[ \t]|[ \t]*$)` continues while a line is blank or indented past the
    //      node and ends at a sibling at the node column. The header line's key / `:` / anchor / tag
    //      are re-scoped by the normal token includes (`bsHeaderIncs`) since the indent consume put
    //      them INSIDE the region; an inner `bsIntroRule` matches the `|`/`>` introducer (+ trailing
    //      comment) and runs the funky body.
    // Because the begin matches at LINE START it competes at column 0 with `#key`/quoted-keys (which
    // also start there); on a same-start tie oniguruma picks the FIRST listed pattern, so these rules
    // are ranked ABOVE the key/scalar tokens in scopeOrder. Their lookahead requires a real
    // `[|>]…(#|$)` value-position header, so they never steal a non-block-scalar line.
    notices.add('yaml-syntax-highlighter');
    const funkyBody = (content: string) => [
      {
        role: 'block scalar body',
        begin: '$',
        while: '\\G',
        patterns: [
          { begin: '\\G( ++)$', while: '\\G(?>(\\1)$|(?!\\1)( *+)($|.))', contentName: content },
          {
            begin: '\\G(?!$)(?=( *+))',
            end: '\\G(?!\\1)(?=[\\t ]*+#)',
            patterns: [
              { begin: '\\G( *+)', while: '\\G(?>(\\1)|( *+)($|[^\\t#]|[\\t ]++[^#]))', contentName: content },
            ],
          },
          { begin: '(?!\\G)(?=[\\t ]*+#)', while: '\\G', patterns: commentIncs },
        ],
      },
    ];
    // Inner introducer rule: leading `[\t ]*` skips the separator whitespace (the space after `:`/`-`),
    // captures the `|`/`>` (+indicators) and the rest-of-line trailing comment, then runs the funky
    // body (its `begin: $` opens at the header-line EOL). `while: \G` keeps it alive across the body.
    const bsIntroRule = (indicatorScope: string, contentScope: string) => ({
      role: 'block scalar header',
      begin: `[\\t ]*(${intro})(?=[\\t ]*(?:#|$))([\\t ]*.*)`,
      beginCaptures: { '1': { name: indicatorScope }, '2': { patterns: commentIncs } },
      while: '\\G',
      patterns: funkyBody(contentScope),
    });
    // The `|N`/`>N` indentation indicator (a digit with optional chomping in either order). The digit is LITERAL (one
    // latch per digit), so the floor is known and the body needs no auto-detect (`seqLatchExplicit`).
    const bsDigitAlt = (n: number) => `(?:${n}[-+]?|[-+]${n})`;
    // Header-prefix token includes: re-scope the part of the header line BEFORE the introducer (a doc
    // marker / key / `:` / anchor / tag), since the line-start indent consume swallowed the engine
    // position past them. Derived from what this grammar actually emits (an unresolved include is a
    // no-op in vscode-textmate, but we list only the keys that exist to keep the grammar clean). The
    // explicit-key entries are emitted in §2b (after this block) so they are gated by the same
    // `detectExplicitKey` predicate; punctuation is emitted late so it is included unconditionally
    // here (an indentation grammar with a block scalar always has the `:`/`-` punctuation token).
    const bsHasExplicitKey = !!facts.explicitKey;
    const bsHeaderIncs = [
      ...(repository['docstart'] ? [{ include: '#docstart' }] : []),
      ...(repository['docend'] ? [{ include: '#docend' }] : []),
      ...(bsHasExplicitKey ? [{ include: '#explicit-key' }, { include: '#explicit-key-indicator' }] : []),
      ...(repository['dquotekey'] ? [{ include: '#dquotekey' }] : []),
      ...(repository['squotekey'] ? [{ include: '#squotekey' }] : []),
      ...(repository['key'] ? [{ include: '#key' }] : []),
      ...(repository['anchor'] ? [{ include: '#anchor' }] : []),
      ...(repository['tag'] ? [{ include: '#tag' }] : []),
      { include: '#punctuation' },
    ];
    // Value-PREFIX: the structural lead-in that may precede a value-position introducer on its header
    // line AFTER the node indent is stripped. A genuine `|`/`>` introducer is the FIRST value token, so
    // only separators (sequence dash `-`, explicit-key `?`, doc markers `---`/`...`), an optional
    // mapping key + `:` separator, and node properties (anchors `&` / tags `!`) may sit before it —
    // never plain-scalar content. This is what stops `a: foo|` / `a: foo |` (plain scalars that merely
    // END in a pipe) from opening a region: after `a: ` the next token is `foo`, not a separator/
    // key-colon/property, so the lookahead fails.
    const bsProp = '(?:[&!][^\\t\\n\\f\\r \\[\\]{},]*[\\t ]+)*';
    // A flow collection or a quoted scalar that its line leaves open (`key: [`, `key: 'a`) is held the same way: its lines
    // stand deeper than its parent's column, or begin with the closing bracket or a comment, so a line that does neither
    // ends a bracket or a quote nobody closes (one that is being typed). One with no key or dash before it has no such
    // column: a bracket there stays open.
    // A quote there (a text below its key, or a key being typed above the others) holds the lines of its own column too, up to
    // one that begins as an entry, a quote or a document marker does.
    const flowPairs = facts.flowCollections?.colls ?? [], flowCc = (side: 'open' | 'close') => flowPairs.map(c => escapeForCharClass(c[side])).join('');
    const quotedToks = grammar.tokens.filter(t => t.string && t.scope?.startsWith('string.') && repository[t.name.toLowerCase()]).flatMap(t => {
      const q = tokenPatternQuoteDelimAndEscape(t);
      return q ? [{ include: `#${t.name.toLowerCase()}`, ...q }] : [];
    });
    const openQuote = quotedToks.map(({ delim, escape }) => {
      const q = escapeRegex(delim), byBackslash = escape.startsWith('\\\\');
      return `${q}(?:${byBackslash ? '\\\\.' : escape}|[^${escapeForCharClass(delim)}${byBackslash ? '\\\\' : ''}\\n])*+${byBackslash ? '\\\\?' : ''}$`;
    }).join('|');
    const openFlow = flowPairs.length ? `[${flowCc('open')}][^${flowCc('close')}\\n]*$` : '';
    const openNode = [openFlow, openQuote].filter(Boolean).join('|') || '(?!)';
    const heldLine = flowPairs.length ? `[\\t ]*+(?=$|[${cmtCc}${flowCc('close')}])` : '[\\t ]*$';
    // (`bare`: in the region below that also holds the lines of the quote's own column. In a list's item the next key stands there.)
    const openLatches = (bare = false): TmPattern[] => [
      ...(openFlow ? [{
        role: 'open flow collection lines',
        begin: `(?=${openFlow})`,
        while: `\\G(?=[\\t ]|$|[${cmtCc}${flowCc('close')}])`,
        patterns: [...flowPairs.map(c => ({ include: c.colon ? '#flow-mapping' : '#flow-sequence' })), ...commentIncs],
      }] : []),
      ...(openQuote ? [{ role: 'open quoted scalar lines', begin: `(?=${openQuote})`, while: bare ? `\\G(?![${cmtCc}${flowCc('close')}])` : '\\G(?=[\\t ]|$)', patterns: [...quotedToks.map(({ include }) => ({ include })), ...commentIncs] }] : []),
    ];
    const bsVp = `(?:(?:${docAlt})[\\t ]+)?(?:${compactCls}[\\t ]+)*+(?:${keyHead}${kvSep}[\\t ]+)?${bsProp}`;
    // ── 2a⁗. COMPACT-NESTED block scalar — a column-CARRYING nested region (monogram#12 #14) ──
    // A `|N`/`>N` (or auto-detect `|`) block scalar whose mapping sits inside a COMPACT block sequence
    // (`-  -  abc: |2`) has a content floor of `dashPrefixWidth + N`, where `dashPrefixWidth` is the full
    // width of the `(- )+` prefix. That width grows ONE column-group per dash, so a FLAT per-line floor
    // (`\1[ \t]\3 {N}`, which captures only the FIRST dash's column) is correct only at depth 1 and
    // over-paints every deeper comment/dedent line at depth ≥ 2 — the bug a single backref pair cannot
    // express for arbitrary depth (a bounded d=2,3 just moves the wall to d=4).
    //
    // The fix is the maintained RedCMD YAML grammar's shape: each `- ` opens its OWN `\G`-anchored child
    // region that re-asserts (and CONSUMES) its level's indentation each line, so the rule stack carries
    // the column down through arbitrary nesting and the block scalar's floor is expressed RELATIVE to the
    // innermost level's advanced `\G` (additive over the enclosing columns) rather than an absolute
    // per-line formula. Unlike the §2c #block-sequence (which stays zero-width on continuation lines so a
    // nested level can reclaim its own sibling), THIS region's value is a single block scalar — there are
    // no per-level siblings to reclaim — so its `while` CONSUMES `\1[ \t]\3` (this level's indent + the
    // dash's own column + the run after the dash) each line, advancing `\G` to exactly `dashPrefixWidth`
    // before the innermost latch runs. Portable Oniguruma only (no `{\N}` backref-as-count, no
    // variable-length lookbehind): the dash level is `\G`-relative and self-recursive (one level per
    // dash), and the explicit-N latch uses a LITERAL `{N}` floor (one latch per digit: a captured digit as a repeat count is not portable).
    //
    // The dash level opens ONLY on a real block-scalar header — `(?:dash )*… key: … |/> (#|$)` — so a
    // plain compact nest (`- - a`, `- - k: v`) never matches it and still falls to §2c #block-sequence.
    // The level body self-includes (deeper dashes); its `bsHeaderIncs` scope the inline `key:`/anchor/tag
    // on the header line FIRST (they match further LEFT than the latch, which is not `\G`-anchored), so by
    // the time the cursor reaches the introducer the latch opens there; and #comment handles a dedented
    // comment line (after the consuming `while` strips this level's indent, a line shallower than the
    // content floor is a real comment).
    const seqDash = facts.blockSequence?.indicator;
    const seqDashRe = seqDash ? escapeRegex(seqDash) : '';
    // The leading-indicator class for the header lookahead (`-`/`?`): a compact item may be preceded by
    // further sequence dashes or an explicit-key `?` before the `key: |` (`- ? k: |`). Derived from the
    // compact indicators, same as the value-prefix elsewhere; falls back to the dash alone.
    const seqLeadCls = (ind.compactIndicators ?? []).length ? compactCls : `[${seqDashRe}]`;
    // The header lookahead a dash level requires: optional further compact indicators, then a key + `:`
    // separator + optional node properties + the block-scalar introducer (auto-detect `intro`, or the
    // explicit `introClass${bsDigitAlt(n)}`), then a blank/comment rest-of-line.
    const seqHeader = (header: string) =>
      `(?:${seqLeadCls}[\\t ]+)*+${keyHead}${kvSep}[\\t ]+${bsProp}${header}`;
    // The innermost latch — IDENTICAL in shape to `bsIntroRule`: a whitespace-only `[\t ]*` lead-in (NOT
    // `\G`-anchored) so it matches the `|`/`>` introducer AFTER `bsHeaderIncs` have scoped the inline
    // header (`key:`/anchor/tag). Two flaws of a `\G`-anchored skip the no-`\G` form avoids: a `\G[^…]*`
    // skip SWALLOWS `key:` as unscoped region body, and a `\G[\t ]*` (with `\G`) never fires at all,
    // because after a sub-match (`#key`/`#punctuation`) vscode-textmate does NOT re-anchor `\G` to the
    // post-sub-match position. Without `\G` the latch competes by LEFTMOST: `#key`/`#punctuation` (and a
    // deeper `#selfKey` dash, which IS `\G`-anchored at the line start) all match further left, so the
    // latch only wins once the cursor reaches the introducer. AUTO-DETECT (`intro`) runs the funky body
    // (floors at the first content line, relative to the consuming `while`'s advanced `\G`); EXPLICIT
    // (`|N`) uses a LITERAL `{N}` floor — ` {N}` admits a body line at exactly the floor (deeper/at-floor
    // is content), `[\t ]*$` keeps blanks, and a SHALLOWER line (a dedented comment/sibling) releases it.
    // The body is deeper than the entry's keys, whose column `\G` is at: a line at that column is a key.
    const seqLatchAuto = {
      role: 'block scalar header indented',
      begin: `[\\t ]*(${intro})(?=[\\t ]*(?:#|$))([\\t ]*.*)`,
      beginCaptures: { '1': { name: bsIndicator }, '2': { patterns: commentIncs } },
      while: '\\G(?=[\\t ]|$)',
      patterns: funkyBody(bsContent),
    };
    const seqLatchExplicit = (n: number, floor = n) => ({
      role: `block scalar ${floor === n ? '' : 'item '}indent ${n}`,
      begin: `[\\t ]*(${introClass}${bsDigitAlt(n)})(?=[\\t ]*(?:#|$))([\\t ]*.*)`,
      beginCaptures: { '1': { name: bsIndicator }, '2': { patterns: commentIncs } },
      while: `\\G(?> {${floor}}(?=[\\t ]|[\\t ]*${cmtLit}?)|[\\t ]*$)`,
      patterns: [{ role: 'block scalar body at indent', begin: '$', while: '\\G', contentName: bsContent }],
    });
    // EVERY compact-sequence block-scalar level carries the FULL latch set, because a single `- ` entry's
    // mapping can mix indicators across its keys (`- aaa: |2` … `  bbb: |` — the §2a⁗ regression the
    // YAML corpus caught: a per-indicator region opened by `|2` had only the `|2` latch, so the sibling `bbb: |`
    // auto-scalar found no latch and fell to meta.stream). The EXPLICIT `|N` latches (digit 1-9) are
    // listed FIRST so a `|N` key takes the precise `{N}` floor; the AUTO latch is the fallback for a plain
    // `|`/`>`/`|-` (whose floor auto-detects from the first body line). Each latch keys on the block
    // scalar's OWN indicator, independent of which key opened the enclosing dash level.
    const seqExplicitLatches = Array.from({ length: 9 }, (_, i) => seqLatchExplicit(i + 1)), seqLatches = [...seqExplicitLatches, seqLatchAuto];
    // The consuming dash-level region: `\G`-anchored (nests via the meta.stream `\G` re-anchor), opens on
    // one compact dash whose line carries a block-scalar header, CONSUMES `\1[ \t]\3` each line (so `\G`
    // advances by this level's width), and its body self-includes (deeper dash) + every latch + header
    // includes + #comment. `selfKey` is its own repository key (for the self-include). The opener `header`
    // is the AUTO `intro` (it admits `|`/`>`/`|N`), so ONE region handles all indicators; the body's
    // ordered latches pick the right floor per key. A line at the keys' column stays only when it is such
    // a header too; any other (`- a: |` … `  b: c`) ends the region and is read as the key it is, since
    // the region has no rules for a value.
    const emitSeqBlockScalar = (selfKey: string, header: string, latches: TmPattern[]): TmPattern => ({
      begin: `\\G( *+)(${seqDashRe})([\\t ]++)(?=${seqHeader(header)})`,
      beginCaptures: { '2': { name: `punctuation.${langName}` } },
      while: `\\G(?>\\1[\\t ]\\3(?=[\\t ]|${entryBelow}[\\t ]+${bsProp}${header})|${heldLine})`,
      patterns: [{ include: `#${selfKey}` }, ...latches, ...openLatches(), ...bsHeaderIncs, ...commentIncs],
    });
    // Expose the introducer / inner-rule / header-includes to §2b (the `? |` explicit-key variant).
    bsIntro = intro;
    bsFunkyIntroRule = bsIntroRule;
    bsHeaderIncludes = bsHeaderIncs;
    bsIndicatorScope = bsIndicator;
    bsContentScope = bsContent;
    // The `while` consumes the node's indentation, so that an indicator's digit (`|5`, monogram#12 #10) counts from there:
    // it PINS the content indent at parent+N, where the auto-detected one would be the first content line's.
    // `- - |` is #block-sequence's: its next item (`  - |`) stands deeper than the line, where this region would hold it.
    const notCompact = seqDash ? `(?!${seqDashRe}[\\t ]+${seqDashRe}[\\t ])` : '';
    const quoteCc = quotedToks.map(q => escapeForCharClass(q.delim)).join('');
    const notBare = openFlow || openQuote ? `(?!(?:(?:${docAlt})[\\t ]+)?${bsProp}(?:${[openFlow, quoteCc && `[${quoteCc}](?!.*${kvSep}[\\t ])`].filter(Boolean).join('|')}))` : '';
    // The bare quote is captured: `(?<!\\2)` holds behind white space when there is one, and never when the capture is empty.
    // (Both are short: the `begin` stands in every list, and the `while` is compiled each time the region opens.)
    const bareQuote = openQuote ? `(?=([${quoteCc}])(?!.*\\2))|` : '';
    const markCc = [...new Set((blockScalar.documentMarkers ?? []).map(m => m[0]))].filter(c => c !== seqDash).map(escapeForCharClass).join('');
    const held = openQuote ? `\\1(?:(?=[ \\t])|(?<!\\2)(?![${quoteCc}${markCc}${seqDash ? escapeForCharClass(seqDash) : ''}].|\\S+${kvSep}\\s))` : '\\1(?=[ \\t])';
    topPatterns.push({ include: `#${bsKey}` });
    repository[bsKey] = {
      begin: `^([ \\t]*+)(?:${bareQuote}(?=${bsVp}(?:${intro}[\\t ]*(?:#|$)|${openNode}))${notBare}${notCompact})`,
      while: `\\G(?:${held}|${heldLine})`,
      patterns: [...seqLatches, ...openLatches(true), ...bsHeaderIncs, ...commentIncs],
    };
    // DOCUMENT-ROOT block scalar (`--- |` / bare `|` at column 0, NO mapping key / sequence dash
    // before it). Such a node sits at the document level, whose indentation is "-1", so its body may
    // begin at COLUMN 0 (W4TN `--- |` / M7A3 bare `|`, both valid YAML). The node-indent–bounded
    // `${bsKey}` region above fails here: its `while: \G(?=\1[ \t]|…)` has `\1` = the EMPTY column-0
    // node indent, so `\1[ \t]` degenerates to `[ \t]` (one leading space REQUIRED) and a column-0
    // body line matches neither arm → the region ends after the header and the body falls through to
    // the directive/key tokens (a `%`-led body line mis-scopes as a directive). A document-root scalar
    // is instead bounded by the next column-0 DOCUMENT MARKER (`---`/`...`) or EOF — exactly how the
    // maintained RedCMD grammar bounds it (its block scalar sits under the document region whose
    // `while: \G(?!(?:…|---)…)` releases only at a marker). Derived from `indent.blockScalar`: the
    // introducer chars (`intro`) and the `documentMarkers` (the only YAML-specific literals, read from
    // config — never hardcoded). The funky body still AUTO-DETECTS the content indent, so a doc-root
    // scalar with an INDENTED body releases at its dedent too; only a genuinely column-0 body (indent
    // 0) runs to the marker. Ranked ABOVE `${bsKey}` (scopeOrder) so it wins this column-0 case; its
    // lookahead requires the introducer to be the FIRST value token (after an optional marker), so it
    // never steals a `key: |` / `- |` / nested header (those keep their node-indent regions).
    const docMarkers = blockScalar.documentMarkers;
    if (docMarkers && docMarkers.length) {
      const docMarkAlt = docMarkers.map(escapeRegex).join('|');
      const docMark = `(?:${docMarkAlt})(?=[\\t ]|$)`;
      repository[`${bsKey}-doc`] = {
        // `^([\\t ]*)` (not `^()`) so a leading-whitespace root introducer (` | …`) still routes
        // here — a `#`-led body line at column 0 is then block-scalar string, not a comment (#12/#15).
        begin: `^([\\t ]*)(?=(?:${docMark}[\\t ]+)?${intro}[\\t ]*(?:#|$))`,
        while: `\\G(?!${docMark})`,
        patterns: [...seqExplicitLatches, bsIntroRule(bsIndicator, bsContent), ...bsHeaderIncs],
      };
      topPatterns.push({ include: `#${bsKey}-doc` });
    }
    // Sequence entry whose mapping VALUE is a block scalar (`- a: |` / `- a: |N` … `  b: …`): the §2a⁗
    // consuming dash-level region. Each `- ` opens a `\G`-relative child carrying its column, so a COMPACT
    // nest (`-  -  a: |`) accumulates the correct content indent through the recursion (the flat
    // `\1[ \t]\3[ \t]`/`\1[ \t]\3 {N}` floors it replaces counted only ONE dash → over-painted depth ≥ 2,
    // monogram#12 #14). ONE region opens on the AUTO `intro` (admits `|`/`>`/`|N`) and its body carries
    // ALL latches (`seqLatches`: explicit `{N}` floors + auto fallback), so every key of the entry's
    // mapping — even with mixed indicators — takes the right floor. Self-includes `#${bsKey}-seq`.
    repository[`${bsKey}-seq`] = emitSeqBlockScalar(`${bsKey}-seq`, `(?:${intro}[\\t ]*(?:#|$)|${openNode})`, seqLatches);
    topPatterns.push({ include: `#${bsKey}-seq` });
    // The item of a COMPACT sequence that is a block scalar itself (`- - |`, and the `- |` below it): the same carried
    // column, one level. The body stands past the dash, so the `while` consumes the dash's column and no more, and an
    // indicator's digit counts from the dash. Only #block-sequence lists it; a `- |` at a line's start is `${bsKey}`'s.
    if (seqDash) repository[`${bsKey}-item`] = {
      begin: `\\G( *+)(${seqDashRe})(?=[\\t ]++${bsProp}${intro}[\\t ]*(?:#|$))`,
      beginCaptures: { '2': { name: `punctuation.${langName}` } },
      while: '\\G(?>\\1[\\t ]|[\\t ]*$)',
      patterns: [...Array.from({ length: 9 }, (_, i) => seqLatchExplicit(i + 1, i)), { ...seqLatchAuto, role: 'block scalar header', while: '\\G' }, ...bsHeaderIncs, ...commentIncs],
    };

    // ── 2a′. Multi-line PLAIN scalar continuation (monogram#12 §6/§7) ──
    // A plain scalar may FOLD across a more-indented continuation line (`key: a\n  b` → "a b";
    // `? e\n  42` → the key "e 42"). The parser's lexer folds these into one scalar token, but a
    // flat per-line TextMate grammar cannot see that a deeper line is the CONTINUATION of the scalar
    // above it — so a continuation line that opens with a token-like char (`!`/digit/`%`) is wrongly
    // re-scanned as a tag / number / directive (`#tag`/`#num`/`#directive` fire at top level). The
    // HEADER line is already scoped correctly by the normal token includes (`#plain` paints the value),
    // so the fix is a REGION that consumes only the DEEPER continuation lines as opaque
    // `string.unquoted`, BEFORE those token rules get a chance. This mirrors the parser's `foldedPlain`
    // (`Plain Indent Plain* Dedent`): a value-position plain scalar followed by a MORE-indented run of
    // BARE plain lines (a continuation line is never a `key:`/`-`/`?` node — that would be a sibling).
    // Structure reuses the block-scalar region (§2a): the begin captures the node indent with a FORWARD
    // group `^([ \t]*)`; the `while` continues into BLANK lines and DEEPER lines that are BARE plain
    // content, and RELEASES at a SIBLING at the node column (so a same-column doc-body fold —
    // monogram#12 §9 — never over-fires) AND at the first deeper STRUCTURAL line (a mapping `key:`, seq
    // `- `, explicit `? `, or a comment). Releasing at a structural line is what lets a compact nested
    // mapping (`- a: x\n  b: 1`), a nested block scalar (`a: x\n  b: |`), or a comment line fall back to
    // the TOP-LEVEL patterns (which scope `b`/`|`/`#…` correctly) instead of being swallowed as string —
    // it mirrors the parser's foldedPlain, whose continuation is bare `Plain` lines only. The header
    // line is re-scoped by the normal token includes (`plainHeaderIncs`, matched at the value position
    // the begin's indent-consume leaves the engine at); a `continuationRule` matches each DEEPER
    // bare-plain line (`\G[\t ]+…`, which only fires at a re-anchored line start, so it never touches the
    // header line) and scopes it as string, stopping before an inline ` #` comment (which then falls to
    // `#comment`). Gated on a plain-scalar token, so the OTHER six grammars (no `#plain`) regenerate
    // byte-identical.
    // Whether — and HOW — this grammar's plain scalars fold is DETECTED from its rules (detectFold):
    // a deeper continuation (`Indent <leaf> … Dedent`) → the §2a′ region, a same-column continuation
    // (`Newline <leaf>`) → the §2a″ region. A grammar whose plain scalars never fold gets NEITHER (no
    // over-emission). This drives the fold-region emission FROM the grammar's fold rules — the same
    // rules the parser uses — rather than from the `repository['plain']` proxy.
    const fold = facts.fold;
    if (repository['plain'] && fold) {
      // The first character of a plain scalar in block context: what tells that a plain value stands here.
      const plainTok = grammar.tokens.find(t => t.name.toLowerCase() === 'plain')!;
      const plainSrc = tokenPatternLeadingSource({ pattern: plainTok.blockPattern ?? plainTok.pattern }) ?? repository['plain'].match!;
      // The continuation is PLAIN-scalar content, so it takes the plain token's own scope
      // (`string.unquoted.<lang>`) — not the block-scalar body scope `bsContent`
      // (`string.unquoted.block.<lang>`), which would mis-label a folded plain run as a block scalar.
      const plainContent = repository['plain'].name!;
      // A line (after its leading indent) that opens a STRUCTURAL node or comment, NOT plain content:
      // a `#` comment, a `- `/`? ` indicator (a `-1`/`?x` plain scalar is NOT one — the indicator needs
      // a trailing space), or a mapping key (`…: ` / `…:`-EOL, `keyHead`); `:(?:[\t ]|$)` requires the colon to be
      // a real key separator (`http://x` keeps its glued `:` → still plain content). Used as a NEGATIVE
      // lookahead to bound the fold at the first sibling/comment line, matching the parser's foldedPlain.
      const structAhead = `(?:${cmtLit}|${compactAlt}|${keyHead}${kvSep}(?:[\\t ]|$))`;
      // Fold-RELEASE variant (drops the `-`/`?` compact arm from structAhead, like §2c's foldExclude):
      // once an inline plain value has started, a strictly-deeper line (the `\\1[ \\t]+` already
      // guarantees it) that begins with `-`/`?` is plain-scalar CONTENT (a multi-line fold), not a
      // sibling node — only a comment or a real `key:` separator ends the fold. (monogram#12 AB8U.)
      const foldRelease = `(?:${cmtLit}|${entryBelow})`;
      // ── VALUE-POSITION guard (the closed transform's hinge) ──
      // The IR-derived value-positions (valuePositions): the structural introducers (`-`/`?`/`:`) that
      // open an indented value block. A FOLD region must YIELD at a value-position — the indented block
      // there is a fresh dispatch site (the shared top-level dispatch, re-anchored per line by the
      // meta.stream wrapper), never a fold continuation. `structAhead` already encodes that for the
      // `:` introducer (a `…: ` / `…:`-EOL line ends/never-opens a fold) and the compact `-`/`?` arm.
      // The one site that still over-claimed was the explicit-key fold: `? k:` is a `?`-led key whose
      // TRAILING `:` (a value-position) opens a value block, yet the fold treated `k` as a foldable
      // bare scalar and swallowed the value line `  - x` (the explicit-key-value bug of test/yaml-sites.ts's depth-sites). The
      // guard `keyColonGuard` — derived from the same kvSep value-position introducer — asserts a
      // plain scalar is NOT a `key:` (i.e. does NOT open a `:` value block); the explicit-key fold opens
      // only on a plain scalar that passes it, so a bare `? a\n  b` folds the key while `? k:\n  -` /
      // `? k: v\n    more` route to the shared dispatch / the value-scoped #plain-continuation. Gated on
      // the kvSep being a derived value-position, so a family without a `:` value-position keeps the old
      // (unguarded) behaviour. The `key` token's match (`<plain-body>(?=…kvSep…)`) IS this predicate —
      // a plain scalar that is a mapping key — so the guard is `(?!<key match>)`. It uses the key token's
      // BLOCK-context body (`tokenBlockPatternSource` — `[^:#\n]`, where `[`/`{` are KEY CONTENT) rather
      // than the FLOW snapshot `repository['key'].match` here (which excludes `,[]{}`): the explicit-key
      // value lives in BLOCK context, so a block key WITH a flow char (`? a [a :\n  - x` — the key is the
      // plain scalar "a [a", value the sequence) must still be recognised as a `key:` value-position. The
      // flow snapshot would stop the key body at `[` and miss the colon, letting the fold wrongly open.
      const vps = facts.valuePositions;
      const kvSepIsValuePos = !!vps?.some(v => v.source === 'keyValueSeparator');
      const keyScope = facts.explicitKey?.keyScope;
      const blockKeyTok = grammar.tokens.find(t => t.scope === keyScope && !t.string && t.blockPattern && tokenPatternPrefixBeforeTrailingLookahead(t));
      const keyBlockMatch = blockKeyTok ? unicodeWidenIdentPattern(tokenBlockPatternSource(blockKeyTok)!, grammar) : undefined;
      const keyColonGuard = (kvSepIsValuePos && keyBlockMatch) ? `(?!${keyBlockMatch})` : '';
      // Value-position lookahead: after the node indent is stripped, the line must carry an INLINE
      // BLOCK plain value — either `<key>: <plain>` (mapping value) or a `-`/`?` indicator + `<plain>`
      // (sequence entry / explicit key). The plain value is confirmed by `(?=plainSrc)`, which only
      // succeeds on a real plain-scalar head — so a tag/anchor/quoted/`|`/`>` value never triggers it,
      // and a BARE `key:` introducing a NESTED block (no inline value, EOL after `:`) is excluded
      // because both arms REQUIRE a value: the `:` arm needs `:[\t ]+` (colon + space + plain), and the
      // indicator arm needs `[-?][\t ]+` + plain. This is what keeps `key:\n  nested: v` and the bare
      // `a: b\nc: d` sibling out of the fold. No key begins with a flow bracket, so a line of a flow collection
      // (`{ a: b,\n  c }`) opens no fold: it stays with #flow-mapping/#flow-sequence.
      // The indicator-led arm (`-`/`?` then a value) and the bare `key:`-led arm. Each ends in a plain
      // VALUE confirmed by `(?=plainSrc)`. The indicator arm splits at the value-position guard: after
      // `(?:compactCls[\t ]+)+`, either a `key:` + INLINE plain value (`- a: hello`, the colon group
      // consumes `:[\t ]+` so the value really is inline), OR a plain value that is NOT itself a `key:`
      // (`keyColonGuard`). The second sub-arm is what excludes `? k:\n  -` / `? k:\n  ?`: there `k:` is
      // a `?`-led KEY whose trailing `:` opens a VALUE-POSITION (the value is on the next indented line,
      // a dispatch site), so `(?!key)` fails and the fold does not open — the indented value-block then
      // routes to the shared dispatch (the `-`/`?` indicator scoped structurally). The bare `key:` arm
      // needs `:[\t ]+` (an inline value), so a value-position `key:`-EOL never matches it either.
      const plainVp = `(?:(?:${docAlt})[\\t ]+)?(?:(?:${compactCls}[\\t ]+)++(?>${keyHead}${kvSep}(?:[\\t ]+|$)|)|${keyHead}${kvSep}[\\t ]+)(?=${plainSrc})`;
      // Header-line token includes: the same shape any plain `key: value` line gets, so the header is
      // scoped identically to the top level (only the CONTINUATION changes). Includes the typed-value
      // tokens (`#num`/`#boolnull`) so a SINGLE-line `a: 1` keeps `constant.numeric`, and the full
      // key/sequence/comment set so a deeper STRUCTURAL line (which continuationRule skips) is scoped
      // correctly. Listed only when the key exists.
      const plainHeaderIncs = [
        ...(repository['docstart'] ? [{ include: '#docstart' }] : []),
        ...(repository['docend'] ? [{ include: '#docend' }] : []),
        ...(bsHasExplicitKey ? [{ include: '#explicit-key' }, { include: '#explicit-key-indicator' }] : []),
        ...(repository['dquotekey'] ? [{ include: '#dquotekey' }] : []),
        ...(repository['squotekey'] ? [{ include: '#squotekey' }] : []),
        ...(repository['key'] ? [{ include: '#key' }] : []),
        ...(repository['anchor'] ? [{ include: '#anchor' }] : []),
        ...(repository['alias'] ? [{ include: '#alias' }] : []),
        ...(repository['tag'] ? [{ include: '#tag' }] : []),
        ...(repository['num'] ? [{ include: '#num' }] : []),
        ...(repository['boolnull'] ? [{ include: '#boolnull' }] : []),
        { include: '#plain' },
        ...(repository['comment'] ? [{ include: '#comment' }] : []),
        { include: '#punctuation' },
      ];
      // The continuation-line consumer: `\G[\t ]+` anchors at a re-anchored LINE START with ≥1 leading
      // space (so it never matches the header line, where the engine sits past the indent) — the `while`
      // has already proven the line is a bare-plain continuation — and the body `(?:[^#\n]|#(?<=\S#))*`
      // swallows the line as one opaque plain run, stopping before an inline ` #` comment (a `#` is
      // content only when glued to a non-space, exactly as the plain-scalar body treats it) so the
      // comment falls to `#comment`. Scoped with the plain string scope.
      const continuationRule = { match: '\\G[\\t ]+(?:[^#\\n]|#(?<=[^\\t\\n\\f\\r ]#))*', name: plainContent };
      // Emitted only when the grammar actually has a DEEPER fold (`Indent <leaf> … Dedent`).
      if (fold.hasDeeper) {
        // An explicit key whose value is a block sequence (`? - x` on one line) is NOT a foldable
        // plain scalar — the `-` is a sequence item indicator the #block-sequence region must claim.
        // Guard the plain fold from opening on that head (both indicators are grammar-derived, so the
        // six non-indent grammars regenerate byte-identical). (monogram#12 M5DY.)
        const ekInd = facts.explicitKey?.indicator, seqInd = facts.blockSequence?.indicator;
        const seqInKeyGuard = (ekInd && seqInd) ? `(?!${escapeRegex(ekInd)}[\\t ]+${escapeRegex(seqInd)}[\\t ])` : '';
        repository['plain-continuation'] = emitIndentRegion({
          lookahead: `(?=${seqInKeyGuard}${plainVp})`,
          cont: `\\1[ \\t]++(?!${foldRelease})`,
          blankFirst: true,
          patterns: [continuationRule, ...plainHeaderIncs],
        });
        topPatterns.push({ include: '#plain-continuation' });
      }

      // ── 2a‴. Multi-line EXPLICIT-KEY continuation (`? a\n  true`) ──
      // An explicit key (`? a`) may FOLD across deeper continuation lines exactly like a plain value —
      // `? a\n  true` is the ONE key "a true" (CST: a single key scalar). #plain-continuation already
      // opens on `? a` (its `?` is in `compactCls`), but it scopes the continuation as the VALUE plain
      // scope (`string.unquoted`); a KEY continuation must instead take the KEY scope (entity.name.tag),
      // so the folded key reads consistently with its first line (which #explicit-key scopes as the key).
      // Same structure as #plain-continuation, but pinned to the explicit-key INDICATOR (so a `- ` seq /
      // `key:` value fold stays on #plain-continuation) and the continuation takes the key scope. Ranked
      // ABOVE #plain-continuation (scopeOrder) so a `? `-led header takes the key-scoped continuation.
      const ekFold = facts.explicitKey;
      if (ekFold && fold.hasDeeper) {
        const ekContRule = { match: '\\G[\\t ]+(?:[^#\\n]|#(?<=[^\\t\\n\\f\\r ]#))*', name: `${ekFold.keyScope}.${langName}` };
        // Open on a BARE explicit key only: `?` + ws + a plain scalar that is NOT a `key:` (the
        // `keyColonGuard` value-position bar). `? a\n  b` folds the key "a b" (key-scoped continuation);
        // `? k:\n  -` and `? k: v\n    more` are value-positions — the `?`-led key's trailing `:` opens
        // a value block, so this fold yields and the value line routes to the shared dispatch (the `-`
        // scoped punctuation) / the value-scoped #plain-continuation (`more` → string.unquoted). Before
        // the guard this region swallowed `? k:`'s value line as the KEY scope (the yaml-sites depth-sites bug);
        // the guard is the explicit-key instance of "a fold yields to a value-position".
        repository['explicit-key-continuation'] = emitIndentRegion({
          lookahead: `(?=${escapeRegex(ekFold.indicator)}[\\t ]+(?=${plainSrc})${keyColonGuard})`,
          cont: `\\1[ \\t]++(?!${foldRelease})`,
          blankFirst: true,
          patterns: [ekContRule, ...plainHeaderIncs],
        });
        topPatterns.push({ include: '#explicit-key-continuation' });
      }

      // ── 2a″. BARE plain-scalar SAME-COLUMN fold (monogram#12 §9) ──
      // A plain scalar that is itself a NODE (a document value, or the leading value of an indented
      // block) — NOT a `key:`/`-`/`?` — folds across SAME-COLUMN as well as deeper continuation lines:
      // `scalar\n%YAML 1.2` is the ONE plain scalar "scalar %YAML 1.2" (the `%YAML` line is plain
      // CONTENT, not a directive). The §2a′ region only handles a DEEPER continuation under an
      // inline-value header (`key: v\n  cont`); a bare scalar's continuation may sit at its OWN column,
      // which §2a′'s strictly-deeper `\1[ \t]+` misses. This region begins ONLY on a BARE plain scalar
      // line (a plain head that is NOT a mapping key, sequence `- `, explicit `? `, doc marker, comment,
      // or flow/quoted/anchor/tag — those are excluded by `structRelease`/the plain head class) and
      // folds forward over same-column-OR-deeper lines that are bare plain content, RELEASING at the
      // first STRUCTURAL line (a `key:`/`- `/`? `/doc marker/comment) at any depth and at a DEDENT below
      // the node column. Because it opens only on a BARE plain scalar and releases at structural lines,
      // a mapping/sequence sibling never folds: `a: b\nc: d` — both lines are keys, so it never opens;
      // `- a\n- b\nc` — the `-` lines are structural. The header line is scoped by the normal includes;
      // an inner `begin:$`/`while:\G` body swallows each following line as `string.unquoted` (stopping
      // before an inline ` #` comment, which then falls to `#comment`). structRelease extends §2a′'s
      // `structAhead` with the doc markers (a `---`/`...` ends a doc-body fold).
      const structRelease = `(?:${cmtLit}|${compactAlt}|(?:${docAlt})(?:[\\t ]|$)|${entryBelow})`;
      // The HEADER line is scoped by the normal token includes (so a standalone bare `42`/`true` keeps
      // its `#num`/`#boolnull` typing). A CONTINUATION line that opens with a non-token char (`%`, which
      // no header include matches) would leave that char unscoped and let a LATER `#plain` claim only the
      // tail (`%YAML` → `%` unscoped + `YAML` string). A leftmost catch-all fixes this: `bareCont` is a
      // plain-body run with NO `\G` anchor, so on a continuation line it matches from column 0 (the `%`)
      // — leftmost-wins beats the `#plain` match that starts one char later — scoping the WHOLE line
      // string.unquoted; on the HEADER line the includes match at the same (leftmost) position and, being
      // listed first, win the tie, so header typing is preserved. It stops before a ` #` comment (a `#`
      // is content only when glued to a non-space, as the plain body treats it).
      const bareCont = { match: '(?:[^#\\n]|#(?<=[^\\t\\n\\f\\r ]#))+', name: plainContent };
      // Emitted only when the grammar actually has a SAME-COLUMN fold (`Newline <leaf>`).
      if (fold.hasSameColumn) {
        repository['plain-bare-fold'] = emitIndentRegion({
          lookahead: `(?=${plainSrc})(?!${structRelease})`,
          cont: `\\1(?=[ \\t]*\\S)(?![ \\t]*${structRelease})`,
          blankFirst: true,
          patterns: [...plainHeaderIncs, bareCont],
        });
        topPatterns.push({ include: '#plain-bare-fold' });
      }

      // ── 2c. COMPACT block-sequence — a column-anchored region for nested `- - …` (monogram#24) ──
      // The §2a′/§2a″ plain folds are LINE-relative (their `\1` is the line's leading whitespace), but
      // a YAML continuation is NODE-relative (more indented than the ENCLOSING dash/key). For a single
      // sequence (`- a`) or a mapping (`x: y`) the two coincide — the dash/key sits at column 0 = the
      // line indent — so those folds are correct. They DIVERGE only for a COMPACT nested sequence
      // (`- - a`): the inner sequence's dash is at column 2 (after the outer `- ` prefix, which is NOT
      // whitespace), so a sibling `- b` at column 2 reads — to a line-relative `\1=""` fold — as "indented
      // past column 0", and is wrongly folded into the plain scalar `a`. The decider is the inner
      // indicator's column, which no `\1`-relative backref can express (the prefix is `- `, not spaces) and
      // no possessive `[ \t]++` can split from the deeper-fold case `x: y\n  - b` (same line, must fold).
      //
      // The fix carries the inner indicator column by CONSUMPTION — the same idiom as the §2a⁗ block-scalar
      // region — instead of a per-line lookahead RECONSTRUCTION. A `\G`-anchored region opens per compact
      // level and CONSUMES its level's width each line, so the RULE STACK (one frame per `- `) carries the
      // true column through ARBITRARY depth, with no single-frame capture to saturate. We emit it ONLY for
      // the COMPACT case (a dash followed by ANOTHER dash on the same line) — `begin … (?=${dash}[\t ])` —
      // so a single `- a`, a `- key: v` mapping item, a `- {…}`/`- "…"`/`- |` value, etc. are UNTOUCHED
      // (still handled by the top-level token includes + the §2a′ fold), confining this region to the
      // compact-nesting shape.
      //
      // begin `\G( *+)(${dash})([\t ]+)(?=${dash}[\t ])` consumes THIS level's leading indent (`\1`), its
      // dash (group 2, scoped `punctuation`) and the inter-dash run (`\3`, so a multi-space `-  - x` and a
      // mixed `- -  - x` each carry their own run width), then requires a following dash. Being `\G`-relative
      // its body self-include re-opens it at the post-run cursor, so `- - - - a` stacks one consuming frame
      // per inline dash, each advancing `\G` past its own column. while `\G(?>\1[\t ]\3|[\t ]*$)` consumes
      // this level's width (indent + the dash's own column + the run) on each continuation line, or stays on
      // a blank line. The continuation cursor, after all stacked frames consume, lands at exactly the inner
      // node column.
      //
      // RECLAIM vs FOLD falls out of the consume — no per-column lookahead, no saturating reconstruction.
      // A continuation line whose indent the stacked whiles fully consume leaves `\G` AT a dash (a
      // same-column sibling): the body scopes it `punctuation`. A line STRICTLY DEEPER leaves residual
      // leading whitespace at the carried `\G`, which the body's #block-fold — re-anchored from `^` to `\G`
      // so it tests the CARRIED mid-line cursor, not line start — folds to `string.unquoted` (a plain-scalar
      // continuation). This `\G`-coupling is what splits the oracle-opposite pair the old saturated single
      // column could not: after `- - - - a` (d=4, 3 consuming frames carry to col 6) a sibling at col 8 has
      // residual whitespace → fold; after `- - - - - a` (d=5, 4 frames carry to col 8) the col-8 dash sits
      // AT the carried cursor → punctuation. Both are correct at every depth because the carry is per-level
      // recursive, not a fixed-arity formula (verified d=1..12, uniform and mixed compaction, vs the eemeli
      // CST oracle — the deepest-sibling section of test/yaml-sites.ts). A sibling-opened multi-line nest
      // (`- - a\n  - - b\n    - c`) works the same way: each line re-anchors via the meta.stream wrapper and
      // the consume carries its column. The region RELEASES on a dedent or a non-dash line at the column, so
      // a column-0 `key:` after the sequence is not swallowed. Portable Oniguruma only — no variable-length
      // lookbehind (RedCMD's `(?<![^\t ][\t ]*+:|---)` is rejected by Onigmo / GitHub-Linguist), no
      // cross-frame backref; the carry is pure `\G`-relative consumption.
      const blockSeq = facts.blockSequence;
      if (blockSeq) {
        const dash = escapeRegex(blockSeq.indicator);
        // The item's plain VALUE folds across DEEPER lines (a multi-line plain scalar) but releases at a
        // same-column sibling (reclaimed by the sequence `while`). Opens only on a BARE plain head (not a
        // key/indicator/comment — those are scoped by the dispatch includes), then an inner string region
        // scopes content until an inline ` #` comment (which falls to #comment). Mirrors RedCMD #block-plain-out.
        repository['block-plain-item'] = {
          begin: `(?=${plainSrc})(?!${structAhead})`,
          while: '\\G',
          patterns: [
            { begin: '\\G', end: '(?=(?>[\\t ]++|\\G)#)', name: plainContent, patterns: [
              { match: '\\G[\\t ]++', name: plainContent }, { match: '[\\t ]++$', name: plainContent }] },
            { begin: '(?!\\G)', while: '\\G', patterns: commentIncludeKeys.map(k => ({ include: `#${k}` })) },
          ],
        };
        // The region SHELL (begin/while/captures); its body `patterns` is filled at the END (after the
        // top-level dispatch is built + ordered), since the item content reuses that full dispatch. The
        // begin consumes `( *+)` (this level's indent, `\1`) + the dash (group 2, `punctuation`) + `([\t ]+)`
        // (the inter-dash run, `\3`); the `while` `\G(?>\1[\t ]\3|[\t ]*$)` consumes that same width each
        // continuation line, carrying the column by CONSUMPTION (no `\1\2 \4` reconstruction to saturate).
        // A fully-consumed line lands `\G` AT a sibling dash (body → punctuation); a strictly-deeper line
        // keeps residual whitespace there (body's `\G`-anchored #block-fold → string); a blank line stays.
        repository['block-sequence'] = {
          begin: `\\G( *+)(${dash})([\\t ]+)(?=${dash}[\\t ])`,
          beginCaptures: { '2': { name: `punctuation.${langName}` } },
          while: `\\G(?>\\1[\\t ]\\3|[\\t ]*$)`,
          patterns: [],
        };
        // ── A block-mapping VALUE introduced by `${kvSep}`-at-EOL, INSIDE a compact item (`- key:` then an
        // indented value block) ──
        // A sibling sequence item whose value is a deeper block (`  - k:\n    - x`, `  - ? k\n    :\n …`) opens
        // a value block whose nodes (`    - x`) are MORE indented than the item's `-` (column 2). #block-fold
        // (a plain-scalar continuation) would WRONGLY fold those deeper structural lines into a string, because
        // it can't see that the item line ended in a value-position `:` (it is `^`-anchored + stateless). This
        // region carries exactly that state: a `${kvSep}` at end-of-line opens it, and its body RE-DISPATCHES
        // the deeper value block through the SAME full dispatch (so a deeper `- x` sequence item is scoped
        // `punctuation`, a deeper `k:` mapping entry keeps its #key structure, …), with #block-fold REMOVED
        // from its body so the value block is never folded. The `while` stays on any line that begins with
        // whitespace (a line of the value block, after the outer #block-sequence `while` ran) or is blank; it
        // RELEASES at a sibling/dedent — the parent #block-sequence `while`'s consuming arm (arm 1) eats a
        // same-column sibling's indent first, leaving `\G` at the dash so this `(?=[\t ])` fails and the
        // value block releases, handing the sibling back to the sequence. So `- - a\n  - k:\n    - x` (the
        // `- x` is the mapping value's sequence item → `punctuation`) while `- - a\n   - b` (no value-position
        // `:`, so this never opens → the deeper `- b` folds via #block-fold → `string`). DERIVED from
        // `indent.keyValueSeparator`; its body is filled with the same dispatch at the END.
        const noValueYet = `(?=[\\t ]*$|[\\t ]+${cmtLit})`;
        repository['block-value'] = {
          begin: `${kvSep}${noValueYet}`,
          beginCaptures: { '0': { name: `punctuation.${langName}` } },
          while: '\\G(?>(?=[\\t ])|[\\t ]*$)',
          patterns: [],
        };
        // The same for an item that is only a tag or an anchor so far (`- !Join`, then its items below).
        repository['block-value-properties'] = {
          begin: `((?:[&!][^\\t\\n\\f\\r \\[\\]{},]*[\\t ]*)++)(?=$|${cmtLit})`,
          beginCaptures: { '1': { patterns: ['anchor', 'tag'].filter(k => repository[k]).map(k => ({ include: `#${k}` })) } },
          while: repository['block-value'].while,
          patterns: [],
        };
        // A deeper line (kept alive by the `while`'s arm 2) that is NOT a nested sibling folds into the
        // current item's scalar. Anchored at LINE START (`^`), so it NEVER fires on the header line's inline
        // inner item (which sits past column 0, after the outer `- `): only a continuation line begins at
        // column 0. A leading `#` (a whitespace-preceded comment) is excluded so it falls to #comment, and
        // `foldExclude` excludes a deeper KEY line (`<scan>: `) so a mapping ITEM VALUE's deeper entry
        // (`- - a: 1\n    b: 2`) keeps its #key structure instead of folding — the exclusion DROPS the
        // compact indicators from `structAhead`, since a deeper `- b` (no sequence at its column) IS a fold
        // (`- - a\n   - b` = `[["a - b"]]`), the whole point of this rule. The body is one opaque plain run
        // stopping before an inline ` #` (same idiom as the §2a′ continuation / §2a″ bareCont). Listed in
        // the region body right AFTER the self-include so a deeper COMPACT line opens a nested
        // #block-sequence instead of folding. (monogram#24 deeper residual.)
        const foldExclude = `(?:${cmtLit}|${keyHead}${kvSep}(?:[\\t ]|$))`;
        repository['block-fold'] = {
          // group 1 is all of the indentation, or, before a comment or the line's end, all but what follows its last space.
          // Written as these two so that a line the exclusion refuses is read once, not once per space.
          match: `\\G([\\t ]++|[\\t ]+(?= \\t*+(?:[${cmtCc}\\r\\n]|$)))(?=[^\\t\\r\\n${cmtCc}])(?!${foldExclude})((?:[^${cmtCc}\\n]|${cmtLit}(?<=[^\\t\\n\\f\\r ]${cmtLit}))*)`,
          captures: { '2': { name: plainContent } },
        };
        topPatterns.push({ include: '#block-sequence' });
      }
    }
  }

  // ── 2b. Explicit mapping key (`? key`) ──
  // An indentation grammar may flag a mapping key by a PRECEDING indicator instead of a
  // trailing separator (YAML `? key`). The key scalar then has no `:` and the flat token loop
  // above scopes it as an ordinary string; re-scope the scalar that immediately follows the
  // indicator as a key. A flat per-token rule can't see the preceding indicator, but a
  // contextual MATCH can — the indicator is captured in the same rule. Derived from the grammar
  // (the indicator literal, the key scope, the key body); null for non-indentation grammars.
  const explicitKey = facts.explicitKey;
  if (explicitKey) {
    // `(indicator)( whitespace )(optional node-prefix: anchors/tags)(key-scalar)` on one line — the
    // dominant explicit-key shape. The node-prefix decorators (`? &a key` / `? !!t key`) get one
    // CAPTURING group per scope so they are scoped (anchor/tag), not silently consumed; the key
    // scalar's capture index follows them: 1=indicator, 2=ws, 3…N=prefix scopes, N+1=key.
    const prefixCaps: Record<string, { name: string }> = {};
    const prefixAlts: string[] = [];
    let grp = 3;
    for (const pg of explicitKey.prefixGroups) {
      prefixAlts.push(`(${pg.pattern})`);
      prefixCaps[String(grp)] = { name: `${pg.scope}.${langName}` };
      grp++;
    }
    const prefixGroup = prefixAlts.length ? `(?:(?:${prefixAlts.join('|')})[\\t ]+)*` : '';
    repository['explicit-key'] = {
      match: `(${escapeRegex(explicitKey.indicator)})([\\t ]+)${prefixGroup}(${explicitKey.keyBody})`,
      captures: {
        '1': { name: `punctuation.definition.map.key.${langName}` },
        ...prefixCaps,
        [String(grp)]: { name: `${explicitKey.keyScope}.${langName}` },
      },
    };
    topPatterns.push({ include: '#explicit-key' });

    // The explicit-key INDICATOR alone on its line — a multi-line / collection key whose body is on
    // the FOLLOWING lines (`?\n- a\n- b\n: …`), so the same-line `? key` rule above doesn't reach it.
    // Scope the bare indicator as the same map-key punctuation. The blank/comment-only rest-of-line
    // lookahead keeps it from stealing a `?` that is plain-scalar content (a plain scalar that merely
    // ends in `?` is matched as one token starting earlier, so leftmost-match leaves this alone).
    repository['explicit-key-indicator'] = {
      match: `(${escapeRegex(explicitKey.indicator)})(?=[\\t ]*(?:#|$))`,
      captures: { '1': { name: `punctuation.definition.map.key.${langName}` } },
    };
    topPatterns.push({ include: '#explicit-key-indicator' });

    // A block scalar can ALSO be an explicit key (`? |` / `? >`). An implicit key must be a single
    // line, so a multi-line block scalar key is ALWAYS `?`-introduced. The block scalar itself is
    // scoped like ANY block scalar — introducer (`|`/`>`) → the block-scalar keyword, body →
    // string.unquoted.block — and the KEY-ness is carried by the `?` (map-key punctuation) + the `:`
    // separator, NOT by recolouring the body as a name. (`|`/`>` is a control sigil, never a name; and
    // a block scalar should read the SAME in key or value position — the official grammar does exactly
    // this.) Same PORTABLE structure as §2a (forward-captured node indent + funky body), gated on the
    // `?` indicator. Ranked above the value-position block scalar (scopeOrder) so `? |` wins; a `: |`
    // value has no leading `?`, so it is untouched.
    if (blockScalar && bsFunkyIntroRule) {
      repository['blockscalar-key'] = {
        begin: `^([ \\t]*)(${escapeRegex(explicitKey.indicator)})([\\t ]+)(?=${bsIntro}[\\t ]*(?:#|$))`,
        beginCaptures: { '2': { name: `punctuation.definition.map.key.${langName}` } },
        while: '\\G(?=\\1[ \\t]|[ \\t]*$)',
        patterns: [bsFunkyIntroRule(bsIndicatorScope, bsContentScope), ...bsHeaderIncludes],
      };
      topPatterns.push({ include: '#blockscalar-key' });
    }
  }

  // ── 2b′. Malformed directive line (monogram#12 #4) ──
  // A directive owns its whole line (§6.8): `%YAML 1.2 foo` is an ILLEGAL directive (bad arity), and
  // the parser rejects it — YamlDirective's arity lookahead fails and the generic Directive excludes
  // the `%YAML␣` prefix, so NEITHER token matches and the trailing `foo` falls through to the plain-
  // scalar tokens, which paint it as a stray `string.unquoted`. But a `%` can never BEGIN a plain
  // scalar (YAML §7.3.3 — `%` is a c-indicator, excluded from ns-plain-first), so a `%`-led line the
  // clean directive tokens did NOT claim is always a malformed directive, never real scalar content.
  // Re-scope the whole line AS A DIRECTIVE (keyword.other.directive) — the malformed trailing token is
  // directive content (#4 `%YAML 1.2 foo`, #8 glued `%YAML 1.1#…`), and Monogram highlights questionable-
  // but-renderable content NORMALLY rather than splashing `invalid.illegal` (the #12 #3 stance; this also
  // matches the neutral `yaml`-CST oracle, which recovers such a line as a directive). The indicator
  // (`%`) is read from the directive tokens' leading literal (never hardcoded); ranked just BELOW the
  // clean directives and ABOVE the plain scalars (scopeOrder 6.5) so it only catches what they left and
  // beats the stray-scalar mis-scope. Highlight-only — the parser still rejects the line. The `^` anchor
  // pins it to a line-start `%` (an indented `%` mid-line — e.g. a `key: %v` value — stays a scalar).
  const leadsOf = new Map<string, string>();   // a rule that is not a token's: the characters it can start with
  const directiveToks = grammar.tokens.filter(t => /(^|\.)keyword\.other\.directive(\.|$)/.test(t.scope ?? ''));
  if (directiveToks.length) {
    const lead = directiveToks.map(t => tokenPatternLeadingSource(t)).find((s): s is string => !!s);
    const indicator = lead ? [...lead][0] : '';
    if (indicator) {
      repository['directive-malformed'] = {
        match: `^[ \\t]*(${escapeRegex(indicator)}[^\\n]*?)[\\t ]*$`,
        captures: { '1': { name: `keyword.other.directive.${langName}` } },
      };
      leadsOf.set('directive-malformed', ` \t${indicator}`);
      topPatterns.push({ include: '#directive-malformed' });
    }
  }

  // ── 2c. Flow collections (`{ … }` mapping / `[ … ]` sequence) as nested begin/end regions ──
  // A flat token grammar mis-scopes a flow mapping's keys (the enclosing bracket — invisible to a
  // context-free token — decides whether an entry-leading scalar is a key or a sequence value).
  // Emit nested begin/end regions (the TM scope stack carries flow depth) modelled on the
  // maintained RedCMD grammar: inside a MAPPING the entry-leading scalar is a key (entity.name.tag),
  // inside a SEQUENCE a scalar is a key only when a `:` separator follows. All shapes — bracket
  // pair, `:`/`,` separators, plain/quoted scalar patterns, key scope — are DERIVED (see
  // detectFlowCollections); null for every non-flow grammar, so other families are untouched.
  const flow = facts.flowCollections;
  if (flow) {
    const ln = langName;
    const P = `punctuation.${ln}`;
    // Resolve a DECLARED bare scope (from indent.flowScopes) to a full scope, or fall back to the
    // generic `P`. The grammar supplies the language-flavoured names (mapping/sequence/key-value);
    // the engine only appends the language suffix — so gen-textmate stays agnostic (no hardcoded names).
    const withLang = (bare: string | null): string => bare ? `${bare}.${ln}` : P;
    const kvScope = withLang(flow.keyValueScope);          // the flow-mapping `:` key/value separator
    const ekScope = withLang(flow.explicitKeyScope);       // the flow `?` explicit-key indicator
    // Comment includes (derived from the grammar's comment-scoped tokens — not a hardcoded key),
    // spread into every flow sub-region so a `#…` comment is scoped even mid-entry / mid-value.
    const commentIncs = commentIncludeKeys.map(k => ({ include: `#${k}` }));
    const start = flow.plainStart;                 // plain-scalar leading char class (bare)
    // The flow-boundary char class: every flow bracket (open AND close) + the entry separator
    // (`{`,`}`,`[`,`]`,`,`). A flow scalar/entry/value ends before any of them — a `,` (next entry),
    // a closer (`}`/`]`), or a nested-collection opener (`{`/`[`, which begins the value). The
    // key/value separator colon is NOT a boundary char (it separates key from value WITHIN an
    // entry); it is handled by the dedicated colonSep branch below.
    const closers = [...new Set(flow.colls.flatMap(c => [c.open, c.close, c.sep]))];
    const closeCls = closers.map(escapeForCharClass).join('');     // for a [...] class
    const colon = flow.colls.map(c => c.colon).find(Boolean) ?? ':';
    const eColon = escapeRegex(colon);
    // A flow scalar ENDS before: a separator-colon (`:` + flow-indicator/space/EOL), any closer
    // (`,`/`}`/`]`), or a ` #` comment. (No `$` — a multi-line flow scalar spans lines.)
    const colonSep = `${eColon}(?=[\\s${closeCls}]|$)`;
    const flowEnd = `(?=[\\t ]*(?:${colonSep}|[${closeCls}])|(?:^|[\\t ])#)`;
    const beforeClose = `(?=[${closeCls}])`;       // entry/value end: before a closer
    // Does a `:` separator follow the upcoming plain scalar? (sequence single-pair-map test)
    const hasColonAhead = `(?=(?:${start})(?:[^${escapeForCharClass(colon)}#${closeCls}]|${eColon}(?![\\s${closeCls}])|(?<=\\S)#)*${colonSep})`;

    // Build the quoted-key region for a string-flagged quote token (carries entity.name.tag). The
    // quote DELIMITER is the token pattern's first char (derived, never a hardcoded `"`/`'`), and
    // applyEndPatternLast is set when the escape IS the doubled quote (`''`) — otherwise an empty
    // `''` would be read as close-then-reopen instead of one escaped quote.
    const quoteChar = (pat: string): string => pat[0] === '\\' ? pat.slice(0, 2) : pat[0];
    const quoteKeyRegion = (q: string, scope: string, esc: string | null): TmPattern => ({
      name: `${scope}.${ln} ${flow.keyScope}.${ln}`,
      begin: escapeRegex(q), beginCaptures: { '0': { name: `punctuation.definition.string.begin.${ln}` } },
      end: escapeRegex(q), endCaptures: { '0': { name: `punctuation.definition.string.end.${ln}` } },
      ...(esc ? { patterns: [{ match: esc, name: `constant.character.escape.${ln}` }] } : {}),
      ...(esc === q + q ? { applyEndPatternLast: true } : {}),
    });
    const quoteIncludes: { include: string }[] = [];
    const quoteChars: string[] = [];
    if (flow.dq && flow.dqScope) { const q = quoteChar(flow.dq); quoteChars.push(q); repository['flow-key-double'] = quoteKeyRegion(q, flow.dqScope, flow.dqEscape); quoteIncludes.push({ include: '#flow-key-double' }); }
    if (flow.sq && flow.sqScope) { const q = quoteChar(flow.sq); quoteChars.push(q); repository['flow-key-single'] = quoteKeyRegion(q, flow.sqScope, flow.sqEscape); quoteIncludes.push({ include: '#flow-key-single' }); }
    const quoteCls = quoteChars.map(escapeForCharClass).join('');   // for a [...] class
    // A quoted-scalar match (for the sequence map-key lookahead "quoted then colon").
    const quoteAlts = [flow.dq, flow.sq].filter(Boolean) as string[];

    // The VALUE colon (a flow separator `:`); and the JSON-style value colon glued after a closed
    // key (`{"a":b}` — `:` preceded by a quote/closer/line-start, where no space-separator exists).
    repository['flow-map-value'] = {
      begin: colonSep, beginCaptures: { '0': { name: kvScope } }, end: beforeClose,
      patterns: [...commentIncs, { include: '#flow-node' }],
    };
    repository['flow-map-value-json'] = {
      begin: `(?<=[${quoteCls}${closeCls}])[\\t ]*${eColon}|(?<=^)[\\t ]*${eColon}`,
      beginCaptures: { '0': { name: kvScope } }, end: beforeClose,
      patterns: [...commentIncs, { include: '#flow-node' }],
    };
    // A plain scalar as a VALUE / as a KEY (entity.name.tag); both end at the flow boundary.
    repository['flow-plain'] = { begin: `(?=${start})`, end: flowEnd, name: `${flow.plainScope}.${ln}` };
    repository['flow-key-plain'] = { begin: `\\G(?=${start})`, end: flowEnd, name: `${flow.plainScope}.${ln} ${flow.keyScope}.${ln}` };

    // A flow NODE = any value in flow context (nested collection, alias/anchor/tag, quoted, typed,
    // plain). The decorator/scalar token includes are taken from the grammar's existing token keys.
    const has = (k: string) => !!repository[k];
    const nodeIncludes: { include: string }[] = [...commentIncs];
    for (const c of flow.colls) nodeIncludes.push({ include: c.colon ? '#flow-mapping' : '#flow-sequence' });
    for (const k of ['anchor', 'tag', 'alias', 'dquote', 'squote', 'num', 'boolnull']) if (has(k)) nodeIncludes.push({ include: `#${k}` });
    nodeIncludes.push({ include: '#flow-plain' });
    const seenInc = new Set<string>();
    repository['flow-node'] = { patterns: nodeIncludes.filter(p => !seenInc.has(p.include) && seenInc.add(p.include)) };

    // The explicit `? key` indicator (if the grammar models one): a `?` followed by a flow
    // boundary opens a key region. Derived from the explicit-key indicator when present.
    const qmark = explicitKey ? escapeRegex(explicitKey.indicator) : null;
    const explicitKeyEntry: TmPattern[] = qmark ? [{
      role: 'flow explicit key',
      begin: `${qmark}(?=[\\s${closeCls}]|$)`, beginCaptures: { '0': { name: ekScope } }, end: beforeClose,
      patterns: [...commentIncs, { include: '#flow-mapping-map-key' }, { include: '#flow-map-value' }, { include: '#flow-node' }],
    }] : [];

    // Emit one region per collection. A MAPPING (`colon != null`): every entry-leading scalar is a
    // key. A SEQUENCE: a scalar is a key only when a `:` separator follows (single-pair map element).
    for (const c of flow.colls) {
      const eOpen = escapeRegex(c.open), eClose = escapeRegex(c.close), eSep = escapeRegex(c.sep);
      // The SPECIFIC open/close/separator scopes the grammar declared for THIS collection (mapping vs
      // sequence — the names are the grammar's, not the engine's); null → the generic `P`.
      const beginScope = c.punct ? `${c.punct.begin}.${ln}` : P;
      const endScope = c.punct ? `${c.punct.end}.${ln}` : P;
      const sepScope = c.punct ? `${c.punct.separator}.${ln}` : P;
      if (c.colon) {
        // A YAML flow mapping `{ … }` is a bracket region. CALLER predicate: detectFlowCollections
        // found a collection rule (`OPEN … CLOSE` seq) whose entry rule carries a `:` key/value
        // separator (`c.colon != null`). Recurse is via the body's `#flow-node` include (which
        // re-includes #flow-mapping/#flow-sequence for nested collections).
        repository['flow-mapping'] = emitBracketRegion({
          name: `meta.flow.mapping.${ln}`,
          openLit: eOpen, closeLit: eClose, beginCapName: beginScope, endCapName: endScope,
          bodyPatterns: [
            ...commentIncs, { match: eSep, name: sepScope },
            { include: '#flow-mapping-map-key' }, { include: '#flow-map-value-json' }, { include: '#flow-map-value' }, { include: '#flow-node' },
          ],
        });
        repository['flow-mapping-map-key'] = {
          patterns: [
            ...explicitKeyEntry,
            ...(quoteIncludes.length ? [{
              begin: `(?=[${quoteCls}])`, end: beforeClose,
              patterns: [...commentIncs, ...quoteIncludes, { include: '#flow-map-value-json' }, { include: '#flow-map-value' }], patternsRole: 'flow quoted key content',
            }] : []),
            { begin: `(?=${start})`, end: beforeClose,
              patterns: [...commentIncs, { include: '#flow-key-plain' }, { include: '#flow-map-value' }] },
          ],
        };
      } else {
        // A YAML flow sequence `[ … ]` is a bracket region. CALLER predicate: same collection-rule
        // shape, but the entry rule has NO `:` separator (`c.colon == null`). Same #flow-node recurse.
        repository['flow-sequence'] = emitBracketRegion({
          name: `meta.flow.sequence.${ln}`,
          openLit: eOpen, closeLit: eClose, beginCapName: beginScope, endCapName: endScope,
          bodyPatterns: [
            ...commentIncs, { match: eSep, name: sepScope },
            { include: '#flow-sequence-map-key' }, { include: '#flow-map-value-json' }, { include: '#flow-map-value' }, { include: '#flow-node' },
          ],
        });
        repository['flow-sequence-map-key'] = {
          patterns: [
            ...explicitKeyEntry,
            ...(quoteAlts.length ? [{
              begin: `(?=(?:${quoteAlts.join('|')})[\\t ]*${eColon})`, end: beforeClose,
              patterns: [...commentIncs, ...quoteIncludes, { include: '#flow-map-value-json' }, { include: '#flow-map-value' }], patternsRole: 'flow quoted key content',
            }] : []),
            { begin: `(?<=[\\t ${closeCls}]|^)${hasColonAhead}`, end: beforeClose,
              patterns: [...commentIncs, { include: '#flow-key-plain' }, { include: '#flow-map-value' }] },
          ],
        };
      }
    }
    // Top-level: the flow regions open on a `{`/`[` (which a plain scalar can never lead, so no
    // overlap with the scalar tokens); ranked before #punctuation so the bracket opens the region.
    for (const c of flow.colls) topPatterns.push({ include: c.colon ? '#flow-mapping' : '#flow-sequence' });

    // ── A token that reads differently in block context ──
    // In a flow collection `,` `[` `]` `{` `}` end a plain scalar; in block text they are content (`a: b, c`,
    // `x[0]: 1`, `15, 20` is no number). The grammar states both readings (`pattern`, `blockPattern`). The rules
    // above took the first; the top level is block text and takes the second, and #flow-node keeps the first.
    for (const t of grammar.tokens) {
      const key = t.name.toLowerCase(), rule = repository[key], block = tokenBlockPatternSource(t);
      if (!rule?.match || block === undefined) continue;
      for (const i of repository['flow-node'].patterns as { include?: string }[]) if (i.include === `#${key}`) {
        i.include = `#flow-${key}`;
        repository[`flow-${key}`] = { ...rule };
      }
      rule.match = block;
    }
  }

  // ── 3. Collect all literals from rules ──
  const allLiterals = facts.allLiterals;

  const hasTypeAnnotations = facts.typeAnnotations;

  // `someName` before a `=>` or a `=`, where no other text can stand: cheaper to compile than the
  // identifier's own pattern, which these lookaheads would hold several times.
  const anyName = '[^\\s()\\[\\]{}<>,;:=]+';
  // What stands before the name of a function or a member: a `*` there marks a generator, and is no operator.
  const markScope = (l: string) => (l === '*' ? 'keyword.generator.asterisk' : getScope(scopeOverrides, l));
  // A name with the type of a function (`a: () => void`, `b?: <T>(c: T) => D`) is drawn as a function's. A
  // type that begins with one of these is that (`(A)` is a type in brackets), and so is one whose `(` ends its line.
  // (`(a: A) => B` in brackets of its own, `a: ((b: B) => C) | null`, but no array of them, `((b: B) => C)[]`,
  // and nothing where the line ends behind the two brackets)
  const functionTypeAhead = hasTypeAnnotations && facts.parenArrowParams ? `\\s*:\\s*(?:\\((?=\\(\\s*\\S)(?!.*\\)\\[))?(?:<|\\(\\s*(?:\\)|\\.\\.\\.|${anyName}\\s*[:,]|$))` : null;
  // A name (a member's with `mark`, for `#a`): in group `at` where `ahead` shows that it holds a function, else in the one after.
  const nameOrFunction = (mark: string, ahead: string | null, nameScope: string, at: number, name = `${mark}${identPattern}`) => ({
    source: ahead ? `(?:(${mark}(?![0-9])${wholeName})(?=${ahead})|(${name}))` : `()(${name})`,
    captures: { [at]: { name: `entity.name.function.${langName}` }, [at + 1]: { name: nameScope } },
  });

  // Ensure simple-type exists for type annotation inner patterns
  if (hasTypeAnnotations && !repository['simple-type']) {
    repository['simple-type'] = {
      match: identPattern,
      name: `entity.name.type.${langName}`,
    };
  }

  // An expression inside brackets that are not its own (a default value `{ d = f(a, b) }`, a computed
  // key): each pair in it is a region ahead of $self, after what opens with a bracket itself (an arrow's
  // parameter list), so that its separators and closers end nothing outside it.
  const nestedBracketsInValue = (): { include: string }[] => [...arrowParamIncludes, ...[')', ']', '}'].flatMap(nestedBracket)];
  const bracketedExpression = () => ({ patterns: [...nestedBracketsInValue(), { include: '$self' }], patternsRole: 'expression with brackets' });

  // ── Where a type region ends ──
  // One test ends every region that holds a type and is closed by no bracket of its own: at a line
  // break the type goes on only where the next line begins with what may follow a complete type
  // there (highlight-facts' typeLines: `|`, `&`, `.`, `=>`) or with a comment. Any other line is the
  // next member, parameter or statement, whether or not a `;` or `,` stood before it. The test is an
  // `end`, asked only while no nested region is open: the same line of text goes on inside a comment,
  // a template or a bracket and ends the type outside them, so a `while`, which sees the line's text
  // alone, cannot tell. A type still DUE at the line break (`x: A |`) is held by #type-operand.
  const typeLines = facts.typeLines;
  const typeLiterals = facts.typeLiterals;
  // a literal at the start of a line, and not the start of a longer one (`|` of `||`)
  const lineLit = (l: string): string => {
    const longer = [...allLiterals].filter(m => m !== l && m.startsWith(l)).map(m => escapeForCharClass(m[l.length]));
    return escapeRegex(l) + (isKeywordLiteral(l) ? '\\b' : longer.length ? `(?![${[...new Set(longer)].join('')}])` : '');
  };
  const commentAhead = facts.commentOpeners.filter((o, _, all) => !all.some(p => p !== o && o.startsWith(p))).map(escapeRegex);
  // `end` alternative: the line begins with none of `goesOn` and no comment
  const lineEnds = (goesOn: string[], ...patterns: string[]): string => `^(?=\\s*(?!${[...goesOn.map(lineLit), ...commentAhead, ...patterns].join('|')})\\S)`;
  // `|` + the line test of a complete type, where `extra` may follow it too (`?` of a conditional)
  const typeEndsAtLine = (...extra: string[]): string => (typeLines ? `|${lineEnds([...typeLines.continuers, ...extra])}` : '');
  // A bracket of a type that was never closed (`type A = {` while typing) ends, besides at its own closer,
  // at what no element of its list holds: another bracket's closer or a `;` (`foreign`), and a line that
  // begins with a statement word and what no member or element has after such a word.
  // Where no member can stand (`names` false: a list, not an object type) a reserved word has an element or a cast behind it too (`return <`).
  const statementAtLine = (names = true): string => {
    const words = typeLines?.statementWords ?? [], reserved = names ? [] : words.filter(w => facts.reservedWords.has(w));
    const at = (ws: string[]) => `(?:${ws.map(escapeRegex).join('|')})\\s+`;
    return words.length ? `|^(?=\\s*${reserved.length ? '(?:' : ''}${at(words)}[^\\s?:(<,;=})\\]>/|&.]${reserved.length ? `|${at(reserved)}<)` : ''})` : '';
  };
  // … and a list of types also at a line that begins with a call: no type is a name and a `(`.
  const typeWords = [...typeLiterals].filter(isKeywordLiteral).map(escapeRegex);
  // … and the head of a class at a line that begins with the word of an import or export.
  const moduleAtLine = facts.moduleLists ? `|^(?=\\s*(?:${facts.moduleLists.heads.map(escapeRegex).join('|')})\\s)` : '';
  const callAtLine = (name: string) => typeLines ? `|^(?=\\s*${typeWords.length ? `(?!(?:${typeWords.join('|')})\\b)` : ''}${name}\\s*\\()` : '';
  const listEnd = (foreign: string, name = identPattern): string => (typeLines ? `|(?=[${foreign}])${callAtLine(name)}${statementAtLine(false)}` : '');
  // (between angle brackets a call may be a member's, `a.b(`: no parameter's default stands there)
  const callee = `${identPattern}(?:\\s*\\??\\.\\s*${identPattern})*`;
  // … nor does one of its types begin a line with a name and a `:` or a `=` (a member or an attribute stands there), or with
  // an element's tag (`<T>(`, `<T,` and `<T extends` begin a function type).
  const noTypeAtLine = !typeLines ? '' : `|^(?=\\s*(?:${identPattern}(?:\\??:|\\s*=(?![>=]))${view ? `|<(?:/|(?:${identPattern})(?![\\w.-]*(?:\\s*,|\\s+extends\\b|>\\s*\\())[\\s/>.-])` : ''}))`;
  for (const k of ['generic-type', 'generic-call']) if (repository[k]?.end) repository[k].end += listEnd(';)\\]}', callee) + noTypeAtLine;
  // … and a `<` after a name, which may begin a list or be a comparison (`total<limit` above `return (`), at the same lines.
  // (Undecided over lines, so a string in it is drawn as one, and it ends at a line that begins with the closer of a bracket around it.)
  for (const k of ['generic-call-multiline', 'angle-bracket-continuation']) if (repository[k]?.end) {
    repository[k].end += callAtLine(callee) + statementAtLine(false) + noTypeAtLine + (typeLines ? '|^(?=\\s*[)\\]}])' : '');
    if (typeLines) repository[k].patterns!.push(...literalLiteralKeys.filter(x => repository[x]?.begin && repository[x].name?.startsWith('string.')).map(x => ({ include: `#${x}` })));
  }
  if (typeLines && hasTypeAnnotations) {
    const word = (l: string) => (isKeywordLiteral(l) ? `\\b${l}` : escapeRegex(l));
    // Zero-width, from the operator that ends a line to the type on a later one: while it is open the
    // line test above is not asked. A line that begins with a statement, a call or a member (`a: b`, `readonly a?: b`) is no
    // type: the operand was never written, and the regions around it end there too.
    repository['type-operand'] = {
      begin: `(?<=${typeLines.operandDue.map(word).join('|')})(?=\\s*${commentAhead.length ? `(?:(?:${commentAhead.join('|')}).*)?` : ''}$)`,
      end: `(?=${commentAhead.length ? `(?!${commentAhead.join('|')})` : ''}\\S)${callAtLine(callee)}${statementAtLine(false)}|^(?=\\s*(?>${identPattern}\\s+)*${identPattern}\\??:)`,
      ...commentList(),
    };
  }

  // A function's head goes on, on a new line, with its type parameters, parameters, return type or
  // body; a signature without a body ends at any other line.
  const signatureEndsAtLine = `|${lineEnds(['(', '{', ...hasTypeAnnotations ? ['<', ':'] : []])}`;

  // Type-paren: (...) inside type contexts for grouped types and arrow function types
  const hasParenType = facts.parenType;
  if (hasParenType && hasTypeAnnotations) {
    // (a role of their own: a theme may colour the region of a type, and a grammar say what keeps its brackets from it, `textmateScopes`)
    const captures = (l: string) => { const scope = getScope(scopeOverrides, l); return scope ? { '0': { name: `${scope}.type.${langName}` } } : undefined; };
    repository['type-paren'] = {
      begin: '\\(',
      beginCaptures: captures('('),
      endCaptures: captures(')'),
      end: `\\)${listEnd(';\\]}')}`,
      // patterns filled after type-inner is built
    };
  }

  // Type-bracket: `[ … ]` inside type contexts — a TUPLE type (`[A, B]`) or an
  // indexed-access type's index (`T[K]`). Without this region a tuple's inner `,`
  // (or an object-type member's `: [A, B]` value) prematurely satisfies the
  // enclosing type region's `end` (`#type-object-member` ends on `,`), so every
  // element after the first falls back to value mode. Modelled exactly like
  // #type-paren (recurse via #type-inner), keyed on the SAME signal — the grammar's
  // @type rules containing `[` and `]` (typeLiterals) — so it is agnostic and emitted
  // only when the language actually has bracket types. The brackets have the name VS Code's grammar
  // gives them in a type, and not beside it the `punctuation.bracket` they have in a value: about 20
  // of 65 themes draw that otherwise.
  const hasBracketType = facts.bracketType, typeBracket = { name: `meta.brace.square.${langName}` };
  if (hasBracketType && hasTypeAnnotations) {
    const square = { '0': typeBracket };
    repository['type-bracket'] = {
      begin: '\\[',
      beginCaptures: square,
      end: `\\]${listEnd(';)}')}`,
      endCaptures: square,
      // patterns filled after type-inner is built
    };
  }

  // Type-object-type: { key: Type; ... } inside type contexts
  // Detect if any @type rule has '{' ... '}' alternatives
  const hasObjectType = facts.objectType;
  if (hasObjectType && hasTypeAnnotations) {
    // Detect if the grammar has a private-field-like token (for member ident pattern)
    const hasPrivateFieldsForType = facts.privateFields;
    const objMemberName = nameOrFunction(hasPrivateFieldsForType ? '#?' : '', functionTypeAhead && `\\??${functionTypeAhead}`, `variable.object.property.${langName}`, 1);
    repository['type-object-member'] = {
      name: `meta.type.annotation.member.${langName}`,
      begin: `${objMemberName.source}(\\??)(\\s*:)`,
      beginCaptures: {
        ...objMemberName.captures,
        '3': { name: `keyword.operator.optional.${langName}` },
        '4': { name: `keyword.operator.type.annotation.${langName}` },
      },
      end: `(?=[;},)\\]])${typeEndsAtLine()}`,
      // patterns filled after type-inner is built
    };
    repository['type-object-type'] = {
      name: `meta.object-type.${langName}`,
      begin: '\\{',
      beginCaptures: { '0': { name: `punctuation.definition.block.${langName}` } },
      end: `\\}|(?=[)\\]])${statementAtLine()}`,
      endCaptures: { '0': { name: `punctuation.definition.block.${langName}` } },
      // patterns filled after type-inner is built
    };
  }

  // Type predicate `x is T` (highlight-facts' typePredicateKeywords): the name before the operator is a
  // parameter's. Listed before #simple-type, which would read it as a type.
  const typePredicateKws = facts.typePredicateKeywords;
  if (typePredicateKws.length > 0 && hasTypeAnnotations) {
    const kwAlt = typePredicateKws.map(escapeRegex).join('|');
    const kwScope = getScope(scopeOverrides, typePredicateKws[0]);
    const name = nameOr(facts.parameterWords, `variable.parameter.${langName}`, 1); // (`this is T`)
    const asserts = facts.typeAssertionWords, asserted = nameOr(facts.parameterWords, `variable.parameter.${langName}`, name.size + 3);
    repository['type-predicate'] = {
      match: `${name.source}\\s+(${kwAlt})\\b${asserts.length ? `|\\b(${asserts.map(escapeRegex).join('|')})\\s+(?!(?:${kwAlt})\\b)${asserted.source}` : ''}`,
      captures: { ...name.captures, [String(name.size + 1)]: { name: `${kwScope}.${langName}` },
        ...asserts.length ? { [String(name.size + 2)]: { name: `${getScope(scopeOverrides, asserts[0])}.${langName}` }, ...asserted.captures } : {} },
    };
  }

  // Literal types — a STRING/NUMBER literal can stand as a type (`type X =
  // "foo" | 1`, a generic arg `Foo<"a">`, a literal param-type `(p: "on") =>`).
  // If any @type rule references one of the grammar's string/number literal
  // tokens, re-include those leaf token repo entries inside the type context so
  // the literal keeps its `string`/`constant.numeric` scope rather than falling
  // through to the enclosing region's `meta.type.*` name. Both the trigger
  // (a literal-token ref reachable from a @type rule) and the included keys are
  // derived from the grammar's own tokens/rules — no hardcoded `"`/digit shapes.
  const typeRefs = new Set<string>();
  {
    const walk = (e: RuleExpr): void => {
      switch (e.type) {
        case 'ref': typeRefs.add(e.name); return;
        case 'seq': case 'alt': e.items.forEach(walk); return;
        case 'quantifier': case 'group': walk(e.body); return;
        case 'sep': walk(e.element); return;
      }
    };
    for (const r of grammar.rules) if (r.flags.includes('type')) walk(r.body);
  }
  const literalTypeIncludes: { include: string }[] = [...literalTokenNames].some(n => typeRefs.has(n))
    ? literalLiteralKeys.map(k => ({ include: `#${k}` }))
    : [];
  // A template of a type rule (`\`a${B}\``) is the template token's region with a type in its holes.
  // Without it the text is read as a type, and its last delimiter opens a template after the type.
  for (const tok of hasTypeAnnotations ? grammar.tokens : []) {
    const value = repository[tok.name.toLowerCase()];
    if (!tok.template || !typeRefs.has(tok.name) || !value?.patterns) continue;
    const key = `type-${tok.name.toLowerCase()}`, hole = escapeRegex(tok.template.interpOpen);
    repository[key] = { ...value, patterns: value.patterns.map(p => ('begin' in p && p.begin === hole ? { ...p, patterns: [{ include: '#type-inner' }] } : p)) };
    literalTypeIncludes.push({ include: `#${key}` });
  }

  // Shared type inner patterns — exposed as a repository entry so all consumers
  // reference it via `{ include: '#type-inner' }`.  No shared mutable array;
  // later injections rebuild the patterns array non-destructively.
  // Type operators are derived from @type rule literals.
  const typeInnerPats: (TmPattern | { include: string })[] = hasTypeAnnotations ? [
    ...(repository['type-operand'] ? [{ include: '#type-operand' }] : []),
    // a line comment is taken with its line break: at the line's end its last character (`// so.`) would read as an operator
    ...(repository['type-operand'] ? commentIncludeKeys.map(k => repository[k]).filter(c => c?.match && c.name?.startsWith('comment.line')).map(c => ({ match: `(${c!.match})\\n?`, captures: { '1': { name: c!.name! } } })) : []),
    ...(repository['generic-type'] ? [{ include: '#generic-type' }] : []),
    ...(repository['type-object-type'] ? [{ include: '#type-object-type' }] : []),
    ...(repository['type-paren'] ? [{ include: '#type-paren' }] : []),
    ...(repository['type-predicate'] ? [{ include: '#type-predicate' }] : []),
    // Literal types (string/number literal standing as a type) — before
    // #simple-type so a `"foo"`/`1` keeps its literal scope instead of being
    // swallowed by the surrounding type region's name.
    ...literalTypeIncludes,
    { include: '#simple-type' },
  ] : [];
  // Union/intersection operators — only if present in @type rules
  const typeUnionOps = ['|', '&'].filter(op => typeLiterals.has(op));
  if (typeUnionOps.length > 0) {
    typeInnerPats.push({
      match: `[${typeUnionOps.map(escapeRegex).join('')}]`,
      name: `keyword.operator.type.${langName}`,
    });
  }
  // The signs with a name of their own in the scope map that are written in a type as in a value: the `...` of a
  // tuple's rest and the `.` of `A.B`.
  for (const sign of ['...', '.']) {
    const scope = typeLiterals.has(sign) && getScope(scopeOverrides, sign);
    if (scope) typeInnerPats.push({ match: escapeRegex(sign), name: `${scope}.${langName}` });
  }
  // `[]` (of `T[]`, or the empty tuple) is a pair of #type-bracket with nothing in it. As a region it costs 0.9% more to
  // load: the end of a region is a list of patterns of its own.
  if (repository['type-bracket']) typeInnerPats.push({ match: '\\[\\]', ...typeBracket });
  // Arrow function type — only if => appears in @type rules
  if (typeLiterals.has('=>')) {
    const arrowScope = getScope(scopeOverrides, '=>') ?? 'storage.type.function.arrow';
    typeInnerPats.push({ match: '=>', name: `${arrowScope}.${langName}` });
  }
  // Type annotation colon and comma
  if (typeLiterals.has(':')) {
    typeInnerPats.push({ match: ':', name: `keyword.operator.type.annotation.${langName}` });
  }
  if (typeLiterals.has(',')) {
    typeInnerPats.push({ match: ',', name: `punctuation.separator.comma.${langName}` });
  }
  if (repository['type-bracket']) typeInnerPats.push({ include: '#type-bracket' });
  // Conditional type `T extends U ? X : Y` — scope the connector (`extends`) and
  // the ternary `?`/`:` like the official `#type-conditional`. The region is
  // anchored on the connector keyword: that anchor is what disambiguates the
  // conditional ternary from an OPTIONAL `?` (`{ a?: T }`) or a tuple `[T?]` —
  // the ternary sub-region only exists once we're past an `extends`. Both the
  // connector and the type-inner key are DERIVED (the connector literal comes
  // from detectConditionalType walking the type rule's `<ref> kw <ref> ? <ref>
  // : <ref>` shape; its scope from the scope map; the recursive `#type` slots
  // reuse #type-inner). The inner `#type-inner` greedily consumes nested types
  // INCLUDING their own colons (object types `{ k: V }`, nested conditionals),
  // so the primary end `(?<=:)` matches only the conditional's own colon, and
  // nested conditionals recurse back through #type-inner → #type-conditional.
  //
  // A connector is no conditional where a constraint is meant: a type parameter's in a prefix cast
  // (`<T extends number>(…`), an inferred type's (`${infer N extends number}`, `[infer A extends B, C]`).
  // So the region also ends at `>`, `,`, `;` and a closing bracket: at the conditional's own nesting
  // level none of them stands inside one (a bracketed type is a child region that consumes its own).
  const condConnector = facts.conditionalType;
  if (condConnector) {
    const connScope = getScope(scopeOverrides, condConnector) ?? 'keyword.other';
    const ternaryScope = `keyword.operator.ternary.${langName}`;
    const closes = ',;)\\]}';
    // (and at what follows a constraint: `<T extends A = B>`)
    const follows = [...new Set(facts.declarations.flatMap(d => d.typeParamKeywords))].filter(l => !isKeywordLiteral(l)).map(l => {
      const longer = [...allLiterals].filter(m => m !== l && m.startsWith(l)).map(m => escapeForCharClass(m[l.length]));
      return `|${escapeRegex(l)}${longer.length ? `(?![${[...new Set(longer)].join('')}])` : ''}`;
    }).join('');
    repository['type-conditional'] = {
      // Anchor on the connector, but NOT a member-access `.extends` (a property
      // named `extends`) — mirrors the official's `(?<!\.)` guard. Allowed after
      // `...` (a rest/spread before the head type). `\b` keeps it off `extendsX`.
      begin: `(?<![_$[:alnum:]])(?:(?<=\\.\\.\\.)|(?<!\\.))(${escapeRegex(condConnector)})(?=\\s)`,
      beginCaptures: {
        '1': { name: `${connScope}.${langName}` },
      },
      end: `(?<=:)|(?=[>${closes}]${follows})${typeEndsAtLine('?', ':')}`,
      patterns: [
        {
          begin: '\\?',
          beginCaptures: { '0': { name: ternaryScope } },
          end: `:|(?=[${closes}])${statementAtLine()}`,
          endCaptures: { '0': { name: ternaryScope } },
          patterns: [{ include: '#type-inner' }],
        },
        { include: '#type-inner' },
      ],
    };
    // Reachable from the type body: insert before #simple-type so the connector
    // opens the conditional region rather than being painted entity.name.type.
    const idx = typeInnerPats.findIndex(p => 'include' in p && p.include === '#simple-type');
    typeInnerPats.splice(idx === -1 ? typeInnerPats.length : idx, 0, { include: '#type-conditional' });
  }

  // The operand of an operator that takes a value (`typeof a.b`: highlight-facts' typeValueOperands) is a
  // value's name, then properties. The region holds that one dotted name and ends where no `.` follows it.
  for (const { word, notBefore } of hasTypeAnnotations ? facts.typeValueOperands : []) {
    const key = `type-${word}-operand`, scoped = (l: string, fallback: string) => ({ name: `${getScope(scopeOverrides, l) ?? fallback}.${langName}` });
    repository[key] = {
      begin: `${nameStart}${noMember}(${escapeRegex(word)})\\s+${notBefore.length ? `(?!(?:${notBefore.map(escapeRegex).join('|')})${nameEnd})` : ''}(?=${identPattern})`,
      beginCaptures: { '1': scoped(word, 'keyword.other') },
      end: '(?!\\G)(?!\\s*\\.)',
      patterns: [
        { match: `(\\.)\\s*(${identPattern})`, captures: { '1': scoped('.', 'punctuation.accessor'), '2': { name: `variable.other.property.${langName}` } } },
        ...[...facts.reservedWords].filter(w => getScope(scopeOverrides, w)?.startsWith('variable.language')).map(w => ({ match: boundedKeyword(w), ...scoped(w, '') })),
        { match: identPattern, name: `variable.other.readwrite.${langName}` },
      ],
    };
    typeInnerPats.unshift({ include: `#${key}` });
  }

  if (hasTypeAnnotations) repository['type-inner'] = { patterns: typeInnerPats };

  // A return-type region ends before the body's `{`, but a `{` where a type OPERAND begins (right
  // after the annotation's `:`, a union / intersection operator or a word such as `is`) opens an object type:
  // `f(): { a: number } { … }`. Without this the object type was read as the body and the body as
  // a class member (every statement of it a method). A zero-width region entered at that position,
  // before the end's lookahead can fire on the `{`, holds the object type.
  const returnTypePatterns: (TmPattern | { include: string })[] = [
    ...repository['type-object-type'] ? [{
      begin: `(?<=[${[':', ...typeUnionOps].map(escapeForCharClass).join('')}]${typeLiterals.has('=>') ? '|=>' : ''}${facts.typeOperandWords.map(w => `|\\b${w}`).join('')})(?=\\s*\\{)`,
      end: '(?<=\\})|^',   // (`^`: the object type ended without its `}`, at a line that begins a statement)
      patterns: [{ include: '#type-object-type' }],
    }] : [],
    ...repository['type-paren'] && typeLiterals.has('=>') ? [{ include: '#return-function-type' }] : [],
    { include: '#type-inner' },
  ];
  const returnType = () => ({ patterns: returnTypePatterns, patternsRole: 'return type content' });
  // Where a return type begins with a parameter list, a `=>` right behind the list belongs to the type
  // (`f(): (a: A) => B {`), not to the function: the region holds that arrow, and what the type returns
  // is a return type again. Brackets with no `=>` behind them are a type in brackets: the region is over.
  if (repository['type-paren'] && typeLiterals.has('=>')) {
    // a list, by what follows its `(`: nothing, a pattern, `...`, a name and what no type goes on with
    const heads = [`\\(\\s*(?:[){\\[]|\\.\\.\\.|$|${identPattern}\\s*[:,?=)])`, ...repository['declaration-type-params'] || facts.declarations.some(d => d.hasTypeParams) ? ['<'] : [],
      ...facts.functionTypeWords.length ? [`(?:${facts.functionTypeWords.map(escapeRegex).join('|')})${nameEnd}`] : []];
    const ends = `(?=[{};,)\\]])${typeEndsAtLine()}`;
    repository['return-function-type'] = {
      // (behind the word of a predicate too: `f(a): a is (b: B) => C;`)
      begin: `(?<=:|=>${facts.typePredicateKeywords.map(w => `|\\b${escapeRegex(w)}`).join('')})(?=\\s*(?:${heads.join('|')}))`,
      end: `(?<=\\))(?!\\s*=>)|(?<!\\))(?==>)|${ends}`,
      patterns: [
        {
          begin: '(?<=\\))\\s*(=>)', beginCaptures: { '1': { name: `${getScope(scopeOverrides, '=>') ?? 'storage.type.function.arrow'}.${langName}` } },
          end: `(?==>)|${ends}`,
          ...returnType(),
        },
        { include: '#type-inner' },
      ],
    };
  }

  // Wire up deferred type-paren pattern (basic wiring; patched after type injections)
  if (repository['type-paren']) {
    repository['type-paren'].patterns = [{ include: '#type-inner' }];
  }
  // Wire up deferred type-bracket (tuple / indexed-access). A name before a `:` (or `?:`) where an
  // element begins is the element's LABEL (`[first: A, ...rest: B[]]`), no type. Any other element, and
  // an index (`T[K]`), is a type. (A bracket that is a member's key is #type-member-key's, below.)
  // Mapped-type connector keyword(s) — the `in` of `{ [K in T]: V }`. Derived from
  // the grammar's own shape: a `[`-bracketed clause whose body is an identifier
  // immediately followed by a RESERVED keyword, or by an alternation that branches on one
  // (`'[', Ident, 'in', Type, …` in the mapped-type arm of the type rule). In a
  // type-context `[…]` this keyword would otherwise be eaten by #simple-type and
  // mis-painted entity.name.type (it is a value-position operator, so it carries no
  // type-context keyword include); a head match restores its keyword scope and
  // paints the mapped key as a type name (matching the official mappedtype rule).
  // Keyword-agnostic: the connector + its scope both come from the grammar.
  const mappedTypeConnectors = new Set<string>();
  {
    const mtIdentName = identToken?.name;
    const walk = (e: RuleExpr | undefined, underBracket: boolean): void => {
      if (!e) return;
      if (e.type === 'seq') {
        const hasBracket = underBracket || e.items.some(it => it.type === 'literal' && it.value === '[');
        for (let i = 0; i < e.items.length; i++) {
          const a = e.items[i], b = e.items[i + 1];
          // Ident-ref directly followed by a keyword, or by an alt whose a branch starts with one
          if (hasBracket && a && a.type === 'ref' && a.name === mtIdentName && b) {
            for (const branch of b.type === 'alt' ? b.items : [b]) {
              const head = branch.type === 'seq' ? branch.items[0] : branch;
              if (head && head.type === 'literal' && isKeywordLiteral(head.value)) {
                mappedTypeConnectors.add(head.value);
              }
            }
          }
          walk(a, hasBracket);
        }
      } else if (e.type === 'alt') {
        for (const it of e.items) walk(it, underBracket);
      } else if (e.type === 'quantifier' || e.type === 'group') {
        walk(e.body, underBracket);
      } else if (e.type === 'sep') {
        walk(e.element, underBracket);
      }
    };
    if (mtIdentName) for (const r of grammar.rules) walk(r.body, false);
  }
  if (repository['type-bracket']) {
    const mappedTypeHeads = [...mappedTypeConnectors]
      .map(kw => ({ kw, scope: getScope(scopeOverrides, kw) }))
      .filter((x): x is { kw: string; scope: string } => !!x.scope)
      .map(({ kw, scope }) => ({
        // `[ K in …` — the mapped key is a type name, the connector keeps its scope.
        match: `(?:^|(?<=\\[))\\s*(${identPattern})\\s+(${escapeRegex(kw)})\\b`,
        captures: {
          '1': { name: `entity.name.type.${langName}` },
          '2': { name: `${scope}.${langName}` },
        },
      }));
    const annotation = { name: `keyword.operator.type.annotation.${langName}` };
    const commentCloses = [...new Set(grammar.tokens.filter(t => tokenRole(t).scope.startsWith('comment.')).map(t => tokenPatternBlockDelimiters(t)?.[1]).filter((x): x is string => !!x).map(escapeRegex))];
    repository['type-bracket'].patterns = [
      {
        match: `(?:^|(?<=${['[\\[,]', '\\.\\.\\.', ...commentCloses].join('|')}))\\s*(${identPattern})(\\s*\\?)?(\\s*:)`,
        captures: { '1': { name: `entity.name.label.${langName}` }, '2': { name: `keyword.operator.optional.${langName}` }, '3': annotation },
      },
      { include: '#type-inner' },
    ];
    // A bracket where a member of an object type begins is the member's key: an index signature's
    // parameter (`[key: string]: T`), a mapped type's (`[K in T]: U`), else a computed name, whose
    // content is an expression (`[Symbol.iterator](): T`). A bracket that ends its line is one of the
    // first two: a computed name is seldom broken there.
    if (repository['type-object-type']) {
      const before = ['[{;,]', ...commentCloses, ...[...scopeOverrides.keys()].filter(w => isModifier(scopeOverrides, w)).map(w => `\\b${escapeRegex(w)}\\s`)];
      const memberKey = `(?:^|(?<=${before.join('|')}))\\s*(\\[)`;
      const heads = [`\\s*:`, ...mappedTypeHeads.length ? [`\\s+(?:${[...mappedTypeConnectors].map(escapeRegex).join('|')})\\b`] : []];
      const { begin: _, beginCaptures, ...bracket } = repository['type-bracket'];
      repository['type-member-key'] = {
        begin: `${memberKey}(?=\\s*(?:$|${identPattern}(?:${heads.join('|')})))`,
        beginCaptures: { '1': beginCaptures!['0'] },
        ...bracket,
        patterns: [
          ...mappedTypeHeads,
          { match: `(?:^|(?<=\\[))\\s*(${identPattern})(\\s*:)`, captures: { '1': { name: `variable.parameter.${langName}` }, '2': annotation } },
          { include: '#type-inner' },
        ],
      };
      repository['type-computed-key'] = {
        begin: memberKey, beginCaptures: { '1': beginCaptures!['0'] },
        end: `\\]|(?=[;)}])${statementAtLine()}`, endCaptures: bracket.endCaptures,
        ...bracketedExpression(),
      };
    }
  }
  // Wire up deferred type-object patterns now that type-inner exists
  if (repository['type-object-member']) {
    repository['type-object-member'].patterns = [{ include: '#type-inner' }];
  }
  if (repository['type-object-type']) {
    repository['type-object-type'].patterns = [
      { include: '#type-object-member' },
      ...repository['type-member-key'] ? [{ include: '#type-member-key' }, { include: '#type-computed-key' }] : [],
      // (the sign of a mapped type's modifier, `-readonly [K in T]`; the one before a `?` is the key's)
      ...facts.optionalMarkSigns.length ? [{ match: `[${facts.optionalMarkSigns.map(escapeForCharClass).join('')}](?=\\s*(?![0-9])[${nameChars}])`, name: `keyword.operator.type.modifier.${langName}` }] : [],
      // (a member without a type, `{ a; b }`: the type of one stands in a region of its own)
      { match: `(?:^\\s*|(?<=[{;,]|[{;,]\\s))((?![0-9])${wholeName})(?=\\s*(?:[;,}]|$))`, captures: { '1': { name: `variable.object.property.${langName}` } } },
      { include: '#type-inner' },
      { match: ';', name: `punctuation.separator.${langName}` },
    ];
  }

  const typeContextKeywords = facts.typeContextKeywords;

  // ── 3a. Binding patterns (`{ a, b: c = d, ...e }`, `[a, b]`), of declarations (§4b) and parameters ──
  // An arrow function's parameter list and what follows it, read on one line from inside its `(`: the
  // list closes (the brackets inside it balanced) and `=>` stands behind it, past a return type.
  const balancedParens = '(?:[^()]|\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\))*';
  const arrowReturnType = hasTypeAnnotations ? `(?::(?:[^=<>(){}\\[\\];,]|\\[(?:[^\\[\\]]|\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*\\])*\\]|=>|<(?:[^<>]|=>|<(?:[^<>]|=>|<[^<>]*>)*>)*>|\\(${balancedParens}\\)|\\{[^{}]*\\})*)?\\s*` : '';
  const closesAsArrow = `${balancedParens}\\)\\s*${arrowReturnType}=>`;
  // A function written as a value (`function (…)`, `x => …`, `async (x) => …`, `<T>(x) => …`): the name
  // it is given to is drawn as a function's. A `(` whose arrow is on a later line is not told from an
  // expression in brackets and does not count.
  const functionValueForms = [
    ...facts.functionValueKeywords.map(w => `${escapeRegex(w)}\\b`),
    ...facts.bareArrowParam ? [`(?![0-9])${wholeName}\\s*=>`] : [],
    // (the list of a function may go on below its line, after the brace or bracket of a first parameter)
    ...facts.parenArrowParams ? [`${angleBracket ? '(?:<(?:[^<>]|<[^<>]*>)*>\\s*)?' : ''}\\((?:${closesAsArrow}|\\s*[{\\[]\\s*$)`] : [],
  ];
  const functionValuePrefix = facts.arrowParamPrefixWords.length ? `(?:(?:${facts.arrowParamPrefixWords.map(escapeRegex).join('|')})\\b\\s*)?` : '';
  const functionValueAhead = functionValueForms.length ? `${functionValuePrefix}(?:${functionValueForms.join('|')})${facts.arrowParamPrefixWords.map(w => `|${escapeRegex(w)}\\s*\\(\\s*$`).join('')}` : null;
  // At the end of a constant's line: `= <T>(` begins nothing but a function in real code (302 of 302), and of `= (` the grammar says what it mostly
  // is. (For a constant alone: in every rule that reads `functionValueAhead` it would take 0.4% more to load.)
  const typeParams = facts.parenArrowParams && angleBracket ? '<(?:[^<>]|<[^<>]*>)*>\\s*' : '';
  const listBelow = typeParams || grammar.openParenIsFunction ? `|${typeParams ? functionValuePrefix : ''}${grammar.openParenIsFunction ? typeParams && `(?:${typeParams})?` : typeParams}\\(\\s*$` : '';
  // Given to a name by a `=`. A name the grammar gives a look of its own (`module.exports = function …`) keeps to it.
  const ownLooks = [...scopeOverrides].filter(([word, scopes]) => isKeywordLiteral(word) && scopes.some(x => /^support\.variable($|\.)/.test(x))).map(([word]) => escapeRegex(word));
  const functionGiven = functionValueAhead ? `(?=\\s*=\\s*(?:${functionValueAhead}))${ownLooks.length ? `(?<!${ownLooks.map(w => `\\b${w}`).join('|')})` : ''}` : null;
  // `= expr` is a normal expression, so its idents are NOT bindings (matches official: `{ d = x }` →
  // `x` is readwrite). Ends at the separator or closer of the list it stands in.
  const bindDefault = (): { include: string } => {
    repository['bind-default'] ??= {
      begin: '(=)(?!>)', beginCaptures: { '1': { name: `${getScope(scopeOverrides, '=') ?? 'keyword.operator.assignment'}.${langName}` } },
      end: '(?=[,}\\])])', ...bracketedExpression(),
    };
    return { include: '#bind-default' };
  };
  const keys = facts.objectKeys;
  // (a string or a number, told by its quotes or its first digit; its own rules draw it)
  const keyTokens = grammar.tokens.filter(t => keys?.tokens.includes(t.name)), quoted = (q: string) => `${escapeRegex(q)}(?:[^${escapeForCharClass(q)}\\\\]|\\\\.)*${escapeRegex(q)}`;
  const quotesOf = (tokens: TokenDecl[]) => [...new Set(tokens.filter(t => t.string || t.template).flatMap(t => tokenPatternStringDelimiters(t).map(q => q[0])))];
  const keyString = quotesOf(keyTokens).map(quoted).join('|') || '(?!)', keyNumber = keyTokens.some(t => !t.string) ? `(?=[0-9])${wholeName}` : '(?!)';
  const keyTokenRules = (string: boolean) => keyTokens.filter(t => !!t.string === string).map(t => ({ include: `#${t.name.toLowerCase()}` }));
  // One binding-pattern region set per flavor, differing only in the binding-name scope. `$self` last:
  // what is no name, key or separator there (a comment, a string or numeric key, a computed key).
  const emitBindRegions = (flavor: string, nameScope: string, before = '', after = ''): void => {
    const commaScope = `${getScope(scopeOverrides, ',') ?? 'punctuation.separator.comma'}.${langName}`;
    const elem: (TmPattern | { include: string })[] = [
      bindDefault(),
      { include: `#${flavor}-bind-object` },
      { include: `#${flavor}-bind-array` },
      { match: `(${identPattern})${after}`, name: nameScope },
      { match: ',', name: commaScope },
      // (a brace that opens no pattern is of a value, `{ onChange: () => {},`: its `}` is not this list's end)
      ...after ? nestedBracket('}') : [],
      { include: '$self' },
    ];
    const rest = { role: 'rest operator', match: '(\\.\\.\\.)', name: `keyword.operator.rest.${langName}` };
    repository[`${flavor}-bind-prop`] = { patterns: [
      rest,
      { role: 'binding property name', runRole: 'binding keys', match: `(${identPattern})(\\s*)(:)`, captures: { '1': { name: `variable.object.property.${langName}` }, '3': { name: `punctuation.destructuring.${langName}` } } },
      ...keys ? [{ role: 'binding literal key', runRole: 'binding keys', match: `(?:(${keyString})|(${keyNumber}))(\\s*)(:)`, captures: { '1': { patterns: keyTokenRules(true) }, '2': { patterns: keyTokenRules(false), patternsRole: 'number literals' }, '4': { name: `punctuation.destructuring.${langName}` } } }] : [],
      // a computed key `[expr]:` is an expression, not an array pattern
      { role: 'computed binding key', begin: `(?=\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*\\]\\s*:)`, end: ':', endCaptures: { '0': { name: `punctuation.destructuring.${langName}` } }, patterns: [...nestedBracket(']'), { include: '$self' }] },
      ...elem,
    ] };
    repository[`${flavor}-bind-elem`] = { patterns: [rest, ...elem] };
    repository[`${flavor}-bind-object`] = {
      begin: `${before}(\\{)`, beginCaptures: { '1': { name: `punctuation.definition.binding-pattern.object.${langName}` } },
      end: '\\}', endCaptures: { '0': { name: `punctuation.definition.binding-pattern.object.${langName}` } },
      patterns: [{ include: `#${flavor}-bind-prop` }],
    };
    repository[`${flavor}-bind-array`] = {
      begin: `${before}(\\[)`, beginCaptures: { '1': { name: `punctuation.definition.binding-pattern.array.${langName}` } },
      end: '\\]', endCaptures: { '0': { name: `punctuation.definition.binding-pattern.array.${langName}` } },
      patterns: [{ include: `#${flavor}-bind-elem` }],
    };
  };

  // ── 3a′. Parameter lists: what stands between the brackets of every one ──
  // At the list's own level everything is a parameter: a name, or a binding pattern whose names are
  // parameters too. A default value is an expression and is held by #bind-default, so a `{` / `[`
  // seen here always opens a pattern. One entry (#parameter-list) serves declarations, methods and
  // arrow functions.
  if (facts.declarations.some(d => d.hasParams) || facts.parenArrowParams) {
    const paramsInnerPatterns: (TmPattern | { include: string })[] = [];
    // a parameter's name, or the keyword that is a whole parameter (`this`: highlight-facts' parameterWords)
    // A name that holds a function is drawn as a function's: by its type, or by its default value.
    const paramName = nameOr(facts.parameterWords, `variable.parameter.${langName}`, 3);
    const functionParam = (ahead: string | null) => ({
      source: ahead ? `(?:((?![0-9])${wholeName})(?=${ahead})|${paramName.source})` : `()${paramName.source}`,
      captures: { '2': { name: `entity.name.function.${langName}` }, ...paramName.captures },
    });

    if (hasTypeAnnotations) {
      const name = functionParam(functionTypeAhead && `\\??${functionTypeAhead}`);
      repository['param-type-annotation'] = {
        name: `meta.type.annotation.parameter.${langName}`,
        begin: `(\\.\\.\\.)?\\s*${name.source}(\\??)(\\s*:)`,
        beginCaptures: {
          '1': { name: `keyword.operator.spread.${langName}` },
          ...name.captures,
          [String(3 + paramName.size)]: { name: `keyword.operator.optional.${langName}` },
          [String(4 + paramName.size)]: { name: `keyword.operator.type.annotation.${langName}` },
        },
        end: `(?=[,)]|=(?!>))${typeEndsAtLine()}`,
        patterns: [{ include: '#type-inner' }],
      };
      paramsInnerPatterns.push({ include: '#param-type-annotation' });

      // The annotation of a binding-pattern parameter: `{ a } : T`, `[ a ] : T`. The begin is anchored
      // by a lookbehind on the pattern's CLOSE bracket (derived from the grammar, see
      // deriveBindingCloseBrackets), which at the list's level only a pattern has: a default value's
      // brackets are inside #bind-default.
      const bindCloses = facts.bindingCloseBrackets;
      if (bindCloses.length) {
        const closeClass = bindCloses.map(escapeForCharClass).join('');
        repository['param-bind-type-annotation'] = {
          name: `meta.type.annotation.parameter.${langName}`,
          begin: `(?<=[${closeClass}])\\s*(\\??)\\s*(:)`,
          beginCaptures: {
            '1': { name: `keyword.operator.optional.${langName}` },
            '2': { name: `keyword.operator.type.annotation.${langName}` },
          },
          end: `(?=[,)]|=(?!>))${typeEndsAtLine()}`,
          patterns: [{ include: '#type-inner' }],
        };
        paramsInnerPatterns.push({ include: '#param-bind-type-annotation' });
      }
    }

    // A decorator's arguments are an expression, though the class body or the parameter list around it reads `a: b` as a
    // name and its type. The region begins at the decorator's mark: in such a list a bare `(` opens a signature as well.
    const decoratorKey = grammar.tokens.filter(t => tokenRole(t).scope.startsWith('entity.name.function.decorator')).map(t => t.name.toLowerCase()).find(k => repository[k]?.match);
    // One rule for a decorator with a call and without: behind its name it goes on while a `.` or a `(` follows.
    // (It has VS Code's name: the grammars of other extensions wait for it, as Angular's does for ``@Component({ template: `…` })``.)
    decorated = hasTypeAnnotations && decoratorKey ? { include: `#${decoratorKey}` } : undefined;
    if (decorated) repository[decoratorKey!] = {
      name: `meta.decorator.${langName}`,
      begin: repository[decoratorKey!].match, beginCaptures: repository[decoratorKey!].captures,
      end: '(?<!\\.)(?![.(])', patterns: [...nestedBracket(')'), { include: '$self' }],
    };
    // A parameter without an annotation: the name where a parameter begins (at the start of a line,
    // after `(` / `,` / a block comment / a modifier word), before what ends it: `,` `)` `=`, the
    // line's end or a comment, with an optional mark in a language that has annotations. Not before a
    // `:`: that one is #param-type-annotation's, listed first since this match takes leading space.
    const comments = grammar.tokens.filter(t => !t.flags.includes('regex') && tokenRole(t).scope.startsWith('comment.'));
    const commentOpen = [...new Set(comments.map(t => tokenPatternLiteralPrefix(t)).filter((x): x is string => !!x))];
    const before = ['[,(]', ...new Set(comments.map(t => tokenPatternBlockDelimiters(t)?.[1]).filter((x): x is string => !!x).map(escapeRegex)),
      ...facts.parameterModifiers.map(w => `\\b${w}\\s`), ...hasTypeAnnotations && decoratorKey ? ['\\)\\s'] : []];   // (`)`: a decorator's)
    const optMark = hasTypeAnnotations ? '(\\??)' : '()';
    const name = functionParam(functionValueAhead && `\\s*=\\s*(?:${functionValueAhead})`);
    repository['declaration-param-name'] = {
      match: `(?:^|(?<=${before.join('|')}))\\s*+(\\.\\.\\.)?\\s*+${name.source}${optMark}(?=\\s*(?:${['[,)=]', '$', ...commentOpen.map(escapeRegex)].join('|')}))`,
      captures: {
        '1': { name: `keyword.operator.spread.${langName}` },
        ...name.captures,
        ...hasTypeAnnotations ? { [String(3 + paramName.size)]: { name: `keyword.operator.optional.${langName}` } } : {},
      },
    };
    paramsInnerPatterns.push({ include: '#declaration-param-name' });

    const patternOpeners = facts.bindingCloseBrackets;
    if (patternOpeners.length) {
      // Only where a parameter, an element or a property's value begins, and a name only before what
      // ends one: the list may turn out to be none (`x = ({` begins an object as well, and the member
      // patterns read some calls as methods), and its code then keeps its own colours. A constant is no name there
      // (`({ checked: true,`): an object's value, whatever the lines below turn the bracket into.
      const constantWords = [...scopeOverrides].filter(([w, scopes]) => isKeywordLiteral(w) && scopes[0]?.startsWith('constant.language')).map(([w]) => w);
      emitBindRegions('param', `variable.parameter.${langName}`, `(?:^|(?<=${['[\\[{:]', ...before, '\\.\\.\\.'].join('|')}))\\s*`,
        `(?=\\s*(?:${['[,}\\]]', '=(?!>)', '$', ...commentOpen.map(escapeRegex)].join('|')}))${constantWords.length ? `(?<!${constantWords.map(w => `\\b${escapeRegex(w)}`).join('|')})` : ''}`);
      paramsInnerPatterns.push(bindDefault());
      if (patternOpeners.includes('}')) paramsInnerPatterns.push({ include: '#param-bind-object' });
      if (patternOpeners.includes(']')) paramsInnerPatterns.push({ include: '#param-bind-array' });
    }
    // what else opens a bracket here (a decorator's arguments) is an expression
    // (the comma between two parameters has a role of its own, `textmateScopes`; one inside a pattern or a value is in a region of its own)
    paramsInnerPatterns.push(...nestedBracketsInValue(), ...getScope(scopeOverrides, ',') ? [{ match: ',', name: `${getScope(scopeOverrides, ',')}.parameter.${langName}` }] : [], { include: '$self' });
    // … and with regions for decorators, types and default values, a `(` straight in the list is a call being typed above
    // a parameter or a member. It would take the list's own `)`, and the list would then take the body and all below:
    // it ends at a line that begins with `) {`.
    const round = nestedBracket(')')[0]?.include.slice(1), at = paramsInnerPatterns.findIndex((x) => 'include' in x && x.include === `#${round}`);
    if (round && at >= 0 && decorated && facts.allLiterals.has('{')) {
      // The lines below a call whose line ends in an argument (`foo(a,`) are still the list's own parameters. Any other `(` is
      // code under a list that never closed: a rule inside, so that it is compiled only where such a `(` stands.
      const body = '^(?=\\s*\\)\\s*\\{)';
      repository['unfinished-call'] = {
        ...repository[round], end: `${repository[round].end}|${body}`,
        patterns: [{ begin: '\\G(?=[^(){}\\[\\]]+$)', end: `(?=\\))|${body}`, patterns: [{ include: '#parameter-list' }] }, ...repository[round].patterns ?? []],
      };
      paramsInnerPatterns[at] = { include: '#unfinished-call' };
    }
    if (decorated) paramsInnerPatterns.unshift(decorated);
    repository['parameter-list'] = { patterns: paramsInnerPatterns };
  }

  // ── 3b. Declaration pattern detection & generation ──
  const declarations = facts.declarations;
  const declarationKeywords = new Set(declarations.map(d => d.keyword));
  const inHeads = new Set(declarations.flatMap(d => d.heritage));   // words read in a declaration's head
  // after a whole name: no member of it follows
  const notMemberAhead = `(?!\\s*(?:${[...facts.memberAccessTexts, '['].map(escapeRegex).join('|')}))`;

  if (declarations.length > 0) {
    // A `{ … }` declaration body is a bracket region (begin `{` / end `}`), so its depth nests
    // on the scope stack. The CALLER's "this is a region" predicate: `detectDeclarations`
    // returned a decl with a brace body — these `{`/`}` come from a keyword-anchored declaration
    // rule, not from an arbitrary object-literal/binding-pattern `{}`. The bracket literals,
    // delimiter scope, and recurse target (the body's own `#…` include + `$self`) are the only
    // per-region bits; the begin/end skeleton is shared via emitBracketRegion.
    const blockCapName = `punctuation.definition.block.${langName}`;

    // code-block: self-recursive {} for method/function bodies (no class-member patterns)
    repository['code-block'] = emitBracketRegion({
      openLit: '\\{', closeLit: '\\}', beginCapName: blockCapName, endCapName: blockCapName,
      bodyPatterns: [
        { include: '#code-block' },
        { include: '$self' },
      ],
    });

    // declaration-body: {} for class/interface bodies (has method-signature, member-type-annotation)
    repository['declaration-body'] = emitBracketRegion({
      openLit: '\\{', closeLit: '\\}', beginCapName: blockCapName, endCapName: blockCapName,
      bodyPatterns: [
        // (`static {`: statements, no members)
        ...facts.blockMemberWords.length ? [{ begin: `(?<=${facts.blockMemberWords.flatMap(w => [`\\b${escapeRegex(w)}`, `\\b${escapeRegex(w)}\\s`]).join('|')})(?=\\{)`, end: '(?<=\\})', patterns: [{ include: '#code-block' }] }] : [],
        { include: '#declaration-body' },
        { include: '$self' },
      ],
    });

    // Parameter list + return type of a declaration
    if (declarations.some(d => d.hasParams)) {
      if (hasTypeAnnotations) {
        // Bare ':' return-type pattern (for use inside declaration scopes,
        // after declaration-params consumes the ')')
        repository['decl-return-type'] = {
          name: `meta.type.annotation.return.${langName}`,
          begin: '(:)',
          beginCaptures: {
            '1': { name: `keyword.operator.type.annotation.${langName}` },
          },
          end: `(?=[{};,)\\]]|=>)${typeEndsAtLine()}`,
          ...returnType(),
        };
      }

      repository['declaration-params'] = {
        name: `meta.parameters.${langName}`,
        begin: '\\(',
        end: '\\)',
        beginCaptures: { '0': { name: `punctuation.definition.parameters.begin.${langName}` } },
        endCaptures: { '0': { name: `punctuation.definition.parameters.end.${langName}` } },
        patterns: [{ include: '#parameter-list' }],
      };
    }

    // Type parameter list pattern (for <T extends U> in declarations)
    if (declarations.some(d => d.hasTypeParams)) {
      const allTypeParamKws = new Set(declarations.flatMap(d => d.typeParamKeywords));
      const tpInner: (TmPattern | { include: string })[] = [
        { include: '#declaration-type-params' },
      ];
      for (const kw of allTypeParamKws) {
        // `=` and `,` are the type-param's STRUCTURAL punctuation, emitted by the dedicated
        // handlers below — skip them here so they are not double-emitted.
        if (kw === '=' || kw === ',') continue;
        const scope = getScope(scopeOverrides,kw);
        if (scope) {
          // a word literal is `\b`-bounded; a punctuation literal (e.g. `&`) must NOT be — `\b&\b`
          // never matches. Pick the boundary by the literal's class.
          const m = isKeywordLiteral(kw) ? boundedKeyword(kw) : escapeRegex(kw);
          tpInner.push({ match: m, name: `${modifierRole(scope)}.${langName}` });
        }
      }
      tpInner.push({ include: '#type-inner' });
      const eqScope = getScope(scopeOverrides,'=');
      if (eqScope) {
        tpInner.push({ match: '=', name: `${eqScope}.${langName}` });
      }
      const commaScope = getScope(scopeOverrides,',');
      if (commaScope) {
        tpInner.push({ match: ',', name: `${commaScope}.${langName}` });
      }

      // A list never closed ends at what no type parameter begins with: its line is a name (after its
      // modifiers) and then `extends`, `=`, `,`, `>` or nothing, or it goes on with a constraint or with
      // the branches of a conditional type.
      const paramWords = [...allTypeParamKws].filter(isKeywordLiteral).map(escapeRegex), then = [...allTypeParamKws, ','].map(k => (isKeywordLiteral(k) ? `${escapeRegex(k)}\\b` : escapeRegex(k)));
      const typeParamsEnd = typeLines
        ? `|(?=[;)\\]}])|${lineEnds([...typeLines.continuers, ...[...allTypeParamKws].filter(k => !isKeywordLiteral(k)), ',', '?', ':'], '>',
          `(?:(?:${paramWords.join('|')})\\s+)*${identPattern}\\s*(?:$|${[...then, ...commentAhead, '>'].join('|')})`)}` : '';
      repository['declaration-type-params'] = {
        name: `meta.type.parameters.${langName}`,
        begin: '<',
        beginCaptures: { '0': { name: `punctuation.definition.typeparameters.begin.${langName}` } },
        end: `>${typeParamsEnd}`,
        endCaptures: { '0': { name: `punctuation.definition.typeparameters.end.${langName}` } },
        patterns: tpInner, patternsRole: 'type parameter items',
      };

      // Type parameters of a GENERIC ARROW in expression position, e.g.
      //   const f = <T, E extends string = string>(u: T) => u
      //   const g = async <T>(\n    u: string\n  ) => {}
      // The opening `<` here is NOT preceded by an identifier (that would be a
      // generic CALL `f<T>()`, handled by #generic-call), so the declaration
      // type-param list above — which fires only inside a named declaration's
      // begin/end scope — never reaches it. We re-use the SAME inner patterns
      // (`tpInner`), so `extends`/`in`/`out`/`const`, `=` defaults and nested
      // generics are scoped identically; only the trigger differs.
      //
      // Trigger (mutually exclusive with #generic-call's ident lookbehind and
      // with #comparison): the `<` sits at an arrow position — immediately
      // after `async`, or at expression-start (NOT after a value operand, so a
      // comparison `a < b > c` whose `<` always follows an operand is excluded)
      // — and is followed by a balanced `<…>` whose `>` is immediately followed
      // by a `(` that opens an arrow-shaped parameter list (`()`, `(…rest`,
      // `(name:`, `(name,`, `(name)`, `(name?`, a destructuring `{`/`[`, or `(`
      // at end of line for the multiline form). Requiring the trailing `(`
      // keeps a cast WITHOUT a following paren (`<Foo>bar`) on #type-cast and
      // never touches comparisons. When the `<…>` and `(` are all on the `<`
      // line, the whole type-param list (which may then close on a later line)
      // is scoped; the begin/end persists across lines until the matching `>`.
      if (angleBracket && angleDisambig) {
        const arrowEndConfirm = angleDisambig.arrowEndConfirm;
        const arrowPos = `(?:(?<=\\basync\\s)|${notAfterValueWithOptionalWhitespace('\\w$)\\]}')})`;
        // JSX-dialect disambiguator: in a `.tsx`/`.jsx` grammar a bare `<Foo>(…`
        // is a JSX element, so a generic-arrow type-param list is only recognised
        // when it carries a TOP-LEVEL comma inside the `<…>` (`<T,>`, `<T = X,>`,
        // `<const T,>`, `<T, U>`) OR a top-level CONSTRAINT keyword (`<T extends X>`,
        // the no-comma signal — `extends` is read off the type-param rule, and must
        // not be a JSX attr named `extends`, hence `\bextends\b\s*(?!=)`) — a tag-open
        // never has either. `{…}` attr-value containers and `"…"`/`'…'` attr strings
        // are opaque, so a comma inside `a={[1,2]}` / a keyword inside `a="extends x"`
        // doesn't count. In a plain (non-JSX) TS grammar this would wrongly reject
        // no-comma generics like `<T>()`, so the guard is gated on `jsx` and empty
        // otherwise — keeping the TS output byte-identical. The skip-set body
        // (`angleDisambig.topTypeParam`) is derived from the grammar and SHARED with
        // the carve-out appended to the JSX expression-start triggers (see
        // generateElementPatterns), so the positive guard here and its inverse there stay
        // mutually exclusive by construction.
        const topComma = view ? `(?=${angleDisambig.topTypeParam})` : '';
        repository['arrow-type-parameters'] = {
          name: `meta.type.parameters.${langName}`,
          begin: `${arrowPos}(<)${topComma}(?=${arrowEndConfirm})`,
          beginCaptures: {
            '1': { name: `punctuation.definition.typeparameters.begin.${langName}` },
          },
          end: '(>)',
          endCaptures: {
            '1': { name: `punctuation.definition.typeparameters.end.${langName}` },
          },
          patterns: tpInner,
        };
        // Generic-arrow WRAPPER. A confirmed generic arrow is a `<…>` type-param list
        // IMMEDIATELY followed by its param list `(…)`. The closing `>` of a generic ARROW
        // is indistinguishable — by a FIXED-WIDTH look-behind — from a generic CALL's `>`
        // (`foo<Bar>(`) or a comparison `>` (`a > (`): the deciding signal (the `<` sitting
        // at expression-start) is a VARIABLE distance back, and Onigmo rejects variable-width
        // look-behind. So rather than guess the params' `(` from behind, we OWN it: a
        // zero-width begin re-uses #arrow-type-parameters' EXACT disambiguation (arrow
        // position + `<…>` + `>\s*<arrow-param-shape>` confirm) to open a region holding the
        // type-param list AND the param list as children. No look-behind → correct AND
        // TextMate-2.0/Onigmo clean. The children carry the two metas (meta.type.parameters /
        // meta.parameters.arrow); the wrapper is unnamed. Same trigger position (and -7 rank)
        // as the old top-level #arrow-type-parameters, so all angle-bracket precedence holds.
        //
        // A `<` that ends its line (how a formatter breaks a long list) tells nothing by itself; the first line of
        // content decides: a type parameter there (its name, then a comma, a constraint, or a default whose line ends with a
        // comma) opens the list, anything else ends the list's region before that line. Where the grammar has assertions
        // (`<T>e`) a line that is a type is one's: a type up to the `>`, then an expression. Any other line is drawn as if
        // no region had opened.
        const typeParamWords = [...allTypeParamKws].filter(k => /^\w/.test(k) && !angleDisambig.constraintKeywords.includes(k));
        const separator = escapeRegex(angleBracket.separator);
        const lineTypeParam = `${typeParamWords.length ? `(?:(?:${typeParamWords.map(boundedKeyword).join('|')})\\s+)*` : ''}${identPattern}\\s*(?:${[
          separator,
          ...angleDisambig.constraintKeywords.map(k => `${boundedKeyword(k)}(?!\\s*[=>/])`),
          `=[^=>].*${separator}\\s*$`,
        ].join('|')})`;
        const stop = facts.allLiterals.has(';') ? '|(?=;)' : '';   // an unfinished list
        repository['arrow-type-parameters-lines'] = {
          begin: '(<)(?=\\s*$)',
          beginCaptures: { '1': { name: `punctuation.definition.typeparameters.begin.${langName}` } },
          end: `(>)|^(?!\\s*(?:$|${lineTypeParam}${commentOpeners(grammar).map(t => `|${escapeRegex(t)}`).join('')}))${stop}`,
          endCaptures: { '1': { name: `punctuation.definition.typeparameters.end.${langName}` } },
          patterns: [
            ...facts.commentRepoKeys.map(k => ({ include: `#${k}` })),
            { begin: `^(?=\\s*${lineTypeParam})`, end: `(?=>)${stop}`, contentName: `meta.type.parameters.${langName}`, patterns: tpInner },
          ],
        };
        const typeLine = facts.angleBracketCast ? '\\s*[[:alpha:]_$({\\[][\\w$.,\\[\\]\\s|&<>]*$' : null;
        repository['generic-arrow-function'] = {
          begin: `${arrowPos}(?=<(?:${topComma}${arrowEndConfirm}|\\s*$))`,
          // (no end where it begins: the line may begin with the list)
          end: `(?<=\\))|(?<=>)(?!\\s*(?:\\(|$))|(?!\\G)^(?!\\s*\\(${typeLine ? `|${typeLine}` : ''})${stop}${typeLine ? '|(?=[,)\\]}])' : ''}`,
          patterns: [
            ...typeLine ? [{
              begin: `^(?=${typeLine})`, end: `(?=[;,)\\]}])|^(?!${typeLine})`,
              patterns: [
                { begin: '\\G', end: `(>)${stop}`, endCaptures: { '1': { name: `punctuation.definition.typeparameters.end.${langName}` } }, patterns: [{ include: '#type-inner' }] },
                { include: '$self' },
              ],
            }] : [],
            { include: '#arrow-type-parameters' },
            { include: '#arrow-type-parameters-lines' },
            { include: '#arrow-function-params-generic' },
          ],
        };
        topPatterns.push({ include: '#generic-arrow-function' });
      }
    }

    // The bases a heritage word lists (`extends a.B<T>, C`, `extends mixin(D)`), up to the body or the
    // next such word: in `a.B` the last name is the base and those before it are namespaces, and in
    // `mixin(…)` the name is called. A bracket is a region of its own, so a `{` in it is not the body.
    const heritageWords = [...new Set(declarations.flatMap(d => d.heritage))];
    const heritageAhead = heritageWords.length ? `(?:${heritageWords.map(escapeRegex).join('|')})\\b` : '';
    if (heritageWords.length) {
      const dot = facts.propertyAccess.hasDot;
      const called = `\\s*(?:\\(${angleBracket ? '|<(?:[^<>()]|<(?:[^<>()]|<[^<>()]*>)*>)*>\\s*\\(' : ''})`;
      const word = `(?!(?:${[...facts.reservedWords].map(escapeRegex).join('|')})\\b)(${wholeName})`;
      const generic = repository['generic-type'];
      const typeArguments = generic ? [{ begin: '<', beginCaptures: { '0': generic.beginCaptures!['2'] }, end: generic.end, endCaptures: generic.endCaptures, patterns: generic.patterns }] : [];
      repository['heritage-bases'] = {
        patterns: [
          ...dot ? [{
            match: `${word}\\s*(\\.)(?=\\s*(?:${wholeName}\\s*\\.\\s*)*${wholeName}${notMemberAhead}(?!${called}))`,
            captures: { '1': { name: `entity.name.type.module.${langName}` }, '2': { name: `${getScope(scopeOverrides, '.') ?? 'punctuation.accessor'}.${langName}` } },
          }] : [],
          { match: `${word}${notMemberAhead}(?!${called})`, captures: { '1': { name: `entity.other.inherited-class.${langName}` } } },
          { match: `${word}(?=${called})`, captures: { '1': { name: `entity.name.function.${langName}` } } },
          ...typeArguments,
          ...[')', ']'].flatMap(nestedBracket),
          { include: '$self' },
        ],
      };
      for (const kw of heritageWords) repository[`${kw}-heritage`] = emitKeywordRegion({
        kw, kwScope: `${getScope(scopeOverrides, kw)!}.${langName}`, wordEnd: true, notAfter: facts.memberAccessTexts,
        end: `(?=[{;}]|\\b${heritageAhead})${moduleAtLine}`, patterns: [{ include: '#heritage-bases' }],
      });
    }

    // Per-declaration begin/end scopes
    for (const decl of declarations) {
      const key = `${decl.keyword}-declaration`;
      const innerPatterns: (TmPattern | { include: string })[] = decl.heritage.map(kw => ({ include: `#${kw}-heritage` }));

      if (decl.hasTypeParams && repository['declaration-type-params']) {
        innerPatterns.push({ include: '#declaration-type-params' });
      }
      if (decl.hasParams && repository['declaration-params']) {
        innerPatterns.push({ include: '#declaration-params' });
      }
      if (decl.hasParams && repository['decl-return-type']) {
        innerPatterns.push({ include: '#decl-return-type' });
      }
      if (decl.hasBody) {
        // An enum body is special: its members are NAMES, not statements, and the
        // TextMate convention scopes them `variable.other.enummember` (parallel to
        // the `storage.type.enum` keyword → `entity.name.type.enum` name remap).
        // Keyed on the scope subtype, not the word "enum", so any grammar that
        // scopes its enum keyword `storage.type.enum` gets enum-member coloring for
        // free. A member's value is a region of its own, over as many lines as it takes, so that every
        // name outside one is a member: at a line's start too, and a word such as `default`.
        const isEnum = /(^|\.)enum$/.test(decl.keywordScope);
        if (isEnum) {
          if (!repository['enum-body']) {
            repository['enum-member'] = {
              match: `(${identPattern})(?=\\s*(?:[=,}]|$${commentOpeners(grammar).map(c => `|${escapeRegex(c)}`).join('')}))`,
              captures: { '1': { name: `variable.other.enummember.${langName}` } },
            };
            repository['enum-value'] = {
              begin: '(=)', beginCaptures: { '1': { name: `${getScope(scopeOverrides, '=') ?? 'keyword.operator.assignment'}.${langName}` } },
              end: '(?=[,;}])', patterns: [...[')', ']', '}'].flatMap(nestedBracket), { include: '$self' }],
            };
            repository['enum-body'] = emitBracketRegion({
              openLit: '\\{', closeLit: '\\}', beginCapName: blockCapName, endCapName: blockCapName,
              bodyPatterns: [{ include: '#enum-value' }, { include: '#enum-member' }, { include: '$self' }],
            });
          }
          innerPatterns.push({ include: '#enum-body' });
        } else {
          innerPatterns.push({ include: decl.hasParams || facts.statementBodyWords.includes(decl.keyword) ? '#code-block' : '#declaration-body' });
        }
      }

      // (no `;` and no closing bracket stands in a head: `class A extends` typed above `import { a } from "a";`)
      let end = `(?<=\\})|(?=[;)\\]}])${moduleAtLine}`;
      const isTypeAlias = !decl.hasBody && decl.endHint === '=';
      if (isTypeAlias) {
        // Type alias: `type Foo = Type;` — scope covers the type body.
        // Both the head and the body end where a type does (typeEndsAtLine); a head may go on at
        // its type parameters or `=`.
        end = `(?=[;}])${typeEndsAtLine('<', '=')}`;
        if (!repository['type-body']) {
          const eqScope = getScope(scopeOverrides, '=') ?? 'keyword.operator.assignment';
          repository['type-body'] = {
            name: `meta.type.body.${langName}`,
            begin: '(=)',
            beginCaptures: {
              '1': { name: `${eqScope}.${langName}` },
            },
            end: `(?=[;}])${typeEndsAtLine()}`,
            patterns: [{ include: '#type-inner' }],
          };
        }
        innerPatterns.push({ include: '#type-body' });
      }

      innerPatterns.push({ include: '$self' });

      if (isTypeAlias) {
        // already set above
      } else if (!decl.hasBody && decl.endHint) {
        end = `(?=${escapeRegex(decl.endHint)})`;
      } else if (!decl.hasBody) {
        end = '(?=;|$)';
      } else if (decl.optionalBody) {
        // Body OPTIONAL (`function f(){}` OR overload/ambient `function f();`): close
        // after the body `}` as usual, but ALSO on a body-less `;` terminator —
        // otherwise the region runs into the next statement. The body's own `;`s are
        // inside the nested #code-block region, so the outer `(?=;)` only sees the
        // signature terminator (TM never tests the outer end inside a child region).
        // At a line break a body-less signature is over unless the next line goes on with its head.
        end = `(?<=\\})|(?=;)${signatureEndsAtLine}`;
      }

      // Build begin regex: keyword [midLiterals?] name
      // e.g., function* → \\b(function)(?:\\s*(\\*)\\s*|\\s+)(identPattern)
      let beginRegex: string;
      const captures: NonNullable<TmPattern['captures']> = {};
      let nameCapIdx: number;
      if (decl.midLiterals.length > 0) {
        const midAlt = decl.midLiterals.map(escapeRegex).join('|');
        // a literal or white space parts the keyword from the name: `functionName` is one name
        beginRegex = `\\b(${escapeRegex(decl.keyword)})(?:\\s*(${midAlt})\\s*|\\s+)(${identPattern})`;
        captures['1'] = { name: `${decl.keywordScope}.${langName}` };
        // capture 2 = mid literal (e.g., * for generator functions)
        if (decl.midLiterals.length === 1) {
          const midScope = markScope(decl.midLiterals[0]);
          if (midScope) captures['2'] = { name: `${midScope}.${langName}` };
        }
        captures['3'] = { name: `${decl.nameScope}.${langName}` };
        nameCapIdx = 3;
      } else {
        beginRegex = `\\b(${escapeRegex(decl.keyword)})\\s+${decl.unnamed && decl.heritage.length ? `(?!${heritageAhead})` : ''}(${identPattern})`;
        captures['1'] = { name: `${decl.keywordScope}.${langName}` };
        captures['2'] = { name: `${decl.nameScope}.${langName}` };
        nameCapIdx = 2;
      }
      // Dotted EntityName tail (`namespace A.B.C`): the `.segment` repetition
      // names the same declaration, so it shares the name scope. `identPattern`
      // is wholly non-capturing, so this whole `(.x)*` run is one capture group.
      if (decl.qualifiedName) {
        beginRegex += `((?:\\s*\\.\\s*${identPattern})*)`;
        captures[String(nameCapIdx + 1)] = { patterns: [{ match: identPattern, name: `${decl.nameScope}.${langName}` }] };   // (the dots between are signs, no name)
      }

      if (isTypeAlias) {
        // The keyword is a name elsewhere (`{ type: type as A }`): the declaration's name is followed
        // by its type parameters, its `=` or the line's end, and is no operator that ends the line.
        const operators = facts.typeContexts.openerWords.filter(w => !w.ambiguous).map(w => escapeRegex(w.word));
        beginRegex = beginRegex.replace(`(${identPattern})`, () => `${operators.length ? `(?!(?:${operators.join('|')})\\s*$)` : ''}(${identPattern})`)
          + `(?=\\s*(?:[<=]|${[...commentAhead, '$'].join('|')}))`;
      }
      const declPattern: TmPattern = {
        name: `meta.${decl.keyword}.${langName}`,
        begin: beginRegex,
        beginCaptures: captures,
        patterns: innerPatterns,
        ...decl.heritage.length ? { patternsRole: 'heritage and body' } : decl.hasParams && decl.hasBody ? { patternsRole: 'signature and body' } : {},
      };
      declPattern.end = end;
      repository[key] = declPattern;
      topPatterns.push({ include: `#${key}` });

      // A form without a name (`class { … }`, `class extends B { … }`): the keyword, then the body or
      // what may stand in the head before it.
      if (decl.unnamed && !decl.hasParams) {
        const anonKey = `${decl.keyword}-anon-declaration`;
        repository[anonKey] = {
          name: `meta.${decl.keyword}.${langName}`,
          begin: `${facts.memberAccessTexts.length ? `(?<!${facts.memberAccessTexts.map(escapeRegex).join('|')})` : ''}\\b(${escapeRegex(decl.keyword)})\\b(?=\\s*(?:[{${decl.hasTypeParams ? '<' : ''}]${decl.heritage.length ? `|${heritageAhead}` : ''}))`,
          beginCaptures: { '1': { name: `${decl.keywordScope}.${langName}` } },
          end,
          patterns: innerPatterns,
        };
        topPatterns.push({ include: `#${anonKey}` });
      }

      // Anonymous form of a function-like declaration: the keyword followed
      // DIRECTLY by its parameter list with NO name (e.g. `function (x) {}`,
      // `function* () {}` — a function EXPRESSION). The named begin above
      // requires an identifier after the keyword, so without this the whole
      // parameter list (and any parameter TYPE annotations inside it) would
      // fall through to the flat value/property-access patterns and be
      // mis-scoped. Only emitted for function-like declarations (named via
      // entity.name.function) that have both a parameter list and a body —
      // the universal JS/TS anonymous-function-expression shape.
      if (decl.hasParams && decl.hasBody && decl.nameScope.includes('entity.name.function')) {
        const anonCaptures: Record<string, { name: string }> = {
          '1': { name: `${decl.keywordScope}.${langName}` },
        };
        let anonBegin: string;
        if (decl.midLiterals.length > 0) {
          const midAlt = decl.midLiterals.map(escapeRegex).join('|');
          anonBegin = `\\b(${escapeRegex(decl.keyword)})\\s*(${midAlt})?\\s*(?=[(${decl.hasTypeParams ? '<' : ''}])`;
          if (decl.midLiterals.length === 1) {
            const midScope = markScope(decl.midLiterals[0]);
            if (midScope) anonCaptures['2'] = { name: `${midScope}.${langName}` };
          }
        } else {
          anonBegin = `\\b(${escapeRegex(decl.keyword)})\\s*(?=[(${decl.hasTypeParams ? '<' : ''}])`;
        }
        const anonKey = `${decl.keyword}-anon-declaration`;
        repository[anonKey] = {
          name: `meta.${decl.keyword}.${langName}`,
          begin: anonBegin,
          beginCaptures: anonCaptures,
          end: '(?<=\\})',
          patterns: innerPatterns,
        };
        topPatterns.push({ include: `#${anonKey}` });
      }
    }
  }

  // ── 3c. Direct-param keywords (keyword directly followed by '(' — e.g., constructor) ──
  const directParamKws = facts.directParamKeywords
    .filter(d => !declarationKeywords.has(d.keyword));

  // Keywords whose ONLY valid keyword role is a dedicated declaration context
  // (a `*-declaration` begin/end injected into declaration bodies — e.g.
  // `constructor` inside a class body). Such a word is a contextual keyword that
  // doubles as an identifier everywhere else (`return constructor`, `{ constructor: 1 }`,
  // `let constructor = 2`), so it must be DROPPED from the flat global keyword match
  // (Section 5) — the declaration context already paints its keyword use, and the flat
  // match would otherwise mis-scope every identifier use. Same reserved-word test the
  // contextual-OPERATOR keywords use (collectReservedWords): only words the grammar
  // proves are valid identifiers somewhere are demoted; truly-reserved direct-param
  // keywords (none today) would stay in the flat match.
  const contextDeclaredKws = new Set<string>();
  const reservedWordsForCtx = facts.reservedWords;

  if (directParamKws.length > 0 && repository['declaration-params']) {
    for (const dpk of directParamKws) {
      const key = `${dpk.keyword}-declaration`;
      const innerPatterns: (TmPattern | { include: string })[] = [
        { include: '#declaration-params' },
      ];
      if (repository['decl-return-type']) {
        innerPatterns.push({ include: '#decl-return-type' });
      }
      innerPatterns.push({ include: '#code-block' });
      innerPatterns.push({ include: '$self' });

      repository[key] = emitKeywordRegion({
        name: `meta.${dpk.keyword}.${langName}`,
        kw: dpk.keyword,
        kwScope: `${dpk.keywordScope}.${langName}`,
        // End after the body `}` (the inner #code-block consumes a `{ … }` body
        // first), OR at a `;`/`}` ahead for a body-LESS overload signature
        // (`constructor(a);`) — without this the context would run away to the
        // enclosing block's `}` and swallow the next member. Mirrors #method-signature.
        end: `(?<=\\})|(?=[;}])${signatureEndsAtLine}`,
        patterns: innerPatterns,
      });
      // A non-reserved direct-param keyword is a contextual keyword: its keyword
      // role is now fully covered by this declaration context, so drop it from the
      // flat global match (Section 5) to keep its identifier uses un-keyworded.
      if (!reservedWordsForCtx.has(dpk.keyword)) contextDeclaredKws.add(dpk.keyword);
    }

    // Inject direct-param keyword patterns into declaration-body so they fire inside class bodies
    if (repository['declaration-body']) {
      const bodyPatterns = repository['declaration-body'].patterns!;
      const dpkIncludes = directParamKws.map(dpk => ({ include: `#${dpk.keyword}-declaration` }));
      bodyPatterns.splice(bodyPatterns.length - 1, 0, ...dpkIncludes);
    }
  }

  // The words and marks before a member's name are read with it from the line's start, each in its own
  // colour: looking behind for them at every character would cost more than the rest.
  const members = facts.bodyMembers;
  const prefix = (members?.before ?? []).filter(l => getScope(scopeOverrides, l) && !/^(punctuation|meta)/.test(getScope(scopeOverrides, l)!));
  const prefixes = `(?>\\s*)((?:${prefix.length ? prefix.map(l => `${escapeRegex(l)}\\s${isKeywordLiteral(l) ? '+' : '*'}`).join('|') : '(?!)'})*)`;
  // (the space is not given back: each step would ask all of it again; one group for all of the words: a repeated group keeps its last text alone, `static` of `public static`)
  const prefixCapture = { patterns: prefix.map(l => ({ match: isKeywordLiteral(l) ? boundedKeyword(l) : escapeRegex(l), name: `${markScope(l)}.${langName}` })), patternsRole: 'member modifiers' };

  // ── 3d. Method signatures inside declaration bodies ──
  if (repository['declaration-body'] && repository['declaration-params']) {
    const msInner: (TmPattern | { include: string })[] = [];
    if (repository['declaration-type-params']) {
      msInner.push({ include: '#declaration-type-params' });
    }
    msInner.push({ include: '#declaration-params' });
    if (repository['decl-return-type']) {
      msInner.push({ include: '#decl-return-type' });
    }
    msInner.push({ include: '#code-block' });
    msInner.push({ include: '$self' });

    // `with(...a) {` is a member: only a word of a parameter list (`function`, `constructor`) has a `...` in its own bracket.
    const listed = new Set(facts.directParamKeywords.map(d => d.keyword)), words = (l: boolean) => (members?.heads ?? []).filter(h => listed.has(h) === l).map(escapeRegex).join('|') || '(?!)';
    const notHead = members ? `(?!(?:${words(true)}|(?:${words(false)})(?!\\s*\\(\\s*\\.\\.\\.))\\b)` : '';
    // (a member's name, private ones included; after a `.` a private name is a call's)
    const signatureName = nameOr(facts.signatureWords, `entity.name.function.${langName}`, members ? 2 : 1,
      `(?!\\?|\\s*(?:<[^<>()]*>\\s*)?\\([^()]*\\)\\s*(?::[^{};]*[^{};\\s:|&,(=<](?<!=>)\\s*)?\\{)`,
      facts.privateFields ? `(?:(?<!\\.)#)?${identPattern}` : identPattern);
    repository['method-signature'] = {
      name: `meta.method.${langName}`,
      // An optional `?` can sit between the name and its type-params/params
      // (`f2?(): void`, `f2?<T>(): T`). The lookahead still requires `<`/`(`
      // after the (optional) `?`, so this stays disjoint from a property
      // signature `name?: T` (which has `:` there).
      // A keyword in the place of the name (`new (a: T): U`: highlight-facts' signatureWords) keeps its
      // scope. One region reads class and interface bodies, so a line that goes on to a body (`new() {`)
      // has a method of that name; a parameter list over several lines does not tell.
      begin: `${members ? `(?:^${prefixes}${notHead}|${nameStart})` : nameStart}${signatureName.source}(\\?)?\\s*(?=[<(])`,
      beginCaptures: {
        ...members ? { '1': prefixCapture } : {},
        ...signatureName.captures,
        [String((members ? 2 : 1) + signatureName.size)]: { name: `keyword.operator.optional.${langName}` },
      },
      end: `(?<=\\})|(?=[;,\\}])${signatureEndsAtLine}`,
      patterns: msInner, patternsRole: 'signature and body',
    };

    const bodyPatterns = repository['declaration-body'].patterns!;
    bodyPatterns.splice(bodyPatterns.length - 1, 0, { include: '#method-signature' });
    // A signature without a name (`<T>(p: T): T;`) begins with its type parameters. Nothing else in a body begins with that text
    // (a field's value has a region of its own); left to `$self` it is an element's tag where the grammar has elements (whose region begins with
    // the white space before it: so does this one). A list closed on its line with no `(` behind it is no signature's: below
    // `interface A {` typed above a component, its elements stay elements.
    const typeParams = repository['declaration-type-params'];
    if (typeParams) {
      repository['call-signature'] = { ...repository['method-signature'], begin: `\\s*(?=${typeParams.begin})(?!${typeParams.begin}[^<>]*>\\s*+(?!\\())`, beginCaptures: undefined };
      bodyPatterns.splice(bodyPatterns.length - 1, 0, { include: '#call-signature' });
    }

    // A member with a body, in an object too, where nothing around it says so: its line does when the
    // list closes on it and the body begins there (`name(a) {`, `get [k](): T {`), for no call has that
    // after its `)`. The name stands where a member begins (`class A extends f(b) {` is none), or is no
    // identifier (`'a'(b) {`): that one is read with the list, so that the region is the whole member's.
    if (members) {
      const body = escapeRegex(members.body);
      // (a bracket in a string is none of the list's: `f(`if (a`) + `) {`)`)
      const quotes = members.quotes.map(escapeForCharClass).join(''), strings = members.quotes.map(q => `${escapeRegex(q)}(?:[^${escapeForCharClass(q)}\\\\]|\\\\.)*${escapeRegex(q)}`).join('|');
      const within = (depth: number): string => `(?:[^()${quotes}]${strings && `|${strings}`}${depth ? `|\\(${within(depth - 1)}\\)` : ''})*`;
      // (a type as far as it tells `f(a): T {` from the end of a conditional, `f(a) : g({`, `f(a) : [{`; it ends
      // with a name, a closer or a string: the `{` of `f(): T<A, {` is its own)
      const typeText = `(?:[^(){};=\\[]|\\[(?!\\s*${body})|\\{[^{}]*\\})`, type = hasTypeAnnotations ? `(?:\\s*:\\s*(?:\\([^()]*\\)\\s*=>(?!\\s*${body})|(?!\\s)${typeText})${typeText}*(?<=[${nameChars}>\\])}${quotes}]))?` : '';
      const list = `(?=${repository['declaration-type-params'] ? '(?:<(?:[^<>]|=>|<[^<>]*>)*>\\s*)?' : ''}\\(${within(2)}\\)${type}\\s*${body})`;
      const wraps = members.wrapped.map(({ token, open, close }) => {
        const [o, c] = [escapeRegex(open), escapeRegex(close)], not = `[^${escapeForCharClass(open)}${escapeForCharClass(close)}]`;
        return token ? `${o}(?:[^${escapeForCharClass(close)}\\\\]|\\\\.)*${c}` : `${o}(?:${not}|${o}${not}*${c})*${c}`;
      });
      const numberNames = keyTokens.filter(t => !t.string).map(t => t.name);
      if (numberNames.length) wraps.push(`[0-9][${nameChars}.]*+`);
      // (not after a name or a closer: there `[a](b)` is a member of what is before it)
      const wrappedName = wraps.length ? `|(?=[${[...new Set(members.wrapped.map(w => escapeForCharClass(w.open)))].join('')}${numberNames.length ? '0-9' : ''}])(?<![${nameChars})\\]${quotes}])(${wraps.join('|')})\\s*` : '';
      const wrappedCapture = { patterns: [...[...new Set([...members.wrapped.flatMap(w => w.token ?? []), ...numberNames])].map(t => ({ include: `#${t.toLowerCase()}` })), ...members.wrapped.flatMap(w => w.token ? [] : nestedBracket(w.close))], patternsRole: 'quoted or computed member name' };
      const marks = members.before.filter(l => l.length === 1 && !isKeywordLiteral(l) && !prefix.includes(l)).map(escapeForCharClass).join('');
      repository['member-with-body'] = {
        ...repository['method-signature'],
        begin: `(?:(?:^|(?<=[${marks}]))${prefixes}${notHead}(?![0-9])(${facts.privateFields ? '#?' : ''}[${nameChars}]++)\\s*+${wrappedName})${list}`,
        beginCaptures: { '1': prefixCapture, '2': { name: `entity.name.function.${langName}` }, ...wraps.length ? { '3': wrappedCapture } : {} },
        end: '(?<=\\})',
        // (its line shows the list, a type and the body, and nothing else to read)
        patterns: msInner.filter(p => !('include' in p && p.include === '$self')),
      };
      topPatterns.push({ include: '#member-with-body' });
      // A declaration's body has the rule above for its members, which begins no later and so stays the only
      // one there; it reads these names too.
      const own = repository['method-signature'];
      own.begin += wrappedName && wrappedName + list;
      if (wraps.length) own.beginCaptures![String(3 + signatureName.size)] = wrappedCapture;
    }

    // A method signature can also appear inside a type-literal `{ … }` (e.g.
    // `type T = { f2(): void }`). Without this, the name `f2` falls through to
    // #simple-type → entity.name.type. The method-signature pattern keys on
    // `ident` immediately before `<`/`(`, which is disjoint from the property
    // signature's `ident` before `?:`/`:` (#type-object-member), so it never
    // steals a property name — it just promotes method names to
    // entity.name.function. Injected ahead of the property/simple-type fallbacks.
    if (repository['type-object-type']) {
      repository['type-object-type'].patterns!.unshift({ include: '#method-signature' });
    }
  }

  // ── 3e. Member type annotations inside declaration bodies ──
  if (repository['declaration-body'] && hasTypeAnnotations) {
    // Detect if the grammar has a private-field-like token (e.g., #identifier)
    const hasPrivateFields = facts.privateFields;
    // (`a?: T` leaves the member out, any other mark says that it is there: `a!: T`)
    const sure = facts.memberNameMarks.filter(m => m !== '?').map(escapeRegex).join('|');
    const memberName = nameOrFunction(hasPrivateFields ? '#?' : '', functionTypeAhead && `(?:\\?${sure ? `|${sure}` : ''})?${functionTypeAhead}`, `variable.object.property.${langName}`, 1);
    repository['member-type-annotation'] = {
      name: `meta.type.annotation.member.${langName}`,
      begin: `${memberName.source}(?:(\\?)${sure ? `|(${sure})` : ''})?(\\s*:)`,
      beginCaptures: {
        ...memberName.captures,
        '3': { name: `keyword.operator.optional.${langName}` },
        ...sure ? { '4': { name: `keyword.operator.definiteassignment.${langName}` } } : {},
        [sure ? '5' : '4']: { name: `keyword.operator.type.annotation.${langName}` },
      },
      // The `=` boundary (member initializer `x: T = …`) is matched as `=(?!>)`
      // so the `=` of a function-type return arrow (`x: () => T`) does not close
      // the annotation early and strip the return type of its type scope.
      end: `(?=[;},)]|=(?!>))${typeEndsAtLine()}`,
      patterns: [{ include: '#type-inner' }],
    };
    const bodyPatterns = repository['declaration-body'].patterns!;
    bodyPatterns.splice(bodyPatterns.length - 1, 0, { include: '#member-type-annotation' });

    // A key that is a string or a number (`'a': T`, `1?: T`), read whole where a member begins: after a
    // string alone the `:` may be a conditional's (`a = b ? 'c' : d`).
    const keys = facts.literalMemberKeys, keyTokens = grammar.tokens.filter(t => keys.tokens.includes(t.name));
    if (keyTokens.length) {
      const marks = keys.before.filter(l => l.length === 1 && !isKeywordLiteral(l) && !prefix.includes(l)).map(escapeForCharClass).join('');
      repository['member-literal-type-annotation'] = {
        name: `meta.type.annotation.member.${langName}`,
        begin: `(?:^|(?<=[${marks}]))${prefixes}(${keyTokens.map(tokenPatternSource).join('|')})\\s*(\\??)\\s*(:)`,
        beginCaptures: {
          '1': prefixCapture,
          '2': { patterns: [{ include: '$self' }] },
          '3': { name: `keyword.operator.optional.${langName}` },
          '4': { name: `keyword.operator.type.annotation.${langName}` },
        },
        end: `(?=[;},)]|=(?!>))${typeEndsAtLine()}`,
        patterns: [{ include: '#type-inner' }],
      };
      bodyPatterns.splice(bodyPatterns.length - 1, 0, { include: '#member-literal-type-annotation' });
    }

    // Computed-member-key type annotation: `[ 'k' ] : T`, `[Symbol.iterator]: T`.
    // #member-type-annotation above only opens on a SIMPLE-identifier key before `:`;
    // when the key is a computed `[ expr ]` the trailing `:` would otherwise fall
    // through to bare punctuation and the type name be scoped as a VALUE (the type.ref
    // miss this closes — e.g. `['x']: React.DOMAttributes<unknown>`). The key's
    // `[ expr ]` — its brackets and inner expression — is consumed by the body's
    // expression patterns (`$self`) exactly as before, so those scopes are unchanged;
    // this rule only opens the type region at the trailing `:`, anchored by a
    // lookbehind on the computed-key CLOSE bracket (derived from the grammar's member
    // rules, see deriveComputedMemberCloseBrackets), mirroring #param-bind-type-annotation.
    // An index signature `[k: T]: U` is read by it too, past its parameter (#index-signature-param).
    const memberKeyCloses = facts.computedMemberCloseBrackets;
    if (memberKeyCloses.length) {
      const closeClass = memberKeyCloses.map(escapeForCharClass).join(''), signs = facts.optionalMarkSigns.map(escapeForCharClass).join('');
      repository['member-bind-type-annotation'] = {
        name: `meta.type.annotation.member.${langName}`,
        begin: `(?<=[${closeClass}])\\s*(${signs ? `[${signs}]?` : ''}\\??)${sure ? `(${sure})?` : '()'}\\s*(:)`,
        beginCaptures: {
          '1': { name: `keyword.operator.optional.${langName}` },
          '2': { name: `keyword.operator.definiteassignment.${langName}` },
          '3': { name: `keyword.operator.type.annotation.${langName}` },
        },
        end: `(?=[;},)]|=(?!>))${typeEndsAtLine()}`,
        patterns: [{ include: '#type-inner' }],
      };
      // (its bracket alone, ahead of the rules of an expression, where a bracket with a `:` after it is an object's key)
      const opens = [...new Set((facts.objectKeys?.computed ?? []).filter(c => memberKeyCloses.includes(c.close)).map(c => c.open))];
      bodyPatterns.splice(bodyPatterns.length - 1, 0, { include: '#member-bind-type-annotation' },
        // (`[a]?(b): c`: the mark, and no condition whose `:` this would be)
        ...facts.memberNameMarks.includes('?') ? [{ match: `(?<=[${closeClass}])\\?(?=\\()`, name: `keyword.operator.optional.${langName}` }] : [], ...opens.map(o => ({ match: escapeRegex(o), name: `${getScope(scopeOverrides, o) ?? 'punctuation.section.brackets.begin'}.${langName}` })));
      // The parameter of an index signature `[key: K]: V`: no computed key begins with a name and a `:`.
      repository['index-signature-param'] = {
        name: `meta.type.annotation.parameter.${langName}`,
        begin: `(?<=\\[)\\s*(${identPattern})(\\s*:)`,
        beginCaptures: { '1': { name: `variable.parameter.${langName}` }, '2': { name: `keyword.operator.type.annotation.${langName}` } },
        end: '(?=\\])',
        patterns: [{ include: '#type-inner' }],
      };
      bodyPatterns.splice(bodyPatterns.findIndex(p => 'include' in p && p.include === '#member-type-annotation'), 0, { include: '#index-signature-param' });
    }

    // An object type has the same keys, and the type after one is no method's name (`'a': B<C>`).
    for (const key of ['member-bind-type-annotation', 'member-literal-type-annotation']) if (repository[key]) repository['type-object-type']?.patterns!.unshift({ include: `#${key}` });
  }

  // ── 3f. A class field's value ──
  // `a = f(this)`, `a = () => { if (b) {} }`: an expression in a body whose own patterns read `f(` and `if (`
  // as a method's head and `b: c` as a member with a type. The value is a region with the patterns of an
  // expression, each bracket in it a region, so that a line or a `,` inside one does not end it. It ends
  // where the member does: at a `;`, a `,` (an enum's), the body's `}`, or, without a `;`, at a line that
  // begins with nothing an expression goes on with. An operator at the end of a line takes the next one in.
  const valueLines = facts.valueLines;
  if (repository['method-signature'] && repository['code-block'] && valueLines) {
    const comment = commentAhead.join('|');
    repository['member-initializer'] = {
      begin: '(?<![=!<>+\\-*/%&|^~])(=)(?![=>])',
      beginCaptures: { '1': { name: `${getScope(scopeOverrides, '=') ?? 'keyword.operator.assignment'}.${langName}` } },
      end: `(?=[;,}])|${lineEnds(valueLines.continuers)}`,
      patterns: [
        // Read with its operator, never by looking back at one: a comment may end in the same character.
        { begin: `(?:\\G|(${valueLines.operandDue.map(escapeRegex).join('|')}))(?=\\s*(?:$|${comment}))`, beginCaptures: { '1': { patterns: [{ include: '$self' }] } },
          end: `(?!${comment})(?=\\S)`, patterns: [...facts.commentRepoKeys.map(k => ({ include: `#${k}` })), ...heldParamIncludes] },   // parameters may be told by the start of their line
        { include: '#code-block' }, ...heldParamIncludes, ...[')', ']', '}'].flatMap(nestedBracket), { include: '$self' },
      ],
    };
    // Ahead of the body itself: `= {` begins left of the `{`.
    repository['declaration-body'].patterns!.unshift(...decorated ? [decorated] : [], { include: '#member-initializer' });
  }

  // ── 3g. A member that is a name alone ──
  // `a;`, `a = 1`, `a?;`, `a` at the end of its line: a field without a type, or a member of an interface without one. The
  // name has the scope it has before a `:`. A name given a function keeps a function's (`a = () => 1`), one given a bracket
  // its line leaves open (`a = (`, a function's or not) the scope of any name, and a reserved word its own: in a body
  // still being written it is a statement's (`return;`) far more often than a field.
  if (repository['declaration-body']) {
    const marks = facts.memberNameMarks, given = functionValueAhead ? `(?!\\s*(?:${functionValueAhead}|${functionValuePrefix}(?:<[^()]*)?\\((?:[^()]|\\([^()]*\\))*$))` : '';
    // (Behind a `:`, a `(` or a `, ` stands a type or a value and no field: the rest of a statement, in a body still being
    // written. So does a constant with nothing given to it, `return undefined;`.)
    const starts = '(?<![:(,]|[:(,]\\s)', constants = [...scopeOverrides].filter(([w, scopes]) => isKeywordLiteral(w) && scopes[0]?.startsWith('constant.language')).map(([w]) => escapeRegex(w));
    const notConstant = constants.length ? `(?!(?:${constants.join('|')})(?![${nameChars}])(?!\\s*=(?![=>])))` : '';
    const reserved = facts.reservedWords.size ? `(?!(?:${[...facts.reservedWords].map(escapeRegex).join('|')})(?![${nameChars}]))` : '';
    const bodyPatterns = repository['declaration-body'].patterns!;
    repository['member-name'] = {
      match: `${starts}(${facts.privateFields ? '#?' : ''}(?![0-9])${reserved}${notConstant}${wholeName})${marks.length ? `(?:${marks.map(m => `(${escapeRegex(m)})`).join('|')})?` : ''}(?=\\s*(?:[;,}]|$|=(?![=>])${given}${commentAhead.map(c => `|${c}`).join('')}))`,
      captures: { '1': { name: `variable.object.property.${langName}` }, ...Object.fromEntries(marks.map((m, i) => [i + 2, { name: `${m === '?' ? 'keyword.operator.optional' : 'keyword.operator.definiteassignment'}.${langName}` }])) },
    };
    bodyPatterns.splice(bodyPatterns.length - 1, 0, { include: '#member-name' });
  }

  // ── 4. Contextual patterns (keyword + Ident → entity.name.*) ──
  const contextualPatterns: ContextualPattern[] = facts.contextualPatterns;

  const seenContextual = new Set<string>();
  for (const cp of contextualPatterns) {
    if (seenContextual.has(cp.keyword)) continue;
    // Skip keywords that are now handled as declaration scopes
    if (declarationKeywords.has(cp.keyword) || inHeads.has(cp.keyword)) continue;
    seenContextual.add(cp.keyword);

    const key = `${cp.keyword}-definition`;
    const kwBaseScope = getScope(scopeOverrides,cp.keyword) ?? 'keyword.other';
    repository[key] = {
      match: `\\b(${escapeRegex(cp.keyword)})\\s+(${identPattern})`,
      captures: {
        '1': { name: `${kwBaseScope}.${langName}` },
        '2': { name: `${cp.identScope}.${langName}` },
      },
    };
    topPatterns.push({ include: `#${key}` });
  }

  // ── 4b. declaration-binding names (`const x`, `let {…}`, `var […]`) ──
  // The binding-introducer keywords are those scoped with the BARE `storage.type` — the
  // variable-declaration scope. `function`/`class`/`enum`/`namespace`/… all carry a more
  // specific `storage.type.*` subtype, so this excludes them; what's left is exactly the
  // `let`/`const`/`var`/`using` family. Keyed on the scope, not the words, so any grammar
  // that scopes its declaration keywords `storage.type` gets binding highlighting.
  //
  // A bound name takes the TextMate convention for its mutability: the `*.const`-marked
  // keyword (the immutable form) names CONSTANTS (`variable.other.constant`); the rest
  // name `variable.other.readwrite` (the same leaf the identifier catch-all emits). Two
  // region flavors are generated from one emitter, differing only in that name scope.
  //
  // Two forms, both confined so a non-destructuring grammar emits inert rules:
  //   • simple `const x` / `const x: T` / `const x =` — a binding-terminator lookahead
  //     `(?=\s*[=:;,]|$)` keeps `const enum E` from matching. Only the immutable form
  //     needs this; a plain `let x` already gets readwrite from the identifier catch-all.
  //   • destructuring `KEYWORD {…}` / `KEYWORD […]` — a region mirroring the grammar's
  //     BindingPattern: an ident in BINDING position takes the flavor's name scope, an
  //     ident before `:` is the property KEY, `...` is rest, and `= expr` is a default
  //     value (a normal expression — its idents are NOT bindings), nested patterns
  //     recurse. Matches the official object/array-binding-pattern scopes.
  const bindIntroducers = [...scopeOverrides].filter(([, scopes]) => scopes.includes('storage.type'));
  if (bindIntroducers.length) {
    bindDefault();
    // `const { a }: T = b`: only the region of the declaration's word tells this `:` from any other after a `}`.
    const typeEnd = `(?=[;,]|=(?!>))${typeEndsAtLine()}`;
    if (hasTypeAnnotations) repository['bind-type-annotation'] = {
      name: `meta.type.annotation.${langName}`,
      begin: '(?<=[}\\]])\\s*(:)', beginCaptures: { '1': { name: `keyword.operator.type.annotation.${langName}` } },
      end: typeEnd, patterns: [{ include: '#type-inner' }],
    };
    // `variable.other.constant` / `variable.other.readwrite` are TextMate conventions, not
    // language words; the readwrite leaf mirrors the identifier catch-all (see above).
    const constantScope = `variable.other.constant.${langName}`;
    const readwriteScope = `variable.other.readwrite.${langName}`;

    emitBindRegions('const', constantScope);
    emitBindRegions('mut', readwriteScope);

    // `const a = 1, b: B = 2`: the names after a comma. Only when the statement shows one, on this
    // line or by a comma that ends it, or when the line ends after the keyword, and no further than the
    // line: what goes on below it is held by its own brackets, by that comma or by the keyword. (A
    // comment may stand before the line's end.) Not after a comma without a space: minified
    // code is full of those, and every region on its long lines costs time. A later name with a type
    // needs the list too: outside it `, b: B` is an object's key and its value.
    const comma = { name: `${getScope(scopeOverrides, ',') ?? 'punctuation.separator.comma'}.${langName}` };
    const eq = '\\s*=(?![=>])', openers = commentOpeners(grammar).map(escapeRegex);
    const lineEnd = `\\s*(?:$${openers.map(o => `|${o}`).join('')})`;
    const annotates = hasTypeAnnotations ? `\\s*(?:(?:${facts.annotatedNameMarks.map(escapeRegex).join('|') || '(?!)'})\\s*)?:` : '';
    const goesOn = (at: string, name: string): TmPattern => ({
      begin: `(${at})(?=${lineEnd})`, beginCaptures: { '1': { name } },
      end: `(?:^|(?<=\\S))(?=\\s*${openers.length ? `(?!${openers.join('|')})` : ''}\\S)`, ...commentList(),
    });
    const commaGoesOn = (): TmPattern => ({ ...goesOn(',', comma.name), role: 'binding list comma' });
    // (up to the first comma with `next` behind it that no bracket still open holds; in runs, as this is tried at every such word)
    const commaBefore = (next: string): string => `(?>(?:[^,;(){}\\[\\]]+|,(?!${next})|\\([^()]*\\)|\\{[^{}]*\\}|\\[[^\\[\\]]*\\])*),`;
    const typedDeclarator = (scope: string): TmPattern[] => annotates ? [{
      name: `meta.type.annotation.${langName}`,
      // (at the start of a line a name follows the comma that ended the line above)
      begin: `(?:^|(,))\\s*(${wholeName})(${annotates})`,
      beginCaptures: { '1': comma, '2': { name: scope }, '3': { name: `keyword.operator.type.annotation.${langName}` } },
      end: typeEnd, patterns: [{ include: '#type-inner' }],
    }] : [];

    const destructures: { flavor: string; kw: string; words: string[] }[] = [];
    // (a rule more in the top list is one more to look for at every place: the words that bind alike share one)
    const constant: { kw: string; words: string[] } = { kw: '', words: [] }, mutable: { kw: string; words: string[] } = { kw: '', words: [] };
    const lists: string[] = [], listsAhead: string[] = [];
    const listAhead = (ahead: string): string => { listsAhead.push(ahead); return `\\b(?=${ahead})`; };
    for (const [lit, scopes] of bindIntroducers) {
      const isConst = scopes.some(s => /(^|\.)const$/.test(s));
      const flavor = isConst ? 'const' : 'mut';
      const kwScope = scopes.find(s => !/(^|\.)const$/.test(s)) ?? scopes[0];
      const kw = `${kwScope}.${langName}`;

      const words = isConst ? constant : mutable;
      words.kw = kw; words.words.push(lit);
      const like = destructures.find(d => d.flavor === flavor && d.kw === kw);
      if (like) like.words.push(lit); else destructures.push({ flavor, kw, words: [lit] });
    }
    // simple `const x` — only the immutable form needs a rule (a plain `let x` already
    // gets readwrite from the identifier catch-all). What may follow the name is spelled out,
    // to avoid `const enum E`; a keyword there is the grammar's own (`for (const x of xs)`).
    if (constant.words.length) {
      const { kw, words } = constant, key = `${words[0]}-binding`, oneOf = (ws: string[]): string => (ws.length === 1 ? escapeRegex(ws[0]) : `(?:${ws.map(escapeRegex).join('|')})`), word = oneOf(words);
      // A word that is a name elsewhere (`using`) declares nothing at the end of its line: its name stands beside it.
      const alone = words.filter(w => facts.reservedWords.has(w));
      const follow = [...new Set(words.flatMap(w => facts.bindingFollowWords(w)))].map(w => `|${escapeRegex(w)}\\b`).join('');
      const { source: name, captures: nameCaptures } = nameOrFunction('', functionValueAhead && `\\s*=\\s*(?:${functionValueAhead}${listBelow})`, constantScope, 2);
      const below = alone.map(w => goesOn(`\\b${escapeRegex(w)}`, kw)), assigned = { role: 'assigned binding name', match: `(?:^|(,))\\s*${name}(?=${eq})`, captures: { '1': comma, ...nameCaptures } };
      // (`{ a } = b,` on a line below)
      const patternBelow = { begin: '^\\s*(?=[{\\[])', end: '(?<=[}\\]])', patterns: [{ include: '#const-bind-object' }, { include: '#const-bind-array' }] };
      const goesFurther = [commaGoesOn(), ...nestedBracketsInValue(), { include: '$self' }];
      // (`, b: B` on the line is a declarator only where no bracket opened before it: `(a: A, b: B) =>` is a list of its own)
      // (`[a, b] = c(d, e),` first: the line's last comma stands behind the pattern's value)
      const more = `\\s+(?:[{\\[][^;]*?[}\\]]${eq}[^;]*,${lineEnd}|${anyName}(?:${eq}[^;]*?,(?:\\s*${anyName}${eq}|${lineEnd})${annotates ? `|${annotates}${commaBefore(`${lineEnd}|\\s*${anyName}${annotates}`)}|${eq}${commaBefore(`\\s*${anyName}${annotates}`)}` : ''}))`;
      repository[`${key}-list`] = {
        begin: listAhead(alone.length === words.length ? `${word}(?:${lineEnd}|${more})` : `(?:${[...alone.length ? [`${oneOf(alone)}${lineEnd}`] : [], `${word}${more}`].join('|')})`),
        end: '(?=[;)\\]}]|$)',
        patterns: [
          // (a keyword that ends its line is mostly one being typed: `a: b` below it is an object's then, and no name with its type)
          ...alone.length ? [{ begin: `(?=\\b${oneOf(alone)}${lineEnd})`, end: '(?=[;)\\]}]|$)', patterns: [...below, assigned, ...goesFurther] }] : [],
          ...annotates ? [{ include: '#type-annotation-var' }] : [],
          { include: `#${key}` }, ...destructures.filter(d => d.flavor === 'const').map(d => ({ include: `#${d.words[0]}-destructure` })), assigned, ...typedDeclarator(constantScope), patternBelow, ...goesFurther,
        ],
      };
      repository[key] = {
        match: `\\b(${words.map(escapeRegex).join('|')})\\s+${name}(?=\\s*(?:[=:;,]|$${follow}))`,
        captures: { '1': { name: kw }, ...nameCaptures },
      };
      lists.push(`${key}-list`); topPatterns.push({ include: `#${key}` });
    }
    // (a name of these is drawn as any other, so their list is there for the types behind later names only)
    if (annotates && mutable.words.length) {
      const words = mutable.words.map(escapeRegex).join('|');
      repository['mut-binding-list'] = {
        begin: listAhead(`(?:${words})\\s+${anyName}${commaBefore(`\\s*${anyName}${annotates}|${lineEnd}`)}`),
        end: '(?=[;)\\]}]|$)',
        patterns: [
          { include: '#type-annotation-var' },
          { match: `\\b(?:${words})\\b`, name: mutable.kw },
          ...typedDeclarator(readwriteScope),
          commaGoesOn(),
          ...nestedBracketsInValue(), { include: '$self' },
        ],
      };
      lists.push('mut-binding-list');
    }
    // (one entry for all of them: a rule more in the top list is one more to look for at every place)
    if (lists.length > 1) {
      repository['binding-list'] = { begin: `\\b(?=${listsAhead.join('|')})`, end: '(?=[;)\\]}]|$)', patterns: lists.map(k => ({ include: `#${k}` })) };
      topPatterns.push({ include: '#binding-list' });
    } else topPatterns.push(...lists.map(k => ({ include: `#${k}` })));
    // destructuring `KEYWORD {…}` / `KEYWORD […]`
    for (const { flavor, kw, words } of destructures) {
      // (`const{ a }`: a reserved word needs no space before a bracket, and `using[a]` is a value's member)
      const tight = words.filter(w => facts.reservedWords.has(w)).map(w => `\\b${escapeRegex(w)}`).join('|'), gap = tight ? `(?:(?<=${tight})\\s*|\\s+)` : '\\s+';
      const dkey = `${words[0]}-destructure`;
      repository[dkey] = {
        begin: `\\b(${words.map(escapeRegex).join('|')})${gap}(?=[{\\[])`,
        beginCaptures: { '1': { name: kw } },
        end: hasTypeAnnotations ? `(?<=[}\\]])(?!\\s*:)|${typeEnd}` : '(?<=[}\\]])',
        patterns: [...hasTypeAnnotations ? [{ include: '#bind-type-annotation' }] : [], { include: `#${flavor}-bind-object` }, { include: `#${flavor}-bind-array` }],
      };
      topPatterns.push({ include: `#${dkey}` });
    }
  }

  // ── 4a-bis. Default-import binding name → variable.other.readwrite ──
  // The identifier directly after an import keyword that is immediately followed
  // by the module-source connector (`import X from "m"`) — or a `,` that begins a
  // mixed clause (`import X, { a } from "m"`) — is a BOUND NAME (the default
  // import), exactly like a `const` binding, NOT a type/keyword. The catch-all
  // already scopes a plain identifier `variable.other.readwrite`, but a *contextual
  // keyword* sitting in that slot (e.g. `import type from "m"`, where `type` is the
  // default binding literally named `type`, tsc isTypeOnly=false) is otherwise
  // claimed by its own keyword/declaration rule — the type-alias `type <name>`
  // region fires on `type from`. This rule restores the binding role.
  //
  // Fully derived, no hardcoded words:
  //   • trigger keywords = the import keywords (scope keyword.control.import*) whose
  //     rule places a bare identifier directly after them — directly, or through a
  //     ref whose first alternative starts with the identifier token (the default
  //     branch of an import-clause rule). Keywords that only ever take `{…}`/`*`
  //     (no default form) are excluded.
  //   • module-source connector = the keyword(s) scoped keyword.control.from.
  // The connector lookahead is the disambiguator the grammar itself uses: a default
  // binding is followed by the source connector or a `,`; a *modifier* keyword
  // (`import type X from`) is followed by the clause identifier instead, so the
  // modifier is left untouched (its own keyword/declaration rule still paints it).
  // Leftmost-match makes this win over the later `type <name>` region (which begins
  // one token further right), and the order rank (below) wins the position-0 tie
  // over the flat import-keyword / storage-keyword matches.
  //
  // Without a contextual declaration keyword too: JavaScript has other words with a colour of their
  // own that may be the name (`import get from`, `import process from`).
  const defaultBindImportKws = facts.defaultBindImportKeywords;
  const moduleSourceKws = [...scopeOverrides]
    .filter(([, scopes]) => scopes.some(s => /(^|\.)keyword\.control\.from\b/.test(s)))
    .map(([lit]) => lit);
  if (defaultBindImportKws.size > 0 && moduleSourceKws.length > 0 && identToken) {
    const kwScope = getScope(scopeOverrides, [...defaultBindImportKws][0]) ?? 'keyword.control.import';
    const fromAlt = moduleSourceKws.map(escapeRegex).join('|');
    repository['import-default-binding'] = {
      match: `\\b(${[...defaultBindImportKws].map(escapeRegex).join('|')})\\s+((?![0-9])${wholeName})(?=\\s*(?:(?:${fromAlt})\\b|,))`,
      captures: {
        '1': { name: `${kwScope}.${langName}` },
        '2': { name: `variable.other.readwrite.${langName}` },
      },
    };
    topPatterns.push({ include: '#import-default-binding' });
  }

  // ── 4a. The `*` of a generator (`yield *a`, `async *m() {}`): behind these words it is no product ──
  // (Before a member's name it is read with the member, §3d, and behind a function's keyword with the declaration. The rule
  // begins with a word and stands beside the import's, which it is joined with: one more to look for by itself costs 3%.)
  if (facts.generatorWords.length) {
    const words = facts.generatorWords;
    repository['generator-star'] = {
      match: `\\b(?:${words.map(w => `(${escapeRegex(w)})`).join('|')})\\s*(\\*)(?!\\*)`,
      captures: {
        ...Object.fromEntries(words.map((w, i) => [i + 1, { name: `${getScope(scopeOverrides, w) ?? 'keyword.other'}.${langName}` }])),
        [words.length + 1]: { name: `${markScope('*')}.${langName}` },
      },
    };
    topPatterns.push({ include: '#generator-star' });
  }

  // ── 4a-ter. The list of an import or an export (`import type a, { type b, c as d } from`: moduleLists) ──
  // Whatever word stands in it is a name (`as`, `let`, `document`), but for the modifier and the word that renames.
  const lists = facts.moduleLists, phaseModifierKws = new Set([...facts.importStar.phaseModsByKw.values()].flat());
  if (lists && identToken) {
    const any = (ws: string[]) => ws.map(escapeRegex).join('|'), as = escapeRegex(lists.renames), aName = `(?![0-9])${wholeName}`;
    const bound = { name: `variable.other.readwrite.${langName}` }, alias = { name: `variable.other.readwrite.alias.${langName}` };
    const scopeOf = (w: string) => ({ name: `${facts.scopedPlaces.find(p => p.beside && p.word === w)?.scope ?? getScope(scopeOverrides, w) ?? 'keyword.other'}.${langName}` });
    const comma = angleBracket?.separator ?? ',', quotes = `["']`, after = `(?:[${escapeForCharClass(comma)}}]|$${commentAhead.map(c => `|${c}`).join('')})`;
    // the module's default export goes by its keyword (`default as a`)
    const defaults = facts.valueWords, name = `(?:${defaults.length ? `(${any(defaults)})\\b|` : '()'}(${aName}))`;
    const ofName = lists.ofName.length ? `(?:\\b(${any(lists.ofName)})\\s+(?=(?!${as}\\b)(?:[${nameChars}]|${quotes})|${as}\\s+${as}\\s+(?:[${nameChars}]|${quotes})|${as}\\s*${after}))?` : '()';
    const renamed = `(${as})\\b(?:\\s+${name})?`, defaultScope = defaults.length ? { name: suffixedNames(textmateNameOf(grammar, defaults[0], getScope(scopeOverrides, defaults[0]) ?? 'keyword.control'), langName) } : bound;
    // what an element of a list can be, by its line: `import a from "b"` is none. (A string may be one, but it is no sign of a list
    // unless it is renamed: `import {` typed above the strings of an array.)
    const renamedString = `${quotes}[^"']*${quotes}\\s+${as}\\b`;
    const element = `${escapeRegex(comma)}|${aName}(?:(?:\\s+${aName}){0,3}\\s*${after}|(?:\\s+${aName})?\\s+${as}\\s*${quotes})|${renamedString}`;
    const inside = [element, quotes, '\\}', ...commentAhead].join('|');
    // what goes on as no name of a list does (`a.b`), and what closes another bracket
    const other = `^(?=\\s*(?:[)\\]]${facts.memberAccessTexts.length ? `|${aName}\\s*(?:${facts.memberAccessTexts.map(escapeRegex).join('|')})` : ''}))`;
    repository['module-names'] = { patterns: [
      ...commentIncludeKeys.map(k => ({ include: `#${k}` })),
      { match: `(?<=${quotes})\\s+${renamed}`, captures: { '1': scopeOf(lists.renames), '2': defaultScope, '3': alias } },
      { match: `${ofName}${name}(?:\\s+${renamed})?`, captures: {
        ...lists.ofName.length ? { '1': scopeOf(lists.ofName[0]) } : {}, '2': defaultScope, '3': bound, '4': scopeOf(lists.renames), '5': defaultScope, '6': alias } },
      ...literalLiteralKeys.map(k => ({ include: `#${k}` })),
      { match: escapeRegex(comma), name: `${getScope(scopeOverrides, comma) ?? 'punctuation.separator.comma'}.${langName}` },
    ] };
    const head = { patterns: lists.heads.map(h => ({ runRole: 'module list head', match: escapeRegex(h), ...scopeOf(h) })) };
    repository['module-list'] = {
      begin: `\\b(${any(lists.heads)})\\s+${lists.modifiers.length ? `(?:(${any(lists.modifiers)})\\s+)?` : '()'}${lists.named ? `(?:(${aName})\\s*(${escapeRegex(comma)})\\s*)?` : '()()'}(\\{)`,
      beginCaptures: {
        '1': head,
        ...lists.modifiers.length ? { '2': scopeOf(lists.modifiers[0]) } : {},
        ...lists.named ? { '3': bound, '4': { name: `${getScope(scopeOverrides, comma) ?? 'punctuation.separator.comma'}.${langName}` } } : {},
        '5': { name: `${getScope(scopeOverrides, '{') ?? 'punctuation.bracket.curly'}.${langName}` },
      },
      // (`import {` typed above code: a list ends at a first line that can be no element of one)
      end: `(\\})|^(?!\\s*(?:$|${inside}))`,
      endCaptures: { '1': { name: `${getScope(scopeOverrides, '}') ?? 'punctuation.bracket.curly'}.${langName}` } },
      // (behind a line of names it is a list, and a line still being typed among the others does not end it, unless it stands at the
      // margin or can be none of them)
      patterns: [
        { begin: `^(?=\\s*(?:[${nameChars}${escapeForCharClass(comma)}]|${renamedString}))`, end: `(?=\\})|${other}|^(?=\\S)(?!${inside})`, patterns: [{ include: '#module-names' }] },
        { include: '#module-names' },
      ],
    };
    topPatterns.push({ include: '#module-list' });

    // `import * as a`, `export *`: the `*` stands for the whole module and is no product. The words before it are the
    // list's; one that has a meaning there alone (`import defer *`) is a name anywhere else, so no flat rule draws it.
    const beforeStar = [...phaseModifierKws, ...lists.modifiers];
    repository['import-export-all'] = {
      match: `\\b(${any([...facts.importStar.starAllKws])})\\s+${beforeStar.length ? `(?:(${any(beforeStar)})\\s+)?` : '()'}(\\*)(?:\\s*(${as})\\s+((?!${defaults.map(w => `${escapeRegex(w)}\\b|`).join('')}${quotes})${anyName}))?`,
      captures: {
        '1': head, '2': { patterns: beforeStar.map(w => ({ match: escapeRegex(w), ...scopeOf(w) })) },
        '3': { name: `constant.language.import-export-all.${langName}` }, '4': scopeOf(lists.renames), '5': alias,
      },
    };
    topPatterns.push({ include: '#import-export-all' });
  }

  // A keyword whose place its followers tell (`import(`), ahead of its flat match (and beside the import's
  // own patterns, which it is joined with).
  for (const { word, scope, ahead } of scopedPlaces) if (ahead.length) {
    repository[`placed-word-${word}`] = { match: `\\b${escapeRegex(word)}\\b(?=\\s*(?:${ahead.map(escapeRegex).join('|')}))`, name: `${scope}.${langName}` };
    topPatterns.push({ include: `#placed-word-${word}` });
  }
  // `import a = require('a')`, `export as namespace A`: the words of a statement that are something else anywhere else.
  {
    const { equals, rows } = facts.wordStatements, any = (ws: string[]) => ws.map(escapeRegex).join('|');
    const placed = (w: string) => ({ name: `${scopedPlaces.find(p => p.word === w && !p.ahead.length)?.scope ?? getScope(scopeOverrides, w) ?? 'keyword.other'}.${langName}` });
    if (equals) {
      repository['placed-word-equals'] = {
        match: `\\b(${any(equals.heads)})\\s+${equals.modifiers.length ? `(?:(${any(equals.modifiers)})\\s+)?` : '()'}((?![0-9])${wholeName})\\s*(=)(?:\\s*(?:(${any(equals.words)})(?=\\s*\\()|((?![0-9])${wholeName})(?=\\s*\\.)))?`,
        captures: { '1': placed(equals.heads[0]), ...equals.modifiers.length ? { '2': placed(equals.modifiers[0]) } : {}, '3': { name: `variable.other.readwrite.${langName}` },
          '4': { name: `${getScope(scopeOverrides, '=') ?? 'keyword.operator.assignment'}.${langName}` }, '5': placed(equals.words[0]),
          // (`import a = B.C`: a namespace, no object)
          '6': { name: `variable.other.readwrite.${langName}` } },
      };
      topPatterns.push({ include: '#placed-word-equals' });
    }
    rows.forEach((row, i) => {
      repository[`placed-word-row-${i}`] = {
        match: `${row.map((w, k) => `${k ? '\\s+' : '\\b'}(${escapeRegex(w)})`).join('')}\\s+((?![0-9])${wholeName})`,
        captures: { ...Object.fromEntries(row.map((w, k) => [k + 1, placed(w)])), [row.length + 1]: { name: `entity.name.type.module.${langName}` } },
      };
      topPatterns.push({ include: `#placed-word-row-${i}` });
    });
  }
  // `await using a = b`: such a word is of the declaration there and has the colour of its keyword.
  for (const [word, declares] of facts.declarationHeads) {
    const scope = getScope(scopeOverrides, declares[0]), follow = [...facts.varDeclarationKeywords].flatMap(facts.bindingFollowWords);
    repository[`placed-word-${word}`] = {
      match: `\\b${escapeRegex(word)}\\b(?=\\s+(?:${declares.map(escapeRegex).join('|')})\\s+${anyName}(?:\\s*(?:[=:;,]|$)${[...new Set(follow)].map(f => `|\\s+${escapeRegex(f)}\\b`).join('')}))`,
      name: `${scope}.${langName}`,
    };
    topPatterns.push({ include: `#placed-word-${word}` });
  }

  // `break outer`: a statement's label (where it is set, a key's rule tells it from one: object-key).
  const labelScope = { name: `entity.name.label.${langName}` }, labels = facts.labels;
  if (labels?.words.length) {
    repository['placed-word-label'] = {
      match: `\\b(${labels.words.map(escapeRegex).join('|')})[ \\t]+((?![0-9])${wholeName})`,
      captures: { '1': { name: `${getScope(scopeOverrides, labels.words[0])}.${langName}` }, '2': labelScope },
    };
    topPatterns.push({ include: '#placed-word-label' });
  }

  // ── 4b. A name that is called, or given a function (`a = () => 1`, a class's field too) ──
  const hasCallExpr = facts.callExpression;
  if (hasCallExpr) {
    repository['function-call'] = {
      match: `(?<![${nameChars}])(${escapedName})(?:${overCommentAhead}${callAhead}${functionGiven ? `|${functionGiven}` : ''})`,
      captures: {
        '1': { name: `entity.name.function.${langName}` },
      },
    };
    topPatterns.push({ include: '#function-call' });
  }

  // ── 4b2. Call-argument construct regions (contextualScopes) ──
  // Only when the grammar declares contextual scopes: a call's argument list becomes a real
  // begin/end region (callee + `(` … `)`), so the overrides apply inside it — and inside any
  // nested bracket constructs — while everything else still highlights via $self. The nested
  // pair regions are NOT top-level includes (a bare top-level `{…}` value keeps flat token
  // scopes); they exist only inside a call or inside each other.
  if (hasCallExpr && ctxOverrideIncludes.length) {
    const allRuleLits = new Set<string>();
    for (const r of grammar.rules) for (const lit of collectLiterals(r.body)) allRuleLits.add(lit);
    const ctxPairs = ([['(', ')'], ['[', ']'], ['{', '}']] as [string, string][])
      .filter(([o, c]) => allRuleLits.has(o) && allRuleLits.has(c));
    const pairKeyOf = (open: string) => `ctx-pair-${[...open].map((ch) => ch.charCodeAt(0).toString(16)).join('')}`;
    const pairIncludes = ctxPairs.filter(([o]) => o !== '(').map(([o]) => ({ include: `#${pairKeyOf(o)}` }));
    for (const [open, close] of ctxPairs) {
      if (open === '(') continue;   // `(` is owned by the call region itself
      repository[pairKeyOf(open)] = {
        begin: escapeRegex(open),
        beginCaptures: { '0': { name: `${getScope(scopeOverrides, open) ?? 'punctuation.section.brackets.begin'}.${langName}` } },
        end: escapeRegex(close),
        endCaptures: { '0': { name: `${getScope(scopeOverrides, close) ?? 'punctuation.section.brackets.end'}.${langName}` } },
        patterns: [...ctxOverrideIncludes, ...pairIncludes, { include: '$self' }],
      };
    }
    // callee pattern + scope: prefer the grammar's own CALLEE token (one whose pattern is
    // gated on a following `(` — e.g. env-spec FUNCTION_NAME), else the identifier pattern.
    // The generic ident fallback can resolve to a placeholder token in indentation grammars,
    // so a never-matching callee skips the region entirely rather than emitting a dead rule.
    const calleeTok = facts.calleeToken;
    const calleeScope = calleeTok?.scope ?? 'entity.name.function';
    const calleePattern = calleeTok ? tokenPatternSource(calleeTok) : identPattern;
    if (!calleePattern.includes('(?!)')) {
      repository['ctx-call-args'] = {
        begin: `(${calleePattern})\\s*(\\()`,
        beginCaptures: {
          '1': { name: `${calleeScope}.${langName}` },
          '2': { name: `${getScope(scopeOverrides, '(') ?? 'punctuation.section.parens.begin'}.${langName}` },
        },
        end: '\\)',
        endCaptures: { '0': { name: `${getScope(scopeOverrides, ')') ?? 'punctuation.section.parens.end'}.${langName}` } },
        patterns: [...ctxOverrideIncludes, ...pairIncludes, { include: '$self' }],
      };
      topPatterns.push({ include: '#ctx-call-args' });
    }
  }

  // ── 4b1a. The key of an object, with its `:` ──
  // `{ a: 1, 'b': 2, [c]: 3 }`. Nothing around it says that a brace is an object's, so its line does: a key
  // begins the line, or stands after the brace or a separator (and a space). `a ? b : c`, `case b:` and
  // `let b: T` have something else before the name; a conditional's branch on a line of its own is told by
  // the conditional's region (below), a clause's word (`default:`) by its own rule (clauseKeys), and a label
  // by a statement's word after its `:`. It is a match: whatever the line goes on to, nothing stays open.
  const keyScope = `meta.object-literal.key.${langName}`;
  const functionKey = { name: `${keyScope} entity.name.function.${langName}` };
  const plainKey = { name: keyScope }, keyColon = { name: `${keyScope} punctuation.separator.key-value.${langName}` };
  const keyBefore = keys?.before.map(escapeForCharClass).join('');
  const keyStart = `(?<=^|^\\s|\\s\\s|[${keyBefore}]|[${keyBefore}]\\s)`, keyName = `(?![0-9])${wholeName}`;
  if (keys) {
    const colon = `(?:${keys.colons.map(escapeRegex).join('|')})`, clause = facts.clauseKeys?.words ?? [];
    const quotes = quotesOf(grammar.tokens), strings = quotes.map(q => `|${quoted(q)}`).join('');
    const bracket = (b: string) => ({ name: `${keyScope} ${getScope(scopeOverrides, b) ?? 'punctuation.section.brackets'}.${langName}` });
    // (closed on the line, brackets of its own one deep; most are a name, a member or a string: `#names` draws those)
    const computed = keys.computed.map(({ open, close }) => {
      const [o, c] = [escapeRegex(open), escapeRegex(close)], not = `[^${[open, close, ...quotes].map(escapeForCharClass).join('')}]`;
      // (a name and a colon begin an index signature)
      return `|(${o})(?!\\s*${keyName}\\s*${colon})(?:(\\s*(?:[${nameChars}.]${strings})*\\s*)|((?:${not}${strings}|${o}${not}*${c})*))(${c})`;
    });
    // A clause's word is a key before a function that no statement can be (one without a name).
    const isClause = clause.length ? `(?!(?:${clause.map(escapeRegex).join('|')})(?![${nameChars}])` : '', notClause = isClause && `${isClause})`;
    const namedFunction = isClause && `${isClause}\\s*${colon}\\s*${functionValuePrefix}(?:${facts.functionValueKeywords.map(escapeRegex).join('|') || '(?!)'})\\b[^(${nameChars}]*[${nameChars}])`;
    // What ends with the terminator of a statement is a member with a type (`b: C;`), where nothing told so before.
    const statement = facts.allLiterals.has(';') ? `(?!(?:[^{};/${quotes.map(escapeForCharClass).join('')}]${strings})*+;)` : '';
    // So is what only a type can be: a primitive's name alone, a type with arguments at the line's end, `T[]`.
    const primitives = [...scopeOverrides].filter(([k, ss]) => isKeywordLiteral(k) && ss.some(x => x === 'support.type.primitive')).map(([k]) => escapeRegex(k));
    const typeOnly = hasTypeAnnotations && primitives.length ? `(?!\\s*(?:(?:${primitives.join('|')})\\s*(?:[${keyBefore}|&}]|$)|[${nameChars}.]++(?:\\[\\]${angleBracket ? '|<[^()]*>\\s*(?:,\\s*)?$' : ''})))` : '';
    // (before what ends a value it is one, `{ input: object }`: a type's members have a rule of their own)
    const named = typeOnly && `(?:\\s*(${primitives.filter(w => !facts.reservedWords.has(w)).join('|')})(?=\\s*[${keyBefore}}])|${typeOnly})`;
    const key = `${keyStart}(?:${namedFunction}(${keyName})(?=\\s*${colon}\\s*(?:${functionValueAhead ?? '(?!)'}))|${notClause}(${keyName})|(${keyString})|(${keyNumber})${computed.join('')})\\s*(${colon})${keys.noValue.length ? `(?!\\s*(?:${keys.noValue.join('|')})\\b)` : ''}${statement}${named}`;
    // One rule for the three, as each rule more is one more to look for at every place.
    const k = keys.listWords.length ? 3 : 0, colonAt = k + 5 + 4 * computed.length, m = colonAt + (named ? 1 : 0);
    // Such a line (`b?: C;`) is drawn as the member it is in its own body, so that a type or a class whose head is
    // unfinished keeps its colours. No value can be read into it: nothing is called or assigned there.
    const modifier = `(?:${[...scopeOverrides.keys()].filter(w => isModifier(scopeOverrides, w)).map(escapeRegex).join('|') || '(?!)'})`;
    const noName = `(?:${[...clause.map(escapeRegex), ...keys.noValue].join('|') || '(?!)'})(?![${nameChars}])`;
    const group = (o: string, c: string) => `${o}(?:[^${o}${c}]|${o}[^${o}${c}]*${c})*${c}`;
    const typeText = `(?:[^(){}=;/${quotes.map(escapeForCharClass).join('')}]${strings}|=>|(?<![${nameChars}])${group('\\(', '\\)')}|${group('\\{', '\\}')})*+`;
    const memberKey = nameOrFunction('', functionTypeAhead && `\\s*\\??${functionTypeAhead}`, `variable.object.property.${langName}`, m + 2, keyName);
    const member = statement && hasTypeAnnotations
      ? `|^\\s*(?:(${modifier}(?:\\s+(?!${noName})[a-z]+)*?)\\s+)?(?!${noName})${memberKey.source}\\s*(\\??)\\s*(${colon})(?!\\s*${noName})(${typeText})(?=;\\s*(?:$${commentAhead.map(c => `|${c}`).join('')}))` : '';
    // The first key of a list that is no object (`with { type: 'json' }`), as VS Code has it: the `:` is not the key's.
    const listed = keys.listWords.length
      ? `(?<=${keys.listWords.flatMap(w => [`${w}\\{`, `${w}\\{\\s`, `${w}\\s\\{`, `${w}\\s\\{\\s`]).join('|')})(?:(${keyName})|(${keyString}))\\s*(${colon})|` : '';
    repository['object-key'] = {
      match: `${listed}${key}${member}`,
      captures: {
        ...listed ? { '1': plainKey, '2': { patterns: keyTokenRules(true) }, '3': { name: `punctuation.separator.key-value.${langName}` } } : {},
        [k + 1]: functionKey,
        [k + 2]: plainKey,
        [k + 3]: { name: keyScope, patterns: keyTokenRules(true) }, [k + 4]: { name: keyScope, patterns: keyTokenRules(false) },
        ...Object.fromEntries(keys.computed.flatMap(({ open, close }, i) => [
          [k + 5 + 4 * i, bracket(open)], [k + 6 + 4 * i, { patterns: [{ include: '#names' }] }], [k + 7 + 4 * i, { ...bracketedExpression() }], [k + 8 + 4 * i, bracket(close)]])),
        [colonAt]: keyColon, ...named ? { [m]: { name: `variable.other.readwrite.${langName}` } } : {},
        ...member ? {
          [m + 1]: { name: `storage.modifier.${langName}` }, ...memberKey.captures,
          [m + 4]: { name: `keyword.operator.optional.${langName}` }, [m + 5]: { name: `keyword.operator.type.annotation.${langName}` },
          [m + 6]: { patterns: [{ include: '#type-inner' }] },
        } : {},
      },
    };
    topPatterns.push({ include: '#object-key' });
    // A name with that `:` and no value behind it is a statement's label. (Behind `case a` one space stands, and before
    // it something; at the start of a line there is nothing. Asked at a plain name, not at every place a key may stand.)
    if (facts.labels && keys.colons.includes(facts.labels.colon) && keys.noValue.length) {
      repository['statement-label'] = {
        match: `(?=${wholeName}\\s*${colon})(?<!\\S\\s)${notClause}(?![0-9])${wholeName}(?=\\s*${colon}\\s*(?:${keys.noValue.map(escapeRegex).join('|')})\\b)`, ...labelScope,
      };
      topPatterns.push({ include: '#statement-label' });
    }
  }

  // ── 4b1b. Constructor-call keywords (`new A(…)`: the called name → entity.name.function) ──
  // `new a` calls `a` without a `(` too. Of a callee of several names the last is the one called, and the
  // ordinary rules draw those before it. Whatever else follows the keyword (`this`, a class, a regular
  // expression, `a[b]`) is left to its own rules.
  for (const { kw, words } of facts.constructorKeywords) {
    const kwName = { name: `${getScope(scopeOverrides, kw)!}.${langName}` }, called = { name: `entity.name.function.${langName}` };
    const notAfter = facts.memberAccessTexts.length ? facts.memberAccessTexts.every(t => t.endsWith('.')) ? noMember : `(?<!${facts.memberAccessTexts.map(escapeRegex).join('|')})` : '';   // (`...new A` is no member)
    const head = `${notAfter}\\b(${escapeRegex(kw)})\\s+`, name = `${words.length ? `(?!(?:${words.map(escapeRegex).join('|')})\\b)` : ''}${wholeName}`;
    // The names before the called one are drawn as they are anywhere else, and the `.` behind the last of them, which has no name there, as any other.
    const qualifier = facts.propertyAccess.hasDot ? `((?:${wholeName}\\s*\\.\\s*)*)` : '()';
    const dot = { match: '\\.', name: `${getScope(scopeOverrides, '.') ?? 'punctuation.accessor'}.${langName}` };
    repository[`${kw}-expression`] = { match: `${head}(?=${name})${qualifier}(${wholeName})${notMemberAhead}`, captures: { '1': kwName, '2': { patterns: [{ include: '#names' }, dot] }, '3': called } };
    topPatterns.push({ include: `#${kw}-expression` });
  }

  // ── 4b2. Property access detection ──
  const propAccess = facts.propertyAccess;
  // A member access and a name are one wherever they stand, at the start of a line too (`.catch(…)`
  // in a chain written over lines) and after a string or a `}`; only the end of a longer literal
  // (`...a`) is none.
  const propLookbehind = '(?<!\\.)';
  if (propAccess.hasDot || propAccess.hasOptionalChain) {
    if (propAccess.hasDot) {
      const dotScope = getScope(scopeOverrides,'.') ?? `punctuation.accessor.${langName}`;
      // A member that is called or given a function: `a.b()`, `a.b = () => 1` → entity.name.function
      repository['method-call'] = {
        match: `${propLookbehind}(\\.)\\s*(${memberName})(?:${callAhead}${functionGiven ? `|${functionGiven}` : ''})`,
        captures: {
          '1': { name: dotScope.includes(langName) ? dotScope : `${dotScope}.${langName}` },
          '2': { name: `entity.name.function.${langName}` },
        },
      };
      topPatterns.push({ include: '#method-call' });

      // Known properties: `.`-prefixed entries in scopeOverrides get specific scopes
      // (e.g., `.length` → support.variable.property) before the generic fallback.
      const knownProps = new Map<string, string[]>();
      for (const [key, scopes] of scopeOverrides) {
        const propName = propertyOverrideName(key);
        if (propName !== null) knownProps.set(propName, scopes);
      }
      if (knownProps.size > 0) {
        const propGroups = new Map<string, string[]>();
        for (const [propName, scopes] of knownProps) {
          const scope = scopes[0];
          if (!propGroups.has(scope)) propGroups.set(scope, []);
          propGroups.get(scope)!.push(propName);
        }
        for (const [scope, props] of propGroups) {
          const propAlt = props.map(escapeRegex).join('|');
          const entryKey = propGroups.size === 1
            ? 'known-property-access'
            : `known-property-access-${keyWord(scope)}`;
          repository[entryKey] = {
            match: `${propLookbehind}(\\.)\\s*(${propAlt})\\b`,
            captures: {
              '1': { name: dotScope.includes(langName) ? dotScope : `${dotScope}.${langName}` },
              '2': { name: `${scope}.${langName}` },
            },
          };
          topPatterns.push({ include: `#${entryKey}` });
        }
      }

      // `import.meta`, `new.target`: a property of its own, by the kind of name VS Code's grammars have for it.
      const metaWords = facts.placedWords.meta.filter(m => m.symbol === '.').flatMap(m => m.words.map(word => ({ keyword: m.keyword, word })));
      if (metaWords.length) {
        const dot = dotScope.includes(langName) ? dotScope : `${dotScope}.${langName}`;
        repository['meta-property'] = {
          match: metaWords.map(m => `(?<=\\b${escapeRegex(m.keyword)})(\\.)\\s*(${escapeRegex(m.word)})\\b`).join('|'),
          captures: Object.fromEntries(metaWords.flatMap((m, i) => [[String(2 * i + 1), { name: dot }], [String(2 * i + 2), { name: `support.variable.property.${m.keyword}${m.word}.${langName}` }]])),
        };
        topPatterns.push({ include: '#meta-property' });
      }

      // Property access: obj.prop → variable.other.property, the scope themes colour properties by
      repository['property-access'] = {
        match: `${propLookbehind}(\\.)\\s*${memberOf(identPattern, 2).match}`,
        captures: {
          '1': { name: dotScope.includes(langName) ? dotScope : `${dotScope}.${langName}` },
          ...memberOf(identPattern, 2).captures,
        },
      };
      topPatterns.push({ include: '#property-access' });
    }

    // A word after any other member-access text (`?.`: highlight-facts' memberAccessTexts, the
    // lexer's LX_MEMBER rule) is a name, never a keyword (`a?.type`, `m?.get(k)`): scoped as the
    // name it is after a `.` (a call's callee as a function, else a property).
    const otherMembers = facts.memberAccessTexts.filter(t => t !== '.' && allLiterals.has(t));
    if (otherMembers.length) {
      const accScope = (t: string) => { const sc = getScope(scopeOverrides, t) ?? `punctuation.accessor.${langName}`; return sc.includes(langName) ? sc : `${sc}.${langName}`; };
      repository['optional-property-access'] = {
        patterns: otherMembers.flatMap((t): TmPattern[] => [
          { match: `${propLookbehind}(${escapeRegex(t)})\\s*(${escapedName})${callAhead}`, captures: { '1': { name: accScope(t) }, '2': { name: `entity.name.function.${langName}` } } },
          { match: `${propLookbehind}(${escapeRegex(t)})\\s*${memberOf(identPattern, 2).match}`, captures: { '1': { name: accScope(t) }, ...memberOf(identPattern, 2).captures } },
        ]),
      };
      topPatterns.push({ include: '#optional-property-access' });
    }

    // What stands behind the object of a member, where a grammar tells a name's kind apart as VS Code's do (`spelledName`).
    // (`a?.[b]` and `a?.(b)` read no member by its name.)
    // (It stands in several rules: `\\??\\.` takes less to load than `(?:\\.|\\?\\.)`.)
    const [access, longer] = [...facts.memberAccessTexts].sort((a, b) => a.length - b.length), optional = longer?.endsWith(access) && facts.memberAccessTexts.length === 2;
    const accessText = optional ? `(?:${escapeRegex(longer.slice(0, -access.length))})?${escapeRegex(access)}`.replace(/^\(\?:(\\?.)\)/, '$1') : `(?:${facts.memberAccessTexts.map(escapeRegex).join('|')})`;
    const beforeMember = spelledName && access ? `(?=${accessText}(?![0-9\\[(]))` : undefined;
    if (spelledName) {
      // (what stands before a name that is declared, with what follows it then; one alone on its line, or in a list or braces, is nearly
      // always a use of the constant, `f({ A }, [B, C])`, and what `const { A } = b` declares is one)
      const mutable = [...facts.varDeclarationKeywords].filter(w => !(scopeOverrides.get(w) ?? []).some(x => /(^|\.)const$/.test(x)));
      const elsewhere = [
        [`[${nameChars}][ \\t]`, `=(?![=>])`],
        ...mutable.length ? [[`\\b(?:${mutable.map(escapeRegex).join('|')})[ \\t]`, `[,;]|$`]] : [],
      ].map(([before, after]) => `(?!(?<=${before})${spelling}\\s*(?:${after}))`).join('');
      // A name before a `.` of its line is an object, `variable.other.object`, as in VS Code's grammar; one spelled as a constant
      // stays one. (White space between the two is not looked for: it is rare, and would be asked about behind every name.)
      // (in the identifier's own rule, the spelling asked first: a rule more would be looked for at every place)
      const name = repository[identToken!.name.toLowerCase()];
      repository[identToken!.name.toLowerCase()] = {
        match: `((?=${spelledName})${elsewhere}${spelling})|((?![0-9])${wholeName})${beforeMember ?? '(?!)'}|(${identPattern})`,
        captures: { '1': { name: `${spelled!.scope}.${langName}` }, '2': { name: `variable.other.object.${langName}` }, '3': { name: name.name! } },
      };
    }

    // A keyword word where the keyword cannot stand is a name (highlight-facts' keywordNameGroups,
    // the same fact Monarch reads): what comes after it can follow a name and not the keyword
    // (`{ type: … }`, `return out;`, `set('k', v)`, `accessor.get()`). Scoped as the name it is (a
    // callee as a function, else a plain variable); ranked before every keyword group.
    const kwNames = facts.keywordNameGroups;
    // (The same name right before a `.` is an object, as any other is: `source.id`, `target?.value`. Asked only in the groups
    // that hold a word that is not reserved, and that a `(` may follow: in every group it took 1.4% more to load. `require.resolve` is in none.)
    const namesObject = (words: string[], ahead: string): boolean => !!beforeMember && words.some(w => !facts.reservedWords.has(w)) && new RegExp(`^(?:${ahead})`).test('.a');
    const kwNamePats: TmPattern[] = kwNames.map(({ words, always, ahead }) => always.includes('(') && words.every(w => /^\w+$/.test(w)) ? ((object: boolean) => ({
      match: `\\b(?=(?:${words.map(escapeRegex).join('|')})\\b)(?:(\\w++)(?=\\s*\\()|${object ? `(\\w++)${beforeMember}|` : ''}(\\w++)(?=\\s*${ahead}))`,
      captures: Object.fromEntries(['entity.name.function', ...object ? ['variable.other.object'] : [], 'variable.other.readwrite'].map((scope, i) => [String(i + 1), { name: `${scope}.${langName}` }])),
    }))(namesObject(words, ahead)) : { match: `${keywordAlternation(words)}(?=\\s*${ahead})`, name: `variable.other.readwrite.${langName}` });
    // … and what comes after it is an operator written as a word, with its operand (`type as T`: namesBeforeWords).
    // (The operator is asked for ahead of the words: most words have none behind them, and that is one test for all. A
    // grammar without types goes without: up to 1.5% of the work on a file, and none of its names was drawn wrong for it in 2,283 files.)
    for (const { words, operators } of hasTypeAnnotations ? facts.namesBeforeWords : []) {
      const ops = `(?:${operators.map(escapeRegex).join('|')})\\s`;
      kwNamePats.push({ match: `\\b(?=[${nameChars}]++\\s++${ops})${keywordAlternation(words)}(?=\\s+${ops}\\s*(?!${ops})[${nameChars}"'\\[{(])`, name: `variable.other.readwrite.${langName}` });
    }
    // … and what stands before it is followed by an operand, and never by the keyword (`= module`, `[as]`, `return out`:
    // namesAfter). (The words are asked for first, so that no other place pays for the texts. A grammar without types goes
    // without: 2.5% more to compile, for 6 names in 4,173 files.)
    const after = (hasTypeAnnotations ? facts.namesAfter : []).map(({ words, symbols, after }) => {
      const signs = symbols.filter(l => l.length === 1).map(escapeForCharClass).join(''), texts = [...signs ? [`[${signs}]`] : [], ...symbols.filter(l => l.length > 1).map(escapeRegex)];
      return { words: words.filter(w => !contextDeclaredKws.has(w)), before: [...texts, ...[...texts, ...after.map(w => `\\b${escapeRegex(w)}`)].map(t => `${t}\\s`)] };
    });
    if (after.length) {
      // (A list of words is long and says nearly the same for each text: each names the words it is not for, where those
      // are fewer. The word itself is read as `\w`, so that this rule is one with those beside it: join-match-rules.)
      const all = [...new Set(after.flatMap(a => a.words))], listed = (words: string[]) => `(?:${words.map(escapeRegex).join('|')})\\b`;
      const only = (words: string[]) => {
        const not = all.filter(w => !words.includes(w));
        return !not.length ? '' : not.length < words.length ? `(?!${listed(not)})` : `(?=${listed(words)})`;
      };
      const word = all.every(w => /^\w+$/.test(w)) ? '\\w++' : wholeName;
      kwNamePats.push({
        match: `\\b(?=${listed(all)})(?:${after.map(({ words, before }) => `${only(words)}(?<=${before.join('|')})`).join('|')})(?:(${word})(?=\\s*\\()|(${word}))`,
        captures: { '1': { name: `entity.name.function.${langName}` }, '2': { name: `variable.other.readwrite.${langName}` } },
      });
    }
    // A word that a `:` follows as a clause and as a key alike (`default:`, clauseKeys): a clause in the body of its
    // statement, at that body's own level, and a key anywhere else.
    const clause = facts.clauseKeys;
    if (clause) {
      const word = `(?:${clause.words.map(escapeRegex).join('|')})`, colon = `\\s*${clause.colon}`, scoped = (w: string, by = 'keyword.control') => ({ name: `${getScope(scopeOverrides, w) ?? by}.${langName}` });
      kwNamePats.push({
        match: `(?:(\\b${word})(?=${colon}\\s*(?:${functionValueAhead ?? '(?!)'}))|(\\b${word}))\\s*(${clause.colon})`,
        captures: { '1': functionKey, '2': plainKey, '3': keyColon },
      });
      repository['clause-statement'] = {
        begin: `\\b(${clause.heads.map(escapeRegex).join('|')})\\b(?=\\s*(?:\\(|$${commentAhead.map(c => `|${c}`).join('')}))`, beginCaptures: { '1': scoped(clause.heads[0]) },
        // (over at its body's `}`, and at what no such statement has before its body)
        end: `(?<=\\})|(?=[^\\s({/])`,
        patterns: [
          ...commentIncludeKeys.map(k => ({ include: `#${k}` })),
          {
            begin: '\\{', beginCaptures: { '0': scoped('{', 'punctuation.bracket.curly') }, end: '\\}', endCaptures: { '0': scoped('}', 'punctuation.bracket.curly') },
            patterns: [
              { match: `(\\b${word})\\s*(${clause.colon})`, captures: { '1': scoped(clause.words[0]), '2': scoped(':', 'punctuation.separator.colon') } },
              // (behind a clause's expression that began on a line above, `): {` opens the clause's block and no return type)
              ...hasTypeAnnotations ? [{ match: `(?<=\\))\\s*(${clause.colon})(?=\\s*\\{\\s*(?:$${commentAhead.map(c => `|${c}`).join('')}))`, captures: { '1': scoped(':', 'punctuation.separator.colon') } }] : [],
              // (an object's braces are a region; a `(` or `[` is none, and one being typed holds nothing open)
              ...nestedBracket('}'), { include: '$self' },
            ],
          },
          ...nestedBracketsInValue(),
        ],
      };
      topPatterns.push({ include: '#clause-statement' });
    }
    // `declare global {`, and `global {` in a module's block: a name there, a variable everywhere else (no value has a `{` behind it).
    for (const word of new Set(facts.placedWords.blockNames.map(b => b.word)))
      kwNamePats.push({ match: `${keywordAlternation([word])}(?=\\s*\\{)`, name: `entity.name.type.module.${langName}` });
    if (kwNamePats.length) {
      repository['keyword-as-name'] = { patterns: kwNamePats };
      topPatterns.push({ include: '#keyword-as-name' });
    }

    // NOTE: no dedicated optional-chain ('?.') mint. The detector's direct-ref shape
    // requirement meant this never fired for any grammar (the expression rule's '?.'
    // led targets an alt()). '?.' punctuation comes from scopeOverrides; the name after it
    // is optional-property-access's.
  }

  // ── 4b3. Arrow parameter detection ──
  if (facts.bareArrowParam) {
    repository['arrow-parameter'] = {
      match: `${nameStart}((?![0-9])${wholeName})\\s*${aheadOnLine('=>')}`,
      captures: {
        '1': { name: `variable.parameter.${langName}` },
      },
    };
    topPatterns.push({ include: '#arrow-parameter' });
  }

  // Parenthesized arrow function params: (x, y) => ... and (x: Type) => ...
  if (facts.parenArrowParams) {
    const arrowRegion = { name: `meta.parameters.arrow.${langName}`,
      beginCaptures: { '1': { name: `punctuation.definition.parameters.begin.${langName}` } },
      end: '(\\))',
      endCaptures: { '1': { name: `punctuation.definition.parameters.end.${langName}` } },
      patterns: [{ include: '#parameter-list' }],
    };
    // Which `(` opens parameters is decided on its own line (a TextMate begin sees no further):
    //  - the list closes there and `=>` follows (closesAsArrow, above);
    //  - or it begins with an annotated parameter: `(x:`, `(x?:`, `(...x:`, `({ a }:`. No expression
    //    begins so;
    const object = '\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*\\}', array = '\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*\\]';
    const annotated = hasTypeAnnotations ? `|\\s*(?:(?:\\.\\.\\.\\s*)?${wholeName}\\s*\\??|${object}|${array})\\s*:` : '';
    //  - or it stands where a function can and opens a pattern the line does not close (`({`): an
    //    object literal in brackets of its own is written so only after `=>` or `return`
    //    (`export default` takes one without).
    //    (What stands before is asked once the bracket is found, so that no other place pays for it.)
    const functionBracket = (texts: string, words: string[], ahead = '') => {
      const before = [...facts.arrowParamPrefixWords, ...facts.valueWords].map(w => `\\b${w}`);
      return `(\\()${ahead}(?<=${['^', '^\\s', '\\s\\s', `[${texts}]`, `[${texts}]\\s`, ...before, ...new Set([...before, ...words.map(w => `\\b${w}`)].map(w => `${w}\\s`))].map(b => `${b}\\(`).join('|')})`;
    };
    const openPattern = '\\s*(?:\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*|\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*)$';
    repository['arrow-function-params'] = { ...arrowRegion, begin: `(\\()(?=${closesAsArrow}${annotated})|${functionBracket('(\\[,=:', [])}(?=${openPattern})`,
      beginCaptures: { '1': arrowRegion.beginCaptures['1'], '2': arrowRegion.beginCaptures['1'] } };
    //  - or it ends its line there, or after a word a value follows (`return (`), and the next line decides: one that begins with an annotated
    //    name, a rest element, a name and a `,`, or a pattern closed on that line and followed by
    //    what follows a parameter begins a parameter list; anything else is an expression in
    //    brackets (its own brackets held by nested regions). As the next line is asked, it may stand
    //    after a `{` too (`onChange={(`).
    const round = nestedBracket(facts.arrowParamDelims?.close ?? ')').map(p => repository[p.include.slice(1)])[0];
    if (!round?.beginCaptures) throw new Error('an arrow function\'s parameter list needs its closing bracket among the literals');
    {
      const separator = escapeRegex(angleBracket?.separator ?? ',');
      const either = `(?:(?:\\.\\.\\.\\s*)?${wholeName}\\s*(?:${separator}${hasTypeAnnotations ? '|\\??\\s*:' : ''})|(?:${object}|${array})\\s*(?:${separator}|=(?![=>])${hasTypeAnnotations ? '|:' : ''}))`;
      // (No parameter first, comments aside: the bracket is an expression's and the region is over, so that a `)`
      // still to be typed keeps nothing open. Over at the line's start, where an element's rule begins, which takes
      // the comments before its `<` along; within a line only behind a comment that began on another.)
      const blocks = facts.regexLiteral?.blockComments ?? [], closed = blocks.map(c => `${c.begin}.*?${c.end}`);
      const open = commentAhead.map(o => { const b = blocks.find(c => c.begin === o); return b ? `${o}(?!.*?${b.end})` : o; });
      // (No operator has a function as its operand: `return (`, not `typeof (`.)
      const operates = new Set(grammar.precs.flatMap(l => l.operators.map(o => o.value))), returnWords = (facts.regexLiteral?.preceedingKeywords ?? []).filter(w => !operates.has(w));
      // (A pattern or an object the next line leaves open tells nothing yet: a line of its own behind it may, `}: A,` `b,`.)
      // `held`: no parameter first, and the bracket is an expression's up to its `)`. A `)` still to be typed ends where a
      // member begins: no line of an expression starts with a modifier and a name, or as a constructor does.
      const memberHeads = [...facts.contextualAccessibilityModifiers.size ? [`(?:${[...facts.contextualAccessibilityModifiers].map(escapeRegex).join('|')})\\s+[#\\[${nameChars}]`] : [], ...facts.directParamKeywords.map(k => k.keyword).filter(w => !facts.functionValueKeywords.includes(w)).map(w => `${escapeRegex(w)}\\s*\\(`)];
      const heldEnd = memberHeads.length ? `|^(?=\\s*(?:${memberHeads.join('|')}))` : '';
      const below = (begin: string, first: string, unclosed: boolean, role: string, held = false): TmPattern => {
        const parameters: TmPattern = { role, begin: `^(?=\\s*${first})|(?=${first})`, end: '(?=\\))', name: arrowRegion.name, patterns: arrowRegion.patterns };
        return {
          begin, beginCaptures: { '1': round.beginCaptures!['0'] },
          end: held ? `\\)${heldEnd}` : `\\)|^(?=\\s*\\S)(?!\\s*${closed.length ? `(?:(?:${closed.join('|')})\\s*)*` : ''}(?:$|${[...open, first].join('|')})${unclosed ? `|${openPattern}` : ''})|(?=\\S)(?!${[...commentAhead, first].join('|')})`, endCaptures: round.endCaptures,
          patterns: [
            parameters, ...unclosed ? [{ role: `${role} behind an open pattern`, begin: `^(?=${openPattern})`, end: '(?=\\))', patterns: [parameters, ...nestedBracketsInValue(), { include: '$self' }] }] : [], ...facts.commentRepoKeys.map(k => ({ include: `#${k}` })),
            // (from the start of the line, where an element's rule begins)
            ...held ? [{ role: 'expression in a held bracket', begin: `^(?=\\s*(?!${commentAhead.join('|')})\\S)|(?=\\S)`, end: `(?=\\))${heldEnd}`, patterns: [...heldParamIncludes, ...[')', ']', '}'].flatMap(nestedBracket), { include: '$self' }] }] : [],
          ],
        };
      };
      const belowBracket = functionBracket('({\\[,=:', returnWords, '(?=\\s*$)');
      repository['arrow-function-params-below'] = below(belowBracket, either, true, 'arrow parameters below');
      repository['held-params-below'] = below(belowBracket, either, true, 'arrow parameters below', true);
      //  - or it has its line to itself, and so has the `{` below it (`forwardRef(`, `(`, `{`): that is a pattern, the
      //    parameters go on behind its `}`. (An object in brackets begins on the bracket's own line, `({`.)
      const aloneBracket = '(\\()(?=\\s*$)(?<=^\\(|^\\s\\(|\\s\\s\\()', firstAlone = `(?:${either}|\\{\\s*$)`;
      repository['arrow-function-params-alone'] = below(aloneBracket, firstAlone, true, 'arrow parameters alone');
      repository['held-params-alone'] = below(aloneBracket, firstAlone, true, 'arrow parameters alone', true);
      //  - or it ends its line after a name or a type list, where a call can stand too and a method of an object
      //    (`object<T>(`): no argument begins with a name and a `:`. (A line `b: 'c',` or `b: 1,` is of the object around a
      //    call that is still being typed: as a type a text or a number stands there with others, `b: 'c' | 'd',`.)
      if (hasTypeAnnotations) repository['parameters-below'] = below(`(\\()(?=\\s*$)(?<=[${nameChars}>\\])"'\`]\\()`,
        `(?:(?:\\.\\.\\.\\s*)?${wholeName}|${object}|${array})\\s*\\??\\s*:(?!\\s*[${quotesOf(grammar.tokens).map(escapeForCharClass).join('')}0-9\\-][^|]*$)`, false, 'parameters below a name');
      // One rule asks for the bracket, and what stands before it is asked behind that: a rule more on every line costs 2%.
      repository['bracket-at-line-end'] = {
        begin: '(?=\\(\\s*$)', end: '(?!\\G)',
        patterns: [{ include: '#arrow-function-params-alone' }, { include: '#arrow-function-params-below' }, ...hasTypeAnnotations ? [{ include: '#parameters-below' }] : [], { match: '\\(', ...round.beginCaptures['0'] }],
      };
      topPatterns.push({ include: '#bracket-at-line-end' });
    }
    topPatterns.push({ include: '#arrow-function-params' });
    // In a branch of a conditional the `:` behind a list is the conditional's own (`a ? (b) : c`), but where the list has a
    // type in it, as no expression in brackets has: `a ? (b: B): C => d : e`. The region holds that `:` up to the arrow.
    if (hasTypeAnnotations && facts.ternary) repository['arrow-function-head'] = {
      // (only where the line has an arrow: an optional method, `a?(b: B): C`, looks the same up to there)
      begin: `(?=\\((?:${annotated.slice(1)}))(?=[^;]*=>)`, end: '(?==>)|(?=[,;)\\]}])',
      patterns: [{ include: '#arrow-function-params' }, { include: '#type-annotation-return' }],
    };

    // Generic-arrow param list `(…)` — e.g. the deferred multi-line form:
    //   const f = <T extends X>(
    //     a: T,
    //   ) => …
    // Reachable ONLY as a child of #generic-arrow-function, AFTER #arrow-type-parameters
    // has consumed the confirmed `<…>` and closed at its `>`. Because the wrapper already
    // proved this is a generic arrow, the very next `(` opens the arrow's param list with
    // NO look-behind — which is what makes it both correct AND Onigmo-clean (a fixed-width
    // look-behind can't tell a generic ARROW's `>` from a generic CALL's `foo<Bar>(` or a
    // comparison `a > (`, and the correct variable-width one is rejected by Onigmo). This
    // single typed region replaces #arrow-function-params for generic arrows, so it covers
    // BOTH the single-line `(x:T)=>x` and the deferred `(`-at-end-of-line form (their
    // annotations keep type scope). Emitted only when generic-arrow type params exist
    // (angleDisambig), so non-generic grammars are unaffected.
    if (angleBracket && angleDisambig) {
      repository['arrow-function-params-generic'] = { ...arrowRegion, begin: '(\\()' };
    }
  }

  // `case f(a):`: the `:` behind a `)` is the clause's, and no type follows.
  if (hasTypeAnnotations && facts.valueClauseWords.length) {
    const words = facts.valueClauseWords, colon = { name: `${getScope(scopeOverrides, ':') ?? 'punctuation.separator.colon'}.${langName}` };
    repository['clause-expression'] = {
      begin: `\\b(${words.map(escapeRegex).join('|')})\\b(?=[^;]*\\)\\s*:)`, beginCaptures: { '1': { name: `${getScope(scopeOverrides, words[0])}.${langName}` } },
      end: '(:)|$', endCaptures: { '1': colon }, ...bracketedExpression(),
    };
    topPatterns.push({ include: '#clause-expression' });
  }

  // ── 4b4. Ternary expression (? ... :) ──
  if (facts.ternary) {
    // Derive exclusion chars: second char of every multi-char literal starting with '?'
    // (e.g. '?.' → '.', '??' → '?', '??=' → '?') plus ':' for the ternary end itself.
    const ternaryExclude = new Set<string>();
    ternaryExclude.add(':'); // always exclude ':' — it's the ternary's own end marker
    for (const lit of allLiterals) {
      if (lit.length >= 2 && lit[0] === '?') {
        ternaryExclude.add(lit[1]);
      }
    }
    const ternaryExcludeStr = [...ternaryExclude].map(escapeForCharClass).join('');
    // At its own level the branch before the `:` holds no `,` `;` or closing bracket, so the region
    // ends at one, and a `?` right before one is no conditional's (`[(A | B)?, C]`). Its own level is
    // seen only if every bracket in it is a region: the `,` of `f(a, b)` and the `:` of `{ a: b }`
    // are inside theirs. (Arrow parameters keep their own region, which begins at the same `(`.)
    const brackets = ([['(', ')'], ['[', ']'], ['{', '}']] as const).filter(([o, c]) => allLiterals.has(o) && allLiterals.has(c));
    const foreign = [',', ';', ...brackets.map(([, c]) => c)].filter(l => allLiterals.has(l)).map(escapeForCharClass).join('');
    const primitives = [...scopeOverrides].filter(([k, ss]) => isKeywordLiteral(k) && ss.some(x => x === 'support.type.primitive') && !facts.reservedWords.has(k)).map(([k]) => escapeRegex(k));
    const branchPatterns = [
      ...['arrow-function-head', 'arrow-function-params'].filter(k => repository[k]).map(k => ({ include: `#${k}` })),
      ...brackets.length ? [{ include: '#branch-brackets' }] : [],
      { include: '$self' },
    ];
    if (brackets.length) repository['branch-brackets'] = {
      patterns: brackets.map(([open, close]) => ({
        begin: escapeRegex(open), end: escapeRegex(close),
        ...(getScope(scopeOverrides, open) ? { beginCaptures: { '0': { name: `${getScope(scopeOverrides, open)}.${langName}` } }, endCaptures: { '0': { name: `${getScope(scopeOverrides, close) ?? getScope(scopeOverrides, open)}.${langName}` } } } : {}),
        patterns: branchPatterns, patternsRole: 'conditional branch content',
      })),
    };
    repository['ternary-expression'] = {
      name: `meta.ternary-expression.${langName}`,
      begin: `(\\?)(?![${ternaryExcludeStr}]${foreign ? `|\\s*[${foreign}]` : ''})`,
      beginCaptures: {
        '1': { name: `keyword.operator.ternary.${langName}` },
      },
      // (the name of a primitive type behind the `:` is a value's there: `a ? b : symbol;`. At a line's beginning it is a type's more
      // often: below a line being typed `? A : never` of a conditional type is read as an expression)
      end: `(:)${foreign && primitives.length ? `(?:(?<=\\S:|\\S\\s:)\\s*\\b(${primitives.join('|')})\\b(?=\\s*(?:[${foreign}]|$)))?` : ''}${foreign ? `|(?=[${foreign}])` : ''}`,
      endCaptures: {
        '1': { name: `keyword.operator.ternary.${langName}` },
        ...foreign && primitives.length ? { '2': { name: `variable.other.readwrite.${langName}` } } : {},
      },
      patterns: [
        { include: '#ternary-expression' },
        // a branch at the start of its line, no key: its own rules read it, shown no `:`
        ...keys ? [{ match: `${keyStart}(?:(${keyName})|(${keyString})|(${keyNumber}))(?=\\s*(?:${keys.colons.map(escapeRegex).join('|')}))`, captures: { '1': { patterns: [{ include: '#names' }] }, '2': { patterns: keyTokenRules(true) }, '3': { patterns: keyTokenRules(false) } } }] : [],
        ...branchPatterns,
      ],
    };
    topPatterns.push({ include: '#ternary-expression' });
  }

  // ── 4c. Type-keyword patterns (keyword + @type rule → entity.name.type) ──
  // Keywords directly followed by a type reference get begin/end scopes
  // so complex types (string[], Promise<T>, { k: V }) are fully highlighted.
  const typeKws = facts.typeKeywords;
  if (typeKws.length > 0) {

    // Build language-agnostic set of keywords that terminate a type context.
    // Includes type keywords + keyword.control/keyword.operator keywords.
    const typeTerminators = new Set<string>(typeKws);
    for (const [kw, scopes] of scopeOverrides) {
      if (isKeywordLiteral(kw) && scopes.some(s =>
        s.startsWith('keyword.control') || s.startsWith('keyword.operator'))) {
        typeTerminators.add(kw);
      }
    }
    // (no word a type itself may begin with, `x as void`, but for one that has a region of its own here, `x as keyof T`)
    for (const l of facts.typeBody?.starts ?? []) if (!typeKws.includes(l)) typeTerminators.delete(l);
    const terminatorAlt = [...typeTerminators].map(escapeRegex).join('|');
    const typeKwEndChars = new Set<string>();
    for (const ch of [')', '}', '{', ']', ',', ';', '=', '>']) {
      if (allLiterals.has(ch)) typeKwEndChars.add(ch);
    }
    const typeKwEndEsc = [...typeKwEndChars].map(escapeForCharClass).join('');
    const typeKwEndParts: string[] = [];
    if (typeKwEndEsc) typeKwEndParts.push(`[${typeKwEndEsc}]`);
    if (terminatorAlt) typeKwEndParts.push(`\\b(?:${terminatorAlt})\\b`);
    const typeKwEnd = typeKwEndParts.length > 0
      ? `(?=${typeKwEndParts.join('|')})`
      : '(?=$)';
    // Where the keyword opens type positions (highlight-facts' typeContexts), the end leaves out
    // what no such position's closers hold: a `{` (`x as { k: T }` is an object type) and the
    // `=` of a type's `=>` (`x as () => void`).
    const typeKwEndOf = (kw: string): string => {
      // (not a word that elsewhere opens an expression: `class A extends B {`)
      if (!facts.typeContexts.openerWords.some(w => w.word === kw && !w.ambiguous)) return typeKwEnd;
      const sites = facts.typeContexts.sites.filter(c => c.opener === kw);
      if (!typeKwEndEsc) return typeKwEnd;
      const closes = (l: string) => sites.some(c => c.closers.includes(l));
      const chars = [...typeKwEndChars].filter(ch => ch !== '{' || closes('{'));
      const eq = chars.includes('=') && typeLiterals.has('=>') && !closes('=>');
      const parts = [`[${chars.filter(ch => !eq || ch !== '=').map(escapeForCharClass).join('')}]`, ...eq ? ['=(?!>)'] : []];
      if (terminatorAlt) parts.push(`\\b(?:${terminatorAlt})\\b`);
      // The operators that may follow the type there and are none of its own (`x as T ?? y`, the `:` of
      // `a ? b as T : c`). One a type may begin with (`-1`) stays in the region: only its place tells.
      const { starts } = facts.typeBody!, conflicts = new Map(sites.flatMap(c => c.conflicts.map(x => [x.literal, x.reads] as const)));
      const operators = [...new Set(sites.flatMap(c => c.closers))].filter(l => !isKeywordLiteral(l) && !typeKwEndChars.has(l[0])
        && (conflicts.has(l) ? conflicts.get(l) === 'closer' : !starts.includes(l)) && !facts.commentOpeners.some(o => o.startsWith(l)));
      parts.push(...operators.filter(l => !operators.some(m => m !== l && l.startsWith(m))).map(escapeRegex));
      return `(?=${parts.join('|')})`;
    };

    for (const kw of typeKws) {
      // A word that lists bases is that in a declaration's head; one that no type has is nothing else.
      if (inHeads.has(kw) && !declarations.some(d => d.typeParamKeywords.includes(kw))) continue;
      const key = `${kw}-typekw`;
      const kwScope = getScope(scopeOverrides, kw) ?? `keyword.other.${kw}`;
      // A contextual operator keyword (e.g. `as`/`keyof`/`is`/`satisfies`) opens
      // this type scope ONLY in operator position — followed by an operand. The
      // guard keeps `const as = 1` / `as()` / `as.x` from being mis-scoped as a
      // type keyword. Other type keywords are unconditional — they are never identifiers
      // (but the name of a property, where a class's bases have a rule of their own).
      const guard = `${contextualOps.has(kw) ? ctxOpGuard : ''}${infixGuard(facts.infixWords.filter(w => w === kw))}`;

      repository[key] = emitKeywordRegion({
        name: `meta.type.${kw}.${langName}`,
        kw,
        kwScope: `${kwScope}.${langName}`,
        wordEnd: true,
        guard,
        end: typeKwEndOf(kw) + typeEndsAtLine(),
        patterns: [{ include: '#type-inner' }],
      });
      topPatterns.push({ include: `#${key}` });
    }
  }

  // ── 4d. Type annotation scope (let/const/var x: Type) ──
  if (hasTypeAnnotations) {
    // Variable-declaration keywords (highlight-facts' varDeclarationKeywords, which
    // Monarch's declaration heads read too).
    const usedVarDecls = [...facts.varDeclarationKeywords];

    if (usedVarDecls.length > 0) {
      // A keyword marked `*.const` binds a constant; a pair of groups (keyword, name) for each kind.
      const isConst = (kw: string) => (scopeOverrides.get(kw) ?? []).some(x => /(^|\.)const$/.test(x));
      const kinds = [
        { kws: usedVarDecls.filter(isConst), scope: 'variable.other.constant' },
        { kws: usedVarDecls.filter(kw => !isConst(kw)), scope: 'variable.other' },
      ].filter(k => k.kws.length);

      // Variable declaration: (let|const|var) ident :
      // The annotation ends at the initializer `=`, the statement `;`, or the
      // next declarator `,`. The `=` is matched as `=(?!>)` so the `=` of a
      // function-type return arrow (`const f: () => T = …`) does NOT prematurely
      // close the type region — keeping the post-arrow return type in type mode
      // (same arrow-vs-assignment guard #param-type-annotation already uses). The
      // `=>` arrow is the grammar's own type literal, so this stays agnostic.
      const mark = facts.annotatedNameMarks.map(escapeRegex).join('|');
      // `let a: T, b: U`: the next name with a type is the declaration's too, and nothing on the line after
      // it would say so (`, b: U` alone is an object's key).
      const next = kinds.find(k => !k.scope.endsWith('.constant')), marks = mark ? `\\s*(?:${mark})?` : '', colon = `(${marks}\\s*:)`;
      const words = (kws: string[]) => `(${kws.map(escapeRegex).join('|')})\\s+`, declares = { name: `storage.type.${langName}` };
      // `const a: B = (c) => d`: the value behind the type's `=` is a function. (The full look, functionValueAhead, would cost 1%
      // more to load here, and the name's own pattern twice 0.5%: the look-ahead before it has asked for `anyName` already.)
      const typedFunction = functionValueForms.length ? `\\s*:(?:[^=,;<]|=>|<[^=;]*>)*+=(?!>)\\s*${functionValuePrefix}(?:${[
        ...facts.functionValueKeywords.map(w => `${escapeRegex(w)}\\b`), ...facts.bareArrowParam ? [`${anyName}\\s*=>`] : [],
        ...facts.parenArrowParams ? ['\\((?:[^()]|\\([^()]*\\))*\\)\\s*(?::[^=]*)?=>', grammar.openParenIsFunction ? '\\(\\s*[{\\[]?\\s*$' : '\\(\\s*[{\\[]\\s*$'] : []].join('|')})` : '(?!)';
      const declared = `${anyName.slice(0, -2)}${facts.annotatedNameMarks.map(escapeForCharClass).join('')}]++`;
      repository['type-annotation-var'] = {
        name: `meta.type.annotation.${langName}`,
        // (the `:` is asked for first: a declaration without one, as most are, is then read once)
        begin: `\\b(?=(?:${usedVarDecls.map(escapeRegex).join('|')})\\s+${anyName}\\s*:)(?:${words(usedVarDecls)}((?![0-9])${wholeName})(?=${marks}(?:${functionTypeAhead ?? '(?!)'}|${typedFunction}))|${kinds.map(k => `${words(k.kws)}(${declared})`).join('|')})${colon}`,
        beginCaptures: {
          '1': declares, '2': { name: `entity.name.function.${langName}` },
          ...Object.fromEntries(kinds.flatMap((k, i) => [[i * 2 + 3, declares], [i * 2 + 4, { name: `${k.scope}.${langName}` }]])),
          [kinds.length * 2 + 3]: { name: `keyword.operator.type.annotation.${langName}` },
        },
        // (a bracket that nothing in the type opened closes one around the declaration: `const a: Map<string,` above `},`)
        end: `(?=[;)\\]}]|,${next ? `(?!\\s*${wholeName}${colon.replace('(', '(?:')})` : ''}|=(?!>))${typeEndsAtLine()}`,
        patterns: [
          ...next ? [{ match: `(,)\\s*(${wholeName})${colon}`, captures: {
            '1': { name: `${getScope(scopeOverrides, ',') ?? 'punctuation.separator.comma'}.${langName}` }, '2': { name: `${next.scope}.${langName}` }, '3': { name: `keyword.operator.type.annotation.${langName}` } } }] : [],
          { include: '#type-inner' },
        ],
      };
      topPatterns.push({ include: '#type-annotation-var' });

      // Return type: ) :  (top-level, for arrow functions etc.)
      // Use lookbehind for ')' so it still fires after arrow-function-params
      // consumes ')' — the lookbehind checks the text, not the scope boundary.
      repository['type-annotation-return'] = {
        name: `meta.type.annotation.return.${langName}`,
        // (… or a parameter's, of a pattern that began on a line which did not tell: `return ({`, `a`, `}: A<B> = {}) => c`)
        begin: '(?<=\\))(:)|(?<=\\})(:)(?=[^;]*\\)\\s*=>)',
        beginCaptures: {
          '1': { name: `keyword.operator.type.annotation.${langName}` },
          '2': { name: `keyword.operator.type.annotation.${langName}` },
        },
        end: `(?=[{};,)\\]]|=)${typeEndsAtLine()}`,
        ...returnType(),
      };
      topPatterns.push({ include: '#type-annotation-return' });
      // (in an object type too: a member that is only a list, `(a: B): C<D>`, whose `C` is no method's name)
      repository['type-object-type']?.patterns!.unshift({ include: '#type-annotation-return' });
    }
  }

  // ── 5. Keywords & constants (alphabetic literals) ──
  // Unified: all alphabetic literals are grouped by their scope from
  // the DSL `scopes` section.  Fallback: `keyword.other`.
  // Also includes extra identifiers from scopeOverrides that are NOT grammar
  // literals (e.g. `this`, `Promise`, `console`) — Phase 8 identifier scoping.
  const allKwLiterals = [...allLiterals].filter(l => isKeywordLiteral(l));
  const extraIdents = [...scopeOverrides.entries()]
    .filter(([k]) => isKeywordLiteral(k) && !allLiterals.has(k));

  if (allKwLiterals.length > 0 || extraIdents.length > 0) {
    // The token the LEXER gives a keyword literal's text, when that is not the identifier token
    // (`@if` / `@new` lex as one Decorator / annotation token: a keyword literal matches a named
    // token by text). Such a literal competes with that token's own pattern at the same position,
    // so a pattern for it is ordered just ahead of the token's (`keywordBeforeToken`); a literal
    // with no declared scope is left to the token, whose scope it already has (`keyword.other` is
    // the fallback for literals the identifier token would otherwise paint as a name).
    const lexedByToken = facts.lexedByToken;
    const keywordGroups = new Map<string, string[]>();
    for (const kw of allKwLiterals) {
      const scopes = scopeOverrides.get(kw);
      if (scopes && scopes.length > 0) {
        for (const scope of scopes) {
          if (!keywordGroups.has(scope)) keywordGroups.set(scope, []);
          keywordGroups.get(scope)!.push(kw);
        }
      } else if (lexedByToken(kw)) {
        continue;
      } else {
        if (!keywordGroups.has('keyword.other')) keywordGroups.set('keyword.other', []);
        keywordGroups.get('keyword.other')!.push(kw);
      }
    }
    for (const [ident, scopes] of extraIdents) {
      for (const scope of scopes) {
        if (!keywordGroups.has(scope)) keywordGroups.set(scope, []);
        keywordGroups.get(scope)!.push(ident);
      }
    }
    // Two classes of contextual keyword are scoped positionally instead of by the
    // flat global match (which would mis-scope their ordinary-identifier uses):
    //   1. Always-before-the-string-token (e.g. `'from' String_`): keyword only
    //      right before a string → `(?=\s*["'])` lookahead. `const from = 1`,
    //      `from()` fall through to identifier scoping. Keyed on the adjacency.
    //   2. Contextual OPERATOR keywords (`as`/`keyof`/`is`/`satisfies`/`infer`):
    //      operators the grammar doesn't always reserve (highlight-facts), so they
    //      double as identifiers. Keyword only in operator position (followed by
    //      `\s+` + an operand) → `ctxOpGuard`; `const as = 1`, `as()`, `as.x` fall
    //      through to `variable`. Reserved operator words (`typeof`, `new`, `void`,
    //      `delete`, `instanceof`) stay in the unconditional flat match.
    // Both are structural + agnostic: keyed on adjacency / the not()-reserved set,
    // never on a specific word.
    const alwaysBeforeString = facts.alwaysBeforeString;
    // The keys of the operators a type may hold, so the type-inner injection below can re-include
    // the SAME patterns: each contextual operator's, and the flat group that holds an operator of a
    // type (`typeof x`).
    const operatorExprIncludeKeys: string[] = [];
    const constants: { scope: string; words: string[] }[] = [];   // the constants that may be a member's name: one rule
    const typeOperatorGroup = (kws: string[]) => kws.some(k => facts.typeBody?.valueAfter.includes(k));
    for (const [scope, kws] of keywordGroups) {
      // `storage.type.const` and `storage.modifier.extends` are MARKERS (a constant's binding, a list of
      // bases) beside the word's own scope, which draws it: a pattern for them would never match.
      if (/(^|\.)(?:const|extends)$/.test(scope) && kws.every(w => getScope(scopeOverrides, w) !== scope)) continue;
      const key = `scope-${scope.replace(/\./g, '-')}`;
      const isOperatorExpr = typeOperatorGroup(kws);
      // Words always placed immediately before the string token (`from`) → string lookahead.
      // Contextual operator keywords (`as`/`keyof`/…) → operand lookahead.
      // Everything else → unconditional flat match.
      const beforeStringKws = kws.filter(k => alwaysBeforeString(k));
      // A loop connector the grammar doesn't reserve (`of`) → the same, and an iterable with no
      // space before it. (Reserved words stay in the flat match, whatever follows: `await`, `for`.)
      const ctxOpKws = kws.filter(k => (contextualOps.has(k) || loopConnectors.has(k)) && !alwaysBeforeString(k));
      const ctxOpSet = new Set(ctxOpKws);
      // Accessibility-style modifiers that double as identifiers (`public x` vs
      // `var public = 1`): scoped only in modifier position, via a member-start
      // lookahead. The rest of the group keeps the unconditional flat match.
      const ctxModKws = kws.filter(k => contextualModifiers.has(k) && !alwaysBeforeString(k) && !ctxOpSet.has(k));
      const ctxModSet = new Set(ctxModKws);
      // Contextual DECLARATION keywords: a `storage.type.*` keyword whose keyword role
      // is owned by a positional `*-declaration` rule (it appears in
      // `declarationKeywords`) AND which is non-reserved (the grammar proves it a valid
      // identifier somewhere — no not()-guard forbids it). Such a word doubles as a
      // property-access BASE: `module.exports`, `namespace.foo`, `type.foo`,
      // `interface.foo` — there the word is an ordinary identifier, NOT the namespace/
      // type-alias keyword. The declaration rule already paints the keyword use
      // positionally (`module X {}`, `type X = …`, even the string-named `module "x"
      // {}` / `declare module "foo"` forms — those reach the keyword scope only through
      // the flat match), so the flat match must ABSTAIN exactly when the word is
      // immediately followed by a member accessor (`.`/`?.`); the word then falls
      // through to identifier/property scoping. A declaration head always puts
      // whitespace + a name/string/`{` after the keyword (never `.`/`?.`), so the guard
      // never suppresses a real declaration — every form, including the string-named
      // and `import`/`export type` modifier uses, keeps its scope (they are not
      // accessor-adjacent). Unlike the support.class abstain below, NO call `(` is
      // excluded: a declaration keyword is never call-adjacent, and the witness/official
      // guard is the `.`-adjacency. Mirrors the official grammar's `(?<!\.)` keyword
      // guard. Keyed on the scope family + the declaration-rule/reserved sets, never on
      // a specific word.
      const accessorOpeners = [
        propAccess.hasDot ? '\\.' : undefined,
        propAccess.hasOptionalChain ? '\\?\\.' : undefined,
      ].filter((x): x is string => !!x);
      const ctxDeclKws = (scope === 'storage.type' || scope.startsWith('storage.type.')) && accessorOpeners.length > 0
        ? kws.filter(k => declarationKeywords.has(k) && !reservedWordsForCtx.has(k) && !alwaysBeforeString(k) && !ctxOpSet.has(k) && !ctxModSet.has(k))
        : [];
      const ctxDeclSet = new Set(ctxDeclKws);
      // A word of a declaration or a member that may be a name is one where its line ends behind it: what it declares
      // stands beside it (`set`, `type` last in an object or a list).
      // … and one that only ever stands right behind a reserved word (`import source a from`) is a name anywhere else.
      const behind = (words: string[]): string => {
        const heads = words.length === 1 ? facts.wordsBehind.get(words[0]) : undefined;
        return heads ? `(?<=${heads.map(h => `\\b${escapeRegex(h)}\\s${escapeRegex(words[0])}`).join('|')})` : '';
      };
      const alone = (words: string[]): string[] | undefined => {
        const names = scope.startsWith('storage.type') ? words.filter(w => !reservedWordsForCtx.has(w)) : [];
        return names.length ? names : undefined;
      };
      // Drop keywords whose keyword role is owned by a dedicated declaration context
      // (e.g. `constructor` → #constructor-declaration in class bodies). They double
      // as identifiers everywhere else, so the flat match must not paint them.
      // Phase modifiers (`defer`, only ever before the namespace `*`) are likewise
      // scoped positionally by #import-export-all — never in the flat match, which
      // would mis-paint their ordinary-identifier uses (`const defer`, `defer()`,
      // `import defer from "m"`). A word that is one after a `.` only (`new.target`) is read as that member.
      const globalKws = kws.filter(k => !alwaysBeforeString(k) && !ctxOpSet.has(k) && !ctxModSet.has(k) && !ctxDeclSet.has(k) && !contextDeclaredKws.has(k) && !phaseModifierKws.has(k) && !facts.keywordFollowers.members.has(k));
      if (globalKws.length > 0) {
        // A `support.class` group names BUILTIN CLASS/TYPE identifiers (Object, Array,
        // Promise, …) — but, unlike a true keyword, those words also appear as runtime
        // VALUES: `Object.keys(x)` (member-access LHS), `Object(x)` (call). tsc/official
        // scope a builtin in value position as a value, NOT a class, so the unconditional
        // flat match over-paints it. Guard the flat match with a NEGATIVE lookahead that
        // makes it ABSTAIN when the builtin is immediately followed by a member accessor
        // (`.`/`?.`) or a call `(`; the word then falls through to the already-derived
        // value rules (#method-call/#property-access for the `.member`, #function-call for
        // a direct call, #ident for the bare LHS) — exactly as a non-builtin capitalised
        // name does. TYPE positions (annotation/heritage/type-args) reach the builtin
        // through `<`/whitespace, never `.`/`(`, so they still hit the flat match and keep
        // `support.class`; member-LHS/call positions are never type positions, so this is
        // type-position-safe by construction. Convention-driven (keys on the `support.class`
        // scope name like the storage.type.*/`*.extends` handling above), not on any word.
        // Value-position openers are the member accessors (`.`/`?.`) and the call `(`.
        // Detect each from the grammar's own punctuation data (its scope map / accessor
        // detection) rather than assuming the JS spellings: `.` via accessor detection
        // OR a `punctuation.accessor` scope entry, `?.` via its `punctuation.accessor`
        // (optional) scope entry, `(` via its `punctuation.bracket`/round scope entry.
        const accessorChar = (lit: string): string | undefined => {
          const sc = getScope(scopeOverrides, lit);
          return sc && /(^|\.)accessor(\.|$)/.test(sc) ? escapeRegex(lit) : undefined;
        };
        const callOpener = (): string | undefined => {
          for (const [lit, scopes] of scopeOverrides)
            if (/(^|\.)bracket\.round(\.|$)/.test(scopes[0] ?? '') && /[([{]/.test(lit)) return escapeRegex(lit);
          return undefined;
        };
        const valuePosOpeners = [
          propAccess.hasDot ? '\\.' : accessorChar('.'),
          accessorChar('?.'),
          callOpener(),
          angleBracket && callOpener() && `<[^<>()]*>${callOpener()}`,   // (`Array<T>(n)`)
        ].filter((x): x is string => !!x);
        const isBuiltinClass = scope === 'support.class' || scope.startsWith('support.class.');
        const valueAbstain = isBuiltinClass && valuePosOpeners.length > 0
          ? `(?!\\s*(?:${valuePosOpeners.join('|')}))`
          : '';
        // A library's variable or class is a name like another where the file declares one of its own (`var document = …`),
        // and so is the variable before the arrow (`document => …`) and where it is called,
        // and right behind a comma, as in a list of declarations without spaces (`var define,module,exports`), if no member of it is read there.
        const isLibraryVariable = scope === 'support.variable', called = callOpener();
        const introducers = isBuiltinClass || isLibraryVariable ? [...new Set(facts.varDeclarationKeywords)].map(escapeRegex) : [];
        const otherName = [...isLibraryVariable && facts.bareArrowParam ? ['=>'] : [], ...isLibraryVariable && called ? [called] : []];
        const declared = introducers.length ? `(?<!${introducers.map(w => `\\b${w}\\s`).join('|')})` : '';
        const listed = (words: string[]): string => (isLibraryVariable && introducers.length && facts.memberAccessTexts.length ? `(?:(?<!${words.map(w => `,${escapeRegex(w)}`).join('|')})|(?=${facts.memberAccessTexts.map(escapeRegex).join('|')}))` : '');
        // Behind an operator the word is a name, whatever stands behind it (`a !== set[b]`: namesAfter). A grammar with types has a rule for it.
        const memberOnly = (words: string[]): string => {
          const place = hasTypeAnnotations || words.some(w => facts.wordsBehind.has(w) || facts.varDeclarationKeywords.has(w)) ? undefined : facts.namesAfter.find(p => words.every(w => p.words.includes(w)));
          const signs = place?.symbols.filter(l => l.length === 1).map(escapeForCharClass).join('');
          return signs ? `(?<!${[...new Set(words.map(w => /^\w+$/.test(w) ? `\\w{${w.length}}` : escapeRegex(w)))].flatMap(w => [`[${signs}]${w}`, `[${signs}]\\s${w}`]).join('|')})` : '';
        };
        // The words of a role that have several TextMate names (`textmateScopes`): a group for each name, in the order of the text.
        const named = grammar.textmateScopes?.[scope], byName = typeof named === 'object' ? Object.entries(named) : undefined, captures: { name: string }[] = [];
        const alternation = (words: string[]): string => {
          if (!byName) return keywordAlternation(words);
          const groups = byName.map(([name, some]) => ({ name: suffixedNames(name, langName), held: words.filter(w => some.includes(w)), drawn: !!name })).filter(x => x.held.length && x.drawn);
          const none = words.filter(w => !byName.some(([, some]) => some.includes(w)));
          if (none.length) throw new Error(`textmateScopes['${scope}']: no name for ${none.join(', ')}`);
          captures.push(...groups.map(x => ({ name: x.name })));
          return `\\b(?:${groups.map(x => `(${x.held.map(escapeRegex).join('|')})`).join('|')})\\b`;
        };
        const flatMatch = (words: string[]): string => {
          const last = alone(words), apart = (some: string[]): string => `(?:${[words.filter(w => !some.includes(w)), some].map(flatMatch).join('|')})`, placed = words.find(w => facts.wordsBehind.has(w));
          if (last && last.length < words.length) return apart(last);
          if (placed && words.length > 1) return apart([placed]);
          return !valueAbstain && constantAbstains(scope, kws) ? constantMatch([words])
          : `${declared}${alternation(words)}${listed(words)}${behind(words)}${valueAbstain || (otherName.length ? `(?!\\s*(?:${otherName.join('|')}))` : '')}${last ? '(?!\\s*$)' : ''}${infixGuard(words.filter(w => facts.infixWords.includes(w)))}${memberOnly(words)}`;
        };
        // Literals the lexer gives another named token: one pattern per such token, ranked just
        // ahead of that token's pattern (see lexedByToken).
        const byToken = new Map<string, string[]>();
        const flat: string[] = [];
        for (const k of globalKws) {
          const tok = lexedByToken(k);
          if (tok) { const tk = tok.name.toLowerCase(); byToken.set(tk, [...(byToken.get(tk) ?? []), k]); }
          else flat.push(k);
        }
        if (flat.length > 0) {
          repository[key] = {
            match: flatMatch(flat),
            ...byName ? { captures: Object.fromEntries(captures.map((c, i) => [String(i + 1), c])) } : { name: `${scope}.${langName}` },
          };
          // A `support.type` word that no rule holds (`string`, `any`) is an identifier to the grammar: a type's
          // name in a type, whose contexts include the group, and any name elsewhere (`string.length`, `f(symbol)`).
          const names = hasTypeAnnotations && scope.startsWith('support.type.') ? flat.filter(k => !allLiterals.has(k)) : [];
          const rest = flat.filter(k => !names.includes(k)), outside = names.length ? `${key}-elsewhere` : key;
          // … but for one right behind a sign of types: below a bracket that is being typed no region tells a type, and these
          // signs do on their own line (`a: string;`, `| string`, `=> never`). Few values look the same (`{ a: symbol, b }`).
          const { typeContexts, typeBody, allLiterals: literals } = facts, ofTypes = new Set([...typeContexts.sites.map(s => s.opener), ...typeBody?.continuers ?? []]);
          const signs = [...[':', '?', '|', '&'].filter(l => ofTypes.has(l)), ...facts.arrowParamDelims ? ['=>'] : []].map(l => `${literals.has(l + l) ? `[^${escapeForCharClass(l)}]` : ''}${escapeRegex(l)}\\s`);
          const typeEnds = ['[;,){}\\]>]', '=(?![=>])', '\\[\\]', '\\|(?!\\|)', '&(?!&)', '$', ...(typeBody?.continuers ?? []).filter(isKeywordLiteral).map(boundedKeyword), ...commentOpeners(grammar).map(escapeRegex)].join('|');
          const annotated = signs.length ? `(?<=${signs.join('|')})(?:${names.map(escapeRegex).join('|')})\\b(?=\\s*(?:${typeEnds}))` : '(?!)';
          if (names.length) repository[outside] = { ...repository[key], match: [...rest.length ? [flatMatch(rest)] : [], annotated].join('|') };
          if (scope.startsWith('constant.language') && constantAbstains(scope, kws)) {
            if (!constants.length) topPatterns.push({ include: '#constant-words' });
            constants.push({ scope, words: flat });
            // (its own rule stays for a type, which reads a constant that is no literal type by it, see
            // supportConstIncludes, and for the names other grammars include it by)
            const inType = hasTypeAnnotations && flat.some(w => !facts.typeContextKeywords.has(w));
            if (!inType && !Object.values(grammar.canonicalRepoNames ?? {}).flat().includes(key)) delete repository[key];
          } else topPatterns.push({ include: `#${outside}` });
          if (isOperatorExpr) operatorExprIncludeKeys.push(key);
        }
        for (const [tk, lits] of byToken) {
          const bkey = `${key}-${tk}`;
          repository[bkey] = { match: flatMatch(lits), name: `${scope}.${langName}` };
          topPatterns.push({ include: `#${bkey}` });
          keywordBeforeToken.set(bkey, tk);
          if (isOperatorExpr) operatorExprIncludeKeys.push(bkey);
        }
      }
      // Contextual accessibility modifiers: one guarded entry, placed at the same
      // position as the flat group (before #ident) so a real modifier still wins,
      // while a non-modifier use falls through to the surrounding identifier scope.
      if (ctxModKws.length > 0) {
        const mkey = `${key}-accessibility`;
        repository[mkey] = {
          match: `${keywordAlternation(ctxModKws)}${modifierGuard}`,
          name: `${scope}.${langName}`,
        };
        topPatterns.push({ include: `#${mkey}` });
      }
      // Contextual declaration keywords (see ctxDeclKws above): one accessor-guarded
      // entry, placed at the same position as the flat group so a real declaration-head
      // keyword still wins, while a `.`/`?.`-adjacent property-access base falls through
      // to identifier/property scoping.
      // The declaration's own rule draws the word at its head, so a word whose other places have a scope of
      // their own (`import type`) has that one here.
      const besideOf = (kw: string) => scopedPlaces.find(w => w.beside && w.word === kw)?.scope;
      for (const [i, declScope] of [...new Set(ctxDeclKws.map(kw => besideOf(kw) ?? scope))].entries()) {
        const dkey = `${key}-decl${i || ''}`;
        repository[dkey] = {
          match: `${keywordAlternation(ctxDeclKws.filter(kw => (besideOf(kw) ?? scope) === declScope))}(?!\\s*(?:${accessorOpeners.join('|')}|$))${declScope === scope ? '' : noOperandBefore(ctxDeclKws.filter(kw => besideOf(kw) === declScope), '([=?:&|')}`,
          name: `${declScope}.${langName}`,
        };
        topPatterns.push({ include: `#${dkey}` });
      }
      for (const kw of beforeStringKws) {
        if (facts.moduleStringWords.includes(kw)) continue;   // drawn with its string, below
        const ckey = `${key}-${kw.replace(/[^a-z0-9]/gi, '')}`;
        repository[ckey] = {
          match: `${boundedKeyword(kw)}(?=${overComment}["'])`,
          name: `${scope}.${langName}`,
        };
        topPatterns.push({ include: `#${ckey}` });
      }
      // One positional entry per contextual keyword: keyword only when an operand
      // follows (a type/value start); otherwise the word falls through to identifier
      // scoping (variable.other). Operator keywords (`as`/`keyof`/…) require the
      // whitespace-separated operand of `ctxOpGuard`; a loop connector (`of`) also
      // accepts a no-space non-identifier iterable opener via `loopGuard`.
      for (const kw of ctxOpKws) {
        const ckey = `${key}-${kw.replace(/[^a-z0-9]/gi, '')}`;
        repository[ckey] = {
          match: `${keywordAlternation([kw])}${loopConnectors.has(kw) ? loopGuard(kw) : ctxOpGuard}`,
          name: `${scope}.${langName}`,
        };
        topPatterns.push({ include: `#${ckey}` });
        if (contextualOps.has(kw)) operatorExprIncludeKeys.push(ckey);
      }
    }

    // The name of a module, with the word before it: `meta.import` says that this string is a path. An editor that offers no
    // suggestions in strings (VS Code, through the manifest's `tokenTypes`) offers them there. The region ends behind the
    // string, or where the next line begins.
    if (facts.moduleStringWords.length) {
      repository['module-string'] = {
        begin: `(?:${facts.moduleStringWords.map(w => `(${boundedKeyword(w)})`).join('|')})(?=${overComment}["'])`,
        beginCaptures: Object.fromEntries(facts.moduleStringWords.map((w, i) => [String(i + 1), { name: `${getScope(scopeOverrides, w)}.${langName}` }])),
        end: `(?<=["'])|^`,
        contentName: `meta.import.${langName}`,
        // (what may stand on the line up to its end: a comment in brackets and the string; a doc comment is one too)
        patterns: [...commentIncludeKeys, ...literalLiteralKeys].filter(k => /^(?:comment\.block(?!\.documentation)|string)\./.test(repository[k].name ?? '')).map(k => ({ include: `#${k}` })),
      };
      topPatterns.push({ include: '#module-string' });
    }

    if (constants.length) repository['constant-words'] = {
      match: constantMatch(constants.map(c => c.words)),
      captures: Object.fromEntries(constants.map((c, i) => [String(i + 1), { name: `${c.scope}.${langName}` }])),
    };

    // Inject type-related support patterns into type annotation contexts so
    // primitives (`string`, `number`, `void`) keep their specific scope in types.
    // NOTE: support.class is deliberately NOT injected here. In TYPE position the
    // official grammar scopes built-in class names (Error, Promise, Function, …) as
    // entity.name.type — a type reference — not support.class. Omitting it lets a
    // BARE built-in name fall through to #simple-type → entity.name.type (matching
    // official); support.class still applies in VALUE position via the global pattern.
    if (hasTypeAnnotations) {
      // Order matters: TM matches first pattern that matches, so more specific
      // type scopes (support.type.primitive) must come before broader ones
      // (the operators') to give `void` the right scope in types.
      // support.type / constant.language map 1:1 to a flat scope-include; the
      // operators are split across operatorExprIncludeKeys
      // (the flat reserved group + each contextual-operator guard), all injected
      // LAST so a contextual operator keeps keyword scope in type position
      // (`keyof T`, `p is T`, `infer U`) yet a bare type name still reaches
      // #simple-type → entity.name.type.
      const supportConstScopes = [...keywordGroups.keys()]
        .filter(scope => scope.startsWith('support.type.')
          || scope.startsWith('constant.language.'));
      supportConstScopes.sort((a, b) => {
        const order = (s: string) => s.startsWith('support.type.') ? 0 : 1;
        return order(a) - order(b);
      });
      // TYPE-POSITION builtin literals — `undefined`/`null`/`true`/`false` are
      // value `constant.language.*` keywords in EXPRESSION position, but in a TYPE
      // they are primitive type-builtins (official's `type-builtin-literals` →
      // support.type.builtin: `this|true|false|undefined|null|object`). In type
      // position tsc lexes a bare `undefined` as a type keyword (support.type),
      // never the value constant; the literal-type `null`/`true`/`false` are
      // defensibly a type-builtin too. So a constant.language keyword that the
      // grammar ALSO admits in type position (it appears in a @type rule, i.e. is a
      // typeContextKeyword) is re-scoped support.type.builtin HERE — type-inner is
      // only reached in type position, so the value-context match is untouched.
      // `this`/`super` (variable.language) are deliberately excluded: a type `this`
      // is the polymorphic-this binding, defensibly variable.language, not a
      // type-builtin. Derived from the grammar's own typeContextKeywords ∩
      // constant.language groups — no hardcoded word list.
      const typeBuiltinLiterals = [...keywordGroups.entries()]
        .filter(([scope]) => scope.startsWith('constant.language.'))
        .flatMap(([, kws]) => kws)
        .filter(kw => typeContextKeywords.has(kw));
      const typeBuiltinKey = 'type-builtin-literals';
      if (typeBuiltinLiterals.length > 0) {
        repository[typeBuiltinKey] = {
          match: keywordAlternation(typeBuiltinLiterals),
          name: `support.type.builtin.${langName}`,
        };
      }
      // TYPE-POSITION storage modifiers — `readonly` of `readonly T[]` (and the
      // index/mapped `readonly [`) is a `storage.modifier` keyword that ALSO heads a
      // type operator (it appears in a @type rule → typeContextKeyword). In type
      // position it would otherwise be eaten by #simple-type → entity.name.type; a
      // dedicated include keeps its storage.modifier scope (matching official, which
      // paints type-position `readonly` storage.modifier). Only storage.modifier
      // keywords that are typeContextKeywords are emitted (the pure declaration
      // modifiers `public`/`static`/… never reach type position), so this is exactly
      // `readonly` for TS — derived from the grammar, no hardcoded word.
      const typeStorageMods = new Map<string, string[]>();
      for (const [scope, kws] of keywordGroups) {
        if (!scope.startsWith('storage.modifier')) continue;
        const inType = kws.filter(kw => typeContextKeywords.has(kw) && isModifier(scopeOverrides, kw));
        if (inType.length > 0) typeStorageMods.set(scope, inType);
      }
      const typeStorageModIncludes: { include: string }[] = [];
      for (const [scope, kws] of typeStorageMods) {
        const tmKey = `type-${scope.replace(/\./g, '-')}`;
        repository[tmKey] = {
          match: keywordAlternation(kws),
          name: `${scope}.${langName}`,
        };
        typeStorageModIncludes.push({ include: `#${tmKey}` });
      }
      // The constant.language type-builtins are emitted by #type-builtin-literals
      // above, so drop their value-scope includes from the type-context injection
      // (otherwise the value scope would win first, since type-builtin runs after).
      const typeBuiltinLiteralSet = new Set(typeBuiltinLiterals);
      const supportConstIncludes = supportConstScopes.filter(scope => {
        if (!scope.startsWith('constant.language.')) return true;
        const kws = keywordGroups.get(scope) ?? [];
        // keep the include only if it still has keywords NOT promoted to type-builtin
        return kws.some(kw => !typeBuiltinLiteralSet.has(kw));
      });
      // The words a `contextualScopes` entry gives a scope of their own in a type.
      const placedInTypes = scopedPlaces.filter(w => w.inType);
      if (placedInTypes.length) repository['type-placed-word'] = {
        match: `${nameStart}${noMember}(?:${placedInTypes.map(w => `(${escapeRegex(w.word)})`).join('|')})${nameEnd}`,
        captures: Object.fromEntries(placedInTypes.map((w, i) => [String(i + 1), { name: `${w.scope}.${langName}` }])),
      };
      // A keyword behind the `.` of a qualified name is a name (`A.delete.B`).
      const keywordsInTypes = [...facts.reservedWords].filter(w => scopeOverrides.has(w));
      if (keywordsInTypes.length) repository['type-member-word'] = { match: `(?<=[^.]\\.)(?:${keywordsInTypes.map(escapeRegex).join('|')})${nameEnd}`, name: `entity.name.type.${langName}` };
      const typeRelatedIncludes = [
        ...keywordsInTypes.length ? [{ include: '#type-member-word' }] : [],
        // Comments first: a `//` / `/* */` may sit anywhere in type position
        // (notably inside a multiline generic argument list). Without these the
        // `/` would fall through unmatched and the comment body would be
        // mis-scoped as a type name.
        ...commentIncludeKeys.map(key => ({ include: `#${key}` })),
        // A LEADING `<…>` type-parameter list of a generic function-type
        // (`<T, U>(x: T) => U`, e.g. `declare const f: <T>(…) => …`). In type
        // position — the only place `#type-inner` is reached — a bare `<` (one not
        // preceded by a type name, which `#generic-type`'s `name<` already claims)
        // can only open such a list, so re-using the declaration type-param list
        // (`extends`/defaults/nested generics scoped identically) is unambiguous.
        // Without it the `<` falls through, the params get expression scopes and the
        // closing `>` is mis-read as a relational operator. Gated on the entry
        // existing (a grammar with no generic declarations emits none).
        ...(repository['declaration-type-params'] ? [{ include: '#declaration-type-params' }] : []),
        // type-builtin literals (undefined/null/true/false → support.type.builtin)
        // must precede the remaining support.type / constant.language includes.
        ...(typeBuiltinLiterals.length > 0 ? [{ include: `#${typeBuiltinKey}` }] : []),
        // type-position storage modifiers (`readonly T[]` → storage.modifier).
        ...typeStorageModIncludes,
        ...supportConstIncludes.map(scope => ({ include: `#scope-${scope.replace(/\./g, '-')}` })),
        ...placedInTypes.length ? [{ include: '#type-placed-word' }] : [],
        ...operatorExprIncludeKeys.map(key => ({ include: `#${key}` })),
      ];
      // Every other RESERVED word with a scope of its own keeps it: no type has such a word for a name
      // (`import('a').T`, `x as const`). One pattern, a group per scope; not after a `.` (`A.default`),
      // and not a word that heads a declaration: it stands in no type, but in `export { a as enum }`,
      // which a cast's rule reads.
      const inTypes = new Set([...supportConstIncludes, ...typeStorageMods.keys(), ...[...keywordGroups].filter(([, kws]) => typeOperatorGroup(kws)).map(([k]) => k)]
        .flatMap(k => keywordGroups.get(k) ?? []).concat(typeBuiltinLiterals, [...contextualOps]));
      const byScope = new Map<string, string[]>();
      for (const w of facts.reservedWords) {
        const scope = getScope(scopeOverrides, w);
        if (scope && !inTypes.has(w) && !declarationKeywords.has(w) && !placedInTypes.some(p => p.word === w)) byScope.set(scope, [...byScope.get(scope) ?? [], w]);
      }
      if (byScope.size) {
        repository['type-reserved-word'] = {
          match: `${nameStart}${noMember}(?:${[...byScope.values()].map(ws => `(${ws.map(escapeRegex).join('|')})`).join('|')})${nameEnd}`,
          captures: Object.fromEntries([...byScope.keys()].map((scope, i) => [String(i + 1), { name: `${modifierRole(scope)}.${langName}` }])),
        };
        typeRelatedIncludes.push({ include: '#type-reserved-word' });
      }
      if (typeRelatedIncludes.length > 0) {
        // Inject type-related scopes into type-inner (non-mutating rebuild).
        // All consumers reference #type-inner via include, so they see the
        // updated patterns automatically — no separate patching needed.
        if (repository['type-inner']) {
          const base = repository['type-inner'].patterns!;
          const idx = base.findIndex(
            p => 'include' in p && p.include === '#simple-type'
          );
          if (idx !== -1) {
            repository['type-inner'] = {
              patterns: [
                ...base.slice(0, idx),
                ...typeRelatedIncludes,
                ...base.slice(idx),
              ],
            };
          }
        }
        // generic-type and generic-call reference #type-inner
        // via typeInnerRef(), so the injection above is automatically visible.
      }
    }
  }

  // Patch type-paren with param-type-annotation so function-type params
  // like `(raw: unknown) => T` get variable.parameter scoping. A destructuring-binding
  // function-type param (`({ a }: P) => void`) routes its `: P` through the same
  // binding rule (when the grammar emitted it).
  // The parameters of a function's type (`({ a, b }: A) => B`, `(a) => B`): the first is one by the mark behind it, or the
  // list closes behind it and `=>` follows, as the parser decides too; the arrow stands on the line, or a pattern has a type.
  if (repository['type-paren'] && facts.parenArrowParams && typeLiterals.has('=>') && repository['parameter-list']) {
    const object = '\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*\\}', array = '\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*\\]', nested = '(?:[^()]|\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\))*';
    repository['function-type-params'] = {
      name: `meta.parameters.arrow.${langName}`,
      begin: `(\\()(?=\\s*(?:(?:(?:\\.\\.\\.\\s*)?${wholeName}|${object}|${array})\\s*(?:[,?=:]${nested}\\)|\\))\\s*=>|(?:${object}|${array})\\s*\\??\\s*:))`,
      beginCaptures: { '1': { name: `punctuation.definition.parameters.begin.${langName}` } },
      end: `(\\))${listEnd(';\\]}')}`, endCaptures: { '1': { name: `punctuation.definition.parameters.end.${langName}` } },
      patterns: [{ include: '#parameter-list' }],
    };
    // (a call signature's, `{ (a, b): C }`: a list that begins a member and has a type behind it)
    repository['call-signature-params'] = { ...repository['function-type-params'], begin: `(?:^\\s*|(?<=[{;,]|[{;,]\\s))(\\()(?=${nested}\\)\\s*:)` };
    for (const body of ['type-object-type', 'declaration-body']) repository[body]?.patterns!.unshift({ include: '#call-signature-params' });
    const inner = repository['type-inner'], at = inner.patterns!.findIndex(p => (p as { include?: string }).include === '#type-paren');
    if (at >= 0) repository['type-inner'] = { ...inner, patterns: [...inner.patterns!.slice(0, at), { include: '#function-type-params' }, ...inner.patterns!.slice(at)] };
  }
  if (repository['type-paren'] && repository['param-type-annotation']) {
    repository['type-paren'].patterns = [
      { include: '#param-type-annotation' },
      ...(repository['param-bind-type-annotation'] ? [{ include: '#param-bind-type-annotation' }] : []),
      { include: '#type-inner' },
    ];
  }

  // ── 6. Operators and punctuation ──
  // Derive punctuation set from scopeOverrides: any literal with a `punctuation.*` scope.
  // Also: symbolic literals with no scope override and not in the prec table are structural
  // punctuation (e.g. `:` used for type annotations, object keys — not an expression operator).
  const punctuationChars = new Set<string>();
  for (const [lit, scopes] of scopeOverrides) {
    if (!isKeywordLiteral(lit) && !lit.startsWith('.') && scopes.some(s => s.startsWith('punctuation.'))) {
      punctuationChars.add(lit);
    }
  }
  const precOpSet = new Set<string>();
  for (const level of grammar.precs) {
    for (const op of level.operators) precOpSet.add(op.value);
  }
  for (const lit of allLiterals) {
    if (!isKeywordLiteral(lit) && !lit.startsWith('.') && !scopeOverrides.has(lit) && !precOpSet.has(lit)) {
      punctuationChars.add(lit);
    }
  }
  const symbolicLiterals = [...allLiterals].filter(l => !isKeywordLiteral(l));
  // a literal as the lexer forms it (its declared lookahead, Grammar.punctNotBefore)
  const litRe = punctRegexOf(grammar, symbolicLiterals);

  // Accessor literals already consumed by property-access capture patterns
  const accessorExclude = new Set<string>();
  if (propAccess.hasOptionalChain) accessorExclude.add('?.');

  // Exclude bare '<' and '>' when angle bracket disambiguation is active
  const allOperators = symbolicLiterals.filter(l =>
    !punctuationChars.has(l) && !angleBracketExclude.has(l) && !accessorExclude.has(l)
  );
  const punctuation = symbolicLiterals.filter(l => punctuationChars.has(l));

  // Split overridden operators: keyword.operator.* go into combined captures pattern;
  // non-keyword-operator scopes (e.g. storage.type.function.arrow for '=>') get standalone
  // patterns to avoid cross-group prefix conflicts (=> vs =).
  const overriddenOps = allOperators.filter(o => {
    const scope = getScope(scopeOverrides,o);
    return scope && scope.startsWith('keyword.operator.');
  });
  const structuralOps = allOperators.filter(o => {
    const scope = getScope(scopeOverrides,o);
    return scope && !scope.startsWith('keyword.operator.');
  });
  const operators = allOperators.filter(o => !scopeOverrides.has(o));

  // Structural operators: standalone patterns (e.g. '=>' → storage.type.function.arrow)
  if (structuralOps.length > 0) {
    const structGroups = new Map<string, string[]>();
    for (const op of structuralOps) {
      const scope = getScope(scopeOverrides,op)!;
      if (!structGroups.has(scope)) structGroups.set(scope, []);
      structGroups.get(scope)!.push(op);
    }
    for (const [scope, ops] of structGroups) {
      const key = `scope-${scope.replace(/\./g, '-')}`;
      if (!repository[key]) {
        const sorted = [...ops].sort((a, b) => b.length - a.length);
        repository[key] = {
          match: sorted.map(litRe).join('|'),
          name: `${scope}.${langName}`,
        };
        topPatterns.push({ include: `#${key}` });
      }
    }
  }

  // Overridden keyword operators: ONE pattern whose alternatives are ordered
  // GLOBALLY by length descending, with a capture per operator mapped to its
  // scope. A regex alternation is ordered-first-match, NOT longest-match, so
  // grouping per scope and concatenating `(group1)|(group2)` lets a short op in
  // an earlier group shadow a longer op in a later one: e.g. `=` (assignment)
  // would match the first char of `===` (comparison) before the comparison group
  // is ever tried, tokenizing `===` as three `=`. Sorting EVERY operator into a
  // single global length-descending alternation is the only ordering that keeps
  // longer operators winning across scope boundaries (`===` before `=`, `>=`
  // before nothing-shorter, `**=` before `**` before `*`).
  if (overriddenOps.length > 0) {
    const flat = overriddenOps
      .map(op => ({ op, scope: getScope(scopeOverrides, op)! }))
      .sort((a, b) => b.op.length - a.op.length);
    const parts: string[] = [];
    const captures: Record<string, { name: string }> = {};
    flat.forEach((f, i) => {
      parts.push(`(${litRe(f.op)})`);
      captures[String(i + 1)] = { name: `${f.scope}.${langName}` };
    });
    repository['operator-overrides'] = {
      match: parts.join('|'),
      captures,
    };
    topPatterns.push({ include: '#operator-overrides' });
  }

  if (operators.length > 0) {
    const sorted = [...operators].sort((a, b) => b.length - a.length);
    repository['operators'] = {
      match: sorted.map(litRe).join('|'),
      name: `keyword.operator.${langName}`,
    };
    topPatterns.push({ include: '#operators' });
  }

  // Punctuation: split overridden (custom scope) vs generic
  const overriddenPunct = punctuation.filter(p => scopeOverrides.has(p));
  const genericPunct = punctuation.filter(p => !scopeOverrides.has(p));

  if (overriddenPunct.length > 0) {
    const punctGroups = new Map<string, string[]>();
    for (const p of overriddenPunct) {
      const scope = getScope(scopeOverrides,p)!;
      if (!punctGroups.has(scope)) punctGroups.set(scope, []);
      punctGroups.get(scope)!.push(p);
    }
    for (const [scope, ps] of punctGroups) {
      const key = `scope-${scope.replace(/\./g, '-')}`;
      const sorted = [...ps].sort((a, b) => b.length - a.length);
      if (!repository[key]) {
        repository[key] = {
          match: sorted.map(litRe).join('|'),
          name: `${scope}.${langName}`,
        };
        topPatterns.push({ include: `#${key}` });
      }
    }
  }

  if (genericPunct.length > 0) {
    const sorted = [...genericPunct].sort((a, b) => b.length - a.length);
    repository['punctuation'] = {
      match: sorted.map(litRe).join('|'),
      name: `punctuation.${langName}`,
    };
    topPatterns.push({ include: '#punctuation' });
  }

  // Add comparison fallback after operators when disambiguation is active
  if (angleBracket) {
    topPatterns.push({ include: '#comparison' });
  }

  // ── 7. Reorder for correct TextMate precedence ──
  // Stable sort: tokens/patterns sharing an order number keep their insertion order.
  function scopeOrder(include: string): number {
    const key = include.slice(1); // remove '#'
    // A keyword literal the lexer gives a named token is tried just before that token's pattern.
    const lexedAs = keywordBeforeToken.get(key);
    if (lexedAs !== undefined) return scopeOrder(`#${lexedAs}`) - 0.01;
    // Generic-arrow type params (`<T>(…) =>`, `async <T>(…) =>`) must beat the
    // generic-call layers, #type-cast and #comparison: its trigger is the most
    // specific (arrow position + arrow-param confirm) and it fully scopes the
    // type-parameter list (extends / defaults), which the others do not.
    // JSX element triggers (expression-position, disambiguated) must beat the
    // generic-call / cast / comparison angle-bracket layers AND #arrow-type-
    // parameters: a `<` at expression-start with a tag-shaped lookahead is JSX,
    // and the lookahead is the most specific. Self-closing before open/fragment.
    // #generic-arrow-function is the top-level wrapper that now owns the generic-arrow
    // `<…>(…)`; it triggers at the same `<` position the old top-level #arrow-type-parameters
    // did, so it inherits the same -7 slot (#arrow-type-parameters is now only its child).
    if (key === 'generic-arrow-function') return -7;
    if (key === 'arrow-type-parameters') return -7;
    const elementRank = elementTriggerKeys.get(key);
    if (elementRank !== undefined) return elementRank;
    if (key === 'generic-call') return -3;
    if (key === 'generic-call-multiline') return -1;
    // Prefix cast `<Type>expr` — its `<` is expression-start (mutually exclusive
    // with the generic-call ident-lookbehind) but must beat #comparison's flat
    // `[<>]` and every value/property pattern so the inner type reaches type-inner.
    if (key === 'type-cast') return -0.5;
    const entry = repository[key];
    // (the words of a role with several names have them in captures: any of them says what the role's own name would)
    const scope = entry?.name ?? (key.startsWith('scope-') ? entry?.captures?.['1']?.name : undefined) ?? '';
    if (scope.startsWith('comment.')) return 0;
    // An explicit mapping-key rule (`? key`) is the most specific scalar context — its indicator
    // pins the following scalar as a key — so it must be tried before the bare key/plain scalars.
    if (key === 'explicit-key') return 0.8;
    // The bare explicit-key indicator (`?` alone on its line) must beat the generic `?` punctuation
    // token (rank 9) so it scopes as the map-key punctuation, not a plain bracket.
    if (key === 'explicit-key-indicator') return 0.82;
    // The value-position block scalars (`key: |` / `- |` / `--- |`) and the `? |` explicit-key
    // variant now begin AT LINE START (`^([ \t]*)`), so they compete at column 0 with #key /
    // quoted-keys / #docstart / #explicit-key (all of which also start there). On a same-start tie
    // oniguruma's scanner picks the FIRST listed pattern, so these MUST out-rank every key/scalar/
    // doc-marker token (rank ≥ 0.8) — their lookahead requires a real `[|>]…(#|$)` value-position
    // header, so they never steal a non-block-scalar line. Three precedence facts decide the order:
    //   • `-seq` (dash + KEY + `:`) and the plain rule BOTH match `- a: |`, but `-seq` bounds siblings
    //     at the deeper KEY column, so it must be tried first → lowest rank.
    //   • `blockscalar-key` (`?`-anchored) and the plain rule BOTH match `? |` (the plain VP admits a
    //     leading `?`), but the key variant scopes the body as the key NAME, so it must win → below
    //     the plain rule.
    //   • `-doc` (document-root: bare `|` / `--- |` at column 0, no key/dash) and the plain rule BOTH
    //     match a column-0 header, but `-doc` bounds the body at the next document marker (so a
    //     column-0 body survives, instead of the plain rule's node-indent `while` ending it early), so
    //     `-doc` must be tried first → above the plain rule. It never collides with `-seq`/`-key`
    //     (those carry a leading `-`/`?` its lookahead forbids).
    //   • the plain `blockscalar` is the fallback (bare `|`, `key: |`, `--- |` with an indented body).
    const bsRank = grammar.indent?.blockScalar?.token.toLowerCase();
    // The unified sequence region (`${bsRank}-seq`, §2a⁗) ranks above the value variant: a `- …: |` line matches BOTH (the
    // value `bsVp` admits a leading `- `), and only the sequence region carries the dash column, so it must win.
    if (bsRank && key === `${bsRank}-seq`) return 0.5;
    if (key === 'blockscalar-key') return 0.55;
    if (bsRank && key === `${bsRank}-doc`) return 0.58;
    if (bsRank && key === bsRank) return 0.6;
    // The multi-line plain-scalar continuation region (§2a′) also begins AT LINE START (`^([ \t]*)`),
    // so it competes at column 0 with #key / quoted-keys / #docstart / #explicit-key (rank ≥ 0.8) and
    // MUST out-rank them: on a same-start tie oniguruma picks the FIRST listed pattern, and the region
    // must open so it can claim the continuation lines (else #key/#explicit-key win the header and a
    // deeper `!`/digit/`%` line falls through to #tag/#num/#directive). It ranks BELOW the
    // block-scalar regions (≤ 0.6) so a `key: |` keeps its block-scalar region — its lookahead requires
    // a real plain VALUE head (never `|`/`>`), so the two never collide on the same line anyway.
    // The explicit-key continuation (`? a\n  true`) must out-rank #plain-continuation (0.7): both open
    // on a `? `-led header (the `?` is in compactCls), but the explicit-key variant scopes the folded
    // continuation as the KEY (entity.name.tag), so it must win for the `?` case; #plain-continuation
    // still handles `key:`/`- ` folds (its lookahead, unlike this one, is not pinned to the `?`).
    if (key === 'explicit-key-continuation') return 0.68;
    // The COMPACT block-sequence region (§2c) must out-rank #plain-continuation (0.7): both open on a
    // `- `-led header (the `-` is in compactCls, so the fold's lookahead matches a compact line too), but
    // for `- - a` the sequence region bounds the inner sibling at the inner indicator's column while the
    // fold would swallow it line-relative. Ranked above the fold so the compact case is claimed first;
    // its begin requires a SECOND dash (`(?=[\t ]+-[\t ])`), so a non-compact `- a`/`- key:`/`x: y` line
    // never matches it and still falls through to #plain-continuation. (monogram#24.)
    if (key === 'block-sequence') return 0.69;
    if (key === 'plain-continuation') return 0.7;
    // The BARE plain-scalar same-column fold (§2a″) likewise begins AT LINE START and must out-rank the
    // scalar tokens (#key/#num/#boolnull/#plain ≥ 0.8) so it opens on a bare value scalar and claims its
    // same-column/deeper continuation lines. Disjoint from #plain-continuation (that needs a key-colon/
    // indicator value header; this forbids them), so their relative order is irrelevant.
    if (key === 'plain-bare-fold') return 0.72;
    // A flow collection (`{ … }` / `[ … ]`) is a begin/end region opened by a bracket; it must be
    // tried before #punctuation (which would otherwise claim the `{`/`[` as a bare bracket) and
    // before the scalar tokens. Its `{`/`[` can never lead a plain scalar, so this ranking is safe.
    if (key === 'flow-mapping' || key === 'flow-sequence') return 0.85;
    // A call-argument construct region (contextualScopes) opens on `ident(` — it must be tried
    // before the flat callee/ident token rules that would otherwise consume the name alone.
    if (key === 'ctx-call-args') return 0.87;
    // A top-level token-match scoped `entity.name.tag` (e.g. an indentation grammar's mapping
    // KEY — a scalar that is the LHS of `:`) is a NAME, more specific than any string/typed-value
    // scalar it overlaps, so it must be tried first. (Markup tag names live inside begin/end
    // regions, never as a top-level include, so this only ranks the YAML-style key scalar.)
    // A top-level token scoped `entity.name.tag` is a NAME (an indentation grammar's mapping KEY): a
    // flat `match` (plain key) OR a begin/end region (a quoted key with sub-scoped escapes). Either
    // must be tried before the value scalars / value-string regions it overlaps.
    if ((entry?.match || entry?.begin) && scope.startsWith('entity.name.tag')) return 0.9;
    // A document marker (`---`/`...`, scoped entity.other.document) is a `lit`+lookahead token that
    // OVERLAPS the plain scalar (`---` also matches PLAIN_HEAD), so it must out-rank the plain-scalar
    // catch-all (8.8) — else `---` paints as string.unquoted. Its lookahead pins it to a real marker.
    if (entry?.match && scope.startsWith('entity.other.document')) return 0.95;
    // An UNQUOTED plain-scalar catch-all (`string.unquoted`) is the least-specific scalar shape
    // (it has no opening delimiter and matches almost any bare run), so — unlike a quoted/regex
    // string — it must rank AFTER the typed-literal scalars (constant.numeric / constant.language)
    // that overlap it, while still beating structural punctuation (so `-1` reads as the scalar,
    // not a `-` operator). Only an indentation/plain-scalar grammar (YAML) has such a top-level
    // token; quoted strings keep rank 1, so the TS/JS/markup families are unaffected.
    if (scope.startsWith('string.unquoted')) return 8.8;
    // a key may be a string: read with its `:`, ahead of the string alone
    if (key === 'object-key') return 0.98;
    // its name may be a string: read with the list after it, ahead of the string alone
    if (key === 'member-with-body') return 0.99;
    if (scope.startsWith('string.') || templateKeys.has(key)) return 1;
    if (((entry?.captures ?? entry?.beginCaptures)?.['2']?.name ?? scope).includes('entity.name.function.decorator')) return 1.5;   // its mark is its first capture
    if (key.endsWith('binding-list')) return 1.79;   // (it reads its first name by the next one's rule)
    if (key === 'type-annotation-var' || key === 'type-annotation-return') return 1.8;
    // A keyword word that is a name there beats every region a keyword opens (1.9, 2) and every
    // keyword group (3 and up): `extends:` and `new:` are keys, no heritage and no call.
    if (key === 'keyword-as-name') return 1.87;
    // (a word that a `=>` follows is that function's parameter, whatever scope it has elsewhere)
    if (key === 'arrow-parameter') return 1.86;
    if (key.endsWith('-expression') && key !== 'ternary-expression' && !key.startsWith('scope-')) return 1.9;
    if (key === 'arrow-function-params' || key === 'bracket-at-line-end') return 1.95;
    // The deferred-`(` generic-arrow param list ranks with #arrow-function-params so it
    // beats the bare bracket/punctuation rules that would otherwise claim the `(`.
    if (key === 'arrow-function-params-generic') return 1.95;
    if (key === 'ternary-expression') return 1.97;
    if (key.endsWith('-declaration') || key.endsWith('-definition') || key.endsWith('-typekw') || key.endsWith('-binding') || key.endsWith('-destructure')) return 2;
    // The `*` of an import, read with the word before it, must beat that word alone and the operator, and so must a generator's.
    if (key === 'import-export-all' || key === 'generator-star') return 2;
    // A default-import binding name (`import X from`, `import type from`) must beat
    // the flat import keyword group AND the `type <name>` declaration/storage match
    // for the contextual-keyword-as-binding case; leftmost-match handles the region
    // one token to the right, this rank wins the position-0 tie.
    if (key === 'module-list' || key === 'clause-expression' || key === 'clause-statement') return 1.99;
    if (key === 'import-default-binding') return 2;
    // (beside the other regions that begin at a word, so that the join leaves the `match` rules behind them alone)
    if (key === 'module-string') return 1.99;
    if (key.startsWith('placed-word-')) return 2;
    if (scope.includes('constant.numeric')) return 3; // stable sort preserves DSL token order
    if (scope.includes('keyword.operator') && key.startsWith('scope-')) return 4;
    if (scope.includes('keyword.control')) return 5;
    // A malformed-directive fallback (monogram#12 #4) is scoped keyword.other.directive, so it would
    // otherwise tie the CLEAN directive tokens at 6. Rank it just below them and below constant.language
    // (7) — so a well-formed directive still wins — but ABOVE the plain scalars (string.unquoted 8.8) so
    // it claims a `%`-led line the clean tokens left, beating the stray-scalar mis-scope it exists to fix.
    if (key === 'directive-malformed') return 6.5;
    if (scope.includes('storage.') || scope.includes('keyword.other')) return 6;
    if (scope.includes('constant.language') || key === 'constant-words') return 7;
    if (scope.includes('variable.language')) return 7.5;
    if (scope.includes('support.')) return 7.5;
    if (key === 'operator-overrides') return 8;
    if (scope.includes('keyword.operator') && key !== 'comparison') return 8;
    if (key === 'method-call' || key === 'optional-method-call') return 7.7;
    if (key === 'meta-property' || key === 'known-property-access' || key.startsWith('known-property-access-')) return 7.75;
    if (key === 'property-access' || key === 'optional-property-access') return 7.8;
    if (scope.includes('punctuation')) return 9;
    if (key === 'function-call') return 9.5;
    if (key === 'statement-label') return 9.6;
    if (scope.includes('variable.') || key === 'ident') return 10;
    if (key === 'comparison') return 11;
    return 12;
  }

  const orderedPatterns = [...new Set(topPatterns.map(p => p.include))]
    .sort((a, b) => scopeOrder(a) - scopeOrder(b))
    .map(include => ({ include }));

  // The regions that begin with a word (`function`, `class`, `type a`, `import {`) stand beside each other, and each would
  // be looked for at every place: one rule asks for them all, and what stands between them, and has them inside.
  const wordRule = ({ include }: { include: string }) => { const r = repository[include.slice(1)], at = r?.begin ?? r?.match; return at !== undefined && !r.while && beginsWithWord(at); };
  const regionAt = orderedPatterns.flatMap((p, i) => (wordRule(p) && repository[p.include.slice(1)].begin ? [i] : []));
  for (let from = 0; from < regionAt.length;) {
    let to = from;
    while (to + 1 < regionAt.length && orderedPatterns.slice(regionAt[to], regionAt[to + 1]).every(wordRule)) to++;
    if (to - from > 1) {
      const inside = orderedPatterns.slice(regionAt[from], regionAt[to] + 1);
      const ahead = inside.map(({ include }) => { const r = repository[include.slice(1)]; return `(?:${r.begin ?? r.match})`; });
      repository['word-regions'] = { begin: `(?=${ahead.join('|')})`, end: '(?!\\G)', patterns: inside };
      orderedPatterns.splice(regionAt[from], inside.length, { include: '#word-regions' });
      break;
    }
    from = to + 1;
  }

  // What a rule has read as names, members of one (`.`) or strings, and nothing else (a computed key, the names
  // before the called one) has the colours it has anywhere: the rules above that can match there, and no
  // others, for each capture that names a list has the list compiled for it alone.
  if (keys || facts.constructorKeywords.length) repository['names'] = { patterns: orderedPatterns.filter(({ include }) => {
    const rank = scopeOrder(include), key = include.slice(1);
    return (rank === 1 && !/regexp/.test(repository[key]?.name ?? repository[key]?.contentName ?? key)) || (rank >= 7 && rank < 7.7) || rank === 7.75 || key === 'property-access' || key === 'ident';
  }) };

  // Fill the COMPACT block-sequence region's body (§2c). Its item content reuses the FULL top-level
  // dispatch (so a `- - {…}` flow value, a `- - "x"` quoted value, a `- - key: v` nested mapping, a
  // `- - |` block scalar are all scoped correctly) — the same ordered includes meta.stream wraps — with
  // two changes: the two LINE-relative plain folds (§2a′/§2a″) are REMOVED (the sequence's own
  // column-anchored `while` + the bounded #block-plain-item handle the item-value fold node-relatively;
  // leaving them in would re-introduce the line-relative swallow this region exists to prevent), and the
  // bounded #block-plain-item is appended for a bare plain item value. The self-include (#block-sequence,
  // already in the ordered list at rank 0.69) gives deeper compact nesting (`- - - x`); #block-fold is
  // spliced in right AFTER it (region-body-only — never a top-level include) so a deeper line that opens no
  // nested sequence folds into the item's plain scalar (monogram#24 deeper residual), while a deeper
  // COMPACT line still re-opens #block-sequence first.
  if (repository['block-sequence']) {
    const bsKeyOf = grammar.indent?.blockScalar?.token.toLowerCase();
    const body = orderedPatterns.filter(p => p.include !== '#plain-continuation' && p.include !== '#plain-bare-fold');
    if (repository['block-fold']) {
      const selfAt = body.findIndex(p => p.include === '#block-sequence');
      if (selfAt >= 0) body.splice(selfAt + 1, 0, { include: '#block-fold' });
    }
    // #block-value (§2c, the structured-value region) is spliced right BEFORE #block-fold so a `key:`-at-EOL
    // sibling item opens its value block before the fold can swallow its deeper structural lines. Listed only
    // inside this region (a sibling item's value) — never a top-level include.
    if (repository['block-value']) {
      const foldAt = body.findIndex(p => p.include === '#block-fold');
      if (foldAt >= 0) body.splice(foldAt, 0, { include: '#block-value' }, { include: '#block-value-properties' });
    }
    if (bsKeyOf && repository[`${bsKeyOf}-item`]) body.unshift({ include: `#${bsKeyOf}-item` });
    const seqBody = [...body, { include: '#block-plain-item' }];
    repository['block-sequence'].patterns = seqBody;
    // The value block RE-DISPATCHES its deeper nodes through the SAME body, with #block-fold REMOVED (a value
    // block's deeper lines are structural — a sequence item / mapping entry — not a plain-scalar fold). It
    // self-includes #block-value (a nested `key:`-EOL value) and #block-sequence (a deeper compact sequence).
    for (const key of ['block-value', 'block-value-properties']) if (repository[key]) Object.assign(repository[key], { patterns: seqBody.filter(p => p.include !== '#block-fold'), patternsRole: 'block value content' });
  }
  // An outer dash level of a compact nest (`- - a: |` … `    b: c`) goes on at a line its inner level
  // ended at, so it reads the values of such a line: every token rule, none of the line-spanning ones.
  const blockScalarToken = grammar.indent?.blockScalar?.token.toLowerCase();
  const seqScalar = blockScalarToken ? repository[`${blockScalarToken}-seq`] : undefined;
  if (seqScalar?.patterns) {
    const headerOnly = seqScalar.patterns.filter(p => !p.include || repository[p.include.slice(1)] === seqScalar);
    seqScalar.patterns = [...headerOnly, ...orderedPatterns.filter(p => !(p.include && repository[p.include.slice(1)]?.while))];
  }

  // Additive: a `#expression` sub-grammar for expression-only embeds (Vue `{{ }}`). The
  // top-level `patterns` (orderedPatterns / $self) are left untouched, so standalone
  // tokenization is unchanged — `#expression` is inert unless something includes it.
  if (grammar.expressionRule) deriveExpressionEntry(grammar, orderedPatterns, repository);

  joinConditionedTokens(grammar, repository, orderedPatterns, leadsOf);

  // Repository-key NAMING CONSTRAINT (官方命名「限制器」): rename Monogram's structural keys to the
  // official names a drop-in must expose, and rewrite all references — in the repository AND the
  // top-level patterns. Runs last so `#expression` (a real key) is already in place; it never
  // clobbers a key that already matches by name. Pure rename → tokenization unchanged.
  applyCanonicalRepoNames(grammar, repository, orderedPatterns);

  // ── meta.stream wrapper (indentation grammars with a block scalar only) ──
  // A block scalar BODY must survive EMPTY lines (see §2a). The mechanism is a line-spanning
  // `while: \G` parent that RE-ANCHORS `\G` at the start of every line — including blank ones — so a
  // nested `while: \G` body region stays alive across blanks instead of collapsing. We wrap ALL top
  // patterns in RedCMD's two-arm `meta.stream` region: the first arm (`begin: ^(?!\G)`/`while: ^`)
  // drives normal top-of-stream tokenisation; the second (`begin: \G(?!$)`/`while: \G`) is the
  // embedded-start case (YAML inside a Markdown fence). Tokenisation of every construct is unchanged
  // — the wrapper only adds the persistent `\G` anchor the block scalar needs. Gated to grammars that
  // actually emit a block scalar so non-indentation languages (TS/HTML/…) stay byte-identical.
  let finalPatterns: ({ include: string } | TmPattern)[] = orderedPatterns;
  if (grammar.indent?.blockScalar) {
    finalPatterns = [
      { begin: '^(?!\\G)', while: '^', name: `meta.stream.${langName}`, patterns: orderedPatterns, patternsRole: 'document content' },
      { begin: '\\G(?!$)', while: '\\G', name: `meta.stream.${langName}`, patterns: orderedPatterns, patternsRole: 'document content' },
    ];
  }

  const tm: TmRules = {
    $schema: 'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
    name: grammar.displayName ?? grammarName,
    scopeName,
    patterns: finalPatterns,
    repository,
  };
  // The contextualScopes entries this grammar renders nowhere (no derived construct region includes
  // them, and none is an entry of the region's tag name or attributes): recorded as refusals (textmateRefusals).
  const included = (grammar.contextualScopes ?? []).length ? JSON.stringify(repository) : '';
  const tagEntry = tagNameContextualScope(grammar, view);
  const attrEntries = view ? attributePlan(grammar, view).contextual : [];
  tmRefusalsOf.set(grammar, (grammar.contextualScopes ?? []).flatMap((entry, i) => {
    const word = facts.scopedPlaces.find(w => w.entry === entry);
    if (word) return word.untold.length && !facts.wordStatements.equals?.words.includes(word.word) ? [contextualScopeRefusal(entry, `before ${word.untold.join(', ')} nothing beside the word tells this place from its others`)] : [];
    return entry === tagEntry || attrEntries.includes(entry) || included.includes(`"#${ctxKeyOf(entry, i)}"`) ? []
      : [contextualScopeRefusal(entry, 'the flat TextMate grammar has the rule context only inside its derived call-argument and continuation-bracket regions, and this grammar has none of them')];
  }));
  if (grammar.textmateScopes) nameScopes([finalPatterns, repository], new Map(Object.entries(grammar.textmateScopes).flatMap(([role, scope]) => (typeof scope === 'string' ? [[`${role}.${langName}`, suffixedNames(scope, langName)]] : []))));
  return tm;
}

/** A word that begins a declaration elsewhere declares nothing inside a type (`as const`, `<const T>`): a role of its own there, `textmateScopes`. */
const modifierRole = (role: string): string => (role === 'storage.type' ? `${role}.modifier` : role);

/** The TextMate name of one word of a role whose words have several (`textmateScopes`), the role otherwise. */
const textmateNameOf = (grammar: Pick<Grammar, 'textmateScopes'>, word: string, role: string): string => {
  const names = grammar.textmateScopes?.[role];
  return typeof names === 'object' ? Object.keys(names).find(name => names[name].includes(word)) ?? role : role;
};

/** The names of a `textmateScopes` entry, each with the language's suffix. */
const suffixedNames = (names: string, langName: string): string => names.split(' ').map(s => `${s}.${langName}`).join(' ');

/** Every scope of the grammar's `textmateScopes` under the name it has there, wherever a rule or a capture gives it. */
function nameScopes(node: unknown, names: ReadonlyMap<string, string>): void {
  if (Array.isArray(node)) { for (const x of node) nameScopes(x, names); return; }
  if (!node || typeof node !== 'object') return;
  const rule = node as Record<string, unknown>;
  for (const k of ['name', 'contentName']) if (typeof rule[k] === 'string') rule[k] = rule[k].split(' ').map(s => names.get(s) ?? s).join(' ');
  for (const x of Object.values(rule)) nameScopes(x, names);
}

// The line separators U+2028 and U+2029 in a pattern as `\x{2028}`: the form of the other code points beyond ASCII
// here, which Oniguruma reads and PCRE, which has no `\u`, reads too.
function bracedLineSeparators(node: unknown): void {
  if (Array.isArray(node)) { node.forEach(bracedLineSeparators); return; }
  if (!node || typeof node !== 'object') return;
  const rule = node as Record<string, unknown>;
  for (const k of ['match', 'begin', 'end', 'while']) if (typeof rule[k] === 'string') rule[k] = (rule[k] as string).replace(/(?<!\\)((?:\\\\)*)\\u(202[89])/g, '$1\\x{$2}');
  Object.values(rule).forEach(bracedLineSeparators);
}

// The injection grammars (manifest.injections) are derived by the rule lowering; re-exported here,
// beside the main grammar, for consumers of this module (`monogram/textmate`).
export { generateInjections } from './tm-rule-lowering.ts';
