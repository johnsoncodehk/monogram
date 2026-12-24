// HTML — a markup language on the shared Monogram core. Unlike the token-stream
// languages (javascript.ts / typescript.ts), an HTML file is a ROOT ELEMENT REGION
// (see `elements` below, docs/REGIONS.md): the file is the children of a frame that
// never pops; text between tags is one token, raw-text elements (<script>/<style>)
// scan verbatim to their close tag, and comments are scanned whole. The parser then consumes that stream with ordinary recursive-descent
// rules — element nesting, attributes, text/comment/raw nodes.
//
// Scope: B-lite — WELL-FORMED HTML (proper nesting / explicit or self-closing
// tags). It does not implement the WHATWG error-recovery tree-construction
// algorithm (that is not a context-free grammar); conformance is measured against
// `parse5` on well-formed input. See memory: html-vue-markup.
import { type EmbedDecl, type RuleRef, type ValuePattern, type TokenRef, token, rule, defineGrammar, many, opt, alt, altPattern, seq, oneOf, noneOf, range, anyChar, star, plus, notFollowedBy, end } from './src/api.ts';
import type { ElementRegion, MarkupFacts } from './src/grammar/types.ts';
import { readFileSync } from 'node:fs';

// ── Tokens ──
// ASCII word chars [A-Za-z0-9_] — NOT `\w` (Oniguruma treats `\w` as Unicode-aware); tag
// names and the `on*` embed selector are intentionally ASCII, so the IR enumerates the set.
const word = oneOf(range('A', 'Z'), range('a', 'z'), range('0', '9'), '_');
const whitespace = oneOf('\t', '\n', '\f', '\r', ' ');

// A tag's name (WHATWG §13.2.5.8, the tag-name state): an ASCII letter right after `<` or `</`, then
// every unit up to ASCII whitespace, `/` or `>` (so `svg:rect`, `a.b`, `x-y`, `p\u00a0a` are one name).
// Lexed only at a tag's name position (`elements.tagName`), by this pattern alone.
const Name = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(noneOf(whitespace, '/', '>'))));
// TRANSITION (docs/REGIONS.md "Root region"): the markup-mode generators (TextMate, Monarch,
// tree-sitter, language configuration) draw a tag name with the grammar's `identifier` token, not with
// `elements.tagName`; this token is the pattern they have always drawn (a letter, then word chars,
// `:`, `.`, `-`). No rule refers to it and no lexer state reaches it (in a tag the attribute-name tag
// token takes a letter first). Exit: landing 7 (the region generators read `elements.tagName`).
const TagWord = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(word, ':', '.', '-'))), { identifier: true });
// An OPEN void-element name (`br`, `img`, `meta`, …). The lexer retags these from
// Name (driven by `elements.voidTags`); the pattern is a placeholder, never matched
// fresh. A distinct token lets the parser's void branch match void elements without
// the generic engine knowing any tag names.
const VoidName = token(seq(oneOf(range('a', 'z'), range('A', 'Z')), star(oneOf(word, ':', '.', '-'))), { scope: 'entity.name.tag' });
// Attribute names (WHATWG §13.2.5.32–33, the before-attribute-name / attribute-name states): any
// run of characters other than ASCII whitespace, `/`, `>` and `=` (which end the name) and `"`, `'`,
// `<`, NUL (parse errors) — so `@click`, `:x`, `[p]`, `(e)`, `#r`, `_ngcontent-c0`, `$x` are names,
// and `=` cannot start one. Wider than a tag name; the lexer matches it only after the tag name
// (a tag token of `elements`, not tried at the tag-name position), so the two never race.
const AttrName = token(plus(noneOf(whitespace, '/', '>', '=', '"', "'", '<', '\0')), { scope: 'entity.other.attribute-name' });
// Quoted attribute value (double or single).
const AttrValue = token(altPattern(seq('"', star(noneOf('"')), '"'), seq("'", star(noneOf("'")), "'")), { string: true });
// Unquoted attribute value (`colspan=2`, `value=5px`, `href=https://x/`, `href=/a/b.css`):
// per WHATWG, an unquoted value ends ONLY at whitespace or `>`, so `/` is a legal value char
// (URLs / paths). The lexer scans the whole value as ONE token the moment it follows `=` (a tag
// token of `elements`, tried only after `=`) — so the leading `/` of a path and the trailing `/` of a URL
// stay in the value, while a `/>` self-close (where no value is being read) stays punctuation.
// `\`` excluded to mirror the highlighter's value pattern. This pattern IS the value's extent: the value ends at ASCII whitespace, as WHATWG's unquoted
// attribute value state does, so a U+2028 or a no-break space is part of the value.
const UnquotedValue = token(plus(noneOf(whitespace, '"', "'", '<', '>', '=', '`')), { scope: 'string.unquoted' });
// The region's own tokens, lexed only in the children: a text run (by this pattern, joined over
// every `<` that opens no tag), a raw-text body (one token up to the close tag; the pattern is a
// placeholder) and a comment. A comment left open runs to the end of the file (WHATWG: an EOF in a
// comment emits the comment), so its close may be the end of the text.
const Text = token(plus(noneOf('<')), { scope: 'text.html' });
const RawText = token(plus(noneOf('<')));
const Comment = token(seq('<!--', star(seq(notFollowedBy('-->'), anyChar()), { greedy: false }), altPattern('-->', end())), { scope: 'comment.block.html' });
// The DOCTYPE (WHATWG §13.2.5.53–: `<!` and `doctype` in any case, then everything up to `>`; an end of file in it
// emits it, as a comment's), a text token of the root region drawn as a tag (`declaration`): `<!` and `>` the tag
// punctuation, `DOCTYPE` the tag name, `html` / `PUBLIC` attribute names, a quoted identifier a string.
const Doctype = token(seq('<!', ...[...'doctype'].map(ch => oneOf(ch, ch.toUpperCase())), star(noneOf('>')), altPattern('>', end())),
  { scope: 'meta.tag.metadata.doctype', declaration: true });

