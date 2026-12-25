# Writing a grammar

A grammar is a TypeScript module built from the combinators of [`src/api.ts`](../src/api.ts):
tokens, operator precedence, and rules. Everything language-specific lives in it; the engine
knows no language. The [README](../README.md#a-language-of-your-own) has a small example; this file has the rules a grammar
author needs.

## Token patterns are combinators

Token patterns are **combinators, not regular expressions**: `seq` / `oneOf` / `range` /
`noneOf` / `plus` / `star` / `altPattern` / `optPattern` / … assemble a structured pattern IR.
Regex is a *derived* backend, not the source of truth. A bare `RegExp` is not a valid token
pattern: `token(/…/)` is a `TS2345` type error.

| RegExp | Combinator |
|---|---|
| `/[ \t]+/` | `plus(oneOf(' ', '\t'))` |
| `/[A-Z_][A-Z0-9_]*/` | `seq(oneOf(range('A', 'Z'), '_'), star(oneOf(range('A', 'Z'), range('0', '9'), '_')))` |
| `/"[^"]*"/` | `seq('"', star(noneOf('"')), '"')` |
| `/\d+(\.\d+)?/` | `seq(plus(digit), optPattern(seq('.', plus(digit))))` |

`digit` above is `range('0', '9')`: patterns are plain values you name and reuse.

## Language facts are declared per token

Keywords, which token is the identifier, template-literal delimiters and the regex-versus-division
lexer ambiguity are declared on the tokens:

```ts
import { token, seq, altPattern, noneOf, anyChar, oneOf, plus, star, notFollowedBy } from './src/api.ts';

const escaped = seq('\\', anyChar());

const Template = token(seq(
  '`',
  star(altPattern(noneOf('`', '\\', '$'), escaped, seq('$', notFollowedBy('{')))),
  '`',
), {
  template: { open: '`', interpOpen: '${', interpClose: '}' },
});
const Regex = token(seq(
  '/',
  plus(altPattern(
    noneOf('/', '\\', '[', '\n'),
    escaped,
    seq('[', star(altPattern(noneOf(']', '\\', '\n'), escaped)), ']'),
  )),
  '/',
  star(oneOf('g', 'i', 'm', 's', 'u', 'y', 'd', 'v')),
), {
  regex: true,
  regexContext: {
    divisionAfterTypes: ['Ident', 'Number', 'String', 'Template'],
    divisionAfterTexts: [')', ']', 'this', 'true', /* … */],
    regexAfterTexts:    ['return', 'typeof', 'instanceof', /* … */],
  },
});
```

The template token says how a template is tokenized. Which rule parses its `${…}` holes is
declared where the token is *referenced*, because one token can serve two productions: a bare
reference takes the grammar's `expression` rule, and `withHoles(Template, rule)` names another
(TypeScript's template-literal type writes `withHoles(Template, $)` inside `Type`). A template
reference with neither is a `defineGrammar` error; no engine guesses the rule from where the
reference was reached ([`test/template-holes.ts`](../test/template-holes.ts)).

In a grammar with `indent`, a hole suspends the indentation: a line break inside `${…}` is white
space, no indentation or newline token stands there, no block scalar or raw block begins there, and
the lines after the template go on from the indentation before it. Tokens marked `blockOnly` are
read in a hole as on the line outside it
([`test/indent-extensions.ts`](../test/indent-extensions.ts), part 6). One check is not suspended:
in a grammar that also declares `blockScalar`, the further lines of a quoted scalar inside a hole must
still be indented more than the node outside. This limit is to be settled with
the first grammar that has `indent`, a template token and block scalars.

Whether a template's escapes must be well formed is also a fact of the reference, not of the
token. ECMAScript gives an untagged template a cooked value, so a `NotEscapeSequence` (`\u`
without hex digits, `\x1`, `\u{110000}`, a legacy octal `\01`, `\8`) is a syntax error in any
of its pieces; a tagged template (`` tag`\u` ``) has only a raw value and allows it. The grammar
says which references are untagged with `cooked(ref)`: every piece of a template matched there
(the whole literal, or the head, each middle and the tail) must contain only escapes of the
token's `escapeValid` pattern, else the match fails like any other mismatch (so
`` x = a < b > `\u` `` still parses as TypeScript's instantiation-tagged reading). A bare reference,
which is what every tagged site writes, checks nothing. The lexer never checks escapes and never
guesses tagged-ness from the previous token: `tokenize` returns the tokens of `` a = `\u` `` and
the parser reports `Parse error at offset 5: invalid escape sequence in template` (the offset of
the backslash); total parsing gives a tree with one diagnostic per refused piece.
`cooked(ref, { exceptNoSubstitution: true })` checks only an interpolated template's pieces: it
exists for TypeScript's template-literal type, which tsc 5.9.3's parser reads that way
(`` type A = `\u` ``, `` `\01` ``, `` `\u{110000}` `` and `` let a: `\x1` `` parse; `` type A = `\u${B}` ``,
`` `${B}\u${C}` ``, `` `${B}\u` ``, `` `${B}\01` `` and `` let a: `${B}\u` `` are errors 1125 / 1487). A
`cooked` reference is implemented in a Pratt rule's NUD arm; anywhere else `portableIR` refuses
the grammar.

Whitespace between tokens is skipped. In a language where it is text, as in a regular expression, the grammar
declares `whitespace: 'token'` and its tokens read it ([`regexp.ts`](../regexp.ts)); the interpreter alone takes such a
grammar so far.

## Element regions

A token-stream grammar can contain markup elements whose children are text (JSX) or code. The
grammar declares the region as data, `elements` (`ElementRegion` in [`src/grammar/types.ts`](../src/grammar/types.ts)).
The design, its frame encoding, its relex rules and what is planned are in
[`docs/REGIONS.md`](REGIONS.md). [`jsx.ts`](../jsx.ts) declares JSX's in `withJsx`:

```ts
elements: {
  tagOpen: '<', tagClose: '>', closeMarker: '/',
  text: 'JSXText',            // token(plus(noneOf('{', '<', '>', '}'))): its pattern is the text scan
  closeTag: 'JSXClose',       // `</`, lexed only in children
  selfClose: 'JSXSelfClose',  // `/>`, lexed only in a tag
  hole: { open: '{', close: '}' },
  typeParameters: { head: /* `<T,` `<T =` `<T extends U` */, signature: { open: '(', close: ')', then: ['=>', ':'], begin, certain, unclosed } },
}
```

How code enters an element is derived from the grammar (`tagOpenOnlyOpensTags` in
[`src/grammar/grammar-analysis.ts`](../src/grammar/grammar-analysis.ts)). When the grammar uses `tagOpen` only to
open tags (every `<` begins an element arm, no operator or other token begins with it), every
`tagOpen` in code opens an element. JSX's `<` is also a comparison, so there a `tagOpen` opens an
element only where a regex literal could start (the `regexContext` decision).
In a tag the ordinary tokens are lexed; after an open tag the children are one text token per
run (or, with no `text` token, code), holes, and nested elements; `</` and `/>` are tokens only
there ([`test/fixtures/elementdialect.ts`](../test/fixtures/elementdialect.ts) has code children). Element frames share the
template literal's hole stack, so an incremental re-lex restarts outside every element as it
restarts outside every template. `typeParameters` is TypeScript's: a `<` at an operand position
that begins a type-parameter list (tsc's own JSX lookahead for `<T,` / `<T extends U`, and a
`<T>(…)` signature, which the lexer guesses at from the text and the parser decides: after a
type-parameter list it asks for code, after a start tag for text, and the lexer reads on in that form).

A text token that is a whole declaration (XML's `<?xml …?>`, a `<!DOCTYPE …>` with its internal subset)
is one token to the parser. For the TextMate and Monarch grammars it can say what stands inside it:
`declaration: { attributes, names, words, tokens, subset }` on the token, and `markup.valueTokens` for the
tokens drawn inside a quoted attribute value (`DeclarationBody` and `MarkupFacts` in
[`src/grammar/types.ts`](../src/grammar/types.ts)). [`xml.ts`](../xml.ts) declares all of them.

A template dialect whose text may contain a bare `<` declares `tagStart`, the one-character class
a `<` must be followed by to open a tag (`<p>1 < 2</p>` is then text); a raw-text declaration can
carry `unlessBodyStarts`, a pattern under which the body is ordinary children instead (a
`<style>` whose body starts with `{` holds an expression). [`test/fixtures/textdialect.ts`](../test/fixtures/textdialect.ts)
declares both, with `textTokens` (comments in text: tokens tried before the text run, `//` only
after a blank) and directives in its children (`@if (…) { … } @else { … }`), which need no
declaration: their openers, heads, bodies and continuations are derived from the rules, and an arm
the lexer could not find in text is refused by name at load. [`test/text-dialect.ts`](../test/text-dialect.ts) has its rows.

