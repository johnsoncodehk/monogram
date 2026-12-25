export type TokenPattern =
  // A bare string IS a literal pattern. Object variants are discriminated by `type` alone — no
  // `__kind` marker (nothing reads it; walkers switch on `type` after a `typeof` string check).
  | string
  | { type: 'anyChar' }
  | { type: 'charClass'; negate: boolean; items: TokenCharClassItem[] }
  | { type: 'seq'; items: TokenPattern[] }
  | { type: 'alt'; items: TokenPattern[] }
  | { type: 'repeat'; body: TokenPattern; min: number; max?: number; greedy: boolean }
  | { type: 'lookahead'; body: TokenPattern; negate: boolean }
  | { type: 'lookbehind'; body: TokenPattern; negate: boolean }
  | { type: 'anchor'; kind: 'start' | 'lineStart' | 'end' }   // start / end: of the text; lineStart: of a line
  | { type: 'never' };

export type TokenCharClassItem =
  | { type: 'char'; value: string }
  | { type: 'range'; from: string; to: string };

export interface TokenDecl {
  name: string;
  pattern: TokenPattern;
  flags: string[];
  scope?: string;         // @scope(...) override
  label?: string;         // display name for `expected …` diagnostics only (see api.ts TokenOptions.label)
  escapePattern?: TokenPattern; // @escape pattern — escape sequence pattern (highlight only)
  interpolation?: StringInterpolation[]; // highlight-only interpolation regions inside a string token (e.g. `${…}` / `$(…)`)
  // Highlight-only: this comment-scoped token matches only the INTRODUCER (e.g. a bare `#`)
  // while the comment runs to end-of-line with content the PARSER still tokenizes (a
  // structured-comment dialect — env-spec decorator comments). Highlighter generators emit a
  // to-end-of-line region carrying this token's comment scope so prose dims like any comment;
  // `richStarters` names tokens that keep FULL token highlighting when one of them (after
  // optional blanks) opens the comment body (`# @decorator(...)`). The lexer/parser are
  // unaffected — exactly like `interpolation`, this is generator metadata.
  // `continuationBrackets`: bracket pairs that, when left OPEN inside a rich comment, continue
  // the construct across consecutive introducer-prefixed lines (env-spec multi-line decorator
  // calls/literals — `# @import(` … `#   KEY1,` … `# )`). Each opens a begin/end region that
  // outlives the line-scoped comment region (a TextMate child region suspends its parent's end),
  // with the line-start introducer scoped as a continuation marker rather than a new comment.
  // `markup`: doc-markup patterns highlighted inside PLAIN comment bodies (declared as
  // token-pattern IR — e.g. `**bold**` / `__italic__` — nothing language-specific here).
  lineComment?: {
    richStarters?: string[];
    continuationBrackets?: [string, string][];
    markup?: { pattern: TokenPattern; scope: string }[];
  };
  escapeValidPattern?: TokenPattern; // one well-formed escape: a piece of a template matched at a `cooked` reference fails where a `\` begins none (the lexer never checks it)
  embed?: string;         // @embed(lang) — embedded language scope name
  // Highlight-only, on a text token of a markup grammar's root region (`elements.textTokens`): the token is a markup
  // DECLARATION `open name body close` (HTML's `<!DOCTYPE html>`: `<!`, `doctype` in any case, up to `>` or the end),
  // drawn as a tag: `open` and `close` the tag punctuation, `name` the tag name, and in the body each quoted run (the
  // region's attribute quotes) a string and each other run of non-blank characters an attribute name, all under the
  // token's scope. The markup view reads the pieces from the token's pattern (src/grammar/markup-view.ts).
  // An object says what the body holds when it is not that (XML's `<?xml … ?>`, `<!ENTITY … >`): `DeclarationBody`.
  declaration?: true | DeclarationBody;
  // ── Lexer hints (keep the engine language-agnostic; all optional) ──
  identifier?: boolean;          // THE identifier token: engine uses its name for the
                                 // Unicode-identifier fallback and regex division-after context.
  identifierPrefix?: string;     // a prefixed-identifier token (e.g. `#name`): the engine's Unicode
                                 // ID fallback also matches `<prefix>`+non-ASCII-identifier under this name.
  identifierClasses?: IdentifierClasses; // on the identifier token: the language's Unicode identifier
                                 // characters (uni-ident.ts); absent: ECMAScript's.
  // Highlight-only, on the identifier token: the names this pattern matches whole carry `scope` where they are
  // read as a value, and `scope.property` as a member (`MAX_SIZE`: a constant by convention, whatever declares it).
  // gen-textmate draws it; the other generators keep the identifier's own scope.
  spelled?: { pattern: TokenPattern; scope: string };
  template?: TemplateDelimiters; // a template-literal token: engine tokenizes interpolation holes.
  regexContext?: RegexContext;   // a `regex`-flagged token: when `/` is a regex vs division.
  string?: boolean;              // a string-literal token: its delimiters drive editor auto-close/surround.
  // Block-context pattern variant (indentation grammars only): the pattern the lexer uses OUTSIDE
  // flow collections (flowDepth===0), where chars that are flow indicators (`,`/`[`/`]`/`{`/`}`)
  // are ordinary scalar content. The default `pattern` is the flow-restricted form and is what
  // gen-textmate reads, so the highlighter is unaffected; only the PARSER's lexer consults this in block
  // context. (YAML plain scalars: `a,b`/`bla]keks` are one scalar in block, two tokens in flow.)
  blockPattern?: TokenPattern;
  // Block-context ONLY token (indentation grammars only): when set, the lexer matches this token
  // ONLY outside flow collections (flowDepth===0); inside flow its leading indicator is ordinary
  // content. YAML directives (`%YAML`/`%TAG`) are line-structural — a `%` inside `[ ]`/`{ }` is
  // plain scalar content, not a directive (yaml-test-suite UT92 `{ matches\n% : 20 }`). DATA, so
  // the engine stays agnostic (a grammar declaring none is unaffected). Highlight-only generators
  // ignore it (a `%`-led directive in flow is vanishingly rare and the flat TM grammar is unchanged).
  blockOnly?: boolean;
  // Skip tokens only: where the lexer reads the token at all (docs/GRAMMAR.md "Skip tokens of one goal"; grammar-utils.ts
  // tokenGates). `when`: only in a parse whose goal passes the condition; `firstOnLine`: only with nothing but whitespace
  // and skip tokens before it on its line. The highlighters, which know no goal, leave out a token with `when`.
  when?: string;
  firstOnLine?: true;
}

/** The body of a markup declaration (`TokenDecl.declaration`), highlighter data. A quoted run is a string over any number
 *  of lines, with `markup.valueTokens` inside; the declaration's own name has the scope `scopes` gives it (`DOCTYPE`), else
 *  the tag name's. */
export interface DeclarationBody {
  attributes?: true;     // the body is a tag's attributes (`<?xml version="1.0"?>`), and nothing else is drawn
  names?: string;        // the scope of a name in the body; ABSENT: none is drawn
  words?: string[];      // the words that are not names there, each in the scope `scopes` gives it (`SYSTEM`)
  tokens?: string[];     // tokens drawn anywhere in the body (XML's `%name;`)
  // A bracketed part that holds declarations of its own (a DOCTYPE's internal subset): what it holds, token by token,
  // each drawn as it is elsewhere. A held declaration is also drawn on its own (a `.dtd` file is such a part alone).
  subset?: { open: string; close: string; tokens: string[] };
}

/**
 * A highlight-only interpolation region inside a string token (e.g. an env-spec `"…${expr}…"`
 * or `"…$(expr)…"`). The lexer/parser stay token-based — these only tell the highlight
 * generators (TextMate / Monarch / tree-sitter) to re-express the string as nested regions.
 * `begin`/`end` are regex-source fragments; scopes omit the language suffix (generators add it).
 */
export interface StringInterpolation {
  begin: string;          // LITERAL begin delimiter, NOT a regex (e.g. '${'); generators escape it as needed
  end: string;            // LITERAL end delimiter, NOT a regex (e.g. '}')
  beginScope?: string;    // delimiter scope for the opener (without language suffix)
  endScope?: string;      // delimiter scope for the closer (without language suffix)
  contentScope?: string;  // body / container scope (without language suffix)
  include?: string;       // TextMate include inside the body (default '$self')
}

/**
 * The Unicode identifier characters of a language, as two RegExp character classes evaluated
 * with the `u` flag (`\p{…}` properties allowed): `start` begins an identifier, `continue`
 * extends one (a superset of `start`). ECMAScript's are `[$_\p{ID_Start}]` and
 * `[$\u200c\u200d\p{ID_Continue}]`; Python's `[_\p{XID_Start}]` and `[\p{XID_Continue}]`.
 */
export interface IdentifierClasses { start: string; continue: string }

/** Delimiters an interpolated template literal is made of (e.g. JS: `` ` ``, `${`, `}`). */
export interface TemplateDelimiters {
  open: string;        // starts AND ends a template literal (e.g. '`')
  interpOpen: string;  // starts an interpolation hole (e.g. '${')
  interpClose: string; // ends an interpolation hole, also the brace used for nesting depth (e.g. '}')
  // The context equations a hole is parsed under (Grammar.params; ECMAScript's `${ Expression[+In] }`:
  // `{ in: true }`): the parameters it names are set or cleared there, the others copied.
  holeCtx?: Readonly<Record<string, boolean>>;
}

/** When the regex token's `/` is a division operator instead of a regex literal. */
export interface RegexContext {
  divisionAfterTypes: string[]; // token TYPE names after which `/` is division (value-producing tokens; the parsers count the regex token itself without being told)
  divisionAfterTexts: string[]; // token TEXTs after which `/` is division (e.g. ')', 'this', 'true')
  regexAfterTexts: string[];    // keyword TEXTs that (re)enter expression position → `/` is a regex
  // keyword TEXTs that, when they head a parenthesized group `kw ( … )`, make the
  // matching `)` a control-head (not a value) so a following `/` is a regex, not
  // division (e.g. `if (a) /re/.test(x)`). Overrides `)` being in divisionAfterTexts.
  regexAfterParenKeywords?: string[];
  // member-access TEXTs (e.g. '.', '?.'): after one of these, an identifier is a
  // property NAME, not a keyword, so `obj.for(x) / y` is a call + division (the
  // `regexAfterParenKeywords` control-head rule does not apply).
  memberAccessTexts?: string[];
  // postfix-unary operator TEXTs that are AMBIGUOUS with a prefix operator of the
  // same spelling (TS non-null `!`, also logical-not `!`). Such a token is
  // value-producing — so a following `/` is DIVISION and a following template is
  // TAGGED — ONLY when it follows a value (postfix `x!`); when it follows a
  // non-value/expression-start it is the prefix operator (`!x`, `!/re/`), so a `/`
  // right after it is a REGEX. (Unconditional postfix ops like `++`/`--` go in
  // `divisionAfterTexts` instead — a `/` can never directly follow their prefix
  // form, so they need no value-context check.)
  postfixAfterValueTexts?: string[];
}

/** Which language tokenizes a token's CONTENT (`Grammar.embeds`, one list for every embed the
 *  grammar declares). Not syntax: the parser keeps the token opaque; a highlighter hands its content
 *  to another grammar. Each entry is one of three kinds, told by which of `tag` / `when` it has (the
 *  type admits no other combination):
 *   - a RAW-TEXT body (`tag`): `token` is the raw-text token of an element region's `rawText`
 *     declaration, and the entry applies to the body of the elements named in `tag`;
 *   - an ATTRIBUTE VALUE (`when`): `token` is the attribute's value token, and the entry applies
 *     where the attribute name (`when.sibling`) matches `when.text`;
 *   - a token's CONTENT (neither): wherever the token is read, or only inside the rule `within`.
 *  Readers go through src/grammar/embeds.ts. */