// ── Rules ──
// The ELEMENT rules of a markup language on html's tokens, given its tag-name token and its attribute
// rule: html's own grammar is built from them (below), and so is a template language on HTML (its
// attributes and text tokens are its own: test/fixtures/vuetpl.ts). `text`: the region's text tokens
// besides the comment that are nodes of their own (a template's `{{ … }}`), in the order given, after
// the comment. `rawText`: the raw-body tokens (html's RawText when absent); a dialect whose root list lexes a
// body of its own kind (an SFC's top-level block: `elements.root.rawText` with its own token) lists both.
//   Node: a child node inside an element. RawText only ever appears as the sole child of a raw-text
//   element (the lexer guarantees this), but listing it here keeps the rule uniform — `many(Node)` over
//   a <script> body is exactly one RawText token.
//   Element: shapes tried in order (the parser keeps the LONGEST match, so the close-tag container
//   always wins over the to-EOF arm when a close tag is present):
//     1. void:           <br>  <img src="x">  <br/>   (name retagged to VoidName by the lexer)
//     2. self-closing:   <Foo/>  <svg .../>            (non-void, explicitly self-closed)
//     3. container:      <div>…</div>  <p>text</p>   (the end tag's name is the start tag's)
//     4. raw-text to EOF: <script …>body            (a raw-text element with its close tag
//        OMITTED — body runs to EOF). The RawText body token is the discriminator: the lexer
//        emits RawText ONLY inside a raw-text element (<script>/<style>/<textarea>/<title>), so
//        this arm can never fire for an ordinary element. It also catches `<script …/>body`
//        because the lexer (per WHATWG) IGNORES the self-close `/` on a raw-text tag and runs
//        the body as raw-text — matching parse5 (`<script src=… />…</…>` is NOT self-closed).
//   Void comes first so a `<br>` never enters the container branch and swallows its following
//   siblings + a mismatched close tag.
//   Document: a sequence of top-level nodes (elements, comments, text). With `doctype` (html's own): comments and
//   text, then optionally a doctype or an element first, then the rest without a doctype (WHATWG: a DOCTYPE after the
//   first element, or inside one, is a parse error and ignored; a dialect that drops one anywhere lists it in `text`).
export function markupRules(o: { TagName: TokenRef; Attr: RuleRef; text?: TokenRef[]; rawText?: [TokenRef, ...TokenRef[]]; doctype?: TokenRef }): { Element: RuleRef; Node: RuleRef; Document: RuleRef } {
  const { TagName, Attr, doctype } = o, text = o.text ?? [], raw = o.rawText ?? [RawText];
  const Node = rule(() => [Element, Comment, ...text, ...raw, Text]);
  const Element = rule(() => [
    ['<', VoidName, many(Attr), opt('/'), '>'],
    ['<', TagName, many(Attr), '/', '>'],
    ['<', TagName, many(Attr), '>', many(Node), '<', '/', TagName, '>'],
    ['<', TagName, many(Attr), '>', raw.length === 1 ? raw[0] : alt(...raw)],
  ]);
  const Document = rule(() => [doctype
    ? [many(alt(Comment, ...text, Text)), opt(alt(doctype, Element), many(alt(Element, Comment, ...text, Text)))]
    : [many(alt(Element, Comment, ...text, Text))]]);
  return { Element, Node, Document };
}