An element rule that requires the end tag of a raw-text element, and of the elements around it, keeps the rest of the page in the
tree while that end tag is being typed (total parsing); a rule that lets them stand without it accepts the unfinished text as it
is, and the rest of the page is raw text ([REGIONS.md](REGIONS.md), "A close tag that is not finished").

### What a lexer-local region cannot decide

tsc's scanner is driven by its parser: the parser knows whether a `<` is in a type or an
expression, and rescans children as text. Monogram's lexer runs before the parser and is a
pure function of the text, so the region is entered from what the lexer sees. That is an
approximation of a decision that belongs to the parser, and it differs from tsc on exactly
these shapes. Each is an expected-fail row in [`test/tsx-conformance.ts`](../test/tsx-conformance.ts)
whose cause is "needs parser context"; they are not to be shaved with more lexer heuristics:

| Shape | Witness | Lexer reads | tsc reads |
|---|---|---|---|
| an element right after a statement that ASI ends on a value | `import a from "b"`⏎`<h>it's</h>;` | a comparison (as for `/re/` there) | an element |

(A backslash in an attribute string, once a fifth row, needed a tag-only string token, not
parser context: `tagTokens` fixed it.) [`docs/REGIONS.md`](REGIONS.md) has the counts over the
reachable real TSX and the cases planned regions add.