export type Embed = RawTextEmbed | AttributeEmbed | ContentEmbed;
/** A raw-text body's embed (`tag`). */
// A value list of `languageWhen.select`: the body a start tag carrying one of `values` has.
export type LanguageSelect = { values: string[]; language: string; markup?: never } | { values: string[]; markup: true; language?: never };
export interface RawTextEmbed {
  token: string;                    // the raw-text token (a token NAME here; a TokenRef in `defineGrammar`)
  // Raw text: the element tag names whose body this is, or '*': ANY element the root's '*' entry
  // (`elements.root.rawText`) makes a block, a tag a named entry gives no language: its `lang`
  // selects one of `lang` (the Vue SFC custom-block convention, `<i18n lang="yaml">`), else the body
  // is `language` (one '*' entry per token has it; without one, the token's own scope). A `lang`
  // value a '*' entry lists wins over a named tag's default (`<script lang="json">`).
  tag: string[] | '*';
  // The body's language when no `lang` value selects one. For a root tag whose body the region reads
  // as MARKUP (`elements.root.rawText` with `unlessAttribute` holding: Vue's `<template>` without
  // `lang`), it is the scope over that body (the TextMate `contentName`; the editor's language there,
  // e.g. `text.html.derivative`), and the body is drawn by this grammar's own patterns, not embedded; so is the body of
  // such a tag whose `lang` value no dialect lists (the region reads it raw, up to the first close tag).
  language?: string;
  // The start tag's `lang="…"` attribute value → the embedded grammar's scope (`{ ts: 'source.ts' }`).
  // The dialects are tried before the default; an unlisted value takes the default. A named tag's dialects may also be
  // listed by a further entry without `language` (`lang` only): its dialects take that entry's `forceClose` (an embedded
  // language that can hold the close mid-line, Vue's `<template lang="pug">`, beside a tag default that must not).
  lang?: Record<string, string>;
  // Raw text, TextMate only: whether the embedded language can swallow the close tag mid-line or
  // leave an open construct at the close that misreads it, i.e. whether the body must FORCE-CLOSE
  // mid-line and FORCE-UNWIND an open embedded region at the close tag. TRUE for `<script>` (JS
  // `//</script>` on one line must still close: tmbundle#85; an unterminated `type T =` must unwind
  // before `</script>` is read as type-args: #5538/#2060): the body uses a `begin/while` open region
  // whose `.*` drops at the first line CONTAINING the close, plus separate close-LINE rules. That
  // `while` drop is what makes a non-first DIALECT's close-line content land on a lang-INDEPENDENT
  // close rule (only the first fires), so a multi-dialect `forceClose` embed cannot keep
  // per-dialect close lines; script accepts this (mid-line force-close is the priority for JS). The verdict is the same
  // whatever the start tag's shape (on one line or across lines). It applies to the entry's `language` and `lang` values.
  // ABSENT is for a well-behaved embed like CSS (no greedy line comment swallows `</style>`,
  // nothing leaves an open construct): the body is a lookahead-`end` region (as the official Vue
  // grammar does), the embed stays active up to `</tag`, so a WITH-CONTENT close line keeps its
  // DIALECT (issue #43). A fact about the embedded language's TextMate grammar, stated where the
  // embed is; the element-region TextMate path does not carry it (refused there).
  forceClose?: boolean;
  // The start-tag attribute that says whether the body is in `language` at all (HTML's `<script type>`): with no such
  // attribute, or with a value in `values`, the body is `language`; with any other value it is in NO language (raw text
  // drawn by no grammar: HTML's data block). `ignoreCase`: the attribute's name and values compare ASCII
  // case-insensitively. The opposite reading of a value not listed from `lang`'s (which selects among languages and gives
  // the default): a tag has one or the other. `select`: further value lists, each selecting another body: `language`, a
  // named language (with the entry's `forceClose`), or `markup: true`, this document's own markup where the element sits
  // (drawn by this grammar's own rules: a template the page reads later, `<script type="text/x-template">`); a value no
  // list names is still the data block.
  // `other`: the scope of the data block (a value no list names), which no grammar reads: HTML's `source.unknown`, as VS
  // Code's HTML grammar names it. ABSENT: the raw token's own scope, or none.
  languageWhen?: { attribute: string; values: string[]; ignoreCase?: boolean; select?: LanguageSelect[]; other?: string };
  when?: never; within?: never; include?: never; scope?: never; valuePatterns?: never; valueScope?: never; head?: never;
}
/** An attribute value's embed (`when`). */
export interface AttributeEmbed {
  token: string;                    // the attribute's value token
  // Attribute value: the token of the same arm that must match `text` (the attribute name). The
  // name ends where an attribute name ends (white space, the assign character, the tag close or
  // the close marker), so `data-on…` does not match `seq('on', …)` at a later position.
  when: { sibling: string; text: TokenPattern };
  language: string;                 // the embedded grammar's scope
  include?: string;                 // what tokenizes it when not the whole `language` (`source.css#rule-list-innards`)
  // Attribute value, TextMate only. ADAPTER onto a foreign grammar's public repository keys: an
  // EXPLICIT list of TextMate patterns that REPLACES `include` inside the value span (the quote
  // bounding is unchanged), for a value that is a small grammar of its own (Vue `generic="…"`: a TS
  // type-PARAMETER list, comments + a variance keyword + types + commas + `=` defaults, mirroring
  // the hand-written `vue-directives-generic-attr` through `source.ts#comment` / `#type` / ...). An entry may be a region
  // (`ValueRegion`): a foreign region restated so that it ends where the value ends (html.ts's `styleValuePatterns`).
  valuePatterns?: ValuePattern[];
  // Attribute value, TextMate only: where the string scope of an unembedded value (`string.quoted.double.<suffix>`) stays.
  // `true`: over the quotes and the embedded content, as VS Code's HTML draws an event handler (`onclick="…"`). `'quotes'`:
  // over the quotes alone, for a content whose punctuation would take a string's colour from it (`style="…"`): its quotes
  // look like those of every other value of the tag. ABSENT: the quotes are punctuation only (a Vue directive's).
  string?: true | 'quotes';
  // Attribute value, TextMate only: the scope over the VALUE, its quotes and its content, as `scope` is over the whole
  // attribute and `language` over the content: Vue's `generic="…"` is `meta.type.parameters.vue`. Beside `string`, it
  // is the outer of the two. Equal to `language`, it puts the content's scope over the quotes too, drawn once (Vue's
  // `style="…"`: `source.css.embedded.html.vue` over the quotes and the CSS). ABSENT: the value has no scope of its own.
  valueScope?: string;
  // The scope over the whole attribute this embed draws (its name, `=` and value), as a rule's `scope` is over the
  // rule's match: html.ts's `style` is `meta.attribute.style` (VS Code's HTML `meta.attribute.style.html`). Declaring
  // it makes the attribute this grammar's own: its name, `=` and quotes end with `markup.language`, not with the
  // inherited `attributeLanguage` (an undeclared one is the markup's ordinary attribute with an embedded value).
  scope?: string;
  // Attribute value, TextMate only: a raw body's `forceClose` for a value over several lines. The embedded grammar can leave
  // a region open at the value's close: the line of the close is then drawn on its own, without the state of the lines
  // before it. ABSENT: it keeps that state, and what is still open there takes the close and the text behind it.
  forceClose?: true;
  tag?: never; lang?: never; languageWhen?: never; within?: never; head?: never;
}
/** A token's content embedded where the token is read (a template directive's value, the inside of a
 *  text token such as `{{ … }}`). The TextMate rule lowering (src/editor/tm-rule-lowering.ts) renders
 *  it in the attributes and text tokens it lowers; no other generator reads it yet. */
export interface ContentEmbed {
  token: string;
  // Only where the token is read inside this rule (some rule on the path from the contributed part
  // down to the token: a value in `Value` inside `Directive` is within 'Directive'); the innermost
  // matching `within` wins over an entry without one. ABSENT: wherever the token is read.
  within?: string;
  language: string;                 // the embedded grammar's scope
  include?: string;                 // what tokenizes the content (`source.ts#expression`); ABSENT: `language`
  scope?: string;                   // the scope over the content; ABSENT: `language`
  // The content is in `language` only when it BEGINS with these pieces, in order, each drawn in its `scope` (a piece
  // without one is matched only); the embed covers what follows them, and a content that does not begin so is the token
  // as without the embed. A convention read in a token's text that the parser does not read (a Vue SFC's root
  // `<!-- @strictTemplates true -->`: `@`, a name, a JSON value). TextMate only, on a markup grammar's top-level
  // comment (its comment token `within` the entry rule); refused elsewhere.
  head?: { pattern: TokenPattern; scope?: string }[];
  // As an attribute value's (`AttrValueEmbed`): the line that holds the token's close delimiter is drawn on its own, so a
  // region the embedded grammar leaves open (`const a =` before the closing quote) ends with the value. Needs a token
  // written open, body, close.
  forceClose?: true;
  tag?: never; when?: never; lang?: never; languageWhen?: never; valuePatterns?: never; valueScope?: never;
}

/**
 * Element regions inside a token-stream grammar (JSX): markup elements entered from code
 * (docs/REGIONS.md). Entry is DERIVED from the grammar (`tagOpenOnlyOpensTags` in
 * grammar-analysis.ts): when the grammar uses `tagOpen` only to open tags, every `tagOpen` in
 * code opens an element; otherwise (JS / TS, where `<` is also an operator) only one where an
 * operand may start (the regex-literal position of `prevIsValue`). In a tag the ordinary tokens
 * are lexed (no regex), `closeMarker`+`tagClose` is
 * the `selfClose` token, `hole.open` opens a code region up to its matching `hole.close`, and
 * `tagClose` ends the tag. After an open tag come the children: with a `text` token they are
 * TEXT, one `text` token per run of characters its pattern admits (the run stops at the first
 * character the pattern excludes); without one they are CODE, lexed by the ordinary scan. In
 * both, `tagOpen`+`closeMarker` is the `closeTag` token, another `tagOpen` opens a nested
 * element, `hole.open` a code region. The region's token types exist only inside it (they are
 * not scanned elsewhere), so `</` and `/>` are tokens only where an element says so.
 * Entry is LEXER-LOCAL: the lexer stays a pure function of the text. The region shares the
 * template literal's hole stack (one frame stack, one depth record per token), so a windowed
 * relex restarts and resyncs only outside every region, as it does outside every template.
 * ABSENT → the emitted lexer is byte-identical to a grammar without it.
 */
