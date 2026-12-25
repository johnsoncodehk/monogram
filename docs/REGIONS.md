# Lexer regions

A **lexer region** is a part of a token-stream file that the lexer reads differently: the
children of a JSX element, the body of a `<style>` element, a directive's body in a template
dialect. A grammar declares its regions as data; the lexer runs them as STATES on one frame
stack, and stays a pure function of the text. This is the one current design (roadmap item 2):
what is built, the model it is built toward, and what the portable lexers and the editor
generators need from it. [`docs/GRAMMAR.md`](GRAMMAR.md) has the grammar author's view.

## Status

Built (the interpreter's lexer, `src/interpreter/lexer.ts`):
- **Element regions** (`ElementRegion`, grammar field `elements`, `src/grammar/types.ts`): elements entered
  from code, with text or code children, holes, close / self-close tokens that exist only inside
  an element, and TypeScript's type-parameter vetoes. JSX / TSX declare one (`withJsx` in
  `jsx.ts`); so does the dialect fixture `test/fixtures/elementdialect.ts`.
- **Tag tokens** (`tagTokens`): tokens lexed only inside a tag (JSX's attribute string, no escapes).
- **Code children**: without a `text` token, children are lexed by the ordinary scan.
- **Derived entry**: how code enters a region is a fact of the grammar
  (`tagOpenOnlyOpensTags`, `src/grammar/grammar-analysis.ts`).
- **Raw text** (`rawText`): an element whose tag name is declared raw has its whole body as ONE
  token, in a raw frame; the dialect fixture's `<style>`. A declaration's `unlessBodyStarts`
  makes the body ordinary children when the pattern matches at its start.
- **Tag start** (`tagStart`): a `tagOpen` opens a tag only before a declared character; any other
  is text in the children (the text run goes on over it) and the ordinary scan's in code.
- **Directives**: openers, heads, bodies and continuations DERIVED from the grammar
  (`directivesOf`), in an element frame's sub-state 3; arms the lexer could not delimit are
  refused by name ("Directives").
- **Text tokens** (`textTokens`): tokens tried in the children before the text run, each with an
  optional `after` class; comments in text (`/* */` anywhere, `//` at a run's start or after a
  blank).
- The text dialect fixture `test/fixtures/textdialect.ts` (text children, `{}` holes, an
  `operand` entry, raw `<script>` and a `<style>` raw unless its body starts with `{`), with its
  rows in `test/text-dialect.ts`.

- **Root region** (`entry: 'root'`): the file is the children of a frame that never pops
  (`html.ts`). Its own facts: a tag-name state (`tagName`: right after `tagOpen` / `tagOpen
  closeMarker` that token alone is tried, by its own pattern, and lexed nowhere else; where it does
  not match there the tag has no name; further `closeMarker`s keep the position: so a template's
  attribute name parts can exclude `:` `.` while `svg:rect` is one tag name, and `</ p>` is no close
  tag of `p`), `ignoreNameCase` (an end tag closes the start tag of its name in any case, and the optional
  end tags find names so; without it names are compared exactly, as XML's are), `voidTags` (an open tag's
  void name is retagged), tag tokens tried only after a literal (`tagTokens` entry `{ token, after }`:
  HTML's unquoted value after `=`; with `inner`, only after a literal that stands inside a name: Vue's
  modifier, the text after each inner `.` of a directive's name, so `:a.[b.c]` has the modifiers `[b` and
  `c]` while `.a` at a name's start is an argument), `rawText[].ignoreSelfClose` (`<script/>` opens script data),
  the root's own raw list (`root.rawText`, below "Raw text": a Vue SFC's top-level blocks); a
  root region may omit `closeTag` (two literal tokens), `selfClose` and `hole`. Its tags are not
  code where its grammar puts no `tagOpen` in a tag (below, "A tag's content"), and its non-skip text
  tokens are lexed only in the children. The interpreter's lexer and the portable lexers run it
  (`ElementPlan.root`). TRANSITION: the markup-mode generators read the markup view derived from
  the same declaration (`markupOf`, `src/grammar/markup-view.ts`). Exit: landing 7 (the region
  generators render a root region).
- **An element's name in a code region** (`tagName` in a region entered from code; `jsx.ts`): the RULE of the
  name (a root region's `tagName` is a token). One arm must have the shape `tagOpen NAME … tagClose content*
  closeTag NAME tagClose`; its end tag then has to spell the start tag's name, token by token, white space
  and comments ignored, so `<a.b></a . b>` matches and `<a></b>` is a syntax error. The parser compares
  (`mkNames`, `src/ir/cursor.algo.ts`; the interpreter's `matchMarkupContainer`), the lexer only counts the
  open elements. So in `<a><b></a>` the `</a>` ends `<b>` (`expected '</b>'` at the name), and the text after
  it is lexed as the children of `<a>`. Without `tagName` names are not compared.
- **A tag's content** (`src/grammar/grammar-analysis.ts`, read by both lexers):
  `tagOpenInTag`: a `tagOpen` in a tag is code (type arguments; an element after `=`) only where
  the grammar can put one there: the literal is reachable from a tag's content (an element arm's
  items between `tagOpen` and `tagClose` / self-close, and a close tag's name) outside holes (TSX,
  JSX: true; the dialect fixtures, HTML: false). `tagBlankOf`: a tag's whitespace is the engine's
  minus every unit that can begin one of the region's tag tokens or its tag-name token (JSX: the
  engine's; HTML: tab, LF, FF, CR, space, WHATWG's tag-state whitespace).

Not built: nothing of the list that stood here.

The portable lexers (TypeScript, Go, Rust) carry the same frames (below, "The portable lexers"):
JSX, TSX and both dialect fixtures have portable parsers, checked against the interpreter by
`test/portable-targets.ts`.

## The model: a region is a declared lexer state

One frame stack. A frame is a state; each state has a small ordered list of its own tokens tried
before the ordinary scan, an optional run token, the openers that push another state, and its
closer.

| state | run token | own tokens (tried first) | pushes | pops at |
|---|---|---|---|---|
| code hole (`{`, template `${`) | none: ordinary scan | none | element (entry rule), template, hole | its closer at brace count 0 |
| children | `text`, OPTIONAL: absent = children are code | `textTokens` | tag (at `tagOpen`; with `tagStart`, only before its class), hole, directive | the close tag of the last open element |
| tag (open / close) | none: ordinary scan, no regex | `tagTokens` | hole, nested element after `=`, type-argument depth (TS) | `tagClose` / self-close |
| raw text | ONE raw token up to its close tag | none | none | after the raw token (the close tag is lexed outside) |
| directive head (code) | ordinary scan | none | a hole (deeper than its own paren depth) | the body opener at its own paren depth |
| directive body | `text` | `textTokens` | as children; a tag opens its own frame | its closer at count 0, unless a continuation follows (then a head again) |
| root (whole-file markup) | the children state | as children | as children | never |

Common to every state: a frame is pushed before its opener token and popped after its closer
token, the token kinds come from the grammar's token declarations, and no state is
reconstructed on relex. What is specific to a region is data: the run token and its stop test,
the tag-start class, the raw-text tag set, its case rule and body condition, the directive openers.

## Declaration

```ts
elements: {
  tagOpen: '<', tagClose: '>', closeMarker: '/',
  text?: 'JSXText',           // children text run: its pattern (a run of a character class) IS the scan.
                              //   ABSENT → the children are code
  closeTag: 'JSXClose',       // token TYPE of tagOpen+closeMarker, lexed only in children
  selfClose: 'JSXSelfClose',  // token TYPE of closeMarker+tagClose, lexed only in a tag
  hole: { open: '{', close: '}' },
  tagTokens?: ['JSXString'],  // token TYPES lexed only in a tag, tried before the ordinary scan there
  typeParameters?: { head, signature },  // a tagOpen at an operand position that begins type parameters
  rawText?: [{ tags: ['style'], token: 'StyleBody', ignoreCase?: true, unlessBodyStarts?: seq(star(blank), '{') }],
  tagStart?: oneOf('/', '>', '{', '$', '_', range('A', 'Z'), range('a', 'z')),  // one-unit class
  textTokens?: [{ token: 'BlockComment' }, { token: 'LineComment', after: blank }],
  name?: 'jsx',               // the generators' prefix for the region (TextMate keys `jsx-element`, …);
                              //   absent → the grammar's name
  highlight?: {               // highlighter data; the lexer does not read it ("Highlighter data")
    tagName?: [{ match: seq(range('a', 'z'), …), scope: 'entity.name.tag' }, …],
    text?: [{ match: seq('&', …, ';'), scope: 'constant.character.entity', delimiters: 'punctuation.definition.entity' }],
    childrenScope?: 'meta.jsx.children',
    nameJoiners?: [{ text: ':', scope: 'punctuation.separator.namespace', prefix: 'namespace' }],
  },
}
```

The region's own tokens (`text`, `closeTag`, `selfClose`, `tagTokens`, the `rawText` tokens) are not scan matchers
outside the region, so `</` and `/>` are tokens only where an element says so:
`a </* c */ b`, `new Map</* c */string, X>()`, `x = />/.test(s)` lex as tsc lexes them.

`rawText` is a list of declarations, each in the shape of `MarkupConfig.rawText` plus its own
`ignoreCase` (an evaluated dialect has a case-insensitive `<script>` and an exact-case `<style>`).
The body's language is the grammar's `embeds` (an entry `{ token, tag, language }`): highlighter
data, which the lexer does not read. `unlessBodyStarts` is a pattern tested at
the body's first unit: when it matches, the element has ordinary children (the evaluated dialect
reads `<style>{css}</style>` as an element with a hole, and `<style> /* c */ {x}` as CSS: blanks
are skipped, comments are not). `tagStart` is a one-unit class (`MarkupConfig.tagOpenAfter` is
the same fact for a markup file): a `tagOpen` opens a tag, from code, in the children or after
an attribute's `=`, only when the unit after it is in the class. In the children any other
`tagOpen` is text: the run is the text token's class runs joined by such `tagOpen`s, so the text
token's own pattern no longer describes the whole run (its class excludes the `tagOpen`). In code
it is lexed by the ordinary scan (an operator).

`textTokens` (needs `text`) are scan tokens tried, in order, in the children before the text run;
they keep their ordinary meaning in code (the same `BlockComment` is a comment in both). A text run
stops where one of them matches: at the run's first unit always, further in the run only right
after a unit of its `after` class when it has one. So `a //b` is text then a comment, `a//b` and
`https://x` are text, and `//` right after a tag, a hole or another comment is a comment (a new run
starts there; the evaluated dialect keeps `/* a */// b` as text, its block comment not ending the
run). A skip token is skipped, as in code; any other is pushed. An unterminated `/*` matches
nothing, so it is text.

### Highlighter data

A region's highlighting comes from the region and its rules: the tag-name rule (the rule right after
`tagOpen` in an element arm) and its name shape (its identifier and the literals joining further
identifiers: a joiner that is one of the grammar's `regexContext.memberAccessTexts` is a member
accessor in a tag name, `.` in JSX's `a.b`; a joiner declared in `highlight.nameJoiners` splits off
a prefix; any other joins within one name), what a tag name is beside that (a sigil before it, `<@then>`; a word or
a token that is a whole name; each under its `contextualScopes` entry in that rule, else its own scope), the attribute rule and its assign
literal, the value's openers, the tag tokens' quotes, a nameless arm `tagOpen tagClose` (a fragment),
tag type arguments. `src/editor/region-view.ts` normalises this for every generator. What a dialect's
highlighting adds beyond its rules is `highlight`, and a dialect that declares none gets none:
- `tagName`: a tag name's scope, the first entry whose `match` matches the whole name. Without
  entries a name is `entity.name.tag`, or the `contextualScopes` scope declared for the tag-name
  rule. JSX declares React's split: a lowercase first letter (tsc's `isIntrinsicJsxName` range) is
  `entity.name.tag`, any other name `support.class.component`.
- `text`: scope-only patterns inside the children's text run (the lexer does not tokenize them):
  JSX's `&entity;`, its `&` and `;` scoped by `delimiters`.
- `childrenScope`: a scope over the children (JSX: `meta.jsx.children`).
- `nameJoiners`: at most one joiner of the tag-name or attribute rule that splits a name into a
  prefix and the name, with the joiner's scope and the suffix the prefix's scope takes after the
  name's (JSX: `{ text: ':', scope: 'punctuation.separator.namespace', prefix: 'namespace' }`, the
  XML namespace of `svg:rect`). A declared joiner that joins no name, or a second entry, is refused.

A grammar that declares no region gets no element layer in the generators, whatever tokens or
rules it has (a `/>` token and a `<`-headed rule are no longer read as JSX).

## Frame encoding

The template-hole stack is the frame stack (`templateStack`, one number per frame; `tkDp[i]`
records its depth at each token, saturating at 255; only a zero is read). The low 2 bits are
the kind:
- 0, template hole: the brace count above (step 4 with `elements`; the plain count without);
- 1, element hole: the brace count above, step 4. Its closer at count 0 pops it; the closer
  token is pushed inside the frame;
- 2, element frame: the sub-state in bits 2-3 (0 children, 1 open tag, 2 close tag) and the
  open-element count above, step 16;
- 3, raw-text frame: holds exactly the raw body token (pushed after it, popped after the token).

An element entered from code pushes one element frame (`6`: kind 2, open tag). Nested
elements in its children share that frame through the count. An open tag's end adds one; a
close tag's or a self-close's end removes one; at none the frame pops, and the token that popped
it carries flag 16, so `prevIsValue` treats it as a value. In a tag the ordinary tokens are
lexed with no regex; `<` after the tag name counts type-argument depth (`<List<string>>`);
`<` after `=` opens a nested element; a hole opener pushes an element hole. In the children:
`tagOpen + closeMarker` is the close-tag token (sub-state close tag), another `tagOpen` opens a
nested tag, a hole opener pushes a hole, and then either one text token (with `text`) or the
ordinary scan (code children: whitespace, comments, strings and every other token as in code).

**Raw text.** The element frame keeps, per frame, the index of its current tag's `tagOpen` token
(the tag NAME is the token after it; markup's `curTag` is the same fact). When an OPEN tag ends
with `tagClose` (not a self-close) and its name is one of a `rawText` declaration's `tags` (in
any case when that declaration has `ignoreCase`), the lexer finds the first
`tagOpen + closeMarker + name` after the tag (case-insensitively under `ignoreCase`) whose name
ends there: an ASCII blank of the tag, the `closeMarker` or the `tagClose` comes next, as HTML's
end tags have it (`</titles>` and the `</script" + ">` of a string are body). It pushes a
raw frame, pushes ONE token of the declaration's `token` over the body, and pops the frame
(unless the declaration's `unlessBodyStarts` matches at the body's start: then the children are
lexed as usual). An
empty body is no token; with no close tag the body runs to the end of the file. The close tag
is then lexed in the children as any close tag. A dynamic tag (`<{x}>`) has no name token and is
never raw.

**The root's own raw list** (`root.rawText`, a root region only). A tag opened while no element is
open is decided by this list instead of `rawText`: the first entry whose `tags` hold the name
(exactly; `'*'` holds every name) gives its body as one `token` up to its close tag, found
as above (exact case), unless the tag is self-closed (a `closeMarker` token right before its
`tagClose`) or the entry's `unlessAttribute` holds: every attribute `name` of the tag has one of
`values` (a value token's text without one pair of the region's `attributeQuotes` around it), or
the tag has none and `values` holds `null`. An
attribute is read off the tag's tokens: a token of that text not touching the token before it,
followed by the attribute assign (the literal of the `tagTokens` entry with `after`; its value is
the token after it), by a token it does not touch, or by the `closeMarker` / `tagClose` (no value).
To know "no element is open" the root frame then COUNTS open elements (in the bits above its
sub-state and name position): a named open tag that is neither void nor self-closed opens one, a
named close tag closes one (never below 0). An element closed by omission cannot be counted, so
the list is refused beside `markup.optionalEndTags`. Vue's SFC rule (`@vue/compiler-core`
3.5, `inSFCRoot`, `stateInSFCRootTagName`, `onattribend`) is
`[{ tags: ['template'], unlessAttribute: { name: 'lang', values: [null, '', 'html'] } }, { tags: '*' }]`
(`test/fixtures/vuesfc.ts`). Without the list the root counts nothing and every lexer is as before.
Relex: a root word with a count is not the children's plain word, so its tokens record depth > 0
and a window restarts only where the count is 0. An embed `tag: '*'` (a block of any tag) needs a
`'*'` entry of its token in this list.