// html's own: an attribute is one name token, then optionally `= value` (quoted, or unquoted).
const Attr = rule(() => [
  [AttrName, opt('=', alt(AttrValue, UnquotedValue))],
]);
const { Element, Node, Document } = markupRules({ TagName: Name, Attr, doctype: Doctype });

// The reusable pieces. Exported so a DIALECT (e.g. vuejs/language-tools' vue.monogram.ts) can build a sibling grammar from
// the SAME tokens/rules/scopes via its OWN `defineGrammar` call — rather than spreading
// html.ts's already-built grammar (which bypasses the API). Calling `defineGrammar` twice
// with these shared refs is safe: it only reads them (no mutation).
export const tokens = { Name, TagWord, VoidName, AttrName, AttrValue, UnquotedValue, Text, RawText, Comment, Doctype };
export const rules = { Element, Attr, Node, Document };
export const scopes: Record<string, string[]> = {
  'entity.name.tag': [],            // tag names — refined by the highlighter from rule shape
  'punctuation.definition.tag': ['<', '>', '/'],
};
// Every LEXING fact of an HTML file, once: the file is the children of a root region.
export const elements: ElementRegion = {
  entry: 'root',
  attributeQuotes: ['"', "'"],   // quoted attribute values
  tagOpen: '<',
  tagClose: '>',
  closeMarker: '/',
  text: 'Text',
  // WHATWG tag-open state: `<` opens a tag ONLY before a letter (tag name), `/` (close tag),
  // or `!`/`?` (markup-declaration / bogus-comment). A `<` before anything else (`<` then a
  // space/digit/`=`, or at EOF) is a literal text char — so `<p>a < b</p>` and `<p>5 < 3</p>`
  // are text, matching parse5, instead of throwing. (`<p>a<b</p>` — `<`+letter — still opens a
  // tag and is rejected as malformed, exactly as before; that is a different branch.)
  tagStart: oneOf(range('a', 'z'), range('A', 'Z'), '/', '!', '?'),
  textTokens: [{ token: 'Comment' }, { token: 'Doctype' }],
  tagName: 'Name',
  ignoreNameCase: true,   // `<div></DIV>`
  // In a tag: an unquoted value right after `=` (so `/` in a URL/path stays in the value, not a
  // self-close), and an attribute name anywhere but the tag-name position.
  tagTokens: [{ token: 'UnquotedValue', after: '=' }, 'AttrName'],
  // The HTML void elements (no children, no close tag).
  voidTags: { tags: ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
                     'link', 'meta', 'param', 'source', 'track', 'wbr'], token: 'VoidName', ignoreCase: true },
  // Raw-text element bodies are scanned verbatim (their languages: `embeds` below).
  rawText: [{ tags: ['script', 'style', 'textarea', 'title'], token: 'RawText', ignoreCase: true, ignoreSelfClose: true }],
};
// Which language tokenizes a token's content: highlight-only data, the parser keeps every body raw.
// Raw-text bodies: the HIGHLIGHTER delegates `<script>`/`<style>` to the platform's real JS/CSS
// grammars (exactly as the official HTML grammar embeds source.js / source.css — Monogram has no
// own CSS grammar), in the force-close body shape. `textarea`/`title` have no embed → their body
// has no scope of its own, as in the official grammar, but the character references in it (`markup.entity.rawText`); a <script> of a type no list names is `source.unknown`, its name there.
// Attribute values: `on*` event-handler attributes carry JS, and `style` carries CSS — embed the
// platform's source.js / source.css, capture-bounded to the quoted value. The JS embed also beats the
// official, whose inline-JS value rule hand-rolls a `//` splitter that mis-reads `//` inside a
// string as a comment (html.tmbundle#113); the `style`→source.css embed matches the official's
// inline-CSS delegation (html.tmbundle#88). `data-on…` / `style-…` aren't grabbed — the `(?![\w:.-])`
// name boundary + leftmost-match keep the generic attribute-name rule winning at the true start.
// `style="…"` carries a CSS DECLARATION LIST (no selector/braces), so it embeds scope source.css
// but is tokenized by source.css#rule-list-innards — `color`→property-name, `red`→value — instead
// of the stylesheet root (which mis-reads `color:red` as a selector). This is GRANULAR, beating
// VS Code's own HTML grammar (a flat source.css blob there) and matching the hand-written Vue
// grammar's `#vue-directives-style-attr` (its "Copy from source.css#rule-list-innards").
// One fact about CSS in an attribute is restated: CSS's property value (VS Code's css.tmLanguage.json, the `(:)\s*`
// region of `rule-list-innards`) ends only at `;` `}` `)` and reads a quote as a CSS string, so a value whose last
// declaration has no `;` and spans lines would take the attribute's closing quote (`style="color:⏎ red"`). The region
// is CSS's own, listed before `rule-list-innards` so it is the one that opens at `:`, and it `endsWithValue`.
// A character reference comes before CSS's own patterns: the `;` of `&quot;` ends no declaration (`font-family:&quot;A&quot;,b`).
// Depends on this markup's key `value-entities` and source.css's keys `rule-list-innards`, `comment-block`, `property-values`. Exported for a grammar that
// declares its own `style` embed (Vue's).
export const styleValuePatterns: ValuePattern[] = [
  { include: '#value-entities' },
  {
    begin: '(:)\\s*', beginCaptures: { 1: { name: 'punctuation.separator.key-value.css' } },
    end: '\\s*(;)|\\s*(?=}|\\))', endCaptures: { 1: { name: 'punctuation.terminator.rule.css' } },
    contentName: 'meta.property-value.css',
    patterns: [{ include: '#value-entities' }, { include: 'source.css#comment-block' }, { include: 'source.css#property-values' }],
    endsWithValue: true,
  },
  { include: 'source.css#rule-list-innards' },
];
// A script's language is its `type` (HTML, the script element), compared ASCII case-insensitively: no `type`, an empty one,
// or one of the JavaScript MIME types plus the types editors draw as JavaScript is JavaScript. The list answers which
// language reads the body for highlighting, not whether the browser runs it: the JavaScript MIME type essences (MIME
// Sniffing), `module`, and `text/babel` (JS/JSX compiled in the page; VS Code's HTML grammar draws it as JavaScript). Any
// other value makes the element a data block, which no language reads. A data block of a client-side template's type (`text/x-template`,
// `text/html`, Handlebars', Angular's: a template the page's script reads later) is drawn as this document's markup, as
// VS Code's HTML grammar draws it. Exported for a grammar whose markup holds HTML's <script> (Vue's template body: there
// the template is Vue's markup).
export const scriptEmbed: EmbedDecl = {
  token: RawText, tag: ['script'], language: 'source.js', forceClose: true,
  languageWhen: {
    attribute: 'type', ignoreCase: true,
    values: ['', 'module', 'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
      'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3',
      'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript', 'text/babel'],
    select: [{ values: ['text/html', 'text/template', 'text/x-template', 'text/x-handlebars', 'text/x-handlebars-template', 'text/ng-template'], markup: true }],
    other: 'source.unknown',
  },
};
export const embeds: EmbedDecl[] = [
  scriptEmbed,
  { token: RawText, tag: ['style'], language: 'source.css', forceClose: true },
  { token: AttrValue, when: { sibling: AttrName, text: seq('on', plus(word)) }, language: 'source.js', string: true, forceClose: true },
  { token: AttrValue, when: { sibling: AttrName, text: 'style' }, language: 'source.css', valuePatterns: styleValuePatterns, string: 'quotes', scope: 'meta.attribute.style' },
];
// HTML's named character references: the table, as data (its `source` names where it comes from).
const references: { names: string[]; legacy: string[] } = JSON.parse(readFileSync(new URL('./html-character-references.json', import.meta.url), 'utf8'));
// The highlight and parser facts of HTML markup (the markup view, `markupOf`, adds the lexing facts above).
export const markup: MarkupFacts = {
  attributeLanguage: 'html',     // attribute scopes end `.html` — also in a dialect built on this config (Vue's block tags)
  // Character references (`&amp;`, `&#169;`, `&#xAB;`) in text and attribute values — lifted out of the text blob and
  // scoped individually, like the official grammar (textmate/html.tmbundle#81). Highlight-only. A named reference is
  // one of HTML's table (html-character-references.json, WHATWG's named character references): `&bogus;` is text.
  // The legacy names are references without `;` too (WHATWG §13.2.5.73), in an attribute value not before `=` or an
  // ASCII alphanumeric.
  entity: {
    prefix: '&', terminator: ';', numericMarker: '#', hexMarker: 'x',
    names: references.names,
    notice: 'html-character-names',
    rawText: ['textarea', 'title'],
    unterminated: { names: references.legacy, notBeforeInValue: oneOf('=', range('a', 'z'), range('A', 'Z'), range('0', '9')) },
    namedScope: 'constant.character.entity.named.html',
    numericScope: 'constant.character.entity.html',
    punctuationScope: 'punctuation.definition.entity.html',
  },
  // HTML's OPTIONAL (omittable) end tags. Each element maps to the sibling start tags that
  // implicitly close it (the WHATWG "an end tag may be omitted if …" follow set); it also
  // closes on any ancestor end tag (handled for free — content stops at every `</…>`). This
  // is the context-free slice of HTML5 recovery a recursive-descent parser can express (a
  // FOLLOW condition on the next token), unlike adoption-agency / foster-parenting (which
  // need the imperative tree-construction stack and are out of scope). Pure DATA — the engine
  // recognises the element arm structurally and stays tag-name-blind. Highlight-only
  // generators ignore it (a flat per-tag grammar models no containment).
  optionalEndTags: {
    li: ['li'],
    dt: ['dt', 'dd'],
    dd: ['dt', 'dd'],
    option: ['option', 'optgroup'],
    optgroup: ['optgroup'],
    p: ['p', 'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset',
        'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
        'hgroup', 'hr', 'main', 'menu', 'nav', 'ol', 'pre', 'section', 'table', 'ul'],
    tr: ['tr'],
    td: ['td', 'th', 'tr'],
    th: ['td', 'th', 'tr'],
    thead: ['tbody', 'tfoot'],
    tbody: ['thead', 'tbody', 'tfoot'],
    tfoot: ['thead', 'tbody'],
  },
};

export default defineGrammar({
  name: 'html',
  scopeName: 'text.html.basic',
  tokens,
  rules,
  entry: Document,
  scopes,
  elements,
  embeds,
  markup,
  // text.html.derivative — the embedded-HTML-fragment scope. Same rules as text.html.basic,
  // re-exposed under the scopeName that Vue/markdown/pug injections target (Vue's <template>
  // embeds this, not basic). Mirrors VS Code's separate html-derivative grammar, with which it opens .html files too.
  aliasScopes: [{ scope: 'text.html.derivative', file: 'html-derivative', language: true }],
  // VS Code packaging (`--vscode`): the language of each embedded body, and attribute values as code.
  manifest: {
    extensions: ['.html', '.htm'],
    embeddedLanguages: { 'source.js': 'javascript', 'source.css': 'css' },
    tokenTypes: { 'meta.tag string.quoted': 'other' },
  },
});