export interface ElementRegion {
  // ROOT: the file itself is this region's children, in a frame that never pops (HTML: the whole
  // document is text, elements and comments). ABSENT → the region is entered from code. A root
  // region's tags are not code: a `tagOpen` in a tag is lexed by the ordinary scan (no tag type
  // arguments, no element as an attribute value), and its non-skip text tokens are lexed only in
  // the children. Every lexer (the interpreter's and the portable ones) runs a root region.
  // TRANSITION (docs/REGIONS.md "Root region"): the markup-mode generators (TextMate, Monarch,
  // tree-sitter, language configuration) read the same declaration through `markupOf`
  // (src/grammar/markup-view.ts). Exit: landing 7 (the region generators render a root region).
  entry?: 'root';
  tagOpen: string;       // opens a tag (e.g. '<')
  tagClose: string;      // ends a tag (e.g. '>')
  closeMarker: string;   // after `tagOpen`: a close tag; before `tagClose`: a self-close (e.g. '/')
  text?: string;         // token TYPE of a children text run; its pattern must be a run of a character class. ABSENT → the children are code
  closeTag?: string;     // token TYPE of `tagOpen`+`closeMarker` in children. ABSENT → the two literals, two tokens (a root region only)
  selfClose?: string;    // token TYPE of `closeMarker`+`tagClose` in a tag. ABSENT → no self-close token: the two are lexed apart (a root region only)
  hole?: { open: string; close: string };  // a code region inside a tag or the children (e.g. '{' '}'). ABSENT → none (a root region only)
  // The TAG-NAME state: right after `tagOpen` (or the close tag's `tagOpen closeMarker`, and any
  // further `closeMarker`s) this token TYPE alone is tried, by its own pattern; it is lexed nowhere
  // else (a region token, not the ordinary scan's). Where it does not match right there (a blank,
  // a unit no name begins with) the tag has no name and goes on as anywhere in a tag. The void and
  // raw-text tests read it. ABSENT → no name position (tag tokens everywhere).
  // In a region entered from code it is the RULE of an element's name (JSX `a`, `a.b`, `a:b`, `a-b`), which only the
  // parser reads: the end tag of the one arm `tagOpen NAME … tagClose content* closeTag NAME tagClose` has to spell the
  // start tag's name, token by token (blanks and comments between them do not count). Refused where no arm, or more
  // than one, has that shape. ABSENT there → the names of an element's tags are not compared.
  tagName?: string;
  // The names of elements are compared in any case (toLowerCase): an end tag closes the start tag of its name (HTML
  // `<div></DIV>`), and `markup.optionalEndTags` finds a name in its lists. A root region's fact. ABSENT → exactly
  // (XML, JSX). `voidTags` and `rawText` declare theirs apart: Vue closes
  // `<Foo>` with `</foo>`, yet its `<Input>` is no void element.
  ignoreNameCase?: true;
  // VOID elements: in an OPEN tag a `tagName` token whose text is one of `tags` (ASCII
  // case-insensitively under `ignoreCase`) is of type `token` instead (HTML `<br>`): the
  // parser's void arm matches it by type. Needs `tagName`.
  voidTags?: { tags: string[]; token: string; ignoreCase?: boolean };
  // Token TYPES lexed only inside a tag (open or close tag, outside its holes), tried in order
  // before the ordinary scan there (after its whitespace) and nowhere else: e.g. an attribute
  // string with no escapes (`b="\"`). An entry `{ token, after }` is tried only right after the
  // literal `after` (HTML's unquoted attribute value after `=`). With `inner` it is tried only right
  // after a one-unit literal that is INSIDE a name: the token before the literal touches it and is no
  // tagOpen, closeMarker or attribute assign, nor a value (a tag token tried after the assign: `a="1".x`)
  // (Vue's modifier: in `:a.b[c.d]` and `:a'.b` the text after each inner `.` up to the next one, where
  // `.a` at a name's start or after a value is an argument). A region whose attribute quotes delimit a
  // token that is not tried after the assign is refused with it.
  tagTokens?: (string | { token: string; after: string; inner?: true })[];
  // RAW-TEXT elements (`<style>`, `<script>`): when an open tag whose NAME is one of `tags` ends,
  // its whole body up to `tagOpen + closeMarker + name` is ONE `token` (none when the body is
  // empty; to the end of the file when no close tag follows), and the close tag is lexed as
  // usual. `ignoreCase`: the name and the close tag match case-insensitively (HTML `<SCRIPT>`).
  // Which language tokenizes the body is not declared here: `Grammar.embeds` (an entry with `tag`).
  //   unlessBodyStarts — the body is NOT raw when this pattern matches at its start (the unit after
  //   the open tag's `tagClose`): the element then has ordinary children. E.g. a `<style>` whose
  //   first non-blank character is the hole opener holds an expression, not CSS.
  //   ignoreSelfClose — a `closeMarker` right before such an open tag's `tagClose` is no token:
  //   the tag opens the raw body (HTML: a non-void element's self-closing flag is ignored, so
  //   `<script/>` opens script data).
  rawText?: { tags: string[]; token: string; ignoreCase?: boolean; unlessBodyStarts?: TokenPattern; ignoreSelfClose?: boolean }[];
  // The ROOT's own lists (a root region only): what differs for a tag opened while no element is
  // open. ABSENT → the root's tags are lexed as every other tag.
  //   rawText — replaces `rawText` for such a tag (Vue SFC: every top-level block is raw text but
  //   a markup `<template>`). The FIRST entry whose `tags` hold the tag's name (exactly; '*' holds
  //   every name) decides: its body is one `token` up to tagOpen + closeMarker + the name (or the
  //   end), unless the tag is self-closed (a closeMarker right before its tagClose) or
  //   `unlessAttribute` holds. The lexer then counts the open elements (an open tag that is
  //   neither void nor self-closed opens one, a close tag closes one), so the declaration is
  //   refused beside `markup.optionalEndTags` (an element closed by omission is not countable).
  //   unlessAttribute — the body is ordinary children when every attribute `name` of the tag has
  //   one of `values`, or the tag has none and `values` holds null. An attribute `name` is a token
  //   of that text that does not touch the token before it and is followed by the attribute
  //   assign `=` (its value: the token after the `=`, its text without one pair of the region's
  //   `attributeQuotes` around it), by a token it does not touch, or by the closeMarker / tagClose
  //   (no value: null). So `values` holds one entry per meaning: [null, '', 'html'].
  //   highlight.tagName — replaces `highlight.tagName` for such a tag (Vue SFC: a block's name scope holds the
  //   block's name, `entity.name.tag.script`, while a tag in the template is HTML's). Highlighter data. The flat
  //   TextMate grammar tells a root tag from a nested one only when every root tag opens a block: it needs a
  //   `rawText` entry with `tags: '*'`.
  root?: { rawText?: RootRawText[]; highlight?: Pick<ElementHighlight, 'tagName'> };
  // INERT elements (a root region only): an element whose start tag carries the attribute `inert.attributeName` is
  // the plain markup the region is written in, not this grammar's (Vue's `v-pre`). See `InertElement`.
  inert?: InertElement;
  // The characters that quote an attribute value (`"`, `'`): a quoted value means its text without
  // them (the root's attribute condition; the markup highlighters' value strings).
  attributeQuotes?: string[];
  // TAG START: a `tagOpen` opens a tag (open or close) only when the unit right after it is one
  // of this one-unit class; any other `tagOpen` is not a tag: in the children it is TEXT (the text
  // run goes on over it), in code it is lexed by the ordinary scan. ABSENT → every `tagOpen`
  // opens a tag. (`MarkupConfig.tagOpenAfter` is the same fact for a markup file.)
  tagStart?: TokenPattern;
  // TEXT TOKENS: token TYPES tried, in order, in the children before the text run (needs `text`),
  // e.g. comments in text. A text run stops where one of them matches: at the run's first unit
  // always; further in the run only right after a unit of its `after` class, when it has one
  // (`a//b` is text, `a //b` a comment). They keep their ordinary meaning in code.
  textTokens?: { token: string; after?: TokenPattern }[];
  // A `tagOpen` at an operand position that begins a TYPE-PARAMETER list, not an element:
  //   head      — the characters right after `tagOpen` (e.g. `T,` / `T extends U`): never an element;
  //   signature — a list followed by the bracket group `open … close` (`<T>(x: T) => T`, `<T>(x): T`), where a
  //               type or a member stands: only the parser knows. The lexer opens an element and, where the text after
  //               a tag `<Name>` begins with the bracket, guesses (lex-family.ts EL_GUESS_FN): code when what follows
  //               the closer is one of `then`, or what follows the opener is `certain`, or, where neither
  //               the closer nor a close tag stands in the stretch the guess reads, `unclosed`. `begin` is what a parameter
  //               list can begin with: a text that begins with none is never a list. The guess costs a wrong text
  //               time, never its reading: the parser demands the form it reads (docs/REGIONS.md).
  typeParameters?: { head?: TokenPattern; signature?: { open: string; close: string; then: string[]; begin: TokenPattern; certain: TokenPattern; unclosed: TokenPattern } };
  // The region's NAME: the prefix of the editor generators' own names for it (TextMate repository
  // keys `<name>-element`, …). Absent → the grammar's name. The lexer does not read it.
  name?: string;
  // HIGHLIGHTER DATA (the lexer does not read it): scopes a dialect gives its elements beyond
  // what the rules say. A dialect that declares none gets none (no built-in default).
  highlight?: ElementHighlight;
}

/** One entry of a root region's own raw-text list (`ElementRegion.root.rawText`). */
export interface RootRawText {
  tags: string[] | '*';
  token: string;
  unlessAttribute?: { name: string; values: (string | null)[] };
}

/** An element made inert by one of its attributes (`ElementRegion.inert`; Vue's `v-pre`, @vue/compiler-core 3.5):
 *  the element is not this grammar's construct but the plain markup it is written in. Every attribute of its start tag
 *  (before the one that makes it inert too) and of every tag in its subtree is an attribute of `attributeRule`, and
 *  the children of its subtree hold `textTokens` instead of the region's (no `{{ }}`). Every element in it is a plain
 *  element (a component's name is a tag name). It ends at its own close tag: the open elements are counted, nested
 *  ones of the same name included. A void or self-closed one is its start tag alone; a raw-text one is not made inert
 *  (its body is raw text anyway). Outside it the region is read as before.
 *  The interpreter's lexer runs it (markup-view.ts inertPlanOf; docs/REGIONS.md "Inert elements") and the TextMate
 *  generator renders it; the portable lexers, Monarch and tree-sitter still refuse it by name (docs/REGIONS.md "Owed"),
 *  so no target reads an inert element as the grammar's own. */
export interface InertElement {
  // The attribute: one whose whole NAME this pattern matches (`v-pre`, `v-pre.x`); an attribute name runs to the
  // region's blank, close marker, tag close or attribute assign.
  attributeName: TokenPattern;
  // The rule (its name in the grammar's `rules`) that reads one attribute of an inert element's tags. For a parser
  // it must be an alternative of the rule that reads a tag's attribute, and read at least one token no other rule
  // reads (its attribute-name token): that token is lexed in a tag of an inert element and nowhere else, so the
  // token kinds choose the alternative and the parser keeps no inert state. Written FIRST among the alternatives
  // when a name of its token can be a keyword of the others (`v-if`).
  attributeRule: string;
  // The region's text tokens inside an inert element (`ElementRegion.textTokens` there).
  textTokens: { token: string }[];
  // HIGHLIGHTER DATA (the lexer does not read it): `scope` is drawn over the element, start tag to close tag. An
  // injection grammar that contributes `{ inert: true }` opens the element in its hosts, and every injection grammar
  // of the grammar is off inside it (its selector excludes the scope).
  highlight?: { scope: string };
}

/** Scopes of an element region's highlighting (docs/REGIONS.md, "What the generators need").
 *  Each `match` is a pattern over the text, in the grammar's own pattern language. */
