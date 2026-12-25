# Correctness: the productions, not `tsc`

What the parser accepts, and where that differs from `tsc`'s parser on purpose. The policy in
one line: JavaScript syntax follows the ECMAScript productions, TypeScript-only syntax follows
what `tsc`'s parser accepts, and static semantics (early errors, checker rules) are a CST
consumer's job, not the parser's. JavaScript's consumer is [`javascript.checks.ts`](../javascript.checks.ts):
the early errors written so far, as checks over the grammar's names (`defineChecks`,
[`src/checks.ts`](../src/checks.ts)), evaluated over a parsed tree; the test262 gate counts a
text they raise a diagnostic on as rejected. A TypeScript, Go or Rust parser emitted with the option `checks` has them
as a function of its own ([TARGETS.md](TARGETS.md#checks)), all but the regular expressions' below.

What a scope declares is an attribute of the tree there, a bag of names
([`src/shape/names.ts`](../src/shape/names.ts)). Bags are joined, not copied, so the checks' time follows
the length of a scope: 1.5 s for 50,000 `let` names in one, 3.6 s for 100,000. In deep nesting it grows
faster, because each block looks at every `var` below it: 1.0 s for 5,000 nested blocks with a `let` and
a `var` each, 2.6 s for 10,000. (One run on a CI machine with a larger stack; with the default one the
parser itself ends first.)

A regular expression is one token to `javascript.ts`. What is inside is a text of its own grammar,
[`regexp.ts`](../regexp.ts) (ECMA-262's Patterns with Annex B, and the flags), with its own early errors,
[`regexp.checks.ts`](../regexp.checks.ts); a check of `javascript.checks.ts` reads the token with both, in the goal its
flags name. Four limits:

- The value of `\p{Script=…}` is not checked: Unicode adds scripts every year, and a list here would refuse new ones.
  Every other property name and value is one ECMA-262 lists itself.
- Groups nest about 350 deep under Node's default stack (JavaScript's own parentheses 700): each passes four rules of the
  grammar where a parenthesis passes one, and the interpreter's depth is the stack's. A text nested deeper, a pattern or a
  program, is no verdict: `parse` and `checkTree` throw a `RangeError` with `tooDeep: true`. `node --stack-size` moves the
  limit. The generated parsers have a fixed one, 145 levels.
- A pattern the program puts together (`new RegExp(text)`) is a string to the checks.
- In that grammar whitespace is text, so it declares `whitespace: 'token'`. The interpreter reads that; the TypeScript,
  Go and Rust targets and the tree-sitter generator skip whitespace between tokens and refuse such a grammar by name. So
  the emitted checks leave `regexp-pattern` out and say so in the head of the generated file. This ends when a target's
  lexer reads whitespace as text: the check needs the second parser beside the first.

## The line between syntax and static semantics

The conformance runs measure Monogram against `tsc`, but `tsc` is the **oracle, not the
definition**. What the grammar models is the language's **syntactic productions**, and the
parser produces a CST, which is *pre-semantic*.

Assignment targets show where the line falls:

- The parser enforces their **shape**. The operand of `=` (and of every compound assignment)
  and of postfix `++`/`--` must be a LeftHandSideExpression, as the production says, so
  `a + b = c`, `-a = 1` and `a++ = 1` have no parse.
- Prefix `++`/`--` gets the same shape rule. That is one step past its production
  (`++ UnaryExpression`) and is what `tsc`'s parser does, so `++ -x` and `++ ++x` reject too.
- Whether a LeftHandSideExpression is a *valid* target (ECMAScript's AssignmentTargetType
  early error, and in TypeScript the checker's rule) is a **static-semantic** rule:
  `1 = 2`, `f() = 1`, `(a + b) = c` and `for (f() in x);` all parse. That belongs to a CST
  *consumer* (the CST-to-AST lowering, or a validator that walks the tree), not to the parser.

Apart from that prefix-update shape check, the parser's job is to accept exactly the strings
the productions derive.

## Where `tsc`'s parser and the productions differ

`tsc`'s *parser* is not the same thing as the language. It draws its own parse-versus-check
line, and on a handful of inputs it diverges from the grammar, and from the other engines
(V8, Babel), in **both** directions. Driving Monogram's accept/reject to *exactly* `tsc` would
mean reproducing those quirks; instead it follows the productions:

| Input | Monogram | `tsc` parser | V8 / Babel | Why |
|---|---|:--:|:--:|---|
| `obj?.#field` | accept | reject | accept | A private member in an optional chain is valid current ECMAScript — V8 and Babel both accept it; `tsc`'s parser is the lone rejecter. |
| `using {a} = b` | reject | accept | reject | A `using` binding is a `BindingIdentifier` (`BindingList[~Pattern]`, and `ForBinding[~Pattern]` in a `for` head: `for (using {a} of b)`); the object pattern has no production. `using [a] = b` *is* valid — there `using` is an identifier and `[a]` is an element access, as in `for (using [a] of b)`. |
| `for (var a, b of c)` | reject | accept | reject | Before `in` / `of` a declaration has one binding: `var ForBinding` and `ForDeclaration` (`LetOrConst ForBinding`) take a single one, where the C-style head takes a list (`for (var a, b;;)`). |
| `for (var of x)`, `for (var in x)`, `for (var;;)` | reject | accept | reject | A `var` head declares at least one binding (`var ForBinding`, `var VariableDeclarationList`), and `var` is a reserved word, so it is no LeftHandSideExpression either; `tsc`'s parser reads an empty declaration list and leaves it to the checker. |
| `var;`, `const;`, `var a,`, `let a, ;`, `export let\n;` | reject | accept | reject | A VariableDeclarationList / BindingList has one or more declarations and no trailing comma (14.3); `tsc`'s parser reads an empty list and a trailing comma and leaves both to the checker. `let;` is valid: the expression statement of the identifier `let` (sloppy mode), which `tsc` also reads. |
| `var [...x = a] = a` | reject | accept | reject | A BindingRestElement is `... BindingIdentifier` or `... BindingPattern`, with no Initializer. |
| `for (async of x)` | reject | accept | reject | The for-of left side has `[lookahead ∉ { let, async of }]`, so `async of` can only begin an arrow, a C-style head (`for (async of => {};;)`); `for await (async of x)`, whose lookahead is `let` alone, *is* valid. |
| `for (using x in y)` | reject | accept | reject | A `using` declaration has no for-in production: the for-in arm's ForDeclaration is `[~Using]`. `for (using in y)` *is* valid — there `using` is an identifier. |
| `class C { async get x() {} }`, `class C { async static m() {} }` (JavaScript) | reject | accept | reject (acorn) | A class element has one `static`, before the rest (`static async m() {}`), and `async [no LineTerminator here]` begins a method or a generator method (AsyncMethod, AsyncGeneratorMethod), never an accessor. |
| `class C { @d static {} }`, `class C { accessor m() {} }` (JavaScript) | reject | accept | | Under the decorators proposal a DecoratorList prefixes a method, a field or an `accessor` field, not a static block, and `accessor [no LineTerminator here] ClassElementName Initializer?` declares a field only. |
| `@d function f() {}`, `@d export var x`, `@d export @e class C {}` (JavaScript) | reject | accept | | Under the decorators proposal a DecoratorList belongs to a class: ClassDeclaration and ClassExpression take one, and an exported class takes it before `export` or after it, not both (`DecoratorList export [lookahead ≠ @] ClassDeclaration`). No other declaration or export form has one. |
| `import x from y`, `export { a } from y`, `import x from "m" with { type: 1 }` | reject | accept | reject | A module specifier and an import attribute's value are string literals (`FromClause : from ModuleSpecifier`, `WithEntries : AttributeKey : StringLiteral`). |
| `import x from "m" assert { type: "json" }` | reject | accept | reject (acorn) | Import attributes are written with `with`. The `assert` form left the proposal before it was standardized. |
| `import x from "m"`⏎`with { type: "json" }` | accept | reject | accept (acorn) | `WithClause` has no `[no LineTerminator here]`; `tsc`'s parser reads `with` there only on the specifier's line. |
| `import defer x from "m"`, `import defer { a } from "m"` | reject | accept | | The import-defer proposal defers a namespace import only (`import defer NameSpaceImport FromClause`). |
| `import x = require("m")`, `x = import(a, b, c)`, `x = import(...a)` (JavaScript) | reject | accept | reject (acorn) | `import x = …` is TypeScript's. An ImportCall takes one or two AssignmentExpressions (`import ( AssignmentExpression , AssignmentExpression ,opt )`), and no spread. |
| `try {} catch (e = 1) {}`, `try {} catch (e: T = 1) {}` | reject | accept | reject | A CatchParameter is a BindingIdentifier or a BindingPattern, with no Initializer; `tsc`'s parser reads a variable declaration there and leaves the initializer to the checker. |
| `<a - b/>`, `<a-b></a -b>`, `<\u0061/>` (JSX) | accept | reject | | A known gap, not a choice: a hyphenated JSX name's parts may stand apart, or hold a Unicode escape here (`JSXTagName`, `jsx.ts`): the lexer has no token for a JSX name. So `<a- b/>`, the name `a-` and an attribute `b`, is read as the name `a-b`. An end tag's name is compared with its start tag's part by part, so it matches however the parts are spaced. |
| `<a-/>`, `<a--/>`, `<a--b/>`, `<a--1/>`, `<a-1-/>`, `<a-1--b/>`, `<a b-="c"/>`, `<a b-1é/>` (JSX), on a tag as on an attribute | reject | accept | | The same gap: a hyphen in a name must be followed by a part here (an identifier, or a digit and then ASCII identifier characters, `data-1p`, with no character beyond ASCII right behind), and `--` and `-=` are tokens of their own. |
| `<a.b-c/>`, `<this.x-y/>` (JSX) | accept | reject | | The JSX specification: each part of a member name is a JSXIdentifier, which may hold hyphens. |

`tsc` rejecting the first and accepting the others (its parser doesn't enforce those
productions until the checker) is exactly why "match `tsc`" can't *be* the definition of
correct, only the measurement oracle.

## Where the oracles themselves are wrong

acorn is the second oracle for JavaScript verdicts, beside tsc's JS mode. It accepts two
inputs that the productions reject. The parser rejects both:

| Input | acorn | `tsc` parser | Why it is no derivation |
|---|:--:|:--:|---|
| `a ? b : () => {} ? c : d` | accept | reject | `ConditionalExpression : ShortCircuitExpression ? AssignmentExpression : AssignmentExpression`. The arrow is the first conditional's last AssignmentExpression. It cannot also be the ShortCircuitExpression that heads the second conditional, because an ArrowFunction is no ShortCircuitExpression. |
| `() => {} ? c : d`, `a => {} ** c` | accept | reject | The same: an ArrowFunction is an AssignmentExpression only, never the operand of a conditional or a binary operator. |

## Known gaps: HTML

- **An element of SVG or MathML does not close itself where its name is a raw-text one of HTML.** `<svg><title/><g fill="red"/></svg>` is
  valid HTML, and the parser refuses it: `<title/>`, `<style/>` and `<script/>` begin a body that must be closed, as they do outside `<svg>`.
  The generated highlighter reads them so too, so what follows is drawn as that body's text. The grammar has no fact yet for the
  foreign elements, inside which a `/>` closes any element. In 406 pages of five public projects no such element occurs.

Refused on purpose, because the standard calls each a parse error, although a browser shows the page:

- **An unquoted attribute value that holds `=`** (`<a href=d.php?p=2>`): §13.1.2.3 does not let it be written so, and reading it is a parse
  error (§13.2.5.38, unexpected-character-in-unquoted-attribute-value) although the character stays in the value. None of 29,352 unquoted
  values in 6,385 public pages holds one.
- **`<?xml …?>` in an HTML file** (§13.2.5.6, unexpected-question-mark-instead-of-tag-name: the standard reads a comment up to the next
  `>`). 51 of the 6,385 pages have one, all in two projects.

## Known gaps: YAML

- **A block scalar does not end at its content's column.** YAML 1.2.2 §8.1.1.1 takes the column from the first line of the content; a line
  that starts left of it ends the scalar. The lexer takes every line that is indented more than the node that holds the scalar. So `k: >` with the
  lines `    a` and `  b` is accepted, where Example 8.3 calls it an error. And a comment below the content that is indented more than
  that node stands inside the scalar's token: a wrong tree without an error, in four texts of yaml-test-suite (7T8X, DWX9, F8F9, T26H).
- **A line that holds only a tab, inside a plain value, is taken for an empty line**: `k: a`, a tab, `  b` is accepted. At this place an
  empty line may hold a tab only after the indentation.
- **The tree-sitter grammar's scanner does not have the rule for the further lines of a plain value** (`lexIndFoldEnd` in
  `src/ir/indent-family.ts`): a line of the value that begins with `|`, `[` or `- `, or that starts in another column, is not text there.
  Nor does it have the rule for several indicators on one line: only the first of the line opens a level (read in the scanner, not run).
- **Keys that occur twice in a mapping are accepted.** The productions accept them; that keys are unique is a rule about the value (§3.2.1.1).

## Known cost: a `/` read again lexes the rest of the text

The lexer guesses that a `/` after `}` begins a regular expression. Where the parser needs a division, it asks for one, and the
text is lexed again: whole in Go and Rust, up to where the tokens agree again in TypeScript, which here is the end of the text. So
the tokens lexed grow with the square of the length for `x = {} / {} / {} …` (1,000 links: 2.2 million tokens, counted in the
TypeScript parser that recovers) and for many lines `y = (({} / 1) / 2);` (1,000 lines: 5 million). No such `/` stands in 1,218
ordinary files (888 of `node_modules`, 330 of this repository), in 3 of 5,696 files of tsc's conformance tests, and in 25 of
24,115 of test262, at most 10 in one. **Exit:** a `/` after a closing bracket that is guessed a regular expression takes the form
the parser asked for at the last such `/` before it; a chain then takes two lexes, a text in which the two forms alternate gains
nothing. **Trigger:** a real file with more than 100 such slashes, or a report.

`<` after `}` is guessed in the same way, and there the guess is a gap in what is accepted: in the TSX and JSX grammars it begins an
element, so an object literal compared with something is refused as soon as a `>` closes the angle: `x = {} < y > z;`, `f({} < y > z)`, and in
TSX `x = {}<T>;` and `x = {}<>;`, all of which `tsc`'s parser accepts. `x = {} < y;` and `x = ({}) < y > z;` parse, and so does everything
here in the grammars without JSX.

A total parse asks for the other form too: where a `<` typed before a statement with tags makes all that follows a tag, a repair asks
for a regular expression at each `/`. Where none can be read, which is nearly everywhere, the text is not lexed again
(`src/ir/trail.algo.ts`, `demand`). What stays is a statement with two such `/` **on one line**: there the text from the first to the
second reads as a regular expression. Tokens lexed for the one key `<`, as a multiple of the text's, for `n` statements
`export const I = createIcon(<g strokeWidth="1.5"><path d="a" /></g>, p);`: 27, 54 and 108 for `n` = 25, 50 and 100 (counted in the
TypeScript parser that recovers); with each tag on a line of its own 1.0 for all three. **Exit:** the lexer's state is kept at the slashes, so
that a demand lexes from there. **Trigger:** a real file, not a minified one, whose key lexes more than 10 times its tokens.

## Known cost: a total parse of nested broken text changes its token list very often

Where the attempts of a total parse nest, each asks for its slashes again, and each request puts another token list in place: mostly one
kept from before, else the text is lexed. A kept list is stored as its difference from the present one, so putting it in place copies the
tokens and finds the place of each difference from the start of the list: the time grows with the square of the depth, the memory does not
grow. `x = <T,>(a = {} / <T,>(a = {} / … 1) => 1) => 1` in TypeScript, where no such function may stand after a `/`, makes 4.7 million
requests at 1,000 levels. `parse` refuses such a text at once. Seconds for one total parse, one run each; "whole lists" is a trial that
keeps up to 16 lists whole and changes which one is read:

| levels | Rust | Go | TypeScript | Rust, whole lists | Go, whole lists | TypeScript, whole lists |
|---:|---:|---:|---:|---:|---:|---:|
| 50 | 0.27 | 2.5 | 0.9 | 0.17 | 0.29 | |
| 250 | 5.3 | 46 | 12 | 1.3 | 2.2 | 3.6 |
| 500 | 19 | 164 | 40 | 2.9 | 5.2 | 8.1 |
| 1,000 | 79 | over 300 | 198 | 7.7 | 16 | 19 |

(Rust and Go on one CI machine; TypeScript's two columns on two others.) Searching for the places from the middle instead of from the start takes a third
off in Rust and 4% in Go. **Exit:** whole lists, once a parse has made many requests: until then they would cost a second list of tokens for
one late request. With 8 of them TypeScript takes 152 s at 1,000 levels, so the number belongs to the depth. Not built: 250 levels stay above
one second. Another text of this kind, 50 levels of `<T a={` around `{} / 1` in TSX, takes 3.7 s with only 15 requests and about 2 lexes:
its cause is not known. **Trigger:** a real text with more than 1,000 requests, or a report.

## Known limit: an open quote in a JSX tag

A quote typed into a tag (`<div className="`) takes the text up to the next quote, often many lines further on, as the attribute's
value. In a text the strict parse rejects, the total parse ends such a string early where its second quote shows that it opens another
attribute: a name that is no attribute begins right behind it, or `=` stands in front of it and nothing that ends an attribute behind it
(`mendQuote` in `src/ir/mend-family.ts`). It then ends at its first line break or `<`, or in front of the attribute name it took. A quote
with no second one behind it ends at the first `<` or at the end of its line.

Of 95,637 strings in the tags of 16,133 sound TSX and JSX files the rule takes none for open. It reads the raw text, so it can still be
wrong in a text that is broken elsewhere: a whole string that holds a line break or a `<` is cut where a stray name stands right behind
it (`a="x<y"z w`), and an open one stays long where the next quote stands behind a blank and in front of a blank (`a="b " c`). Of
99 places in real files where `<div className="` was typed the dearest costs 15 times the opening of the file (Gatsby `pages/index.js`).
**Trigger:** a real text where a string that is whole is reported as unterminated.

Whether a close tag that fits nowhere belongs to an outer element is judged by the text behind it, by names and by `>`. So it can still
close an outer element, or leave an unfinished tag open, where a later element has the same name, where the code behind has a `>` of its
own, or where it stands inside the braces of a `{…}` child; the code behind is then read wrongly.

## Known limit: a conditional with an arrow function at the nesting limit

A generated parser refuses a text nested deeper than 145 levels ([TARGETS.md](TARGETS.md)). With arrow functions in a conditional
(`a ? (b) => c : d`) a text at that limit may be read one level past it, or its syntax error named instead of the depth: what the parser
keeps of the part between `?` and `:` does not say how many levels it took. Seen in the TypeScript parser; the JavaScript parser keeps the
same. An edited document and a fresh parse still agree. **Trigger:** a text a person wrote that comes near the limit.

## The engines' mechanisms, one by one

Every engine runs the same plan: try a rule's alternatives, take the longest match, and on a tie take
the earliest-declared one. The table lists each place where the interpreter (`src/interpreter/interpreter.ts`, the
reference) does more than that. For each, it gives the IR construct in `src/ir/parser-ir.ts`, the
lowering member each printer implements (`src/target-{ts,go,rust}.ts`: the TS `prattRuleW`, the Go
native and builder forms, the Rust `prattRule`; the recovery interpreter `src/ir/recovery-family.ts`
reads the same facts from its table, and `test/ir-engine.ts` mirrors them), and the list rows in
`test/portable-cases.ts` that exercise it. **V** means the exercising rows are in those lists,
which compare every target with the interpreter, verdict and CST byte for byte (until
`land/lossless-cst` only the tree of rule nodes; gate
`emit-parity/portable-targets/lists`), and each row's verdict was checked against tsc (and acorn for
JavaScript). **R** means the row was argued from the code: the mechanism has no portable
counterpart, so there is nothing to compare. **W** means the argument has a witness that fails if
it is wrong (a verify mode run over the corpora); **A** means it is an assertion the engine checks on
every parse.

A change to an engine mechanism is checked on both shipped language families: JavaScript /
TypeScript (the lists, test262, the tsc corpora) and Python (`conformance/cpython`). The first time
the second family caught an engine defect, TypeScript had agreed by luck (the tail-closure row).

The table argues that no mechanism is missing: an engine that implements every row behaves like the
interpreter. Where that argument cannot be made for a row, the row says so.

| Mechanism (interpreter) | IR construct | Printers implement | Exercising rows | How known |
|---|---|---|---|---|
| Longest match over a rule's alternatives, strict `pos > bestPos` (a tie goes to the earlier-declared one) | `RdRule.alts` in declaration order; `Dispatch`; candidate frames | `RuleLowering` candidate frame (`candTs` / `candGo` / `cand!`) | every list; gate `guard-refutation` | V |
| `altMightStart` / `altMightSecond` pruning: a FIRST / SECOND over-approximation, so it can only skip an arm that cannot match | `Guard` first / second, `Dispatch` sections, `Commit` | `guardCond` in each printer | gate `guard-refutation` (every refusal re-run; none unsound) | V |
| Ordered choice inside a sequence (`alt`: first match) | `Step alt` (`predictive` when FIRST-disjoint) | `StepLowering.alt` | every list | V |
| `*` / `+` stop on an empty iteration; `sep` takes a trailing delimiter | `Step star` / `sep` | `StepLowering.star` / `sep` | lists (`[a, , ...b,]`) | V |
| Zero-width tests: `not(…)`, a keyword-set fast path, a guard's `when` words | `Step look` / `ahead` / `aheadCtx` | `StepLowering.look` / `ahead` | `RESERVED_EXPRS`, `conciseBody` rows (`() => { b() {} }.x`) | V |
| Newline sensitivity: `sameLine` (restricted productions, ASI through `not(sameLine)`) | `Step sameLine`, `PrattRule.postfixSameLine`, `ledSameLine` | `StepLowering.sameLine`, `postfixOp`, `led.sameLine` | `x\n++\ny`, `async\nx => …`, `a ? b : () => {}\n+x;` | V |
| Indent mode and its token flags: `noCommentBefore`, `noMultilineFlowBefore` | the shared indent lexer (`src/ir/indent-family.ts` `lexIndent`), `Step sameLine` with `flag` | `StepLowering.sameLine(flag)`, the printers' ints-to-tokens loop | the `yaml`, `indentframe` and `anchortokens` cases (lists and the parity corpus with the yaml lexer goldens) | V |
| Markup containers | `ContainerPlan`, `lex-family.ts` `containerFns`; the root region (`ElementPlan.root`, `elementFns`, `rootFns`) | the printers' element lexers | the `html` case | V |
| `[Await]` / `[Yield]`: the context word (`ctxWordOfMode`, `ctxObserves`) | `Step ctx`, `aheadCtx`, `ctxWords` | `StepLowering.ctx` | `CTX_CASES` (generator / async rows) | V |
| Contextual keywords: a word is an identifier except where an arm names it | literal steps over the identifier token (`identLike`), `reservableNot` | lexer id plan (`lidOf`) | `RESERVED_EXPRS`, `let;`, `for (async of => {};;)` | V |
| Context equations: a `ctx` group parses its body in `(word & keep) \| set` and puts the word back; a gated led (`LedPrec.when`) is tried only where the word passes | `Step ctx`; `PrattRule.ledWhen` | `StepLowering.ctx`, `led.when` | `NO_IN_HEADS`, `FOR_HEADS` | V |
| Pratt NUD: longest match over the NUD arms | `nudOrder`, `nudDispatch`, `nudCommit` | `nudSeq` / `nudLeaf` / `commitSeq` | every expression row | V |
| Capped NUD (`capExpr`, an arrow; the `yield` arm): a candidate only when `minBp < capBp`; once it wins, no led | `nudCapped` + `capBp`; the capped flag | `capBelow`; `bpOpen` returns at once when capped | `CAP_PROPAGATION` | V |
| Cap propagation through a binary right operand (`a = () => {} \|\| x` rejects) | `binary` lowering | `PrattLowering.binary` | `CAP_PROPAGATION` (`b = a = () => {} \|\| c`) | V |
| Cap propagation through a trailing operand: a node whose rightmost child is a self operand at bp 0 that returned capped is capped (`a ? b : () => {} \|\| x`, `[...() => {} \|\| x]` reject) | `ledCapsFromTail`, `nudBracketCapsFromTail`, `nudSeqCapsFromTail`; `NodeCap` | `ledArm(…, capsFromTail)`, `nudSeq` / `commitSeq` with `NodeCap` | `CAP_PROPAGATION` (`a ? b : () => {} ? c : d`, `f(...() => {} \|\| x)`), `REBIND.ts` (`let v = a ? (b) : c => {} \|\| x;`) | V |
| The packrat memo over Pratt / leftRec rules, and over every other rule from where the parse is seen to read it again (`isKept`: entered at the token it was last entered at, or at or before its furthest one more than twice as often as at a new one. Without it a grammar that reads a rule twice at one place takes 2^depth rule entries, yaml's nested flow sequences and Python's nested `match` patterns among them; `MONOGRAM_MEMO=all` and `=none` give the same trees and errors). What a result is computed from, and what covers each: the rule and the start (key); the context word (key, the bits the rule reads; the goal is one of them); the token stream, that is the text and the slash demands in force (one memo per log of demands); the demands the run itself made (in the entry, made again at a hit); the cap of a re-bind (no memo under one); a binding power (only calls at the lowest one ask the memo). The entry is {node, end, capped, demands}. A commit stands only in an arm of an operator rule, so it ends inside the result. Nothing of an ancestor is read: an element compares its own two names, a target check its own arm. The memos of the logs not in force hold 65,536 entries at most, the log asked for longest ago dropped first: that costs a second reading, never a result. A parse that runs out of stack throws and keeps nothing of what was open. Size: at most one entry a rule and place, some 180 bytes each; hostile 100 KB texts made 0.5 to 6.5 entries a character (6.5: a ladder of twelve rules, whose tree is as large) | none: the portable engine has no memo (a re-parse yields the same result) | — | `MONOGRAM_MEMO_VERIFY=1`: every hit is parsed again and must give the recorded end, cap, demands and tree, or the parse throws; run with every rule's results kept (`MONOGRAM_MEMO=all`) over tsc's conformance and compiler cases, test262 `language/` and CPython `Lib/`, 38,852 files, 970,199 hits: no assertion (2026-12-24) | W: a pure function of (rule, start, log) outside suppress and cap, and it carries the cap that the only post-call reader (above) reads; the witness re-checks it on any corpus |
| The generated parsers' own memo of calls (plain parsers only; from where a parse has gone back over 8 times its tokens): the outcome of each call that counts for the nesting limit | `ParserIR.calls` (`src/ir/kept-calls.ts`: which grammars), `cfmKept` (`src/ir/candmemo.algo.ts`) | `callRun`, `callKeep`, `callTake` | `pairlist`, `pairops`, `keptstate`, `keptslash`, `readagain`; `test/kept-calls.ts` forgets each part once: the start, the rule, the form (building or recognizing), the binding power, the context word, the levels it needs, the slash demands in force, nothing under a re-bind's cap; left behind: the position, the node, the capped flag, the target form, the levels used, the demands made, how far it looked. No text shows the element name (the text before a token fixes it) nor the levels of a recognized rule's kept end | V |
| Prefix NUD and `requireAssignTarget` (`++-x` rejects) | `prefix[]` with `requireAssignTarget`, `form` | `nudPrefix` / `commitPrefix` | `++-x`, `++ ++x` | V |
| Assignment-target form: an operator node is not a target; a prefix-unary node is not a `noUnaryLhs` operand; the middle-child test applies only to LED-built nodes | `AssignForm`: `ledForm`, `prefix[].form`, `FORM_*` | `binary` (`tgt` / `noUnary`), `postfixOp` | `x = class as {} = 1;`, `-x ** y`, `a + b = c` | V |
| Non-op LEDs: the `ledPrecOf` lbp gate, a chain-rhs operand at its level's bp (`in`, `instanceof`) | `ledLbp`, `Step ruleBp` | `led.lbpAbove`, `ruleBp` step | `a == b ? c : d`, `a in b in c` | V |
| `minBp < maxBp` at every Pratt call (it was a `maxBp <= minBp` skip of the non-op LEDs, dead by arithmetic, now removed) | none | — | `parsePratt` throws when a caller passes `minBp >= maxBp`; every corpus parse checks it | A: `maxBp = (levels+1)*2` and every `minBp` is 0, an rbp (at most `2*levels`) or a chain rhsBp (at most its lbp); an assertion, not a branch |
| Access tails and tail closure: once a postfix, prefix or binary node, or a tail-closing LED, is built, no `.x` / `(…)` / `[…]` / tagged template | `ledAccessTail`, `ledClosesTail`, `nud*ClosesTail` | `led.tailOpen`, `postfixToks` | `a++.b`, `new a?.b` | V |
| A led ending in a NEGATIVE lookahead closes the tail (`f<T>` then no `(`: `f<T>.x` rejects); a positive one (`not(not(X))`) asserts that a continuation follows and leaves it open | `ledClosesTail` (look / ahead / aheadCtx with `is` false) | as above | `let x = f<T>.x;` (reject); lookrec `set a.b.c[1] = x;` (accept) | V |
| The tail closure for leftRec rules' continuations (`type A = keyof void.x;`) | `buildPratt` computes it for leftRec rules too | as above | `keyof void.x` rows | V |
| `notLeftLeaf`: skip a led when the left node's head leaf is in a word set | `ledNotLeftLeaf` | `led.notLeftLeaf` | `void.x`, `null.x` type rows | V |
| Postfix: `sameLine`, `tailClosed`, `requireAssignTarget` | `postfix[]`, `postfixSameLine` | `postfixOp` | `x\n++\ny`, `++x++` | V |
| Mixfix operand re-bind (`matchMixfixLed`): a failed `<L1> $ <L2> …` led retries its operand capped at each depth-0 L2 | `ledRebind`; `rbScan` (`src/ir/rebind-family.ts`, one body for every form) | `PrattLowering.rebind` | `REBIND.ts` | V |
| Template literals: the template token carries its hole rule; a head commits to the chain | `Step tok` with `hole`, `nudTplHole`, `postfixTplHole` | `nudTpl`, `postfixTpl`, `matchTemplate*` | `TEMPLATE_STEPS` | V |
| `>`-composites: `>` `>` `=` are separate tokens, read as one operator where an operator is read | `gtComps`, `gtOp` | `_opLid` / `gt_op` | `a >>= b`, `let x = f<A<B>>(c);` | V |
| The empty node's offset (`offset()` with no children) | unreachable: `defineGrammar` refuses nullable rules except the entry | — | `''`, `'// c'` | V |

Not argued by the table: total parsing of indent and markup grammars and incremental documents of
indent grammars, which the portable engine refuses (emit option `recovery`; an indent grammar's
document constructors throw). Python's offside rule is not the indent lexer's yet: its row comes when
`python.ts` reaches the portable engine (the lists and conformance/cpython).

## How far a kept tree looks

After an edit a document keeps the parts of its tree the edit cannot have changed. For a statement
that means more than its own text: a parser also looks at what follows, to know where the statement
ends. No fixed number of tokens is enough for that, in TypeScript itself and not only in this
project's grammar for it:

```ts
a ? (b) : keyof
x => z + (1, 2, 3)
```

These are two statements. With ` : 9` added at the very end they are one: `(b) : keyof x => …` is then
an arrow function with a return type, the middle of the conditional, and `9` is its last part. So
whether the first statement ends after `keyof` is decided behind an expression of any length.

A document therefore does not rely on a number worked out from the grammar. Each parse records how
far it really looked (a row's `ext`, `src/ir/reuse-family.ts`), and a part before the edit is kept
only where all it looked at lies before the edit too. What a part reads BESIDE the tokens (the
context it stands in, a register, the space before it) is worked out from the grammar:
`src/ir/reads.ts`. `src/ir/kept.ts` says for everything a parse keeps how it holds each of these, and the
generator refuses a grammar in which something is kept that reads what it does not hold.

The same holds one level down. Which tokens before an edit are kept depends on how far the lexer read to
decide them: the end of a string, the `=` behind a name. That is not kept but asked again from the text
where a token ends, so an edit in what a token looked at lexes that token again although its own text is
the same, and so does text typed at the end of the file. Where a token's pattern can only read on within
its line, the characters it can hold bound the read. Where a line end is one of them (a value that goes on
behind a backslash, a string that may), the generator follows the pattern itself from that place
(`readWalk`, `src/grammar/lex-match-plan.ts`). It prints at most 12 states for one token: strings, line
values and names need 1 to 11, while a whole XML declaration in one token needs 29 to 66, which would
print kilobytes for one token. Beyond the limit the read counts as far as the characters allow, which may
be the end of the file. The tokens are right all the same. What the grammar's author sees is that a key
behind such a token, left unfinished, lexes everything from that token on. Splitting the token into
smaller ones avoids it.

## Where the record of each file lives

- JavaScript against its specification: test262's syntax tests, file by file:
  [TEST262.md](TEST262.md) (gate `conformance/test262`). (The former record against `tsc`'s
  JS-mode parser, `JS-CONFORMANCE.md`, was retired with its gate: test262 is the oracle.)
- The productions the JavaScript grammar is held to, with the cases where `tsc` departs:
  gate `conformance/js` ([`test/js-conformance.ts`](../test/js-conformance.ts)).
- The CST lowered to `tsc`'s AST and compared node by node (kind, start, end): gate
  `conformance/ts-ast-structure` ([`test/ts-ast-verify.ts`](../test/ts-ast-verify.ts)).