[`test/agnostic.ts`](../test/agnostic.ts) parses a toy grammar whose identifier token is
`Word`, with no templates or regex, on the same engine. [`html.ts`](../html.ts) is markup and
shares no token with TypeScript.

## The entry rule, and keys that are checked

`defineGrammar`'s `entry` is the rule a text is parsed as. Left out, it is the LAST rule of `rules`.

A key that `defineGrammar`, `token` or `rule` does not know is an error that names it, and so is a `RegExp` where a
token pattern belongs: Node runs a grammar without type-checking it.

## How a rule chooses

A rule chooses among its alternatives by **longest match**: every alternative is a candidate,
the one that consumes the most input wins, and the earliest-declared one wins a tie. This holds
in the interpreter and the portable TypeScript/Go/Rust parsers alike, so
the order of a rule's alternatives decides only ties.

For an expression rule that holds for the forms an expression can *start* with (atoms,
bracketed forms, the prefix-operator arm, arrow-like capped forms). Its continuations
(`[$, '.', Ident]`, `[$, '(', …, ')']`) are tried in declaration order, before the operators,
and the first that matches is taken. An inline `alt(...)` inside an alternative is ordered
choice too: the first branch that matches.

`many`, `opt` and `sep` take all they can and give nothing back: `[many(Ident), Ident]` matches no
text, because the repetition has taken the last name too.

## Commit points

Longest match tries every alternative, so a failed one costs nothing: another can still win. A
language's own parser sometimes decides earlier and never goes back: once it has seen enough of a
construct it COMMITS to it, and a later mismatch is an error, not a different reading. `cut(...ahead)`
in an arm says where: once the arm has matched up to the cut and the `ahead` items follow (a test of
literals, tokens and `sameLine` that consumes nothing; `cut()` tests nothing), the arm is the choice.
Its match is the choice's match, with no other alternative compared, and its later failure fails the
choice:

```ts
// tsc commits to an arrow function at `async ( ...` where an assignment expression starts
arm('asyncArrow', capExpr('?', 'async', sameLine, cut('(', '...'), opt(TypeParams), '(', sep(Param, ','), ')', '=>', Body)),
// async(...a) => a: an arrow.   x = async(...a);  f(async(...a));: no parse ('=>' expected).
// a + async(...a), !async(...a), new async(...a), async<T>(...a): calls (the arm is capped out, or no cut).
// and to any arrow whose parameter list is followed by `{` (tsc: '=>' expected), not before:
arm('arrow', capExpr('?', opt(TypeParams), '(', sep(Param, ','), ')', cut('{'), opt(':', ReturnType), '=>', Body)),
// (a)⏎{}, x = <T>(a)⏎{ a; }: no parse.   (a.b)⏎{}, (a, 1)⏎{}, a + (b)⏎{}: an expression, then a block.
```

Exactly: at a choice, an arm with a cut is tried FIRST where it is a candidate (its cap admits the
binding power, for a `capExpr` arm, and its first token is one it can begin with). It COMMITS if, as
it runs, it reaches a cut with `ahead` next: then its match is the choice's match, returned at once
with no other arm tried, and its failure is the choice's failure. An arm that reaches no cut is an
ordinary candidate, compared with the others as if tried in its declared place (a tie still goes to
the earlier-declared arm). An arm's own items never retry an option or a branch, so it reaches a cut
exactly where its items before the cut, then `ahead`, match there. An arm may have several cuts
(TypeScript's `asyncArrow` has `cut('(', '...')` and `cut('{')`): it commits at whichever it reaches;
with several cut arms the earliest-declared one that commits is the choice. The arm runs once either
way: a commit costs nothing beyond the arm's own run. The cut changes nothing else: a binding power
reaches it only through the arm's cap, the packrat memo's key is unchanged, a committed failure is
not kept as an ordinary candidate's failure, and an incremental parse reuses a node only where every
token the arm examined is unchanged, the token `ahead` read included. Total parsing makes the same
choice, so its repairs are made inside the committed arm (`x = () {};` reports `'=>' expected`) and a
tree without diagnostics is one the strict parse accepts.

The cut stands in the arm's own sequence, through `capExpr`, `ctx`, `when` and `field`, in a Pratt
rule's NUD arm; anywhere else (inside `opt`, `many`, `sep`, `alt` or `not`, in an rd rule's
alternative, a left-recursive rule's atom or a led, after the rule's own operand) the grammar is
refused by name. The derived grammars (tree-sitter, TextMate, Monarch) and every shape read the arm
without it: a highlighter keeps reading `async(...a);` as a call, an over-acceptance like a
`treeSitterRelax`. A grammar without a cut emits exactly the parsers it emitted before.

## Operator levels beyond binary and unary

Two declarations let one expression rule carry a ladder whose levels are not all reachable from
every operand position (Python's, [`python.ts`](../python.ts); fixture
[`test/fixtures/cappedcalc.ts`](../test/fixtures/cappedcalc.ts)):

- `cappedPrefix(...ops)` in a precedence level declares prefix operators capped at that level.
  Such an operator begins an operand only where an operator of its level or a looser one could
  stand. A plain `prefix(...)` binds at any operand position (`2 ** -1`), which suits a tight unary
  and is wrong for a loose one:

  ```ts
  prec: [left('or'), left('and'), right(cappedPrefix('not')), left('==', '<'), left('+'), right(prefix('-'))],
  // a and not b, not a == b (= not (a == b)): parse.   a == not b, -not a: no parse.
  ```

  Its node is the sequence `op operand` with the operator as a literal leaf, so the operand-shape
  checks (`lhsAssignTarget`, `noUnaryLhs`) do not treat it as a unary.
- `atLevel(op, Rule)` reads the expression rule `Rule` at `op`'s level: only that level's operators
  and tighter ones continue it, as they would continue an operand of `op`. It is how a context
  that a reference grammar writes with a lower level's rule is written against one ladder:

  ```ts
  const StarExpression = rule(() => [['*', atLevel('|', Expression)], Expression]);
  // *a | b: parses.   *a == b: no parse (a starred operand is a bitwise-or).
  ```

  The body must be a reference to a Pratt rule; anything else is refused by name.
- `aboveLevel(op, Rule)` reads `Rule` just above `op`'s level: `op`'s level no longer continues it,
  only tighter levels and the continuations on no level (member access, calls) do. ECMAScript's
  LeftHandSideExpression is the expression above the postfix operators:

  ```ts
  const forLeft = field('left', aboveLevel('++', Expr));
  // for (a.b of c), for (f() in o): parse.   for (x++ of y), for (a + b in c), for (!x in y), for (++x of y): no parse.
  ```

  A read at a level (`atLevel` or `aboveLevel`) reads the expression OF that level, so it also
  begins only with what binds at least as tight: a prefix operator whose operand is read below the
  read's binding power, or a NUD arm ending in an operand of the rule read there (the type
  assertion `['<', Type, '>', atLevel('!', $)]`), does not begin it (`aboveLevel('++', Expr)`
  begins with no `!x`, `typeof x`, `++x`, `await x`, `<T>x`). An operator's own operand keeps the
  plain reading (a prefix binds at any operand position: `2 ** -1`). Every engine reads this as a
  level cap per such arm (grammar-analysis `levelCaps`: the least level read above its operand's
  binding power; the arm is a candidate only below it); a grammar in which an operator's operand is
  read at or above such a cap is refused by name, since one binding power would need both readings.

  `op` must have a left operand (an infix or postfix operator, or a LED connector); a prefix-only
  operator has no level of its own to stand above and is refused by name. Every consumer reads it
  as it reads `atLevel`, with the one binding power `atLevelBp` resolves: the parsers (interpreter,
  the TypeScript / Go / Rust parsers, total parsing) read `Rule` at it, the TextMate / Monarch
  type-position follow sets bound an expression's followers by it, and tree-sitter renders the
  plain reference.
- `operandsAt(level, ...ops)` in a precedence level declares infix operators whose operands are
  expressions of `level`'s level (a tighter one), as a production names its operand rule. The
  operators of the levels between are unordered with them: a node one of those builds is neither
  operand of these, and the call fails there, as for `noUnaryLhs`. ECMAScript's
  `CoalesceExpression : CoalesceExpressionHead ?? BitwiseORExpression`, below `||` and `&&`:

  ```ts
  prec: [right(lhsAssignTarget('=')), left(operandsAt('|', '??')), left('||'), left('&&'), left('|'), ...],
  // a ?? b ?? c, (a || b) ?? c, a ?? (b && c), a | b ?? c: parse.   a ?? b || c, a || b ?? c, a && b ?? c: no parse.
  ```

  A node of the operators' own level is an operand as the associativity places it (`a ?? b ?? c`).
  The engines derive the operators between (`||`, `&&`) and mark the nodes they build with the
  fourth value of the form's low bits (parser-ir `FORM_SKIP`); an operandsAt operator fails on that
  form in either operand. So a ladder holds one such declaration, every operator between is a binary
  one and no led binds between; anything else is refused by name, and a grammar without it emits
  exactly the parsers it emitted before. TypeScript keeps `left('??')`: tsc's parser reads `??` below
  `||` with any operand (its checker reports the mix). The derived grammars (tree-sitter, TextMate,
  Monarch) read the plain ladder: an over-acceptance, like a `treeSitterRelax`.
- A rule may state its **own ladder** (`rule($ => [...], { prec: [...] })`) instead of reading the
  grammar's. Its levels, loosest first, name CONNECTORS of the rule's arms (plain strings): the
  first literal of a NUD arm, the first literal after `$` of a LED arm. An arm whose connector is
  on a level binds as that level's operator would: a LED only where the enclosing operand is read
  below its level, and the trailing `$` of either kind is read at the level (left: the level
  itself, so the next same-level connector belongs to the outer arm; right: one below it). Arms on
  no level bind as before (a continuation everywhere, a trailing `$` whole). Each connector must
  begin an arm that ends in `$`, and the rule may have no `op` / `prefix` / `postfix` markers;
  otherwise the grammar is refused by name. `atLevel(c, Rule)` resolves `c` in `Rule`'s ladder.

  ```ts
  const Type = rule($ => [Ident, ['keyof', $], ['|', $], [$, '|', $], [$, '&', $], [$, 'extends', $, '?', $, ':', $], [$, '[', ']']],
    { prec: [right('extends'), left('|'), left('&'), right('keyof')] });
  // A & B | C & D: (A & B) | (C & D).   keyof A | B: (keyof A) | B.   keyof A[]: keyof (A[]).
  ```

## Contexts: `params`, `ctx`, `when`

A grammar's productions can depend on where they stand: ECMAScript's `[Yield]` and `[Await]`
parameters make `yield` and `await` operators inside a generator / async body and identifiers
elsewhere, and `[In]` says whether a relational `in` is read (not in a `for` head's first
expression). A grammar declares its parameters with their values at the top level, `ctx(eqs,
...items)` sets (`true`) or clears (`false`) some of them for the items (the others are copied
from the reference's context), and `when(cond, ...items)` makes the items exist only where the
condition holds:

```ts
defineGrammar({ params: { await: false, yield: false, syncFn: false, in: true }, ... })
arm('generator', 'function', '*', ...nameParts, '(', sep(ctx({ await: false, yield: true, syncFn: true, in: true }, Param), ','), ')', ...),
arm('yield_', capExpr('?', when('+yield', 'yield', alt(arm('star', sameLine, '*', $), arm('expr', opt(sameLine, $)))))),
right(prefix('!', '~', '+', '-', 'typeof', 'void', 'delete', when('~syncFn', 'await'))),   // a gated operator
ledPrec: [{ connector: 'in', sameAs: '<', chainRhs: true, when: '+in' }],              // a gated led
arm('classic', ..., opt(ctx({ in: false }, field('initializer', Expr))), ...),          // Expression[~In]
['(', ctx({ in: true }, field('first', $), many(',', field('rest', $))), ')'],          // ( Expression[+In] )
const notReservedExpr = not(alt(...reservedWords, when('+await', 'await'), when('+yield', 'yield')));
template: { open: '`', interpOpen: '${', interpClose: '}', holeCtx: { in: true } },     // ${ Expression[+In] }
// function* g() { yield a; }: a YieldExpression.   iter = yield();: a call of the identifier yield.
// for (x = (a in b);;): a parenthesised `in`.   for (x => x in y;;): no parse (ConciseBody[?In]).
```

A condition is a conjunction of `+p` / `~p` over the grammar's `params`; with no items,
`when(cond)` is a zero-width test. Where `when` stands: an item or an arm, an operator of a
`prefix(...)` level, a led (`LedPrec.when`; an entry with `when` and no `sameAs` / `below`
only gates), and a word of a `not`'s alternation (the reserved-word guard refuses the word only
where the condition holds). A template token's `holeCtx` holds the equations its holes are read
under. Copy is the default: the spec's `[+In]` at a bracket is written where it stands (an
expression in parentheses, brackets, braces, arguments, a template, a conditional's middle operand,
a block, a function's parameters and body). tree-sitter, TextMate and Monarch erase the
conditions: they render the items everywhere (tree-sitter reads `contextFreeView`: no `ctx`
group, no guard word that only a context refuses).

Every engine holds the context as ONE word, a bit per parameter set where it differs from its
entry value (so the entry word is 0): the interpreter and the portable parsers
set it at a `ctx` group for the group's body and put it back after, and read it at a `when`, a
gated operator or led and the reserved-word guard. A rule's parse is a function of its position
and of the word masked by the bits the rule can read (`ctxObserves`, computed once from the
grammar: a `when`, a gated operator or led or a guard word reachable from the rule, minus the bits
a `ctx` group on the way fixes); that pair is the key of the interpreter's packrat memo. Rules are the grammar's own (no copies per context).

**Transition** (declared contexts; steps 1-3 of the design landed): the end state is named boolean
parameters declared by the grammar, set / cleared at a reference, read by `when`, held as the one
word in every engine. Reached: the one word in every engine; `[In]` a parameter (`exclude` and its
suppress machinery deleted); `ctx(...)` in place of the four markers; the guard's context words as
`when` items (`reservableNot` deleted); the goals (below). Owed, each with its step: TypeScript's
contexts (step 4); `syncFn` (step 5): with no goal named, JavaScript's top level still reads `await`
both ways (`await(x)` there is the operator), which no ECMAScript goal does, and `syncFn` stands in for
that reading; its exit is retiring the no-goal reading, after which the gate becomes `when('+await')`
and `syncFn` is deleted. `??` mixing is not a context: it is a form (`operandsAt` above, step 6, landed).

## Goals

A grammar may declare GOALS: named words its entry is parsed in, as ECMAScript's Script and Module
are its goal symbols. Each is a set of equations over the grammar's `params`, written as a `ctx`
group's (a parameter it does not name keeps its entry value):

```ts
defineGrammar({
  params: { ...jsParams, return: true, module: true },
  goals: {
    script: { syncFn: true, return: false, module: false },   // ScriptBody: [~Await, ~Return], no module items
    module: { await: true, return: false },                   // ModuleItemList: [+Await, ~Return]
    commonjs: { syncFn: true, module: false },                // Node's wrapper: a Script with [+Return]
  },
  ...
})
```

A caller names a goal per parse (the interpreter's `parse(src, { goal })`, and each target's entries:
docs/TARGETS.md "Goals"); a document keeps the goal it was opened with through every edit. A caller
that names none reads the entry word, 0: the params' declared values (for JavaScript: `return`, the
module items and `await` both ways at the top, the reading before goals existed).

A parameter that some goal names and no context equation sets (no `ctx` group, no template's
`holeCtx`) is GOAL-ONLY (JavaScript's `module`): its value is the goal's for the whole parse. The
portable parsers keep the goal's word for the parse (the GOAL word) apart from the context word: the
context word begins as the goal word's other bits, a `ctx` group keeps none of the goal-only bits, a
`when` on a goal-only parameter tests the goal word, and a reuse row is not keyed by it, so a grammar's
`ctx` groups print as they would without goals. A goal-only parameter is read by `when` items only (a
gated operator or led, or a reserved-word guard, on one is refused by name). The interpreter keeps the
one word. A `when` on a parameter is placed after its arm's first token (`export`, `import`): a test
before it would leave the rule's first-token dispatch nothing to predict.

An early error that depends on the goal (a UsingDeclaration at a Script's top level, the strict mode
module code implies) is a CST consumer's (docs/CORRECTNESS.md).

### Skip tokens of one goal

The lexer reads every goal alike but for a skip token that says otherwise. ECMAScript's Annex B has two: in a
Script, `<!--` begins a comment to the line's end, and so does `-->` where nothing but blanks and comments stands
before it on its line; in a Module `a <!--b` is `a < !(--b)`.

```ts
const HtmlOpen  = token(seq('<!--', star(noneOf(lineTerminator))), { skip: true, when: '~module' });
const HtmlClose = token(seq('-->',  star(noneOf(lineTerminator))), { skip: true, when: '~module', firstOnLine: true });
```

- `when: '~module'` (or `'module'`): the token exists only in the goals that give this GOAL-ONLY parameter that value.
  A parse that names no goal has no such token, whichever value is asked for, and neither has `tokenize`, which takes no goal.
- `firstOnLine: true`: the token is matched only with no token before it since the last line break (or at the text's
  start). A comment that holds a line break counts as one. It needs a grammar with a `regexContext` token, whose lexer knows the token before.

Both are for skip tokens, in a grammar without `elements`, `indent`, `newline` or `whitespace: 'token'`; any other use is refused by
name. The JSX grammar drops JavaScript's two for that reason (`javascriptreact.ts`). Highlighters, the tree-sitter grammar and the editor
configuration know no goal: they are generated as if a token with `when` were not declared.

## Declared assignment-target contexts

`lhsAssignTarget` checks only the outermost shape of an operand (no prefix or postfix operator, no binary
node). A language whose targets are DESTRUCTURING patterns, such as ECMAScript's `[a, ...b] = x` or
Python's `a, *b = x` and `del a, b.c`, declares what may stand there instead. Each target context
names arms by their stable names (see `arm`):

```ts
assignTargets: {
  pattern: {
    leaves: ['ident', 'member', 'paren', 'shorthand'],   // arms that are a target as they are
    containers: { array: 'all', object: 'all', init: 'value', '=': 'left' },   // arms whose children must be targets
    last: ['spread'],   // arms that pass only as a container's final child, with no ',' after it
  },
},
```

A node passes a context when its arm is a leaf, or a container whose children at the named child
(`'all'`: every rule child; a binary operator's text with `'left'`: its left operand) all pass. A
node whose arm is one rule reference and nothing else (a unit arm that belongs to no context)
passes when its child passes. Two markers read a context:

- `assignTarget('ctx')` after a rule reference in a sequence matches nothing and holds when the node just
  before it passes: `[Exprs, assignTarget('star'), '=', Exprs]`. The head is parsed once, as an
  expression, and checked only where the `=` tail is taken. Literals may stand between the two, and
  the target may open an `opt` or a branch of an alternation whose branches all begin with
  different literals, reading the rule reference before it: Python's statement head is one arm,
  `[StarExpressions, opt(alt(['=', assignTarget('star'), …], [AugAssign, assignTarget('single'), …], …))]`.
  Anywhere else (after a repetition, an `opt`, a token) the generator refuses it: what the target
  reads must be one rule's node, with no other rule run between.
- `assignTargetOps('ctx', ...ops)` in a precedence level: the left operand of these infix operators must
  pass the context (ECMAScript's `=` takes a pattern; `+=` keeps `lhsAssignTarget`).

A grammar declares at most three contexts. The portable engine computes the check as part of the
form every Pratt call already returns, so a grammar without `assignTargets` emits the same parser as
before.

A context may instead be computed ON DEMAND (`when: 'demand'`), for a language where the question
is rare (ECMAScript's `=` meets an array or object literal a few times in thousands): the normal
parse computes nothing, and an array or object literal on the left of the `assignTargetOps` operator is
parsed again by its accumulating twin, from its first token to the operator (the shared
`reparseFrom`, `src/ir/reparse-family.ts`). Its leaves must be exactly the arms the shallow check
takes (the generator names any arm that breaks this); it must be the grammar's only context, no
`assignTarget(...)` marker may read it, and a `last` arm must be a container. A nested container is
parsed again by its own twin, so each token is parsed at most once more per enclosing container.
Fixture: [`test/fixtures/patterndemand.ts`](../test/fixtures/patterndemand.ts) (the same rows as
its eager twin). The interpreter checks the same thing by walking its tree. Fixtures:
[`test/fixtures/patterncalc.ts`](../test/fixtures/patterncalc.ts) (an ECMAScript-style pattern)
and [`test/fixtures/startargets.ts`](../test/fixtures/startargets.ts) (Python's star, single and
del targets). Two things refuse a grammar that declares contexts, by name: total parsing (`{
recovery: true }`) and the typed-AST shape forms (the Rust typed-AST form takes an on-demand
context as the shallow check, for now).

## No nullable rule except the entry

`defineGrammar` rejects a rule other than the entry that can match the **empty string**
([`test/nullable-rules.ts`](../test/nullable-rules.ts)). A rule never succeeds with an empty
match (an empty alternative cannot win longest-match), so a nullable rule's empty case would be
unreachable and a reference to it would fail silently wherever it should match nothing.

Write the repetition inline at the use site (`[many(NL), Stmt]`, not `[Filler, Stmt]` with
`Filler = rule(() => [[many(NL)]])`), or make the rule non-empty and wrap references in
`opt(...)` (YAML's empty node in `key:` is `opt(Node)` at the use site, not a nullable `Node`).

## Diagnostic labels

The total parser's `expected …` messages name the missing token or rule by its grammar name
(`expected 'Number'`, `expected Expr`). When a grammar name is an internal identifier rather
than a word an end user should read, give it a display label: `token(pattern, { label: 'a number' })`
/ `rule(fn, { label: 'an expression' })` render `expected a number` / `expected an expression`.
Labels change message text only: leaf `tokenType`s, `ruleNameOf`, the CST and every derived
artifact keep the grammar name, so adding labels parses byte-identically
([`test/diagnostic-labels.ts`](../test/diagnostic-labels.ts)).

## What the highlighter infers, and what you declare

The highlighter reads the same rule **shapes** the parser uses and infers most scopes
structurally, with no per-rule annotation:

- `foo(x)`: `foo` is `entity.name.function` (from the `$ '(' …` call form)
- `obj.name`: `name` is `variable.other.property` (from the `$ '.' Ident` form)
- `'class' Ident`: `Ident` is `entity.name.type` (from declaration structure)
- `Expr '<' Type '>' '('`: a generic call, not a comparison (from rule structure)

Flat facts (which keywords are control flow, which punctuation is an operator) are declared
once in a `scopes` map (`jsScopes` in [`javascript.ts`](../javascript.ts), which
[`typescript.ts`](../typescript.ts) extends). TextMate *scopes* are the dot-separated labels
(`entity.name.function`, `keyword.control`) that a theme maps to colours.

## Keywords as names in the tree-sitter grammar

`treeSitterContextualNames` (`'all'` or a list) says which keywords the generated tree-sitter grammar also reads as a name where the grammar allows one (`get` as a property key, `out` as a parameter). Each one trades parse-table size (parser.c) against ERRORs on valid code that uses that keyword as a name; a keyword left out is the keyword wherever it is valid. The shipped lists were chosen on real code: JavaScript takes every keyword (about 3 MB in all); TypeScript takes the words whose name use was the first ERROR of real files (lib .d.ts files and this repository), with each word's measured cost in the comment beside the list.

## Dialects

A dialect (`.tsx`/`.jsx`, or a markup dialect on [`html.ts`](../html.ts)) reuses a base
grammar's rules by name: [`typescriptreact.ts`](../typescriptreact.ts) is 13 lines.
TypeScript's grammar imports JavaScript's vocabulary (tokens, reserved-word guards, precedence,
scope map) and adds the type layer; the dependency runs subset to superset only.

## Adding a language

1. **Write the grammar** with [`src/api.ts`](../src/api.ts): tokens, precedence, rules. Rules
   choose by longest match; only the entry rule may match the empty string. The full rules
   are above. `node src/cli.ts <grammar.ts> --decisions` also writes
   `<name>.decisions.md`: how the generated parser decides each choice point, and the dead
   alternatives and declaration-order ties to fix, each with its action (example:
   [test/fixtures/decisionsjs.decisions.md](../test/fixtures/decisionsjs.decisions.md)).
2. **Check it as a parser** against the language's own test suite, in both directions: accept
   what the reference accepts, reject what it rejects.
3. **Compare the highlighter** with the official TextMate grammar as the baseline.

The lexer, the CST types and the highlighters come from step 1; a dialect reuses a base
grammar's rules by name. The conformance and highlighter harnesses are written for the
languages here (they call `tsc`, parse5 and VS Code's grammars); point them at your own
reference parser. The test taxonomy (gates, metrics, ledger, benches): [docs/TESTING.md](TESTING.md).

### A dialect with elements

A language with JSX-like elements declares them once on the grammar, as an `elements` region:
the tag delimiters (`tagOpen`, `tagClose`, `closeMarker`), the `closeTag` and `selfClose`
tokens and the `hole` braces, and as needed

| field | what it declares |
|---|---|
| `text` | children are text; leave it out and children are code |
| `tagTokens` | tokens lexed only inside a tag (attribute strings) |
| `rawText` | tags such as `<style>` / `<script>` whose body is one raw token, with `ignoreCase` and `unlessBodyStarts` |
| `tagStart` | which characters after the tag opener open a tag; otherwise it is text |
| `textTokens` | tokens tried before a text run (comments in text), with an `after` class |
| `highlight` | highlighter data: tag-name scopes, patterns inside text, a children scope |

The language of a raw body (`source.css` for `<style>`) is not part of the region: the grammar's
`embeds` list says which language tokenizes a token's content, for raw-text bodies and attribute
values alike (`{ token: StyleBody, tag: ['style'], language: 'source.css' }`).

Directives in children (`@if (…) { … } @else { … }`) and dynamic tags (`<{expr}>`) need no
declaration: they are derived from the rules. How code enters an element is derived too, from
whether the tag opener is also an operator in the grammar.

From that one file the lexer tokenizes elements, and the generated TextMate grammar highlights
tags, attributes, holes, code or text children, raw bodies in their embedded language, comments
in text, directives and dynamic tags. JSX and TSX are declared this way
([`jsx.ts`](../jsx.ts)); two fixtures exercise the rest
([`test/fixtures/elementdialect.ts`](../test/fixtures/elementdialect.ts),
[`test/fixtures/textdialect.ts`](../test/fixtures/textdialect.ts)). The model, what a lexer-local
region cannot decide, and the generators' limits with a witness each:
[docs/REGIONS.md](REGIONS.md).

The generated Monarch grammar (Monaco) highlights tags, attributes, holes, text or code children,
dynamic tags, raw bodies in their embedded language, comments in text and directives from the
same declaration.

The portable parsers (TypeScript, Go, Rust) parse every one of these features: JSX, TSX and the
text dialect fixture emit to all three, checked against the interpreter token for token and on
every one-character edit.

Not there yet: the tree-sitter generator still carries
its own JSX vocabulary and reads none of the other region features.

**Changed behaviour:** a grammar that declares no region gets no element layer. Elements are no
longer guessed from a `/>` token or a rule that starts with `<`.