export interface ElementHighlight {
  // A tag name's scope: the first entry whose `match` matches at the name's start wins (an entry
  // without `match` takes every name); the name's extent is the tag-name rule's. A name no entry
  // takes is `entity.name.tag` (or the `contextualScopes` scope declared for the tag-name rule).
  // `withName`: the scope is followed by the tag's own name, as written (`entity.name.tag` → `entity.name.tag.script`),
  // so a theme can select one tag. Only a markup grammar's TextMate grammar draws it so far.
  // In a markup grammar (a root region), a tag whose name an entry takes is the grammar's own tag: all its scopes (the
  // name, the tag punctuation) end with the grammar's language (`markup.language`); a tag no entry takes is the
  // markup's, `entity.name.tag`, and inside a root tag's markup body its scopes end with `markup.attributeLanguage`
  // (Vue's `<template>` body: a component is Vue's, `<div>` is HTML's).
  tagName?: { match?: TokenPattern; scope: string; withName?: true }[];
  // Scope-only patterns inside the children's text run (the lexer does not tokenize them, e.g. an
  // `&entity;`). `delimiters`: a scope for the pattern's leading and trailing literal. `inStrings`: the tag's quoted
  // values hold it too (JSX reads `title="a&amp;b"` as it reads its text).
  text?: { match: TokenPattern; scope: string; delimiters?: string; inStrings?: boolean }[];
  // A scope over an element's children (the TextMate `contentName` of the children region).
  childrenScope?: string;
  // A literal of a tag or attribute name shape that splits the name into a PREFIX and the name
  // (an XML namespace, `svg:rect`): `scope` is the joiner's own, and the prefix takes the name's
  // scope with `.${prefix}` appended. Without a declaration a joiner joins within one name (a
  // joiner that is one of the grammar's `memberAccessTexts` is a member accessor instead).
  // At most one entry, and its `text` must be a joiner of the tag-name or the attribute rule.
  nameJoiners?: { text: string; scope: string; prefix: string }[];
}

/**
 * The MARKUP VIEW of a markup file (HTML): the shape the
 * markup-mode generators (TextMate, Monarch, tree-sitter, language configuration) read. No grammar
 * declares it: `markupOf` (src/grammar/markup-view.ts) derives it from the grammar's root element
 * region (`elements` with `entry: 'root'`, every lexing fact) and its `markup` facts (highlight and
 * parser facts, `MarkupFacts`). The interpreter's lexer runs the root region itself.
 * TRANSITION: exit landing 7 (the region
 * generators render a root region); the view goes with the last reader.
 */
export interface MarkupConfig {
  textToken: string;   // token TYPE emitted for a run of text between tags
  tagOpen: string;     // opens a tag and ends a text run (e.g. '<')
  tagClose: string;    // closes a tag → return to text/raw-text (e.g. '>')
  closeMarker?: string; // marks a close tag when it directly follows tagOpen (e.g. '/' in '</'); such a tag never opens raw text
  // What CHAR (right after `tagOpen`) actually opens a tag — a regex char-class BODY (the part
  // inside `[…]`), e.g. HTML's WHATWG tag-open state `'a-zA-Z/!?'`. A `tagOpen` NOT followed by
  // such a char is a literal text character, not a tag start: `<p>a < b</p>` → the `<` is text
  // (parse5 agrees), so the text run keeps going instead of ending and throwing on a non-tag `<`.
  // Pure DATA (every markup language declares its own opener set). ABSENT → legacy behaviour:
  // every `tagOpen` ends the text run and opens a tag (a bare `<` then errors downstream).
  tagOpenAfter?: string;
  // Attribute syntax (the host markup's `name="value"`): the name/value separator and the
  // quote characters. Kept as DATA so the markup + injection emitters bake in no HTML-specific
  // assumption (the same reason tagOpen/tagClose are data). Default to the near-universal `=`
  // and `" '`; a grammar declares them (see html.ts) and the injection layer reads them too.
  attributeAssign?: string;    // e.g. '='
  attributeQuotes?: string[];  // e.g. ['"', "'"]
  // The language whose ATTRIBUTE syntax this is, as the suffix of the attribute scopes the highlighter
  // emits (`entity.other.attribute-name.<x>`, `punctuation.separator.key-value.<x>`, the quote punctuation,
  // `string.quoted.double.<x>` / `string.unquoted.<x>`; themes colour HTML attribute values by these
  // `.html` names). A dialect built on another markup's config inherits it (Vue's block tags carry HTML
  // attributes). The same language ends the scopes of the tags, comments and entities inside a root
  // tag's MARKUP body (`rootRawText` with `unlessAttribute`: Vue's `<template>` body is HTML's
  // elements, `entity.name.tag.html`), while the root's own tags, and a body tag an `elements.highlight.tagName`
  // entry takes (the grammar's own: a Vue component), end with `language`.
  // It differs from `language` only for a dialect: the inherited markup's syntax keeps that markup's suffix.
  // An attribute embed that declares its `scope` is the grammar's own: its attribute's scopes end with `language`.
  // ABSENT → `language`.
  attributeLanguage?: string;
  // The language suffix of this grammar's own scopes (every scope the TextMate generators derive or read from a
  // declaration ends with it: the root's tags, the grammar's own attribute syntax, the parts its injections
  // contribute). The TextMate convention is the language's, not a formula: html's is `html` (scopeName
  // text.html.basic), Vue's hand-written grammar's `html.vue` (text.html.vue). ABSENT → the grammar's name.
  language?: string;
  // Token TYPE the lexer emits for an UNQUOTED attribute value (HTML `href=foo`, `colspan=2`).
  // When declared, the lexer SCANS the whole value as one token the moment it sits right after an
  // `attributeAssign` (and the next char is not a quote) — stopping only at whitespace or `tagClose`,
  // exactly the WHATWG unquoted-value state. This is what lets a value contain `/` (URLs / paths:
  // `href=https://x/`, `href=/css/app.css`): once a value is being read, `/` is a value char, so the
  // `/>` self-close marker stays punctuation ONLY where no value is being read (after the tag name,
  // after whitespace, or after a completed attribute). Scanning the value whole also sidesteps the
  // declaration-order token race (the identifier token would otherwise grab `https:` and stop at the
  // first `/`). ABSENT → values are tokenized by the ordinary matchers (legacy behaviour).
  unquotedValueToken?: string;
  // Token TYPE of an ATTRIBUTE NAME, when it differs from the tag name (HTML: an attribute name is
  // any run of characters other than whitespace, quotes, `<`, `>`, `/`, `=` and NUL — `@click`,
  // `:x`, `[p]`, `#r` — while a tag name starts with a letter). The lexer matches this token, by its
  // own pattern, at every tag-mode position after the tag name (and only there, so it never races
  // the tag name); the highlighters scope its pattern as the attribute name. ABSENT → a tag's
  // attributes are the grammar's rules over the ordinary scan (several tokens and literals: a template
  // directive `@update:show.once`); the parsers take them, while the markup renderers (TextMate,
  // Monarch, tree-sitter) refuse the grammar until attributes are derived from the rules.
  attributeNameToken?: string;
  // Elements whose content is raw (CDATA-like): after the start tag's `tagClose`, everything up to
  // the matching `tagOpen+closeMarker+name` is one `token`. The language of a body is the grammar's
  // `embeds` (an entry with `tag`); without one the body is scoped by `token`. `ignoreCase: false`: the
  // names match exactly (Vue: `<Textarea>` is a component); `ignoreSelfClose: false`: a self-closed tag
  // opens no raw body. ABSENT → HTML's (case-insensitive names, the self-closing flag ignored).
  rawText?: { tags: string[]; token: string; ignoreCase?: false; ignoreSelfClose?: false };
  // The root's own raw-text list (`ElementRegion.root.rawText`): a tag opened at the top level is
  // decided by it (`'*'`: any name; `unlessAttribute`: a markup body when the attribute condition holds).
  rootRawText?: RootRawText[];
  // The tag-name scopes (`ElementRegion.highlight.tagName`) and the root's own (`root.highlight.tagName`).
  tagNames?: NonNullable<ElementHighlight['tagName']>;
  rootTagNames?: NonNullable<ElementHighlight['tagName']>;
  comment?: { open: string; close: string; token: string }; // e.g. `<!--` … `-->`
  // The text tokens that are markup declarations (TokenDecl.declaration), with their pieces: `<!` + `doctype` … `>`.
  // `body`: what a declaration's body holds when it is not HTML's (`DeclarationBody`).
  // The ones a `subset` holds follow the ones the lexer reads.
  declarations?: { token: string; open: string; name: TokenPattern; close: string; scope?: string; body?: DeclarationBody }[];
  // The text tokens that are also read inside a quoted attribute value, drawn there as in text (XML: a reference `&a;`).
  // Where the names of the references are a table (HTML), `entity` draws them instead.
  valueTokens?: string[];
  // Void elements (`<br>`, `<img>`, `<meta>`, …) — no children, no close tag. The
  // lexer RETAGS an OPEN void-tag name from the identifier token to `voidNameToken`,
  // so the parser's void-element branch matches it by token type and never tries to
  // parse children / a close tag (which would otherwise swallow following siblings).
  // Keeps the generic parser name-blind: the void set is pure data, applied in the lexer.
  voidTags?: string[];
  voidNameToken?: string;
  // The void names are compared exactly (ElementRegion.voidTags.ignoreCase false: Vue's `<Input>` is
  // no `<input>`); absent, case-insensitively. A consumer that cannot draw exact names (tree-sitter) refuses it.
  voidTagsExact?: true;
  // Elements whose END tag is OPTIONAL (HTML's omittable end tags: `<li>` closes at the
  // next `<li>`, `<p>` at the next block element, `<tr>`/`<td>` at the next row/cell, …).
  // Each entry maps an element NAME → the set of sibling START-tag names that implicitly
  // CLOSE it (the WHATWG "optional tag" follow set). Such an element's content `many(Node)`
  // STOPS when the next start tag is one of these triggers, and its close tag is OPTIONAL
  // (it may be omitted entirely — closed by a trigger sibling OR by any ancestor end tag,
  // the latter handled for free because content already stops at any `</`). Pure DATA, so
  // the engine stays name-blind: the parser recognises the container element arm STRUCTURALLY
  // (from tagOpen/tagClose/closeMarker + the name token) and consults this map by the captured
  // open-tag name. Highlight-only generators IGNORE it (a flat per-tag TM grammar does not
  // model element containment, so the derived TextMate/Monarch/tree-sitter output is unchanged);
  // it is purely a PARSER concern. ABSENT → every element requires an explicit close (B-lite).
  optionalEndTags?: Record<string, string[]>;
  // The root region's inert elements (`ElementRegion.inert`).
  inert?: InertElement;
  innerTagTokens?: string[];   // the tag tokens tried only after a literal inside a name (ElementRegion.tagTokens `inner`): read by the lexers and the rule lowering

  // Character entities in text (HTML: `&amp;`, `&#169;`, `&#xAB;`). When declared, a run
  // of text is no longer one opaque blob in the highlighter: an entity is lifted out and
  // scoped on its own (the official HTML grammar does the same — see textmate/html.tmbundle#81).
  // Pure DATA (the prefix char, the `;` terminator, and the scope names), so the emitter bakes
  // in no HTML-specific assumption — a different markup language declares its own. ABSENT →
  // text stays one blob (current behaviour). Highlight-only: the parser still emits one text
  // token (an entity is ordinary text to the grammar), so conformance is unchanged.
  entity?: MarkupEntity;
  // Text tokens of the root region besides the comment (a template language's `{{ … }}`): the
  // TextMate grammar draws them through the rule lowering (src/editor/tm-rule-lowering.ts); Monarch
  // and tree-sitter refuse a markup grammar that has them.
  textTokens?: string[];
}