A grammar without `elements` gets the lexer it had before regions existed, byte for byte.

**A close tag that is not finished** (total parsing: `parseTotal`, `createTotalDoc`). While a person types the close tag of a raw
element (`</`, `</tex`, `</textarea`) or after its `>` was deleted, a strict lex takes the rest of the file into the raw body. A
total lex looks for the place where that close tag was begun and ends the body there (`src/ir/lex-family.ts`, `lexElCut`). It
reads the body up to the element's own close tag; only where there is none does it take one of the `</` it passed, in this order:
the one with the most letters of the element's name; then one that a blank, a line break or a `<` follows, before one that runs
on into a word (`</texthello`), before the whole name with more letters and a `>` (`</textareas>`, in a root region only); then the
first. A `</` with a `>` behind it is otherwise somebody else's tag (`"</b>"` in a script), and so is one that a character no name
begins with follows (`"</"`). The search ends at a tag that opens an element of the same name: a close tag behind it is that
element's. In a root region the body holds the unfinished tag, with one diagnostic (`unterminated RawText`), and the element is
closed; in a region entered from code the body ends at the `</` and the parser asks for the `>`.

The strict parse decides: a text it accepts keeps its tree. HTML accepts `<title>a</ti<p>b</p>` where no open element needs an end
tag (the rest of the file is the title's text), so nothing is cut there; inside a `<div>` it is. The same holds for a top-level
block of an SFC. What the search cannot tell: `</` alone right before a word in a root region (`</hello`), and `</` alone in a region
entered from code, where the parser has no good repair for a close tag without a name; both take the rest of the file until the first
letter of the name is there. A root region that has both its own raw list and names compared in any case is lexed as before
(`hasCut`).

In a document the end of a cut body depends on the element's name, on the text from the body's start to the end of the file, and
the tree on whether the strict parse accepts. The name stands before every token kept for its sake; the end is asked again at every
edit behind it, on the new text (`relexCutsHold`), and the lexer starts before the body when it moved; the strict parse is made
again at every edit, from the rows before the body (`strictOfDoc`).

**A quoted value that is not closed** (total parsing, in a root region whose quoted value is a token of its own: HTML; not Vue and XML,
where the value is a tag token behind `=`). A strict lex reads `<div class="` up to the next quote of the page. In a text the strict
parse rejects, a total lex ends such a value early (`lexQuoteCut`) where the character behind its second quote shows that this quote
opens another value: a name goes on right behind it and is not itself `name="` (`class=" id="x"`), or `=` stands in front of it and no
blank, `>` or `/>` behind it. So does a value with no second quote. The value then ends at its first line break, `<` or `>` (not the one of `=>`), or in front of
the first attribute with a quoted value in it, whichever is first; the diagnostic is `unterminated AttrValue`. A value whose second
quote has a blank or `>` behind it, and no `=` in front, is whole, whatever it holds: `title="a > b"`, a `style` over several lines.

What the rule cannot tell, only in a text that is wrong somewhere: a whole value with a name glued to it (`a="x > y"c`) is cut at its
`>`; an open one stays long where the next quote has a blank on both sides (`a="b " c`).

In a document, whether a value is open and where it ends depends on the text from its first quote to its second (to the end of the file
where there is none) and on the name and the two characters behind that. All of it is asked again at every edit, for each open value
before the edit (`relexCutsHold`), and the strict parse is made again as for a cut body.

## Entry from code

How code enters an element is a fact of the grammar, computed once by
`tagOpenOnlyOpensTags(grammar, region)` (`src/grammar/grammar-analysis.ts`) and recorded by
`lexSpecOf` as `elementEntry: 'always'`. It is true when:
- every occurrence of the `tagOpen` literal in a rule is the first item of a sequence that also
  references the region's close-tag or self-close token (an element arm);
- no operator table lists it, and no `sep` uses it as its delimiter;
- no other literal, operator or scanned token can begin with it (`<=`, `<<`, a token whose
  pattern starts with `<`): the entry test runs before the ordinary scan, so such a token could
  never be lexed at a code position.

Then (`always`) every `tagOpen` in code, outside a tag, opens an element. Otherwise (the
`operand` entry) only a `tagOpen` where an operand may start opens one: `!prevIsValue()`, the
position where a regex literal may start, unless `typeParameters` says it begins a
type-parameter list. Declaring `typeParameters` on an `always` grammar is an error: a `tagOpen`
used only for tags cannot begin a type-parameter list.

| grammar | `tagOpenOnlyOpensTags` | why |
|---|---|---|
| JavaScript, TypeScript, JSX, TSX | false | `<` is a relational operator; in TS it also opens type arguments |
| `test/fixtures/elementdialect.ts` | true | `<` begins only element arms |
| a template dialect whose `<` is relational | false | it needs its own entry rule (below) |

`test/tag-open-entry.ts` checks each grammar and one near-miss per clause, and shows the lexer's
two behaviours on a toy where they differ (an element right after a value).

### TypeScript's vetoes (`typeParameters`)

- `head`: a character pattern tested right after the `<`: tsc's own JSX lookahead. `<T,`,
  `<T =`, `<const T,`, `<T extends U` begin type parameters; `extends =` / `extends >` /
  `extends /` are attributes. The pattern skips blanks, not comments: one that can pass every unit
  would make each tag count as read to the end of the text (Relex, below).
- `signature`: type positions (`type F = <T>(x: T) => T`, `{ <T>(x: T): T }`, `new <T>() => T`).
  tsc knows it is in a type; a lexer cannot, so the lexer guesses and the parser decides. The lexer
  opens an element at `<Name>`. Where the text after its `>` begins with `(`, it reads at most 256
  units on (`lexElGuess`): the closing `)` followed by one of `then` (`=>`, `:`), or a first
  parameter with a type (`certain`), or no closer at all and a first parameter (`unclosed`), is
  taken for a signature, and the text is lexed as code; a close tag before the `)`, or anything else after it,
  is text. The three tokens `<`, `Name`, `>` are the same in both readings, so nothing is lexed twice.
  In a hole of a tag's type arguments (`` <a<`${<T>() => T}`>> ``) no element opens: types hold none.
  A wrong guess is repaired by the parser as a wrongly guessed slash is (`src/ir/trail.algo.ts`): after a
  type-parameter list it demands code where text follows (step `recode`), after an element's start tag it
  demands text where a `(` follows (step `retag`). Such a demand lexes the text again from there, and a
  document that holds a wrongly guessed head does so at each edit. It takes text that begins like a typed
  parameter and goes on with a comma or a `;` (`<li>(a: b), c</li>`), a signature with neither types nor a
  result (`interface I { <T>(x); }`), or a list that neither the pattern nor the guess knows (`<const T>(x: T) => T`
  in a type, a comment before the `,` or the `extends`).
  In an expression `<T>(x: T) => x` stays an error, as in tsc: that is a rule of the grammar (`noLoneName` in
  `jsx.ts`), and an arrow function's arms stand before the element's, as tsc tries them.

## Directives

A directive is a children item `@if (head) { children }`, optionally followed by continuations
(`@else if (…) { … }`, `@else { … }`, `@empty { … }`, `@catch (e) { … }`, `@pending { … }`).
Its head is code, its body is children closed by the hole closer. Nothing about it is
dialect-specific in the lexer; every literal comes from the grammar.

**Declaration: none.** The directive table is DERIVED, as the entry is, by
`directivesOf(grammar, region)` (`src/grammar/grammar-analysis.ts`) and recorded by `lexSpecOf` as
`elementDirectives` (absent when there is none, so the lexer is byte-identical); a region without
`text` has none (code children lex a directive as code):
- the CHILDREN items are the items repeated between an element arm's `tagClose` and its
  `closeTag` (the `many(Child)` there), and the items of every directive BODY;
- an OPENER is a literal that begins a children item (rule references at the item's head
  expanded), other than `tagOpen` and `hole.open`, with its REQUIRED NEXT: every literal sequence
  that must follow it in its arm, up to the head's `(` or the body's `hole.open` (`@if` → `(`;
  `@for` → `await (` or `(`; `@try` → `{`);
- the HEAD is that `( … )` group; the BODY is a reference to a rule whose every arm is
  `hole.open … hole.close`, and it must follow the head's `)` (or the opener sequence);
- a CONTINUATION is a literal that begins the items after a body (`opt(Else)`, `opt('@empty',
  Body)`), with its own required next (`@else` → `if (` or `{`); it is itself a directive arm;
- a CODE BLOCK is a children item whose literal ends with `hole.open` and whose last item is
  `hole.close` (`@{ … }`).
The table the lexers receive: `{ openers, continuations: { lit, nexts: string[][] }[], blocks:
string[] }`. The text dialect's, printed by its gate: openers `@if (`, `@for await ( | (`,
`@try {`; continuations `@else if ( | {`, `@empty {`, `@pending {`, `@catch (`; block `@{`.

**Refusals, loud.** An arm the lexer could not delimit in text is REFUSED by name with its reason
(`directivesOf(…).refused`), and `lexSpecOf` throws listing every one: a grammar author never gets
a directive silently lexed as text. The reasons, each a row of `test/text-dialect.ts` on a toy:

| arm | witness | reason |
|---|---|---|
| a bare head | `['@if', Expr, Body]`: `@if x {` | an expression stands between the opener and its body: the body's `{` cannot be told from one inside the head (an object literal, a block-bodied arrow) |
| an opener followed by an expression | `['@case', Expr, ':']`: `@case x:` | the same: no literal says where its item ends |
| an opener with nothing after it | `['@here']` | no head and no body |
| a head not followed by a body | `['@if', '(', Expr, ')', Text]` | the head's `)` is not followed by a body |

**The opener test** at a unit q of the children (a run's start, or inside a run: `a@if (` ends the
text before the `@`): the opener literal at q; when it ends with an identifier unit, the unit after
it is none (`@iffy` is text); then code trivia (whitespace and the grammar's skip tokens); then one
of the required next sequences, each literal separated by trivia, a word literal again not running
on (`@for awaits (` is text). Any other `@word` is text. Its read, to the unit after the last
literal it compared, counts as a read past the token (the relex's look end): a comment in the trivia
can reach the end of the file. The opener token itself is then lexed by the ordinary scan inside the new frame (a word
literal is a keyword of a scanned token, `AtWord` in the fixture, as `if` is of the identifier).

**Frame kind and encoding.** An element frame (kind 2) with sub-state 3, the one free sub-state:
- HEAD: the count field (bits 4 and up) holds `p + 1`, `p` the paren-head stack depth when the
  head began. The head is lexed by the ordinary scan as code (`prevIsValue` treats sub-state 3 as
  code, not as a tag). A `hole.open` at depth `p` is the body's opener (count field 0); a deeper
  one pushes an element hole. Since the derivation admits only a parenthesised head or none, every
  `{`, `[` or `(` inside the head is at depth > `p`: `@if ({a}.a) {` and `@if ([{a}][0]) {` open
  their body at the `{` after the `)` (rows).
- BODY: count field 0. Lexed as children (text, text tokens, holes, openers, tags), except that
  a `tagOpen` pushes a NEW element frame (`6`, as an entry from code does), and a close tag pushes
  a close-tag frame (`10`) that pops at its `tagClose`. So a stray `</q>` in a body is lexed as a
  close tag, its name and `>`, and the body goes on; the PARSER then sees a close tag where the
  body admits only children items and rejects (a must-reject row). A `hole.close` at count 0 is the
  body's closer: its token is pushed inside the frame, then the CONTINUATION test runs after it
  (blanks, the literal, its required next; read recorded): on a match the frame returns to HEAD
  with the current paren depth and the ordinary scan lexes the continuation; otherwise the frame
  pops and the rest is the enclosing children's (`@if (a) {y} @else x`: ` @else x` is text).
- A code block opener pushes an element hole (kind 1) before its token; its closer at brace count
  0 pops it, as any hole.
A grammar without directives keeps sub-states 0-2 only; its lexer is byte-identical.

**Entry / exit.** Entered only from the children (an element's or a body's): a directive is a
children item. Exit: the body's closer with no continuation after it. In code an opener literal is
an ordinary token; a directive at statement level in code would need its own entry rule (as an
element there does), which is the line-start class.

**Relex anchors.** Unchanged rule: the frame is pushed before the opener token and popped after
the last body's closer, so every directive token records depth > 0 and the token after the frame
records the enclosing frame's depth (> 0: a directive lives in children). The two reads past a
token's end + 1, the opener test and the continuation test, widen the relex's look end, so a
comment left open in their trivia (`@if /* (`) flags every token after it.

**What stays undecidable** (lexer-local): the refused arms above (a bare head, `@case x:`); a
directive at statement level in code (the line-start entry class); an `@word (` in text that the
author meant as text (the evaluated dialect lexes it as a directive too, so the derived test agrees
with it).

## What a lexer-local region cannot decide

tsc's scanner is driven by its parser: the parser knows whether a `<` is in a type or an
expression, and rescans children as text. Here the lexer runs before the parser and is a pure
function of the text, so the region is entered from what the lexer sees. In general form: these
are the shapes whose token stream depends on parser context. Each is an expected-fail row whose
cause is "needs parser context", not to be shaved with more lexer heuristics.

| shape | witness | lexer reads | tsc reads | row |
|---|---|---|---|---|
| an element after a statement that ASI ends on a value (the `prevIsValue` class, as `/re/` there) | `import a from "b"`⏎`<h>it's</h>;` | a comparison | an element | `tsx-conformance` |
| (planned) an element on the line after a value, in a grammar whose `<` is also relational | `x`⏎`<b/>` | a comparison | the evaluated dialect: an element (its line-start rule) | the dialect fixture's gate |

Counts over the reachable real TSX (868 units: every `.tsx` file and `.tsx` / `.jsx`
`@filename` section of tsc's tests, the evaluated dialect's own sources; 1,410 JSX elements):
2 for the first. The
corpus is small: these counts show the shapes are rare in tsc's tests, not in code at large.
(The attribute-string backslash, once a fifth row, was a missing tag-only token, not parser
context; `tagTokens` fixed it.)

Not cases: code children and directive bodies (code frames); a directive opener in text that
the author meant as text (the evaluated dialect lexes it as a directive too, so a derived
opener test agrees with it).

**The principled alternative (not built).** The token stream would depend on parser context, as
in tsc. Here that is more than a mode switch: the packrat memo is keyed by token index, longest-
match candidates speculate over one stream, three targets lex in one batch before parsing, and
relex anchors assume one stream. The smallest version is a local lattice: where both readings of
a `<` are viable the lexer records both, rejoining at the first offset where the two frame
stacks are equal (frames are integers, so the test is cheap), and positions become lattice
nodes. The element reading of a type-position `<T>(x: T) => T` never rejoins, so it needs a bound.

## Relex

The rule is the template rule, unchanged: a window restarts at a token recorded at depth 0
(outside every frame), the last one before the edit however far back it is, and resyncs only at
depth 0 on both sides; the frame stack is never reconstructed. So an edit inside an element or a
template relexes that whole outermost one.

A token is also decided by what its lexer READ: its match, and the failed attempts before it at
its start (the anchor rule, stated at the top of `src/ir/relex-family.ts`). The read bounds are the
shared functions of `src/grammar/lex-match-plan.ts`: `failRead` for a failed attempt (the read-end
routine `readEnd` of `src/ir/lex-family.ts`), `overTrigger` and `examinedUnits` for a match (a lazy
repeat bounded as the regex runs it, so a block comment reads nothing past its `*/`). The portable
relex checks them at relex time. Such reads: a regex attempt that
falls back to division (to the end of its line), an unterminated block comment (to the end of the
file), a number that backed up inside its own pattern (`1._x`), and a type-parameter head veto
(its match and the unit its trailing lookahead reads: it decides the `<` before it; a failed head
opens an element, whose frame already holds what it read).

Resync compares the paren-head stacks by their trajectory since the divergence point; a `(`
stands on it at the depth before its own push, so an entry both lexes pushed after the
divergence (`if (q)` edited to `ifx (q)`: a control head in one, not in the other) is never taken
as shared.

Reads of the region's own decisions: a tag start reads the unit after the `tagOpen` (within the
`tagOpen` token's end + 1, or inside the text token that goes on over it), except where a text run
stops at a `tagOpen`: it stopped because the unit after it starts a tag, a read one unit past the
text token's end + 1, so the frame step widens the look end over it (`<p><br>x y</p>` with a space
inserted after the `<`: the text token is lexed again); a raw-text body
condition reads the body's leading blanks and one unit after them, all inside the element frame
(the element's close tag, or the end of the file, comes after them): neither is recorded. A text
token's attempt is a scan matcher's attempt and is checked as one (its read end, its over-read):
an unterminated `/*` in text reads to the end of the file, past the element's close tag, so no
token after it is a restart anchor (`<p>q /*</p>; z = 1;` with `*/` inserted at the
end: without the record a restart at `1` keeps `</p>` as a close tag).

Per state: a frame is pushed before its opener and popped after its closer, so the opener and
everything inside record depth > 0 and the token after the closer may record 0. Raw text:
the raw token is inside its frame, the close tag outside; the raw token's end is decided by the
text after it (the first close tag), and it lies inside its element frame, so it is never an
anchor. Root region: the interpreter's lexer keeps the root frame on the stack, so every token of
a markup file records depth > 0 in the interpreter (it has no relex). The portable relex counts
the root frame only while it holds a tag (`relexRootDepth`): the root's children are depth 0 (the
state "root children, no open frame" is the lexers' start: lexFrom pushes the root frame on an
empty stack).

`test/incremental-grammars.ts` has the exhaustive frame class: every one-character insertion of
the characters that open, close or change a frame, and every deletion, at every offset of
documents with frames (templates, JSX text and holes, signatures, attribute strings, code
children with directives, dynamic tags and an element right after a value): edited ≡ fresh.

## The portable lexers

Built from one plan (`ElementPlan`, `src/ir/parser-ir.ts`) and one family of shared routines
(`src/ir/lex-family.ts`, `elementFns`), printed by each target:
- the frame step (`lexElFrame`): what an element frame on top of the stack lexes at a position
  (children: close tag, nested tag, hole, text run; tag: tag tokens, self-close, tag close with
  type-argument depth, nested element after `=`, hole), as (end, kind, literal, new top frame,
  frame to push, type-argument depth, look end);
- the type-parameter veto (`lexElOpens`): the head pattern matched as the interpreter's regex
  matches it, and how far it reads; the guess at a signature (`lexElGuess`);
- the raw body (`lexElRaw`);
- a text dialect's tests: the tag start (`lexElTagStart`, called by the printers at the entry from
  code too), the stop of a text run inside it (`lexElTextStop`: a text token, its `after` class
  permitting, or a directive opener), code trivia (`lexElTrivia`), and the opener and continuation
  tests (`lexElDirOpen` / `lexElDirCont`, each table unrolled at generation). Their reads (a text
  token's or a skip token's failed attempt, the furthest unit a directive test compared) widen the
  look end.
In a directive the frame step needs the head's paren depth (the paren-head stack's length, a
parameter only then). It reports an opener as an empty token (end = p): the printer pushes the frame
(a head, or a code block's element hole) and the ordinary scan lexes the opener inside it; a body
closer with no continuation pops with frame -2, which ends no element (the closer is no value);
`prevIsValue` treats sub-state 3 as code, and a tagOpen in a head opens no element.
The printers place these in the dispatch loop and keep the state: the frame stack (the template
stack, with element holes counting braces as template holes do), whether the last token ended an
element, the type-argument depth, the look end, and (raw text) each
element frame's tagOpen token index.

Differences from the interpreter, none visible in the token stream:
- Relex: a token's depth (`relexDepth`, `src/ir/relex-family.ts`) is the frames open after it, plus
  one when it ended an element, plus one when it starts before the look end: the furthest any
  lookahead read (the veto's pattern, the guess at a signature, a tag
  token's failed attempt). Anchors and resync need depth 0, as for templates.
- A region's own tokens carry no literal id (0), as in the interpreter: the parser matches a
  literal by its id alone, so a text `if` must never be the keyword. A Doc keeps the lexer's own
  tokens across edits (below, "A document's tokens"), so it never derives an id from text.

## What the portable lexers need

1. Frame kinds: template hole, element hole, element frame, and a raw frame (kind 3): one body
   token up to `tagOpen + closeMarker + name`, pushed inside the frame; the close tag is lexed
   after the pop. Per declaration: tag names, token kind, `ignoreCase`. Empty body = no token;
   no close tag = to the end of the file; only an open tag ended by `tagClose` enters it.
   `unlessBodyStarts` per declaration: a pattern tested at the body's first unit; when it
   matches, no raw frame (the children are lexed as usual).
2. The tag-name span: the index of the token right after `tagOpen` in an open tag, kept per
   open tag, so the tag's end can test it against the raw-text set.
3. Optional children text: absent means children are lexed as code, with tags, close tags and
   holes still tracked; a `tagOpen` in the children always opens a nested tag.
4. Per-state ordered token lists tried before the ordinary scan: `tagTokens` (in a tag, outside
   holes and type arguments) and `textTokens` (in the children, before the text run; a text
   token's `after` class tested on the unit before it inside a run; its failed attempt and its
   over-read recorded as the scan matcher's).
5. The text-run stop test: the text token's class, plus the tag-start test (a `tagOpen` stops the
   run only when the unit after it is in `tagStart`; otherwise the run goes on over it), plus
   the text tokens (a run stops before one that matches, `after` permitting), plus the
   directive openers (the opener test); more than a character class. The tag-start test
   also gates every other place a `tagOpen` opens a tag: the entry from code and the nested
   element after `=` in a tag.
6. Entry as a switch on the derived value: `operand` (`!prevIsValue()` + the `typeParameters`
   vetoes) or `always`.
7. A root region that never pops, with the depth counted excluding it.
8. Unchanged: one stack; push before the opener, pop after the closer; restart and resync at
   depth 0; the depth record saturates
   at 255. The type-parameter head veto is a READ (anchor rule (ii)), not a depth: its match
   decides the `<` and reads up to the unit after it (its trailing lookahead), `overTrigger` /
   `examinedUnits` of `head`; the portable relex checks it with the other reads.
9. The guess at a signature is made where a text run begins, and the parser's demands override it.
10. Directives (`elementDirectives`, derived): the opener and continuation tables (literal, word
   flag, required literal sequences), the code-block literals; the opener test (literal, word
   boundary, trivia = whitespace + skip tokens, a required sequence) in the children at a run's
   start and inside a run (a run stops before an opener); sub-state 3 with the count field = head
   paren depth + 1 (HEAD, code) or 0 (BODY, children: a tag pushes its own frame `6`, a close tag
   `10`); the body opener at the head's own paren depth; after a body's closer the continuation
   test (leading blanks allowed), back to HEAD or pop; both tests' reads recorded (the relex read
   rule); `prevIsValue` treats sub-state 3 as code.

## What the generators need

- Region-only tokens (`text`, `tagTokens`): no flat top-level match (done in `gen-textmate` /
  `gen-monarch`; the element patterns paint them).
- Code children: the element body patterns include the code grammar (`$self`) instead of the
  fixed JSX children repository.
- Raw text with an embed: TextMate `begin` (open tag) / `end` (`</name`) with `contentName` and
  an `include` of the embed scope; tree-sitter a raw-text external token plus `injections.scm`;
  Monarch `nextEmbedded` at the open tag's end and `@pop` at the close tag.
- What a tag holds after its name: the items of the attribute rule in its order (sigils, name tokens,
  assigns, keywords, bracket groups, code and element values), read once by `attributePlan`
  (`src/editor/region-view.ts`). Known limits, each to be taken up when a real dialect needs it: TextMate follows a
  value without delimiters as far as a member path (`b=p.q`), not through an operator or a call (`b=f(x)`); an
  attribute whose name is also a keyword of the rule (`as`) is drawn as the keyword where the keyword may stand;
  and a block written as holes (`{#if}…{:else}…{/if}`) did not parse in a trial dialect, cause not looked into.
- Directives in children: keyword patterns inside the children, from the same opener literals
  (keyword + required next literal), and continuation keywords after a body.
- `textTokens`: the children's patterns include the text tokens before the text pattern, and the
  text pattern stops before them (`(?!/\*)`, `//` only after a blank).
- `tagStart`: the tag-open pattern requires the declared next-character class; the children's
  text pattern also covers a `tagOpen` not followed by it.
- `unlessBodyStarts`: the raw-text `begin` requires the body not to start with the pattern (a
  negative lookahead after the open tag), and the element otherwise takes the children patterns.
- Root region: today's markup TextMate output is that case: the markup-mode generators read the
  markup view derived from the root region (`markupOf`) until landing 7.

**TextMate: built** (`src/editor/gen-textmate.ts`, from `regionView` / `operandEntry` in `src/editor/region-view.ts`
and `directivesOf`): every item above except the root region, gated by `test/textmate-dialect.ts` on
the two dialect fixtures (every row passes; a dialect needs only its grammar file). What a
TextMate grammar cannot express, each a limitation stated where the pattern is built:

| limitation | witness | TextMate reads | the lexer reads |
|---|---|---|---|
| a hole is balanced only as deep as the code grammar's own brace patterns, and a dynamic close tag's hole one level (an `end` is one regex) | `<{a[{b}]}>x</{a[{b}]}>` (text dialect, whose code has no brace pair) | the hole ends at the inner `}`; the element does not close | a dynamic element |
| a directive's opener and its required literals must stand on one line (a `begin` is one line) | `@if`⏎`(x) { y }` | text, then a hole | a directive |
| a continuation keyword is matched anywhere an opener is (no "after a body" state) | `<p>x @else { y }</p>` | a keyword | text |
| an unterminated `/*` in text runs to the end of the file | `<p>a /* b</p>` | a comment to EOF | text |

Each row was run on the text dialect fixture (`test/fixtures/textdialect.ts`) and the committed
TSX grammar, against the interpreter's token stream.

**Monarch: built for element regions** (`src/editor/gen-monarch.ts`, `elementLayer`, from the same
`regionView`): one Monarch state per lexer state: `<name>_open` (the tag name by its name shape,
a fragment's `tagClose`, a dynamic tag's hole), `<name>_tag` (attributes, the assign literal, the
tag tokens' quoted forms, holes, tag type arguments, self-close, `tagClose`), `<name>_children`
(the text token's class with the `highlight.text` patterns, or code), `<name>_close`,
`<name>_hole`. Monarch's state stack is the frame stack, so nesting needs no counter: a nested
element is pushed and pops at its end; an element entered from a base state switches into the
`…T` variants, whose end switches to `value` (an element is a value, as `prevIsValue` reads it).
An `operand` region is entered only in the operand-position state `root` (where a regex literal
may start: the lexer's `!prevIsValue()`), so Monarch needs no lookbehind; an `always` region in
both base states; the `typeParameters` vetoes are negative lookaheads on the entry. Gated by
`test/monarch-dialect.ts` (the committed JSX / TSX artifacts, cross-checked against the
interpreter's token stream, and the two dialect fixtures in memory). Raw text: a tag name a
`rawText` declaration lists (a `cases` dispatch on the name, ASCII case-folded under
`ignoreCase`) has its own tag state, whose `tagClose` enters the body in the declared embed's
language (`nextEmbedded`: the embed scope's language, `source.css` → `css`; Monaco ends the
embedded text at the first close tag `tagOpen closeMarker name` on the line, as the lexer ends
the raw token), or without an embed one token of the raw token's scope; `unlessBodyStarts`
decides in a state of its own, over line breaks when the pattern begins with a repetition of a
class holding one (`star(blank)`). The same gate re-states the static checks of Monaco's Monarch
compiler on every Monarch grammar (Monaco itself is not run). Text tokens: tried in the
children before the text run (a block comment the code's pushed comment state, a line comment to
the end of the line); the run stops before one, and before one with an `after` class only right
after a unit of that class, a lookbehind within the run's own match (a run's first unit has been
tried by the token rules already; a dialect that also declares `highlight.text` is refused, since
a match of one ends a Monarch rule inside the lexer's run). Directives (derived, `directivesOf`):
the opener test is a lookahead (the literal, a word boundary from the identifier token's units,
a required literal sequence after whitespace or one-line block comments) tried in the children and
in a body, at a run's start and inside a run; then states pushed from the children, as the
lexer's sub-state 3: the required literals, the head (code; a `(` pushes a nested parenthesis
state, so `hole.open` opens the body only at the head's own depth), the body (children; a close
tag is pushed and pops at its `tagClose`), and after the body's closer the continuation test,
over lines, back to the required literals, or a pop. Unlike TextMate, a continuation is read
only after a body (`<p>x @else { y }</p>` is text). Monaco reads `@name` in a regex as an
attribute reference: every `@` before a word unit is written `@@` (`monacoRegexes`). What
Monarch cannot express, each an expected-fail row of that gate:

| limitation | witness | Monarch reads | the lexer reads |
|---|---|---|---|
| inside a pushed frame (a hole) Monarch is single-mode: it does not track values there | `z = <p>{a <b}</p>` | an element | a comparison |
| a member keyword before a tag: the base states read `new` as an expression head whatever precedes it (JSX; TSX's Monarch reads `.new` as a member) | `y = x.new <b> c` | an element | a comparison |
| the signature veto is a lookahead, which sees one line | `type G = <T>(`⏎`x: T) => T` | an element | a signature |
| a directive's opener and its required literals must stand on one line (the opener test is a lookahead) | `@if`⏎`(x) { y }` (text dialect) | text, then a hole | a directive |
| a block comment in text is a pushed state: an unterminated `/*` runs to the next `*/` or the end of the file | `<p>a /* b</p>`⏎`<p>c</p>` (text dialect) | a comment over both lines | text |

## Consumers (the evidence the model was built from)

| consumer | where it starts | children / body | text versus code | raw text |
|---|---|---|---|---|
| JSX / TSX | entered from code at an operand position; `<` is also an operator | text + holes + elements | stop characters `{ < > }` | none |
| a TSX template dialect (evaluated as data) | code; an element is render output only at a line start or after `;` | text + holes + elements + directives (`@if (`, `@for (`, `@for await (`, `@switch (`, `@try {`; continuations `@else`, `@empty`, `@case X:`, `@default:`, `@pending`, `@catch (`) + `@{ … }` code blocks, whose bodies are code; `//` and `/* */` comments in text | at every index of a text run: `<` followed by `/ > { @ $ _ A-Z a-z`, `{`, `}`, and a directive opener (`@`, a keyword, its required next character); any other `@word` is text | `<script>` (case-insensitive) and `<style>` (exact case); raw only when the body does not start with `{` |
| `test/fixtures/elementdialect.ts` | code; `<` only opens tags | code: elements, directives, `{expr}`, strings | n/a | `<style>` (exact case) |
| `test/fixtures/textdialect.ts` | code, at an operand position; `<` is also relational | text + holes + elements + comments | `<` before `/ > { $ _ A-Z a-z`, `{`, `}`, `/*`, `//` after a blank | `<script>` (any case); `<style>` (exact case) unless its body starts with `{` |
| HTML (`html.ts`, markup mode) | the whole file is children (a root region) | text + elements + comments + raw text | `tagOpen` followed by `tagOpenAfter` | `<script>`, `<style>`, … case-insensitive, with embeds |
| Vue / Svelte / Astro (not built) | root region | text + elements + holes + directives | as HTML plus the hole opener | `<script>` / `<style>` with `lang=` embeds |

Directive openers and continuations are derived from the grammar ("Directives").

## Inert elements

`elements.inert` (a root region only; Vue's `v-pre`) declares that an element whose start tag carries an attribute
named by `attributeName` is not the grammar's construct but the plain markup it is written in:

- every attribute of that start tag, the ones before the attribute too, and of every tag in its subtree is read by
  `attributeRule`;
- its children hold only `inert.textTokens` of the region's text tokens (no `{{ }}`);
- it ends at its own close tag: the open elements of the subtree are counted (a named open tag that is neither void
  nor self-closed adds one, a named close tag removes one). A void or self-closed one is its start tag alone. A
  raw-text one has its raw body as always.

One derivation serves every lexer (`markup-view.ts` `inertPlanOf`): the tokens a tag of an inert element is lexed
with are the region's `tagTokens` that `attributeRule` reaches, then the tokens only `attributeRule` reaches (HTML's
attribute name). Such a token is lexed nowhere else, so in a parser the token kinds choose `attributeRule` among the
attribute rule's alternatives and the parser keeps no inert state; `attributeRule` must be one of those alternatives.

The lexer decides at the tag's `tagOpen`, by reading the start tag as text (a name runs to a blank, the closeMarker,
the tagClose or the assign; a value is quoted or runs to a blank or the tagClose) for a name `attributeName` matches
whole. The root frame keeps the state above its element count: one bit while that start tag is lexed, then the count
of open elements of the subtree.

A name the pattern matches begins with the literal units every match begins with (`InertPlan.prefix`, `v-pre` for
Vue; none when a match may begin otherwise). The generated lexers read a start tag only when the prefix occurs at or
after the tag's name; elsewhere the tag carries no such attribute and is not read (the interpreter reads every tag:
the tokens are the same). They keep where the prefix next occurs (lexer state `inertAt`, searched again only when a tag
passes it: one search per occurrence, one pass over the text in all), so a text without the attribute pays one search,
and a tag before the last occurrence is read as before.

The generated TypeScript, Go and Rust lexers read it the same way (`ElementPlan.root.inert`; lex-family.ts
`lexElInert`, the text read, and `lexElInertEnd`, the tag's end; the root word's bit 30, `EL_INERT`, as the
interpreter's). Inside an inert element the word counts that element's own open elements, and the word outside it waits
in one lexer register (`inertRoot`), so neither count has a limit a text can reach. A tag's name token and the token before its `tagClose` are read from the tokens of the tag, which the
lexer holds (`tagAt`, as the root's own raw list reads them). In a relex:

- no token of a tag restarts one (the root word is not the children's plain value), so an edit in a start tag relexes
  from its `tagOpen`; the text read's end is recorded as the lexer's look end, so a token before that end restarts
  none either;
- a tag that was not read records no look end: its choice depends on whether the prefix occurs anywhere after it, which
  the relex checks at relex time (`relexInertStart`): an edit that makes the first occurrence after the tags before it,
  or removes the last one, is relexed from the last occurrence before it (the file head when none), so those tags are
  lexed again and their tokens and depths are a fresh scan's; any other edit leaves every kept tag's choice as it was;
- the children of an inert element restart and rejoin a relex as any others: a token's record holds both counts
  (`relexRootWord`) while fewer than 16,384 elements are open outside the inert element and fewer than 4,096 inside it.
  Beyond, no token is a restart point, and an edit relexes from the last one before: slower, the same tokens.

The text read's name test is the attribute pattern on the name's own text.

Where `attributeRule` is an alternative of the grammar's attribute rule (a parser needs it there), the TextMate
grammar draws that alternative only inside an inert element (`tm-rule-lowering.ts` `attributeRules`): outside one no
tag holds it.

Checked against `@vue/compiler-dom` 3.5.40 (`test/inert-elements.ts`, rows in `test/inert-cases.ts`, fixtures
`test/fixtures/vuetpl.ts` and `vuesfc.ts`); the generated parsers give the interpreter's tree on the same rows
(`test/portable-cases.ts`). An element left open inside an inert one (`<div v-pre><p></div>`) keeps the subtree open
past the outer close tag: Vue reports a missing end tag there, and the parse here is rejected; a recovering parse
(`parseTotal`) therefore repairs it otherwise than Vue does (the count is by named open and close tags, not by name).

## A document's tokens

An incremental document (`createDoc` / `NewDoc` / `Doc::new`, the builder and total documents too)
keeps two lists, one entry per token in each: the lexer's own token (kind, span, flags), which the parser
reads, and the lexer state after it (`AlignMeta`: depths, and three flags of the regex rule). What a token is,
the relex too reads from the first list. Both lists are made in
one place, the scan of a new document (`scanMetaToks`) and the relex of an edit (`windowRelexStep`,
`src/ir/relex-family.ts`): the tokens before the anchor are kept, the window's are the ones the lexer
just made, the suffix is the old one moved by the edit's length (its states hold no position). A token is never derived
from the text again, so its literal id has one source, the lexer. With validation on, a document compares the
lengths of the two lists before every step of a relex, and both lists with a fresh scan's after every edit
(`checkStreamEq`), every field.

An edit changes the two lists IN PLACE (`relexSplice`): the window's entries replace the old ones
between the anchor and the resync point, and every entry after them is moved by the edit's length
in one pass over both lists; nothing before the anchor is touched or copied. So the edits of one
call are all range-checked first (`checkEdits`: a malformed edit leaves the document as it was), and
a token or a metadata entry read from a document is valid only until its next edit, as its tree is.

The edit's ALIGNMENT (how many tokens at the start and at the end of the old stream are in the new
one: what tree reuse may adopt) comes from the same step, not from a comparison of the two streams
over the file: the tokens up to the anchor are kept and the ones after the resync point are the old
ones moved, so the comparison (`relexAlign`, the one function that also aligns two whole
lists) starts there and reads only the window's own tokens, before the lists change. For one edit
the result is the one computed over both lists; for several edits in one call it is the least of the steps'
(a token every step kept), which may be less than a comparison of the first and the last stream
finds (an edit and its undo in one call). With validation on, `relexEdits` copies the old list and
checks both statements after every step and call (the call's: the two lists do share that many tokens at the
start and that many at the end); a document reports a failure as `streamEq` false.
An edit that opens or closes a parenthesis changes the stack every token after it stands under, not the tokens: at the first
boundary where only the stack (`parenHead`) and the two values read after a `)` or a postfix operator differ, the old tokens
are WALKED under both states (`relexCarry`) instead of lexed again. What reads the difference is known: a token that begins with
a regular expression's opener (or, in JSX, a `<`), right after a `)` or a postfix operator whose own reading differs, and a
directive's opener. Up to such a token the old ones are adopted and only their depth and flags are corrected
(`relexCarried`, from the runs the walk recorded); at one that reads it the lexer runs again. The walk reads a kind and a flag
per old token and ends where the two stacks agree.
The text between two edits of a call is no text of the document, and need not lex (quotes put around a word are two
edits). Where the lexer stops in one, that edit and the rest of the call are made again as ONE edit of the text before
it (`joinEdits`), from the same lists: a step that returns an error has not changed them.
A strict document does the same from call to call (`relexHolds`): while its text does not lex it keeps the lists of the last text
that did, and the range in which the two texts differ. The next call is made on that text, the range and the call's edits as one
edit, so every statement above holds between those two texts. In a grammar with slash forms the parse of a text that does not lex can
still be asked for: a form it demands may give the text another lexing. So `relexEdits` also returns the tokens it lexed before it
stopped and how many old ones stand before them (`RelexMode.stop`), and each target parses exactly those. The kept lists hold no slash
state: they are the lexer's own reading, and a demand belongs to one parse (its log, its own list).

A strict document also keeps its tree and row table while its text is REJECTED, whether it does not lex or lexes and does not parse. The
table is then of an older text than the lists: `st.p` and `st.s` compose what the two share (the table's text to the lists', the lists' to
the new text) into a prefix and a suffix the two certainly share. The rejected parse adopts from the table as any other, and a node adopted after
the edit is moved in place, so it is moved back: nested rows moved are listed (`siteShift`'s blocks), each moved once, and the nodes the
parse made are cut off the arena. The table is dropped where that list is not complete or the alignment is not known:
an entry run taken to the end of the text (unlisted; a parse that got there and was still rejected is rare), a call that stopped
after the first of several edits, and, as for an accepted text, a parse that demanded a slash form and was accepted.
Before the lexer's error nothing after the edit is adopted, so nothing is moved there.

An indent grammar's lexer (yaml) is not one step per token, so its window is a run of the whole lexer resumed from a kept
token: a token's metadata says whether the lexer can be restarted after it (`td` 0) and how high the indent stack is
there (`fd`), both fields idle in that mode and written at the document's first edit, so opening one pays nothing for them, and the stack's columns are read back from the INDENT tokens. Where a restart is
allowed, and why no read of the edited text decided what stands before it, is derived from the grammar's indent
plan and token patterns in one place (`src/ir/indent-family.ts`, "The lexer restarted"; `indentRelexPlan`). An edit inside
a flow collection, after a tag directive or after an unterminated quote is relexed from the last restart point before
it, to the end of the text where the state never becomes one again.
A lexer mode without a windowed relex (a regex context or a template together with a newline token; an indent
grammar whose token reads `indentRelexPlan` cannot bound) lexes the whole text again and computes its alignment with `relexAlign` over both lists.

The anchor rule's reads (clause (ii)) are asked of a document's LONG READERS, not of every token before
the edit: a token whose read passes the end of the token after it by more than one unit (a regex attempt
that falls back to division reads to the end of its line, an unterminated comment attempt to the end of
the file). A division after a value is no long reader: the lexer tries no regex there. Whether one was tried is asked of
the same function the lexers ask (`lexIsValue`, `src/ir/lex-family.ts`), with the state the token before the slash keeps;
where that state does not say (inside a tag, after an element's end) the attempt is taken for made. A short reader before the anchor cannot reach the edit unless its next token ends at the edit
start, so the first token that read the edit is the first long reader whose read passes it, or one of the
tokens next to the anchor, asked directly. The document keeps the long readers in a list beside its token
lists (`relexLookSplice`, `src/ir/relex-family.ts`): each one's token index and how far it read, valid
below a frontier that starts at 0 in a new document; an edit's search asks the tokens from the frontier
on and records them, so a first edit asks what the walk over every token asked, and a later one only
what is new. After the splice only the anchor and the window's tokens are asked again, and the entries
after the window move by the token delta. A one-character edit of a 271 KB typescript text asks one token
instead of 56442. With validation on, the step also runs the walk (`relexWalkReads`) and compares the
anchor, and compares the list with a fresh one; a difference is `streamEq` false.

A total document (`createTotalDoc` / `NewTotalDoc` / `TotalDoc::new`) also keeps its FLAGGED tokens in a list beside the
token lists (`relexFlagSplice`, `src/ir/relex-family.ts`): the indices of the characters no token begins with and of the
tokens with a lexer diagnostic (an unterminated token, an identifier with an invalid escape; `lexFlags`,
`src/ir/lex-family.ts`). Whether the text lexed softly is whether the list (or the gap after the last token) holds one,
and its lexer diagnostics are those of the listed tokens, so an edit of a text without them asks no token outside its
window. An edit keeps the entries up to the anchor, asks the window's tokens, and moves the entries after the window by
the token delta. A kept token keeps its flag: its diagnostic's re-match is a read the lexer made when it took the token
(an unflagged one's own match; a flagged one's failed scan of its kind before the unterminated form, or the scan whose
match had the invalid escape), and the anchor rule proves none of them reached the edit. One flag is of another kind:
where elements begin inside code, the tagClose before a raw body cut to nothing (`<style></sty`) is listed too
(`relexCutBody`). Its tokens alone do not tell it from an operator (`T<style></s` is two comparisons), so the frames
decide: every token from the tag's `<` to the one behind the tagClose has one open. The relex starts, and joins the old
tokens, only after a token with none open, so what a kept flag was computed from is kept with it. With validation on, the list
is compared with a fresh count and the soft flag with the walks over every token (`hasUnknownTok`, the lexer
diagnostics of every token); a difference is `streamEq` false.

A total document's anchor rule reads the TOTAL lexer's plan (`lexLookPlan(ir, true)`), not the strict one's: a total
lex makes a token where the strict lex stops, after failed scans the strict plan never notes (it notes a failed attempt
only where a later candidate of its arm may still match, and in the strict lexer the last candidate's failure is the
lexer error). Its arms are the total lexer's (the scanned tokens, the unterminated forms, the punctuation), and every
candidate's failed scan is noted, the last one's too, since the arm always ends in a token: a character no token begins
with (all of its arm failed: `\u{`, whose identifier scan read to the end of the text, typed into `\u{a}`), or an
unterminated token of kind K (K's own scan failed: `"\x1`, whose string scan read to the end of the line, typed into
`"\x1E`). The kind does not say which candidate made a token of a kind with an unterminated form, so a token's read
also takes whether it is flagged: the document's list (`relexIsFlagged`; for validation, `lexFlagged`). An unterminated
form's own match reads nothing its kind's failed scan before it does not (it is that pattern without its closer;
`lexLookPlan` refuses a grammar where that does not hold). The long readers so found are kept in the document's list as
any other; on a text without flagged tokens the list is the strict plan's.

### Reuse in a broken text

A total document of a grammar with nested reuse sites keeps recording and adopting after its strict run
rejected the text: the recovering parse (`riTotal`, `src/ir/recovery-family.ts`) makes the table of the
tree it returns, and the next edit adopts from it, whether that edit's text parses or not. So a keystroke
in a text that does not parse re-parses the damaged statements or elements and reuses the rest, as a
keystroke in a text that parses does. What makes that equal to a fresh `parseTotal`:

- A row is made and adopted only by a NATIVE call of a rule's recording form (`enRule` under `riNat`, and
  `enIter`), never by an interpreted frame: a row stands for a strict parse of its tokens under its key,
  and `riNat` keeps a native call only when no bar lies in what it read plus two tokens, which a row's
  look extent answers for an adopted one.
- An entry is tried as ONE native iteration before its attempts (`riIter`): that is attempt 0 of
  `riAttempts` when it matches (no bar is set, so no repair fires). An entry RUN is not taken there: the
  look-back of `riTotal` re-parses "the previous entry", which a run would make several of.
- The interpreter's marks hold the table's length (`enMark` / `enReset`), and rows move with the slots a
  longest match drops (`riCand`, `REC_S_LONGEST`: `enRowsDown`), so the table is always the rows of the
  live slots, as in the native recording forms.
- While recovering, and over a recovered tree's table, `_adopt` takes no entry shortcut (the prefix run
  and `rest` assume a strict tree's entry rows and an adoption that is never undone), and no row is final
  where it is adopted: the adopted rows of the final table are counted once, after the parse.
- No recording form is called while a re-bind is open (`enRb`): its marks hold no table length and its
  capped operand reads a cut token stream.
- A repetition the interpreter runs whose body is one rule call takes the old rows of the following
  iterations as one block (`enRun`), each row under the test `riNat` would apply to it (one comparison
  against the least bar from the position) and the repetition's own guard set.

A text the total lexer found an error in (an unknown character, an open string, comment or template) keeps its table too.
Its strict verdict, which stands before the recovery because a text with a demanded slash form may parse, is bounded
(`strictOfDoc`): before the first token with an error the total lex's tokens are the strict lexer's, so the strict lexer
goes on from the last token of depth 0 there (`relexStrict`, `src/ir/relex-family.ts`), 64 tokens and then four times
as many while the parse examines the last one, and the parse adopts the document's rows before that token. The rows and
nodes this run makes are dropped. A parse that rejects before the strict lexer ended leaves one question open, whether a
lexer error stands further on (`parse()` reports that one first): `strict()` lexes the rest when it is asked. A demanded
slash form sends the verdict back to the whole text.

An edit inside one token of a broken text, or inside the blanks and comments between two tokens that do not touch, parses nothing:
the document keeps the whole tree. An open comment is the common case (it is no token: typing in it changes none), then an open
template or string and a word beside the damage. `relexHeld` (`src/ir/relex-family.ts`) decides it from the tokens alone: as many as
before, and each with its kind, literal, line break and touching neighbour, so the parse would take the same steps. The recovering
parse reads the TEXT of a token in two places only, and those rule the token out: a template piece's escapes, and an element's name
(two names are compared). The lexer's errors must be the same ones, moved. Then every place at or after the edit moves by its length
(the nodes, the rows' byte positions), the repairs, which the document keeps in tokens (`repairDiag`'s three ints), are worded again
(`unexpected 'x'` and `expected '</x>'` quote the text), and the strict error is found as in every broken text. No tree is kept over a
text whose parse demanded a slash form: its leaves are of a token list the edit does not relex (every TSX text with `<i>` typed before a
closing tag is one). Nor is it where a blank is typed between two tokens that touch: a zero-width node there may belong to either.

With validation the document checks the table it keeps (`assertRows`: pre-order, sub-rows inside their
row, each node in the tree once, no mark left) and compares its tree, diagnostics and strict error with a
fresh `parseTotal` (`align().treeEq`; Rust: `assert_rows`, `TotalAlign::tree_eq`, which the runner's
`batch-total-edit` folds into its validation flag; Go: `assertRows`, `TotalAlign.TreeEq`, likewise). In Rust
the recovering parse runs in the parser of the strict run (one builder: an adopted row's node is in the old
tree's arena; the strict run's nodes are cut back first), and its marks hold the table's length beside the
builder checkpoint (the native `Mark` holds none: the recording forms keep it in their frames). In Go it
runs in the direct engine of the strict run (`recovE`: the shared interpreter printed a second time, over
that engine, whose arena holds the old tree and whose recording forms and table make the rows; the strict
run's nodes are cut back first), while `ParseTotal`, over any `Builder`, keeps the interpreter over the
builder engine (`recov`), which has no table. In both an undone attempt leaves no node in the arena (the
undo cuts it back to the mark). The edit gate holds one shrunk fuzz session per way a row was once
kept or adopted wrongly, and keystroke sessions with their reuse counts (`BROKEN_REUSE`,
`test/portable-edits.ts`).

The arena of a Go or Rust document is reclaimed by one rule, stated at `shouldReclaim` in
`src/targets/target-go.ts`: a list of the arena longer than four times what the tree holds of it now; the
node list also allows the last fresh parse's count. The reclaim compacts the arena (`arCompact`,
`src/ir/arena.algo.ts`, authored once for both targets): the live tree is slid to the front in one pass
down (the live nodes found from the root: a kid's id is below its parent's) and one pass up (each live
node and its kid range moved to the next free id and slots: kid ranges ascend with the node id), the
document's row table and root follow (a row whose handle is a leaf, as an entry group's slot row can be, names a
token and stays as it is), and the edit adopts as any other; an envtpl session of the edit gate reaches it in Go and
Rust. A Rust builder that does not
override `Builder::compact` (default: none) keeps the old reclaim: the edit parses afresh in a new
builder. A handle held across a reclaim edit was never kept (a parse afresh renumbers every node); a
compaction renumbers the same way.

## Owed

- A document's two token lists repeat four fields (offset, end, kind, newline flag), so an edit
  moves every entry after it in BOTH lists (one pass, in place), and a document holds the positions
  twice (TypeScript no longer: a token is 12 B of one array and its metadata a number without a
  position; Rust: the token list once more, 16 B per token, kept in the builder where it keeps
  the parse stream, else in the document: `land/rust-edit-copies` removed the second list and the copy
  given to the parser per edit). Exit: the metadata without positions
  (pd, fd, flags, td only: every read of off / end / kind / nl in `relex-family.ts` goes to the token
  list), so the suffix pass moves one list and the metadata's suffix is not touched. Trigger: the next landing of the
  tree-reuse lane whose profile ranks the suffix pass or the token memory first (see the item on
  what an edit still does over the whole file, below).
- Incremental tree reuse has one mechanism in every grammar and target: reuse SITES (a row per node
  made at a site; `planSites` in `src/ir/parser-ir.ts`, the table in `src/ir/reuse-family.ts`):
  nested sites (html, the Vue fixtures, yaml) or an entry group (the entry rule's repetition: plan A, an
  iteration one rule call: javascript, typescript, …; plan B, a head rule then token-led segments:
  envspec, envtpl, where an iteration that leaves other than one child is a head row after its slot
  rows and the head before the repetition is a site of its own). The older top-level entry driver
  (`reusePlanOf`, `entryShell`, the engines' `EntryMeta` records, each target's `tryReuseW`) is
  deleted (`land/tree-reuse-plan-b`). The Rust `Builder`
  trait keeps one method of it, `validate_entries`: a document made with `validate` gives it the
  entry group's rows (`EntryMeta`: one per entry row, `kid_count` its slots; with nested sites the
  outermost rows, the nested ones checked beside it through `tok_range` / `span_of`) and the tokens
  before the edit.
- A strict document's tree is reused across the rejected texts between two that parse (`siteHold`); through
  `createTotalDoc` a recovered tree is never reused, and neither is one whose text has a lexer
  diagnostic. Trigger: a consumer edits through `createTotalDoc` in an editor.
- The Rust target's edit is counted by the profile job (`land/ci-edit-counts`): its section "Edit
  sessions" (docs/MEASUREMENT.md) counts four typing sessions, a strict and a broken one on
  `typescript.ts` and `html-text.html`, through each target's document, A against M. Its first reading
  put a strict Rust keystroke at 22% / 16% of opening the document (Go 5.9% / 7.0%), with `memcpy` at
  69% / 55% of the instructions: six copies per edit of the text or the token list that Go does not
  make. `land/rust-edit-copies` deleted them (the relex lends the text, `lend` in
  `src/ir/algo-ir.ts`; the parse borrows it and takes the tokens, kept once): per keystroke Rust
  `ts-strict` 867,307 -> 347,979 instructions (9.3% of open), `html-strict` 6,793,795 -> 3,840,213
  (9.3%), 581 KB -> 77 KB and 3.3 MB -> 387 KB allocated (Go: 90 KB, 404 KB). Still owed: Landing 3
  (`land/tree-reuse-align`) and the Rust part of `land/tree-reuse-nested-stmt` rested on Go's numbers
  for Rust and were not re-measured. Trigger: the next landing on the tree-reuse lane re-reads them in
  the edit rows.
- What a strict keystroke still copies (html-strict, per keystroke, Callgrind of master d715cc5c): (1)
  the new text, made whole by the relex's `splice` (`src/ir/relex-family.ts`): Rust about 0.37 M
  instructions (glibc's `rep movsb`, which Callgrind counts per byte), Go about 0.035 M for the same
  374 KB; exit: a relex that lexes a text edited in place (the old text read only before the edit and
  as the moved suffix). (2) The site-row take (`siteTakeRows` / `site_adopt`): since
  `land/row-table-in-place` the adopted rows are a plain copy (rows after the edit hold positions relative
  to the text's end, so no row is shifted or marked, `src/ir/reuse-family.ts` POSITIONS), but the copy itself
  remains: about 2.5% of a Go html-strict keystroke, Rust 0.44 M `memcpy` per keystroke (Callgrind, master
  a6db3eb1); exit: a table whose kept rows stay where they are (splice in place; the old table must stay
  readable for the recovering parse after a failed strict one). Trigger: (c) measured on CI (the
  `land/row-table-in-place` profile); decide the splice then. The flat entry family (`entrySiteFns`: envtpl,
  envspec, calc) still shifts its suffix rows. Both are shared-layer changes, measured by the edit rows of the
  profile.
- A rule call outside a repetition is a reuse site when its callee is a site callee already (a rule
  some repetition calls: `planSites`, the `cross` pass): the row stands for the callee's parse at its
  token under its key, whoever calls it, so a node that changes level between two parses (html /
  the Vue fixtures: an element at the top level and the same element as a `Node` child) is reused
  where the callee is the same. Two limits. (1) The row searched at a token is the OUTERMOST row
  there (`siteSeek`): where a wrapper's row and its callee's start at one token (`Node` around
  `Element`), a site of the callee alone does not find the callee's row under the wrapper's. So a
  site makes NO row at the token where the open site call around it started (each target's
  `site`: the row slot before it, written with its first token when it is reserved, starts there);
  its call still adopts where the callee's row is the outermost at the token (html's edit
  sessions reuse 491 rows, 488 without such sites; the code grammars' totals are unchanged by them
  but for typescript's 174 against 173). (2) A call outside a repetition whose callee no repetition calls is still no site (html's
  `opt(alt(Doctype, Element), …)` head when `Element` were not a child callee; plan B's head in an
  entry group is one), nor is a call whose callee is a Pratt rule; `ParserIR.sites.refused` names
  each refused call with its reason. Trigger: a measured edit whose re-parsed part is such a call's
  node (a long call's arguments, an array's elements: the oracle found the Pratt entry calls `Expr`
  / `Type` to depend on the frame around them, so they need their own proof).
- STATEMENT-LEVEL reuse sites in code grammars are in every target (`land/tree-reuse-nested-stmt`;
  in Go the direct engine's documents: `NewDoc`, `NewDocWith(*CstBuilder)`, the total document; in
  Rust every `Doc<B>` over a builder with `SUPPORTS_SHIFT` and the total document: Rust has one
  engine, generic over the builder, so its recording forms serve every builder). There a rule
  call in a repetition is a site when its callee is a rule-descent rule (javascript / typescript /
  the JSX grammars: `Stmt` in a block, `ClassMember` in a class body, `SwitchCase` in a switch,
  typescript's `TypeMember`), a row's key is its site and the inherited context word it was parsed
  under (`[Await]`, `[Yield]`, …: a statement of a body is not reused when `async` or `*` is typed
  on its function). An expression is never a row; a statement in a block below one (a function or a
  class that is an operand) is, once an edit has parsed it: opening a text makes no rows there. Two row tables remain, by the grammar's plan,
  not by the target: the PRE-order table (`SITE_FNS` in `src/ir/reuse-family.ts`: a row before its
  sub-rows, the outermost row at a token by a hinted binary search, runs of sibling rows taken as
  one block, no per-token index) for every grammar with nested sites, markup included; and the
  entry group's flat table (`entrySiteFns`: a search on token end, rows adopted in runs) for a
  grammar whose entry group has no nested site below it: plan B (envspec, envtpl: an iteration
  that leaves other than one slot, `EntryGroup.multi`, is refused nested sites by `planSites`) and
  every grammar none of whose rules qualifies (calc and most test fixtures). The flat table is the
  pre-order table of a tree of depth one; reading it through the pre-order engine would print one
  family fewer, at the cost of the pre-order engine's per-row work on a flat text (measured in Go:
  +8 to 11% per edit on a 4,703-statement text). Trigger: a measurement that the pre-order engine
  costs a flat text nothing, or a change to either front end that would have to be made twice.
- The edit gate's reuse total (`test/adopt-coverage.json`, per grammar and target, may only rise)
  counts ROWS reused over the gate's edit sessions (the documents' `reused`), not tokens: a row
  count is what every target's document reports. A count of tokens under reused nodes would say
  how much of a text an edit keeps; it needs one more number from the three documents. The Go part
  of `land/tree-reuse-nested-stmt` kept rows: a token count is not free in the emission (a row taken
  by a nested site may still be dropped, so its tokens would be counted where it becomes final, as
  its rows are by `siteCount`, but outermost rows only: a second walk of the final stretch, in the
  shared family and every target's document and `Align`). Trigger: a consumer or a gate that needs
  how much of a text an edit keeps (not the row count).
- The refused-piece rule keeps a rejected run's diagnostic equal to a fresh run's: the register of
  the farthest template piece a `cooked` reference refused (`_tf` / `tfEnd` / `tf`) is a
  farthest-failure record, never undone (an attempt that refused a piece and was undone leaves it
  noted, as the interpreter's hint), and `rejectDiag` reads it only where nothing past the piece was
  examined (`tf + 1 >= look`). A run that adopts a row writes no register but takes the row's look,
  so a node makes no row only when its parse noted a piece at or after its first token AND the piece
  is the farthest token it examined (`ext <= tf + 1`, `SITE_TF` in each target's `_site`); where the
  node examined past the piece, the note can decide no diagnostic (the adopting run's look is past
  it already, and a later piece raises the register alike in both runs). Until
  `land/entry-row-refused-piece` the rule withheld the row for any noted piece: `await` / `declare`
  tried as a keyword over an invalid-escape template, then the statement parsed with the word as the
  tag, left its statement (and every row around it) without a row, and a validating document threw
  "entry rows vs root kids". The narrowed case is exhibited by no grammar: in javascript and
  typescript every statement reads the token after its last one. Trigger: the first grammar with a
  `cooked` template whose site callee can end at the template token.
- `test/look-extent.ts` holds a TypeScript, a Go and a Rust document's nested rows to the oracle
  of an entry row (the site's rule parsed alone from the row's first token under the row's context
  word: same end, same look extent, same node; Go's and Rust's rows also equal to the TypeScript
  document's).
- The row validator (a document made with `validate`) checks the pre-order table in Go
  (`assertRowsVsNodes`) and Rust (`assert_rows_vs_nodes`) for every grammar with nested sites (code
  and markup: the outermost rows in token order), and in TypeScript for a grammar with an entry
  group only (a TypeScript markup document's rows are checked by the edit gates' trees alone).
  Rust checks through the `Builder` trait: every row's tokens and span
  against its node (`tok_range`, `span_of`), the nesting, and the entry rows as the entry list
  (`validate_entries`: CstBuilder checks them against the root's children); that a NESTED row's node
  is in the tree (Go walks the tree for it) the trait cannot say. Triggers: for Rust
  the next change of `validate_entries` (it then gets the nested rows too), and for TypeScript's markup case a TypeScript markup document edited with
  validation in a gate that its trees do not cover.
- Every emitted parser carries its document: there is no emission without `createDoc`, and since
  this landing the rules that hold sites exist twice in a code grammar's TypeScript parser (a
  plain form and a recording form). A consumer who only calls `parse` ships the whole file
  (`docs/emit-sizes.json`: typescript 335,045 B in TypeScript). Estimated on that file by a
  name-based call graph from `parse`: about 40 KB (12%: the document, the relex family, the
  validators) is unreachable and a bundler can drop it; the recording forms (about 33 KB more, 10%)
  it cannot, because one driver (`runW`) picks the form by a flag at run time. Leaving the document out needs an
  emission option that prints neither the recording forms (`formsOf`) nor the document and its
  relex / reuse families, and a gate that the option's parser equals the full one's plain parse.
  Trigger: a consumer that ships a generated parser unbundled, or a report on the size.
- A shape build (`emitParser(…, { shape })`) has no document reuse: a shape plan carries no reuse
  plan (`planShape`) and no reuse site is printed for it, for an entry group or for nested
  elements, so every edit of its `createDoc` parses afresh (the shape gate pins `reused: 0`).
  Trigger: a shape that declares incrementality (the shape contract's reuse item).
- The row table's length is put back by the frames of the rules' recording form
  (`Forms.siteRules`), which exists and is proven for the frames of rd rules only (not a Pratt
  frame's nud / led, the operand re-bind, a template's frame): a recording form is never called
  from one of those (they call the plain forms), so no row is made under them.
- Reuse in a broken text, Go: the recovering interpreter is printed twice in a recovery build of a grammar
  with nested sites, once over the builder engine (`recov`: `ParseTotal`, over any `Builder`) and once over
  the direct engine (`recovE`: the total document, which records and adopts rows): about 40 KB of the
  emitted parser (typescript 663,897 -> 707,686 B, javascript 475,501 -> 516,793, html 205,448 -> 243,112),
  where Rust has one engine generic over the builder. Exit: one interpreter, over the direct engine, when
  `ParseTotal` over a custom `Builder` is narrowed to the `CstBuilder` or the builder engine is rebuilt on
  the direct engine's steps (the maintainer's decision on the public `ParseTotal(src, b Builder)`).
  Trigger: the next change to Go's builder engine or to `ParseTotal`'s signature.
- What a keystroke still leaves in a Go or Rust arena (the compaction above clears it; these make it fire):
  (a) every ancestor of the edit is a new node whose kid list is copied anew from the child stack, adopted
  kids included: measured in Go per keystroke (`$SHARED/scratch/reclaim/NOTES.md`), 584 kid slots in
  `parser.ts` (valid text), 9,415 in one 271 KB function, 2,332 in `go_spec.html`, 11,675 in a 334 KB Vue
  template, 1,313 to 17,314 in the broken sessions; the new list fits the old one's length for 93 to 100% of
  those slots and differs from it in 2 to 5 slots for valid text. Writing it in place needs each finished
  node to know the old node it replaces (nothing links them). Exit: that link, or a parent's list kept and
  spliced; trigger: a profile that ranks the copy (the arena's growth costs a compaction every 7 to 30
  keystrokes now: 0.2 to 1.7 ms each).
  (b) in `go_spec.html` with an element typed in the middle, a `$error` node over about 17.3k skipped tokens
  is made again on every keystroke where the recovery skips the rest of the text: 93% of that session's
  garbage. It belongs to what the recovery attempts, below ("what it does not reach", (1)), not to the arena.
  (c) the reclaim rule's walks (`countLive`, `liveNew`, `liveOld`) are still printed per target (Go,
  Rust), beside the shared compaction. Exit: moved into `arena.algo.ts` over the same externs; trigger: the
  next change to the rule.
- Reuse in a broken text, what it does not reach (each is which repairs the recovery ATTEMPTS, not a gap
  in the reuse; no machinery is owed for them here):
  (1) an unclosed element takes the rest of the text as its children in every attempt, and the old tree
  holds those nodes as top-level entries (a bare `Element` or text token there, a `Node` around it
  below): no row has the `Node` key, so every child is one native `Node` call that adopts an `Element`
  row or reads a token (measured on 327 KB of Vue templates, an element typed in the
  middle: 36,308 native calls and 20,129 adoptions per keystroke, no block run, 66 ms at the median
  where a fresh strict parse takes 38 and the keystroke took 122 before). Exit: the recovery not trying the whole suffix as children of an
  element opened by the edit, or the fixture's `Document` being `star(Node)`.
  (2) a keystroke whose fallback re-parents statements (a function's body becomes top-level statements,
  or the reverse) finds no row: the key of an entry iteration (`Decl | Stmt`, context word 0) is not the
  key of `Stmt` under the body's word (measured in one 271 KB function, typing
  ` if (ok) { … }`: the keystrokes ` if (o` and ` if (ok` match 1.95 M tokens natively, 17 per token, under
  105,864 adoptions, and take about 1 s as before; the other keystrokes of that session 26 ms at the median). Exit: the recovery keeping the function when
  one statement in it is damaged.
  (3) html's children repetition is `more Node` (a sequence), so no block run: one adoption per child.
  (4) a grammar with an entry group and no nested site (a flat table: the small fixtures) records
  nothing in its recovering parse, and a grammar whose entry iterations leave several slots (plan B)
  neither. Trigger: such a grammar with texts large enough to measure.
  (5) the entry loop adopts one row per undamaged entry and keystroke (no entry run with the look-back
  mark moved to its last row: that form had mismatches whose cause was not found). Trigger: a measured
  keystroke where the entry walk ranks first (a flat text of many small statements).
  (6) the re-bind's own marks carrying the table length, and adoption refused past a cap, instead of no
  recording form under a re-bind. Trigger: a measured keystroke inside a ternary's operand.
  (7) an edit inside an open comment or an open template: the tokens around it do not change, but the statement the open
  token cuts is recovered again at every keystroke. Exit: an edit that changes no token's kind keeps the recovered tree.
  (8) a parse that demands a slash form keeps no table, so the keystroke after it parses the whole text.
- Go: NESTED reuse sites (markup, and statements in code grammars) are in the direct engine only
  (`NewDoc`, `NewDocWith(*CstBuilder)`, the total document's strict parse). `DocWith` over another
  `Builder` (the `parserW` engine) adopts nothing in a markup grammar and parses afresh on every
  edit, as before sites; an entry group (code grammars) it records and adopts over a Builder that
  shifts, its top-level rows only (in the pre-order table: rows none below another), so an edit
  inside a function re-parses the whole top-level statement there. The builder engine would need a
  recording form of its own for every site rule (the direct engine's adds about 8 to 9% to a code
  grammar's Go parser). Trigger: a Go consumer edits a document through its own builder.
- Rust: a node the builder drops (`present` false) at a site, an entry iteration's included, makes a
  row of kind 0 (its tokens, no node; the rows under it are cut; adopted, it pushes nothing); no
  Builder with `SUPPORTS_SHIFT` in the gates drops nodes, so that path is reached by none and
  untested in Rust (Go's is reached through its builder engine). Exit: the first printed builder
  that drops nodes tests it, or the path is removed.
- In the portable lexers every region feature is carried (`ElementPlan`, the root region included:
  `tagStart`, `rawText[].unless`, `textTokens`, `directives`; the shared routines
  `lexElTagStart`, `lexElTextStop`, `lexElTrivia`, `lexElDirOpen` / `lexElDirCont`); a
  grammar that declares both elements and `newline` mode is refused.
- A tag's name position: `<p\u00a0a>` (parse5: one tag named `p\u00a0a`; here `p` and an attribute)
  and `</\u00a0p>` (parse5: a comment; here a close tag) come from the Name pattern and the
  tag-name position, not from a tag's whitespace; trigger: landing 3 (the tagName token work).
- The relex's clause (ii) charges html's `AttrValue` (`"…"` or `'…'`) with the read of its failed
  first alternative to the end of the text, though that attempt fails at its first unit: every
  attribute value before an edit then blocks the anchors after it, and an edit relexes from the
  file head (measured: median tokens relexed per edit html-text 36,469, html-dense 85,549, against
  5 with the bound tightened). A first attempt at the tighter bound (lex-match-plan.ts `ovr`,
  alternatives with disjoint first units) broke edited = fresh on 100 of 875 html edits and is not
  shipped; trigger: the next change to the relex look plan.
- A YAML flow sequence's items make no rows (`planSites` refuses `FlowSeqEntry`: a rule that recognizes before it builds, a pick rule), so an edit
  parses the whole sequence it stands in again. Trigger: a report of editing cost on JSON-like text.
- A YAML text the lexer stops in (an unclosed flow before a line at its indentation, a tab: `INDENT_ERRORS`) leaves its document without tokens, so every
  keystroke until the text lexes again reads it from its start, and the one that repairs it lexes and parses all of it: 12 of the 16 keystrokes of the
  `yaml-broken` session. Exit: the document keeps the tokens before the error; trigger: the next work on typing cost.
- A YAML document that is one flow collection (JSON-like text) holds no token the lexer can be restarted after, so an edit in it
  relexes the whole text, as before. Exit: the flow depth and its column kept as restart state; trigger: a report of
  editing cost on such a file.
- A markup Doc reuses nested elements (reuse sites), but an edit still does work linear in the file: moving
  the entries after the edit in both token lists, copying the adopted rows and moving the adopted nodes of the
  tree (inside the parse), and indexing the row table. (Go and Rust no longer count the live nodes per edit: the
  arena reclaim rule's counts are kept from edit to edit, `shouldReclaim` / `liveAfter` in `src/targets/target-go.ts`,
  and walked once after each parse afresh.) A suffix that needs
  no pass at all means positions relative to a moving base, in the tokens, the rows and the nodes together.
  Trigger: the tree-reuse lane's next landing (the profile after `land/tree-reuse-align`, in
  `docs/MEASUREMENT.md` or that landing's message, says which is largest).
- Re-measuring the five undecidable JSX shapes on a larger TSX corpus.
- An inert element (`elements.inert`, below) is read by the interpreter's lexer and the generated TypeScript, Go and
  Rust lexers, and drawn by the TextMate grammar; Monarch and tree-sitter (`refuseTemplateFacts`) refuse the
  declaration. Owed: Monarch (a state pair for the inert subtree); tree-sitter (the external scanner's frame).
  Trigger: a grammar in the repository that declares `elements.inert` and generates Monarch or tree-sitter.
- The edit fuzzer (`test/fuzz-edits.ts`, docs/TESTING.md) drives the TypeScript target's documents
  nightly, and since `land/ci-edit-counts` the nightly also replays its sessions through the Go and
  Rust TOTAL documents, each state against that target's own `parseTotal`, on a weekday's subset of the
  24 grammars (`.github/workflows/fuzz-edits.yml` lists them; every grammar once a week; measured: the
  Tuesday subset, typescript adjjs tagtokdialect, 9 min with builds). Their STRICT document is still not
  driven: the runners' `batch-edit-session` reports only the last edit's state, so a per-edit check needs
  a runner mode that prints a state per batch, in the three printers' `emitRunner`. Trigger: the first
  mismatch the nightly finds in a Go or Rust document that a strict-document check would have found first.
- The tag repairs of a markup grammar's recovery (`src/ir/recovery-family.ts`, "Repairs scoped by a tag") find
  whether an end tag names an open container by a LINEAR scan of the open-container stack from the innermost
  (`riMkOpenIs`, one `enMkIs` name compare per entry; the compares are not counted as steps). Cost: S stray end tags
  on a stack of depth D take S x D compares; a chain of k unclosed containers closed by one ancestor's end tag
  (`<a>` x k `<x>` `<b>` x k `</x>`) takes about k^2/2, each container scanning down to `x`. Exit: a depth limit in
  the engine bounds D (and the native stack, below) and so the scan; a per-name count of open containers would make
  it O(1) but needs a name key consistent with `lexMkSame` (one more extern per target). Trigger: the engine depth
  limit lands (the lane on deep nesting overflowing the native stack: TS recovery overflows between 100 and 200
  unclosed levels, the strict TS parse of 3,400 nested valid elements overflows, both on master too).
- The same repairs bound a scope's attempts by its bars (RM_MAX_BARS = 32): rule (a), a tag that does not parse,
  needs a bar inside each tag, so a scope with more than 32 malformed tags costs 33 attempts before its last
  attempt, which makes every further one an `$error` without a bar of its own (`riMkLast`; measured, html,
  `<a ="1">x</a>` x n: 33 attempts and 13,152 steps for n = 34 rising to 84,223 for n = 3,400, about 21 steps per
  tag past the first 32). What remains: the 32 attempts before it are each a whole-scope attempt (constant in n, up
  to 33 times one attempt's steps), and a damage that rule (a) does not cover (a failure outside any tag: text,
  a comment) still ends in the totality fallback past 32 bars. Exit: attempts that keep the earlier attempts' work
  (a repair placed once is not re-derived), the general form of the two repairs over delimited groups (brackets).
  Trigger: a profile or report where a broken document with more than 32 damaged places shows the attempts' cost,
  or the bracket form of the repairs is taken up.