/** What a markup grammar declares beside its root region (`elements` with `entry: 'root'`, which
 *  holds every lexing fact): highlight and parser facts. `markupOf` (src/grammar/markup-view.ts)
 *  derives the whole `MarkupConfig` view from the two. */
export type MarkupFacts = Pick<MarkupConfig, 'language' | 'attributeLanguage' | 'entity' | 'optionalEndTags' | 'valueTokens'>;

/** Character entities in markup text (HTML `&amp;` / `&#169;` / `&#xAB;`). All DATA, so the
 *  emitter hardcodes nothing HTML-specific. `prefix`+`terminator` delimit an entity; `numericMarker`
 *  introduces a numeric reference, `hexMarker` (after it) a hex one. The scope names follow the
 *  official HTML grammar's: named/numeric entity bodies and the prefix/terminator punctuation. */
export interface MarkupEntity {
  prefix: string;            // starts an entity reference (e.g. '&')
  terminator: string;        // ends it (e.g. ';')
  // The language's table of names: `prefix name terminator` is a reference only for a name listed here (HTML's
  // 2,231-entry table); any other `&word;` is text. Several references may share a prefix: a match is the longest.
  names: string[];
  /** Set where `names` is a table of others whose licence goes with every copy: the notice the generated TextMate grammars carry. */
  notice?: 'html-character-names';
  // Names that are references without the terminator too (HTML's 106 legacy names: `&amp`, `&not` in `&noti;`), the
  // longest such name at the prefix; in an attribute value not when the next text matches `notBeforeInValue` (HTML:
  // `=` or an ASCII alphanumeric, so `href="?a=1&copy=2"` keeps `&copy` as text). ABSENT → every reference ends with
  // the terminator.
  unterminated?: { names: string[]; notBeforeInValue: TokenPattern };
  // The raw-text elements whose body holds references too, in lower case (HTML's title and textarea: "escapable raw
  // text"; a script's body holds none). ABSENT → no raw-text body does.
  rawText?: string[];
  numericMarker: string;     // marks a numeric reference after the prefix (e.g. '#' → `&#169;`)
  hexMarker: string;         // marks a hex numeric reference after numericMarker (e.g. 'x' → `&#xAB;`); case-insensitive
  namedScope: string;        // scope for a named entity body, e.g. constant.character.entity.named.html
  numericScope: string;      // scope for a numeric entity body, e.g. constant.character.entity.html
  punctuationScope: string;  // scope for the prefix/terminator punctuation, e.g. punctuation.definition.entity.html
}

/** One injectionSelector clause: a host scope plus the scopes that disqualify it, e.g.
 *  `{scope:'text.pug', excludes:['comment','string.comment']}` → `L:text.pug -comment -string.comment`.
 *  The generator appends the scopes of the embeds the injection opens (so it cannot re-fire inside
 *  a value it embedded — the #5722 guard). */
export interface InjectClause { scope: string; excludes?: string[] }

/** A small TextMate-rule fragment a grammar may inline as DATA — either a reuse `include` of an
 *  existing internal repository key, or an inline `match` with a scope `name` (e.g. an attribute
 *  value sub-pattern; see `Embed.valuePatterns`). gen-textmate passes it through
 *  verbatim, so it stays language-agnostic (the engine never inspects the strings). */
export interface RepoAlias {
  include?: string;   // e.g. '#type-inner'  (reuse an existing internal key)
  name?: string;      // scope for an inline match
  match?: string;     // inline pattern
}

/** An attribute value's pattern (`AttributeEmbed.valuePatterns`): a reuse / inline match, or a region. */
export type ValuePattern = RepoAlias | ValueRegion;
/** A TextMate begin / end region inside an attribute value, passed through as data. `endsWithValue`: the region ends,
 *  at the latest, where the value ends (its close delimiter), whatever its own `end` says: the fact that an embedded
 *  language's construct does not outlive the attribute that holds it, though its own grammar would read the value's
 *  close as its content (CSS's property value reads `"` as a CSS string). The lowering ends it there and, on the line
 *  that holds the close, draws its text up to the close confined to that text, unless its own `end` comes first. */
export interface ValueRegion {
  begin: string;
  end: string;
  beginCaptures?: Record<string, { name: string }>;
  endCaptures?: Record<string, { name: string }>;
  name?: string;
  contentName?: string;
  patterns?: ValuePattern[];
  endsWithValue?: true;
}

/**
 * Opt-in indentation-sensitive tokenization (YAML / Python-like). When a grammar declares
 * `indent`, the lexer tracks an indentation STACK and, at each block-context line start,
 * emits INDENT / DEDENT / NEWLINE tokens by comparing the line's leading-space column to the
 * stack top (deeper → INDENT + push; shallower → DEDENT per popped level; equal → NEWLINE
 * sibling-separator). Indentation is SUSPENDED inside flow delimiters (`[ ] { }`) — newlines
 * there are insignificant — via a flow-depth counter. A template literal's hole (`${ … }`) suspends it too: a line break
 * in it is white space (tokens marked `blockOnly` are read there as on the line the template stands on). Blank lines and comment-only lines do
 * not affect indentation. The three tokens are emitted by the engine (not matched by a
 * regex), exactly like markup's text token, so the grammar declares them with placeholder
 * patterns and names them here. ABSENT for token-stream languages → tokenization is
 * byte-identical (the whole mechanism is dormant, like `markup`).
 */
export interface IndentConfig {
  indentToken: string;    // token TYPE emitted when a line's column exceeds the stack top
  dedentToken: string;    // token TYPE emitted (once per popped level) when it drops below
  newlineToken: string;   // token TYPE emitted at a same-column line boundary (sibling separator)
  flowOpen?: string[];    // punctuation that suspends indentation while open (e.g. ['[', '{'])
  flowClose?: string[];   // matching closers (e.g. [']', '}'])
  // Per-collection SCOPES for the flow structural punctuation, keyed by the OPEN bracket. The flow
  // region the highlighter derives (gen-textmate §2c) otherwise paints every `{ } [ ] ,` as a generic
  // `punctuation.${lang}` — graded only at the FAMILY tier. Declaring a `begin`/`end`/`separator`
  // scope here lets the open/close brackets and the in-collection comma carry the SPECIFIC
  // convention (a `{…}` is a "mapping", a `[…]` a "sequence" — language-FLAVOURED names that must
  // come from the grammar, not the neutral engine). `keyValue` (optional) re-scopes the `:`
  // key/value separator inside a flow mapping, and `explicitKey` the `?` explicit-key indicator.
  // Scope strings are WITHOUT the trailing `.${lang}` segment (gen-textmate appends it, like
  // `blockScalar.indicatorScope`). Absent → the generic `punctuation.${lang}` (legacy). A bracket
  // pair with no entry in `byOpen` likewise falls back to the generic scope, so partial
  // declarations are safe. (e.g. YAML: `{` → punctuation.definition.mapping.begin, `}` → …end,
  // `,` in `{…}` → punctuation.separator.mapping; `[` → …sequence.begin, etc.)
  flowScopes?: {
    byOpen: Record<string, { begin: string; end: string; separator: string }>;
    keyValue?: string;     // the flow-mapping `:` key/value separator (e.g. punctuation.separator.key-value)
    explicitKey?: string;  // the flow `?` explicit-key indicator (e.g. punctuation.definition.key-value)
  };
  comment?: string;       // line-comment introducer ignored for indentation (e.g. '#')
  // The mapping KEY/VALUE separator literal (YAML `:`). The ONE source of truth for "what glyph
  // separates a mapping key from its value": BOTH the lexer's key-line sniffs (the plain-scalar fold,
  // `startsBlockStructuralNode`, the compact-key pairing) AND the derived highlighter's multi-line
  // plain-scalar fold regions (gen-textmate §2a′/§2a″) recognise a `key:`-led line as STRUCTURAL from this
  // field — so parser and highlighter agree for ANY separator. Declared here (not hardcoded) so the
  // region code stays data-driven. Absent → defaults to ':'.
  keyValueSeparator?: string;
  // Block scalars (YAML `|` / `>`): when the rest of a line is an introducer + indicators, the
  // following more-indented lines are verbatim content emitted as ONE token (like raw-text, but
  // bounded by indentation rather than a close tag). `introducers` are the leading chars (['|','>']).
  // `documentMarkers` (e.g. ['---','...']) are col-0 strings that ALWAYS terminate a block scalar
  // (a doc boundary outranks indentation). The content is indented more than the node that holds the
  // scalar; a document's own node is held by none, so its content may sit at column 0.
  // `indicatorScope` (optional) re-scopes just the `|`/`>`(+chomping/indent) introducer — a structural
  // control sigil, not content; absent → the block-scalar token's own scope (introducer reads as the
  // body string). The body always keeps the token scope; only the introducer capture is re-scoped.
  blockScalar?: { introducers: string[]; token: string; documentMarkers?: string[]; indicatorScope?: string };
  // Flow `:` key-separator carve-out MEMBERSHIP: token TYPES after which a `:` glued inside a flow
  // collection is the `key: value` SEPARATOR (forced `:` punctuation), never the start of a `:`-led
  // plain scalar. A quoted scalar / flow-close can never run past its closer, so a `:` immediately
  // after one is unambiguously the separator (YAML: the quoted-key tokens). This is an EXPLICIT,
  // mode-neutral list — the carve-out is OFF unless a token is named here. (Was derived from the
  // `string` flag, which silently enlisted every string-region token; an indentation grammar with
  // `:name`-shaped tokens after values keeps `string: true` for region scoping / auto-close
  // derivation WITHOUT being dragged into separator emission.) Flow-CLOSE delimiters (`flowClose`)
  // are always part of the carve-out — a `:` after `]`/`}` is structurally the separator regardless.
  // Absent / empty → no carve-out (the `:` lexes normally). The separator glyph itself is
  // `keyValueSeparator`. yaml-test-suite 5MUD / 5T43 / 9MMW / C2DT / K3WX.
  flowSeparatorAfterTokens?: string[];
  // Plain-scalar CONTINUATION fold MEMBERSHIP: the token TYPES that participate in YAML's plain-scalar
  // folding — a line right after one of these LEAF scalars, indented more than the node that holds the scalar (or an adjacent
  // one inside a flow collection), is a CONTINUATION of that scalar whatever it begins with, not a new node, unless a key
  // separator stands in it. Drives the block-context fold (each such line one token, after an INDENT or a NEWLINE), the flow illegal-head continuation, and the flow multi-line
  // merge post-pass. The LAST-named token is the generic catch-all used as the emitted CONTINUATION
  // token type and whose `pattern` matches a folded body (declaration order is specific-before-general,
  // so the broadest plain is last). This is an EXPLICIT, mode-neutral list — folding is OFF unless a
  // token is named here. (Was derived from `blockPattern`, which gave YAML plain-scalar folding to ANY
  // block-pattern token; an indentation grammar can now carry a `blockPattern` token WITHOUT inheriting
  // the fold.) Absent / empty → no folding. yaml-test-suite 3MYT / A2M4 / AB8U / FBC9 / JTV5 / UT92.
  foldTokens?: string[];
  // A comment introducer immediately followed by this string is NOT a comment line — it falls
  // through to ordinary tokenization (e.g. comment '//' + commentExcept '!' → `//!` doc-comment
  // lines lex as real tokens and stay visible to the indent stack, while `//` lines vanish).
  commentExcept?: string;
  // Raw content blocks: a line-TRAILING introducer (`tag:mode` at end of line, or a bare `:mode`
  // at the line lead) captures all following more-indented lines as ONE verbatim token — the
  // analogue of `blockScalar` for languages whose raw regions are introduced from the END of a
  // line (Pug-style filters/content modes) rather than by a leading `|`/`>`. `signature` is a
  // sticky-regex SOURCE matched at the introducer char through end-of-line (default
  // `:(?:[A-Za-z][A-Za-z0-9-]*)?[ \t]*(?:\r?\n|$)`); `introChar` is its first char (a cheap
  // pre-filter, default ':'). The introducer must be GLUED to the line's content (no top-level
  // whitespace before it — whitespace inside balanced parens/quotes is fine) or sit at line lead.
  // A raw block is content: the line after one that begins the text has its NEWLINE, as after any line.
  rawBlock?: { token: string; signature?: string; introChar?: string };
  // Compact-notation indicators (YAML `-` / `?`): a block entry indicator whose nested node begins
  // INLINE on the same line (`- item: a`, `? - x`). The node's true indentation is then the column
  // of its first char AFTER the indicator, not the indicator's own column — so a following SIBLING
  // line aligned with that content (`- item: a` / `  quantity: b`) is a sibling, not a child. When
  // the FIRST such indicator on a line is followed by inline block-structural content, the lexer
  // pushes that content column (emitting one INDENT after the indicator) so the compact form yields
  // the same INDENT/NEWLINE/DEDENT shape as the equivalent next-line-indented form. Absent → off.
  compactIndicators?: string[];
  // Tag-handle per-document MEMBERSHIP (YAML §6.8.2 / §6.9.1): a `%TAG !h! prefix` directive declares
  // the named handle `!h!` for the document it heads ONLY. A tag using a named handle that was not
  // declared in the SAME document's directive prologue is a parse error (a membership check — NOT URI
  // resolution; a declared-but-unknown prefix stays accepted). The handle set is bounded, declared
  // before any use, and reset at each document boundary — exactly like the indent stack. All token
  // NAMES and patterns are DATA (populated in the grammar), so the engine stays language-agnostic.
  // Absent → no membership check (every tag accepted, the legacy behaviour). yaml-test-suite QLJ7.
  tagScope?: {
    tagToken: string;            // the tag token's name — checked for handle membership (e.g. 'Tag')
    directiveTokens: string[];   // token names that may DECLARE a handle (e.g. ['Directive'] — `%TAG …`)
    activateTokens: string[];    // boundary tokens that ACTIVATE the pending prologue for the doc they head (e.g. ['DocStart'] — `---`)
    resetTokens: string[];       // boundary tokens that RESET the handle set to the builtins (e.g. ['DocEnd'] — `...`)
    builtinHandles: string[];    // handles always valid without declaration (e.g. ['!', '!!'])
    // Token patterns, not regex sources: every engine that lexes the grammar matches them.
    handle: TokenPattern;        // the handle a TAG token's text begins with (e.g. `!name!`, `!!` or `!`)
    directiveLead: TokenPattern; // what stands before the handle a DIRECTIVE token declares (e.g. `%TAG` and the blanks after it): the directive's text is searched for the first place where the lead matches and a handle follows it
  };
}

/**
 * Opt-in NEWLINE-sensitive tokenization, INDEPENDENT of `indent`. For grammars that are
 * newline-aware but NOT indentation-aware — statements are line-delimited, but nesting is via
 * delimiters / expressions, not indentation (e.g. dotenv-style env specs). The lexer emits one
 * NEWLINE token at EVERY line break outside flow delimiters, spanning the break itself (`\n`,
 * `\r\n` or a lone `\r`): blank lines, comment-only lines, leading and trailing breaks included;
 * a final line with no break has none. Which breaks matter is the grammar's to say — a statement
 * separator is `[Stmt, many(NEWLINE, opt(Stmt))]`, a grammar that keeps blank lines as lines is
 * `many(alt([Stmt, opt(NEWLINE)], NEWLINE))`. This is the same token the derived tree-sitter
 * scanner reads. No indent stack and no INDENT/DEDENT tokens: `indent` is the richer layer
 * (indent stack + YAML block-scalar semantics), so declaring BOTH is rejected. The NEWLINE token
 * is engine-emitted (declared with a placeholder `never()` pattern and named here), exactly like
 * the indent tokens. ABSENT for token-stream / indentation languages → dormant.
 */
export interface NewlineConfig {
  token: string;        // token TYPE emitted at each block-context line break (engine-emitted, like the indent tokens)
  flowOpen?: string[];  // punctuation that SUSPENDS line breaks while open (e.g. ['(', '[', '{'])
  flowClose?: string[]; // matching closers (e.g. [')', ']', '}'])
}

export interface PrecOperator {
  value: string;
  position: 'infix' | 'prefix' | 'postfix';
  noUnaryLhs?: boolean;  // infix op whose left operand may not be a bare unary-prefix expression (e.g. JS `**`)
  // An infix operator whose operands are expressions of the level of this operator (api.ts operandsAt):
  // a node built by an operator of a level between the two is no operand of it (ECMAScript `??`, whose
  // operands are BitwiseORExpressions: `a ?? b || c` has no parse). Read by the ladder (grammar-analysis.ts).
  operandsAt?: string;
  // Operator whose left operand (infix) / operand (postfix) must be a valid assignment
  // target (LeftHandSideExpression) — NOT a prefix-unary, prefix-update, or postfix-update
  // expression. ECMAScript AssignmentTargetType, enforced at parse time (JS `=`/`+=`/…,
  // postfix `++`/`--`). A parenthesized cover or member/element/call/non-null tail passes.
  requireAssignTarget?: boolean;
  // An infix operator whose left operand must pass the declared target context of this name
  // (Grammar.assignTargets; api.ts assignTargetOps) in place of requireAssignTarget's shallow check.
  assignTargetCtx?: string;
  // A prefix operator CAPPED at its own level (`cappedPrefix`): it may begin an operand only where
  // the enclosing Pratt minBp is looser than its level, so it is never the operand of a tighter
  // operator (Python `a == not b`, `-not x` have no parse). Its own operand and the leds after it
  // are those of an ordinary prefix operator. Read only by the Pratt cores.
  capped?: boolean;
  // A prefix operator that exists only where this `when` condition holds (api.ts `when` among a
  // `prefix(...)`'s operators): ECMAScript's `await` operator. Read only by the parsers.
  when?: string;
}

export interface PrecLevel {
  assoc: 'left' | 'right' | 'none';
  operators: PrecOperator[];
}

/** Binding power for an ALTERNATIVE-form Pratt LED (a rule alternative `[$, connector, …]`
 *  like the conditional `?:` or `as Type`). Without one, such a LED fires inside ANY
 *  operator's right operand — i.e. it binds maximally tight, which mis-associates
 *  `a == b ? c : d` as `a == (b ? c : d)`. The anchor names a ladder operator:
 *  `sameAs` borrows its lbp, `below` sits one notch under it (between ladder levels —
 *  levels are spaced 2 apart). `chainRhs` parses the led's TRAILING self-operand at this
 *  lbp (left-chaining, like a ladder op's rhs) instead of as a full expression. */
export interface LedPrec {
  connector: string;     // the led's first literal after the self-operand ('?', 'in', 'as', …)
  // One of sameAs / below, unless the entry only gates the led (`when` alone: no binding power).
  sameAs?: string;       // lbp = lbp(thisLadderOp)
  below?: string;        // lbp = lbp(thisLadderOp) - 1
  chainRhs?: boolean;    // trailing self-operand at this lbp (default: full expression)
  // The led exists only where this condition over the context parameters holds (a `when`
  // condition: ECMAScript's `[+In] RelationalExpression in ShiftExpression` is `when: '+in'`).
  when?: string;
}

// Every node may carry an author-written NAME (src/api.ts `arm` / `field`; read through
// src/grammar/grammar-names.ts): `arm` names an alternative (a rule arm or an inline `alt` branch) by
// its syntax role, `field` names a child or group (`condition`, `then`, `object`, ...). Names
// describe the syntax, never one AST's node or field names. Both are transparent to parsing:
// no parser, CST, highlighter or analysis reads them, so adding one changes no output.
// `cut`: on an alternative of a rule's own list only (a Pratt rule's NUD arm; api.ts `cut`): the arm
// again WITH its COMMIT POINTS, each a zero-width marker in its place: an empty `seq` carrying
// `cutAhead`, the point's `ahead` items (literals, tokens, `sameLine`). The parsers run this copy
// first where the arm is a candidate: where the arm reaches a marker and `ahead` follows (a
// lookahead), the choice is the arm's: its match wins and its failure fails the choice; an arm that
// reaches none is an ordinary candidate. Every other consumer reads the arm without the points.
// docs/GRAMMAR.md "Commit points".
export type RuleExpr = RuleExprNode & { arm?: string; field?: string; cut?: RuleExpr; cutAhead?: RuleExpr[] };
type RuleExprNode =
  | { type: 'seq'; items: RuleExpr[] }
  | { type: 'alt'; items: RuleExpr[] }
  | { type: 'literal'; value: string }
  // `hole`: on a reference to a `template` token, and only there — the rule that parses each
  // `${…}` hole of an interpolated template matched at THIS reference. defineGrammar resolves it
  // (the grammar's `expression` rule, or the rule a `withHoles(token, rule)` reference names), so
  // every consumer reads it from the reference and none infers it from the parse context.
  // `cooked`: on a template reference, and only there — every piece of a template matched at THIS
  // reference must have a cooked value (api.ts `cooked`): 'all', or 'substituted' (only an
  // interpolated template's pieces; a template without substitutions is not checked).
  // `head`: on a template reference, and only there (api.ts `templateStart`) — the reference
  // matches ONE token: the template token or an interpolated template's head; it has no `hole`.
  | { type: 'ref'; name: string; hole?: string; cooked?: 'all' | 'substituted'; head?: true }
  | { type: 'quantifier'; body: RuleExpr; kind: '*' | '+' | '?' }
  // `ctx`: the equations of the grammar's context parameters for the body (api.ts `ctx`; the
  // spec's `[+Yield]` / `[~In]` at a reference): every parser parses the body with the named
  // parameters set or cleared and the others copied (grammar-utils.ts ctxEquation). Every OTHER
  // consumer treats it as a plain transparent group (recurse into `body`).
  // `treeSitterRelaxed`: a TREE-SITTER-ONLY alternate rendering. The parser (and every other
  // generator) uses `body` — the strict form; gen-tree-sitter renders `treeSitterRelaxed` instead.
  // Lets a PARSER-only constraint that is correct but tree-sitter-GLR-hostile (e.g.
  // at-most-one-`static`, or restricting a type predicate to return position) keep the
  // derived highlighter at its cheap status-quo shape — a highlighter may over-accept a
  // rare malformed form harmlessly. Like every group field, it is transparent (no node).
  // capBelow: this NUD alternative is a complete assignment-level expression (an
  // ArrowFunction — the LOWEST-precedence ECMAScript AssignmentExpression). It may be
  // parsed only when the enclosing Pratt minBp is LOOSER than the named connector's
  // binding power, and once parsed admits NO led (a tighter operator can neither take it
  // as an operand nor continue it). Read only by the expression-engine Pratt core.
  // atLevel: the body is a reference to a Pratt rule parsed at the named operator's level: only
  // that level's operators and tighter ones (and the nuds their minBp admits) are read, as the
  // operand of a level-`atLevel` operator would be. Python's `'*' bitwise_or`: a starred operand
  // is never a comparison. Read only by the parsers; every other consumer sees a plain group.
  // above (only with atLevel; `aboveLevel(op, R)`): R is read just above op's level, op's level
  // excluded (ECMAScript's LeftHandSideExpression is `aboveLevel('++', Expr)`). Resolved with
  // atLevel in one place (grammar-analysis atLevelBp), so every reader of atLevel reads it.
  // `treeSitterRuleName`: when a treeSitterRelaxed group carries it, gen-tree-sitter emits `treeSitterRelaxed` ONCE
  // as a shared rule of this name and renders each reference as `$.<name>` — sharing its
  // states instead of inlining (and duplicating) them at every use site (issue #46).
  // Visibility follows tree-sitter's `_`-prefix convention.
  // `when`: a condition over the grammar's context parameters (Grammar.params; grammar-utils.ts
  // whenTest): the body exists only where it holds (`when('+yield', ...)`; an empty body is a
  // zero-width test; `[$, when('+in', 'in'), $]` gates a led). The parsers read it; every other
  // consumer (tree-sitter, TextMate, Monarch, shapes) sees a transparent group: erased (inside a
  // `not`, dropped: grammar-utils.ts notStaticBody).
  | { type: 'group'; body: RuleExpr; ctx?: Readonly<Record<string, boolean>>; when?: string; treeSitterRelaxed?: RuleExpr; treeSitterRuleName?: string; capBelow?: string; atLevel?: string; above?: true }
  // Zero-width negative lookahead: matches (consuming nothing) iff `body` does
  // NOT match at the current position. Used to express disambiguations the
  // longest-match parser can't reach by structure alone (e.g. a `<…>` type-arg
  // list in expression position is only a bare instantiation when it isn't
  // followed by something that starts an expression). Non-consuming → invisible
  // to highlighting / AST shape / other generators: no analysis that reads what a
  // rule matches descends into `body`. Generators read a lookahead only for what it
  // says about what FOLLOWS: the words a guard rejects alone right before the
  // identifier token are reserved (gen-textmate collectReservedWords), the `>`-led
  // punctuators it tests (grammar-utils gtComposites), a `not(L)` before an
  // optional `L…` (gen-tree-sitter's lowering).
  // A `when(cond, 'word')` item of its alternation is refused only where cond holds (the
  // reserved-word guard's `[~Yield] yield`: grammar-utils.ts notCtxWords; the portable IR's
  // `aheadCtx` step); every consumer but the parsers drops it (notStaticBody).
  | { type: 'not'; body: RuleExpr }
  // Zero-width "no LineTerminator here" assertion: matches (consuming nothing)
  // iff the NEXT token is on the same line (no preceding newline). Encodes
  // ECMAScript/TS restricted productions like an array/indexed-access type's `[`,
  // which must not follow a line terminator. Non-consuming → invisible to other
  // generators (they treat it as a no-op marker). In a Pratt rule's postfix arm
  // (`$ sameLine postfix`) it restricts the ladder's postfix operators the same way.
  | { type: 'sameLine' }
  // Zero-width "nothing between" assertion: matches (consuming nothing) iff the NEXT token begins
  // exactly where the token before it ended (no whitespace, comment or other trivia between them).
  // Token-level: "before it" is the last token consumed, whatever item consumed it; with no token
  // before (the input's first) or none after (end of input) it fails. Encodes a syntax whose parts
  // must touch: a template directive `@click.once` is one attribute, `@ click` two. Not allowed at
  // the head of a led / left-recursive continuation (ledConnector refuses it).
  | { type: 'adjacent' }
  // Zero-width "no comment was skipped before the next token" assertion (indentation grammars):
  // matches (consuming nothing) iff the next token is not flagged `commentBefore`. Encodes YAML's
  // rule that a comment ENDS a plain scalar, so a multi-line fold cannot cross a comment. Like
  // `sameLine`, non-consuming → invisible to other generators (a no-op marker).
  | { type: 'noCommentBefore' }
  // Zero-width "the preceding flow collection was single-line" assertion (indentation grammars):
  // matches (consuming nothing) iff the next token is NOT flagged `multilineFlowBefore`. Encodes
  // YAML's §7.4.2 rule that a flow collection used as an implicit block KEY must be on one line
  // (`[flow]: v` is a key, `[23\n]: v` is not). Like `noCommentBefore`, non-consuming → invisible
  // to other generators (a no-op marker).
  | { type: 'noMultilineFlowBefore' }
  // Zero-width LEFT-operand head-leaf guard for a Pratt LED arm (it sits at the HEAD of a LED
  // alternative, before the self `$`). It gates the arm on the LEFT node's OUTERMOST (head) leaf
  // token TEXT: when that text is in `words`, the LED arm is treated as NOT-matched (skipped), so
  // the connector rebinds to nothing and the parse rejects. Encodes TS's rule that a qualified type
  // name `A.B` has an IdentifierReference root — the keyword/literal types `void`/`null`/`true`/
  // `false`/`this` are NOT qualifiable (`void.x` has no parse tree). It mirrors the AssignmentTargetType
  // gate (`_notAssignTarget`) which reads the same head leaf, but predicated on TEXT membership rather than
  // operator-tag shape. Like the other zero-width markers it consumes nothing → invisible to every
  // generator (a no-op in the CFG): gen-tree-sitter renders it `blank()` and drops it from the seq,
  // so the derived GLR grammar keeps the UNCONSTRAINED `.` LED (a left-leaf predicate is not
  // expressible in GLR, and a stray `void.x` is harmless for a highlighter) — no treeSitterRelax needed.
  | { type: 'notLeftLeaf'; words: string[] }
  // Zero-width DECLARED ASSIGNMENT-TARGET check (api.ts `target`): the node ending immediately
  // before it must pass the target context `ctx` of Grammar.assignTargets. Consumes nothing.
  | { type: 'assignTarget'; ctx: string }
  | { type: 'sep'; element: RuleExpr; delimiter: string }
  | { type: 'op' }
  | { type: 'prefix' }
  | { type: 'postfix' };

export interface RuleDecl {
  name: string;
  body: RuleExpr;
  flags: string[];
  // Display name for `expected …` diagnostics only (see api.ts RuleOptions.label).
  label?: string;
  // The scope over the rule's whole match, as a token's `scope` is over the token's (api.ts RuleOptions.scope).
  scope?: string;
  // The rule's own precedence ladder, loosest level first (api.ts RuleOptions.prec): its operators
  // are the CONNECTORS of the rule's arms (grammar-analysis.ts buildRuleLadder). Absent: the rule
  // reads the grammar's ladder (Grammar.precs / ledPrecs).
  prec?: PrecLevel[];
}

// when: 'eager' (the default) computes the predicate in every Pratt call's form; 'demand' computes
// nothing in the normal parse and re-parses a container on the left of a `assignTargetOps` operator
// (assign-targets.ts planDemand): its leaves must be the arms the shallow check takes.
export interface AssignTargetContext { leaves: string[]; containers?: Record<string, string>; last?: string[]; when?: 'eager' | 'demand' }

/** The grammar data every generator takes (what `defineGrammar` returns). Its type carries the names of its rules (`R`), so a
 * consumer keyed by rule name (a shape: `defineShape` in src/shape.ts) is checked by TypeScript.
 * Arm and child names are not in the type: half of them are DERIVED from the syntax at load time
 * (src/grammar/grammar-names.ts), so their check is the consumer's load-time check. */
/** One `contextualScopes` entry: a token's or a literal's scope within the listed places: a rule (`Decl`) or one
 * named arm of it (`Decl.exportAll`; grammar-names.ts placeBody). */
export type ContextualScope = { token: string; within: string[]; scope: string } | { literal: string; within: string[]; scope: string };

export interface Grammar<R extends string = string> {
  tokens: TokenDecl[];
  precs: PrecLevel[];
  ledPrecs?: LedPrec[];
  // The context parameters (docs/GRAMMAR.md "Contexts"): name -> value at entry, in bit order
  // (grammar-utils.ts whenTest / ctxEquation). Absent: none (a `when` or `ctx` is refused).
  params?: Readonly<Record<string, boolean>>;
  // The goals (docs/GRAMMAR.md "Goals"): name -> equations over `params`, as a `ctx` group's (a parameter
  // it does not name keeps its entry value): the word a parse begins in when its caller names the goal
  // (grammar-utils.ts goalWords). A caller that names none reads the entry word, 0. Absent: no goal.
  goals?: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  // The `>` re-scan, DECLARED: `>` closes a bracket (TypeScript's type arguments, a JSX tag) where
  // a `>`-led operator could also begin, so the lexer scans every `>` alone and the parser composes
  // `>>`, `>=`, `>>>=` … from adjacent single `>` tokens where it reads an operator (tsc's
  // reScanGreaterToken). Absent: `>` is an ordinary punctuator and `>=` one token. See gtComposites.
  composeGt?: true;
  // The `<` mirror, DECLARED: `<` OPENS a bracket (TypeScript's type arguments) where a `<`-led
  // operator could also begin (`X<<T>() => T>`: `<<` is two openings), so the lexer scans every `<`
  // alone and the parser composes `<<`, `<=`, `<<=` from adjacent single `<` tokens where it reads
  // an operator (what tsc's reScanLessThanToken undoes by splitting). See gtComposites.
  composeLt?: true;
  // A punctuator with a lookahead, DECLARED: literal -> a one-unit ASCII class (`range('0', '9')`) the
  // unit right after the literal must not be in for the lexer to form it; where it is, the lexer's
  // longest-first chain goes on to the shorter literals (ECMAScript's OptionalChainingPunctuator
  // `?. [lookahead ∉ DecimalDigit]`: `a ?.5 : b` is `?` and `.5`). Every lexer and highlighter reads
  // it through punctNotBeforeOf (grammar-utils.ts). Absent: every punctuator is plain maximal munch.
  punctNotBefore?: Readonly<Record<string, TokenPattern>>;
  // DECLARED ASSIGNMENT-TARGET CONTEXTS, by name (api.ts `assignTarget(ctx)`, `assignTargetOps(ctx, …)`): which
  // nodes may stand where a context's target is taken. Arms are named by their stable names
  // (grammar-names), never by text. A node passes iff its arm is in `leaves`, or in `containers`
  // and every child of the named field (or every rule child, 'all') passes; a node with one child
  // and nothing else is its child. A `last` arm passes as a container's child only as its final
  // child with no ',' after it (an ECMAScript rest element). Absent: no context; the shallow
  // `lhsAssignTarget` check is the grammar's only target rule.
  assignTargets?: Record<string, AssignTargetContext>;
  rules: (RuleDecl & { name: R })[];
  entryRule?: string;  // the rule a parse starts from (`defineGrammar`'s `entry`); absent → the last declared rule. Read it through findEntryRule, never by position
  // Every declared scope (a token's or rule's `scope`, `scopes`, `contextualScopes`) is written without the language
  // suffix, and a markup grammar's TextMate generator appends it (`markup.language`); a name that already ends in one of
  // the grammar's language segments (`markup.language` and
  // `markup.attributeLanguage`: `keyword.control.loop.vue` under `html.vue`) is complete and drawn as written.
  scopeOverrides: Map<string, string[]>;
  // Highlight-only CONTEXTUAL scopes: a token T, or a literal L (a punctuation such as `:`), carries
  // scope S when it appears within rule R (its immediate enclosing rule); inside R it wins over the
  // token's declared scope and the literal's `scopes` scope. Generators consume this at their own
  // fidelity: tree-sitter emits exact `(rule (token) @capture)` / `(rule "L" @capture)` queries, the
  // direct highlighter matches the leaf's parent rule; the TextMate generator applies the override
  // inside its derived bracket-construct regions (call args, continuation brackets) — the flat
  // top-level rules keep the declared scope; Monarch renders none outside an element region's tag
  // name and records a refusal for each entry it does not render.
  contextualScopes?: ContextualScope[];
  name: string;
  // The language's name as people read it (`Vue`, where `name` is the id `vue`): the generated TextMate grammar's `name`
  // and the first alias of the contributed language. Absent: `name`.
  displayName?: string;
  scopeName?: string;  // declared TextMate scope name (e.g. source.ts); its suffix drives every scope's language tag
  markup?: MarkupFacts;  // a markup file's highlight and parser facts; its lexing facts are its root region's (`elements`, entry 'root')
  elements?: ElementRegion;  // opt-in element regions entered from code (JSX); absent → byte-identical lexer
  // Which language tokenizes a token's content (see `Embed`): highlighter data, read through
  // `embedsOf` (src/grammar/embeds.ts); no parser reads it. Absent → none.
  embeds?: Embed[];
  indent?: IndentConfig;  // opt-in indentation-sensitive tokenization (YAML); absent → byte-identical token stream
  newline?: NewlineConfig;  // opt-in NEWLINE-sensitive tokenization, independent of indent (no indent stack): a NEWLINE token at every block-context line break
  // 'token': whitespace is text of the language and its tokens read it (a regular expression, where `a b` is three
  // characters). Absent: whitespace between tokens is skipped. The interpreter alone reads it: the portable parsers and
  // the tree-sitter grammar, which skip whitespace, refuse such a grammar (docs/CORRECTNESS.md). It lowers to
  // the lexers' main loop without its whitespace step: every unit goes to the tokens it can begin.
  whitespace?: 'token';
  expressionRule?: string;  // name of the rule that produces an EXPRESSION: the rule a template reference's `${…}` holes parse with unless the reference names another (RuleExpr ref.hole), and the rule gen-textmate derives a `#expression` sub-grammar from (for expression-only embeds, e.g. Vue `{{ }}`)
  // Extra TextMate grammars that just RE-EXPOSE this one under another scopeName (thin
  // `{scopeName, patterns:[{include: <this.scopeName>}]}` wrappers). HTML declares
  // text.html.derivative this way — the embedded-fragment scope Vue/markdown/pug inject onto;
  // VS Code ships it as a separate grammar for the same reason. gen-textmate emits one file each.
  // `language`: an editor draws the files of the language with this one, so that what other extensions inject into its name
  // (VS Code finds injections by the name of the grammar a file is opened with) is drawn in them.
  aliasScopes?: { scope: string; file: string; language?: true }[];
  // Repository-key NAMING CONSTRAINT ("限制器"): a DATA map { OFFICIAL key name → the structural
  // key(s) gen-textmate derived for the SAME construct }. For Monogram's source.ts to be a repository-level
  // DROP-IN, the key NAMES external grammars `#include` (`source.ts#type`, `#qstring-double`,
  // `#comment`, …) must be the names Monogram NATIVELY emits — not a structural name (`#type-inner`)
  // plus an additive alias. This map CONSTRAINS gen-textmate's key emission: after the repository is built
  // with structural names, gen-textmate projects the structural identity through this constraint, producing
  // the canonical official name DIRECTLY (the structural name ceases to exist — it is RENAMED, not
  // aliased) and rewriting every `#…` reference to that key consistently, so the repository holds ONE
  // key, natively named. Two value forms encode the two construct↔key relationships gen-textmate derives:
  //   • a STRING (`'type': 'type-inner'`) → the official construct maps 1:1 to one structural key;
  //     RENAME that key (and all references) to the official name. The old name is gone.
  //   • an ARRAY (`'comment': ['jsdoc','linecomment',…]`) → the official key is a UNION the official
  //     grammar itself expresses as a `{patterns:[…]}` wrapper; Monogram derives the members as
  //     separate, independently-referenced keys, so no single rename can carry the official name.
  //     gen-textmate SYNTHESISES the wrapper key `{patterns:[{include:#member}…]}` under the official name,
  //     each member resolved through any 1:1 rename above (so a renamed member is referenced by its
  //     final name). The members keep their own structural names (they are used elsewhere too).
  // It is purely a NAMING projection — no `match`/`begin`/`name`/scope changes — so the tokenization of
  // every input is byte-for-byte identical (it is a rename, not a pattern edit). An official name that
  // already exists as a real Monogram key (e.g. `namespace-declaration`, `expression`) is left ALONE
  // (never clobbered). The NAMES are language-specific DATA and live in the grammar definition
  // (typescript.ts may know TS names, as it knows the `scopes` map); gen-textmate applies the map generically
  // (look up + substitute), so the engine stays language-agnostic — a grammar declaring none is
  // unaffected. REPLACES `repoAliases` (which left a redundant 2nd entry); this leaves none.
  canonicalRepoNames?: Record<string, string | string[]>;
  // The names this language's TextMate scopes go by where they are not the roles' own: role -> TextMate scope, or several
  // with a space between them, the one that decides the colour last; without the language suffix. Themes are written against the scopes of a language's established grammar, and a
  // theme that colours the role's name draws the token in a colour its readers do not know. TextMate alone reads it
  // (`nameScopes` in gen-textmate.ts): the other highlighters, and the language configuration, know the role.
  // A role whose words go by different names lists them: TextMate scope -> words (every word of the role in one of them;
  // those listed under '' have no name of their own in TextMate, and are drawn as any name is). A clause's word (`default:`)
  // keeps the role's own name: the list says what the word is everywhere else.
  textmateScopes?: Record<string, string | Record<string, string[]>>;
  // `const f = (` with the rest on the lines below: is it an arrow function's list, or an expression in brackets? A TextMate
  // grammar reads one line and has to guess. True: a function, for a language whose real code mostly means one. Else a constant.
  openParenIsFunction?: boolean;
  // The tree-sitter `conflicts` tuples this grammar's GLR parse needs, as tree-sitter symbol names
  // (snake rule names, token names, or shared hidden treeSitterRelax rule names). The minimal set is an
  // LR(1)-table property, so it is tree-sitter's own analysis of THIS grammar (collected with
  // test/collect-conflicts.ts), declared as data beside the rules it is about. gen-tree-sitter emits
  // exactly these (plus its structural heuristics) and rejects a name the grammar does not define;
  // nothing is inferred from rule names, so another grammar that happens to reuse a name gets none.
  treeSitterConflicts?: string[][];
  // The keywords the generated tree-sitter grammar also reads as a NAME where the grammar allows one
  // (`get` as a property key, `out` as a parameter): 'all' (the default) or a subset. Each one costs
  // parse-table size; a keyword left out is lexed as the keyword where it is valid, as tree-sitter's
  // keyword extraction does. A listed word no step reads as a name is a generation error.
  treeSitterContextualNames?: string[] | 'all';
  // The grammar the text highlighters (TextMate, Monarch) are generated from, where an editor should colour more than
  // this grammar's parser accepts: the same name and scopeName over a wider language. Every other artifact
  // (parsers, tree-sitter, whose queries read its own tree) is this grammar's. Absent → this grammar.
  highlightAs?: Grammar;
  // VS Code extension `contributes` data — packaging info a consumer needs to wire the
  // generated grammars into an editor (and to make Monogram's Vue a true drop-in for
  // vuejs/language-tools' files). All DATA the grammar declares; gen emits a pasteable
  // `<name>.contributes.json` snippet. Absent → no manifest emitted.
  manifest?: ContributesManifest;
}

/**
 * Packaging: parts of THIS grammar contributed into FOREIGN grammars' scopes as one TextMate
 * injection grammar (a stub file `scopeName` whose rules live in this grammar's repository under
 * `repoKey`). The parts are DERIVED from the named rules / tokens (src/editor/tm-rule-lowering.ts);
 * everything here is a fact of the packaging or of the foreign hosts, not syntax.
 */
export interface Injection {
  scopeName: string;            // the injection grammar's scopeName (its file is `<scopeName>.tmLanguage.json`)
  repoKey: string;              // the key of its rules in this grammar's repository
  // What is contributed: a RULE name (an attribute: a rule referenced in an element's tag, or an arm
  // of one), a TOKEN name (a text token of the root region's `textTokens`), or `{ embed }`: the arms
  // carrying the `when` embed whose `when.text` is this string (an attribute `style` whose value is CSS), or `{ inert: true }`:
  // an element of the hosts' markup that `elements.inert` makes inert, drawn as the plain markup from its start tag to its
  // close tag (the injections of this grammar off inside it). `{ inert: 'start-tag' }`: the same element when the
  // attribute is on a later line of its start tag (`<div⏎  v-pre⏎>`), for an injection whose selector is the hosts' start
  // tags; the selector must leave out the tags of void and raw-text elements (they have no children to make inert).
  contribute: (string | { embed: string } | { inert: true | 'start-tag' })[];
  selector: InjectClause[];     // the foreign host scopes it is injected into, with their excludes
  // What delimits an attribute in the hosts besides whitespace and the tag delimiters: a fact of a
  // host (a host whose attribute list is `div(a="x", b)`: `(`, `,`, `)`), not of this grammar.
  // `indentedElements`: the host writes an element as ONE LINE, `head` (its name and shorthands, `div.a#b`) then its
  // attribute list between the first and last `attributeDelimiters`, and its children as the lines indented deeper
  // (Pug). An `{ inert: true }` contribution then opens an inert element at such a line whose list carries
  // `elements.inert.attributeName`, and draws it and its deeper lines as the host's own grammar (the selector's one
  // scope), the injections off. The list must be on the head's line.
  host?: { attributeDelimiters?: string[]; indentedElements?: { head: TokenPattern } };
  injectTo: string[];           // the host grammars that load it (VS Code `injectTo`)
}

/** VS Code `contributes` packaging for a grammar. The emitter pairs this with what it
 *  already knows (scopeName, name, the injection scopeNames, the generated filenames) to
 *  build a `{languages, grammars}` snippet — so the only DATA here is what isn't derivable. */
export interface ContributesManifest {
  extensions?: string[];                       // language file extensions (e.g. ['.vue']); default ['.' + name]
  filenames?: string[];                        // files known by their whole name (`gitconfig`)
  filenamePatterns?: string[];                 // globs for files known by where they are (`**/.git/config`)
  // Injection grammars DERIVED from this grammar's rules (see Injection).
  injections?: Injection[];
  // scope → VS Code language id for the main grammar's embedded regions (template/script/style),
  // so the editor knows each embed's language for IntelliSense / indentation / comments.
  embeddedLanguages?: Record<string, string>;
  // Scopes whose `<`, `>` … are operators, not brackets (VS Code bracket colouring and matching).
  unbalancedBracketScopes?: string[];
  // scope selector → the token type VS Code treats it as ('other': code, so suggestions work there).
  tokenTypes?: Record<string, 'other' | 'comment' | 'string'>;
}
