# Emitted parsers: targets, API and cost model

The grammar derives a parser library in TypeScript, Go or Rust. [`emitParser(grammar, target)`](../src/emit.ts) is the single emitter. It returns
**one self-contained source file**: no imports of monogram or anything on the producer's disk,
no I/O, so the output can be copied anywhere and compiled offline. Every target embeds its own
lexer and exposes it publicly next to the parser.

```ts
import { writeFileSync } from 'node:fs';
import { emitParser, tsTarget, goTarget, rustTarget } from './src/emit.ts';
import grammar from './typescript.ts';

writeFileSync('parser.ts', emitParser(grammar, tsTarget));   // or goTarget / rustTarget

// in the emitted TypeScript module:
const tokens = tokenize(src);   // the lexer alone: a fresh array the caller owns
const cst    = parse(src);      // lex + parse; throws a SyntaxError where the grammar does not derive the text
```

The TypeScript module begins with `// @ts-nocheck`: your compiler's settings (`strict`, `noUncheckedIndexedAccess`, ...)
do not judge the generated code, and what you import from it keeps its declared types. This project's own gate removes
the line and checks the module under `--strict`.

## Per target

| target | output | tokenizer | parser |
| --- | --- | --- | --- |
| `tsTarget` | one `.ts` module | `tokenize(src): Token[]` | `parse(src)` → plain-object CST of spans (`Leaf { tokenType, offset, end }`, `Node { rule, children, offset, end }`), `parseWith`, `createDoc` (incremental) |
| `goTarget` | `package parser` | `Tokenize(src) ([]Token, error)` — a `*SyntaxError` on malformed input | `ParseWith(src, b) (root, error)`, `NewDoc` (incremental; each `Doc` owns its tree, read via `CstJSON`; different `Doc`s may be used from concurrent goroutines) |
| `rustTarget` | one library crate file | `tokenize(src) -> Result<Vec<Token>, SyntaxError>` | `parse_with(src, &mut b) -> Result<root, SyntaxError>`, `Doc` (incremental) |

### Reading the tree

In TypeScript the tree is plain objects. In Rust and Go a parse gives a handle of its root, and the builder
reads it. These two programs are complete and print the same: every node's rule, every leaf's kind and
text, depth first ([`walk-tree.rs`](../test/fixtures/walk-tree.rs), [`walk-tree.go`](../test/fixtures/walk-tree.go);
the gate `builder-reuse` compiles them outside the generated file and compares what they print with the
interpreter's tree).

```rust
// Prints the tree of a text, depth first: a node's rule, a leaf's kind and its text.
// `parser` is the generated file: a package of its own, or (with `mod parser;` here) a module.
use parser::{parse_with, Cst, CstBuilder};

fn main() {
    for path in std::env::args().skip(1) {
        let src = std::fs::read_to_string(path).unwrap();
        let mut b = CstBuilder::new();
        let root = match parse_with(&src, &mut b) {
            Ok(root) => root,
            Err(e) => { println!("{e}"); continue; }
        };
        // (a list, not a recursion: the tree of `a + b + c + …` is as deep as the sum is long)
        let mut todo = vec![(b.cst(root), 0)];
        while let Some((at, depth)) = todo.pop() {
            match at {
                Cst::Node(n) => {
                    println!("{:depth$}{}", "", n.rule());
                    todo.extend(n.children().rev().map(|kid| (kid, depth + 1)));
                }
                Cst::Leaf(l) => println!("{:depth$}{} {:?}", "", l.token_type(), &src[l.offset() as usize..l.end() as usize]),
            }
        }
    }
}
```

`b.cst(handle)` works for the `CstBuilder` and the `SlimBuilder`, and for a document: its `builder()` and
`root_handle()`, or a `TotalDoc`'s `tree()`. A node and a leaf both have `offset()` and `end()`.

```go
// Prints the tree of a text, depth first: a node's rule, a leaf's kind and its text.
package main

import (
	"fmt"
	"os"

	"example/parser" // the generated file, in a package of its own
)

func main() {
	for _, path := range os.Args[1:] {
		text, err := os.ReadFile(path)
		if err != nil {
			panic(err)
		}
		src, b := string(text), &parser.CstBuilder{}
		root, err := parser.ParseWith(src, b)
		if err != nil {
			fmt.Println(err)
			continue
		}
		// (a list, not a recursion: the tree of `a + b + c + …` is as deep as the sum is long)
		type item struct {
			at    int32
			depth int
		}
		for todo := []item{{root, 0}}; len(todo) > 0; {
			it := todo[len(todo)-1]
			todo = todo[:len(todo)-1]
			if kind, leaf := b.LeafType(it.at); leaf {
				off, end := b.SpanOf(it.at, b.Toks)
				fmt.Printf("%*s%s %q\n", it.depth, "", kind, src[off:end])
				continue
			}
			nd := b.Nodes[it.at]
			fmt.Printf("%*s%s\n", it.depth, "", parser.RULE_NAMES[nd.RuleId])
			kids := b.Kids[nd.KidStart : nd.KidStart+nd.KidCount]
			for i := len(kids) - 1; i >= 0; i-- {
				todo = append(todo, item{kids[i], it.depth + 1})
			}
		}
	}
}
```

In Go a leaf is a handle below 0: `b.LeafType(h)` gives its kind (and false for a node, `b.Nodes[h]`), `b.SpanOf(h, b.Toks)`
its place, for both builders. A document's tree is `b, root, ok := doc.Tree()` (`TotalDoc.Tree` likewise), read before the
document's next `Edit`. `b.Nodes` can hold more than the tree (nodes of a reading that lost): walk from the root.

`tokenize` never touches parser state: its result is independent of every tree, handle and
earlier result, and a parse is unaffected by any tokenize call before or after it.

## Goals

A grammar that declares goals (docs/GRAMMAR.md "Goals"; JavaScript and JSX: `script`, `module`,
`commonjs`) gets entries that take one; a grammar without goals emits none of them, and every entry
that takes no goal parses as before (the grammar's no-goal reading). A document keeps its goal through
every edit, its validation parse included.

| target | the goal | entries that take it |
| --- | --- | --- |
| `tsTarget` | `type Goal = 'script' \| 'module' \| 'commonjs'` | `parse(src, { goal })`, `parseWith(src, b, { goal })`, `createDoc(src, { goal })`, `parseTotal(src, b, { goal })`, `createTotalDoc(src, { goal })`, a shape's `parse(src, { goal })`; an unknown name throws |
| `goTarget` | `type Goal uint8`: `GoalScript`, `GoalModule`, `GoalCommonjs` (0: none) | `ParseWithGoal(src, b, g)`, `NewDocGoal(src, g)`, `NewDocWithGoal(src, b, g)`, `ParseTotalGoal(src, b, g)`, `NewTotalDocGoal(src, g)` |
| `rustTarget` | `enum Goal { Script, Module, Commonjs }`, passed as `Option<Goal>` (None: none) | `parse_with_goal(src, b, goal)`, `Doc::new_with_goal(text, b, goal)`, `parse_total_goal(src, b, goal)`, `TotalDoc::new_goal(text, goal)` |

A grammar may have comments of one goal (docs/GRAMMAR.md "Skip tokens of one goal": JavaScript's `<!--` and `-->`).
The tokenizer entries (`tokenize`, `Tokenize`) take no goal, so they read such text as with none named.

The test runners take a goal too (`batch <goal>`, `batch-total <goal>`, `goal` in an edit session), and the lists gate runs each goal's rows
(test/portable-cases.ts `Case.goals`) in every target.

## Entries

A parse begins at the grammar's `entry` rule. The emit option `entries: ['Tag', 'Attribute']` names other rules a text can be parsed as (the
interpreter's `parse(src, { entry })` takes any). Without the option a target prints none of this.

| target | the entry | entry points that take it |
| --- | --- | --- |
| `tsTarget` | `type Entry = 'Document' \| 'Tag' \| 'Attribute'` | `parse(src, { entry })`, `parseWith(src, b, { entry })`; an unknown name throws |
| `goTarget` | `type Entry uint16`: `EntryDocument` (0), `EntryTag`, `EntryAttribute` | `ParseWithEntry(src, b, e)` |
| `rustTarget` | `enum Entry { Document, Tag, Attribute }` | `parse_with_entry(src, b, entry)` |

In a grammar with goals they take both: `{ entry, goal }`, `ParseWithEntry(src, b, e, g)`, `parse_with_entry(src, b, entry, goal)`.

- The whole text is one such rule, with the interpreter's verdict and tree.
- The text is lexed as a document is, from its start. In a grammar with `indent` a rule that stands on an indented line is given without that
  indentation; in a grammar with `elements` a text outside a tag is an element's text. Where the whole file is
  markup (html), `emitParser` refuses to name a rule that stands inside a tag (an attribute): no text could begin with it.
- A document (`createDoc`, `Doc`) and total parsing read the grammar's entry alone. Not with the option `shape`.
- A rule the grammar's entry does not reach can be named too. Its functions are then in the file.

## What each target accepts

The targets (`tsTarget` / `goTarget` / `rustTarget`) implement the token-stream,
newline modes, element regions including a root region (HTML: `ElementPlan` in [`src/ir/parser-ir.ts`](../src/ir/parser-ir.ts)
and `elementFns` in [`src/ir/lex-family.ts`](../src/ir/lex-family.ts)) and indent mode (YAML: the
whole indent lexer is one shared function, [`src/ir/indent-family.ts`](../src/ir/indent-family.ts),
that each printer prints; a token's flags beyond its newline, a comment or a multi-line flow before
it, are the token's own field, so a parse's flags live and die with its tokens). For an indent
grammar the emit option `shape` is refused. Its documents (`createDoc`, `NewDoc` / `NewDocWith`,
`Doc::new_with`, and the recovery emission's total documents) relex a window around an edit
(the indent lexer is resumed after a token whose record says it can be; docs/REGIONS.md, "Relex") and each token carries its flags beyond its newline
(`Tok.fl`: comment, multi-line flow). The edit's alignment of the old and new streams compares those flags
(a comment that replaces white space of its length changes nothing else), so a grammar whose entry
is a `many(...)` of items reuses the items the edit leaves alone (`test/fixtures/indententries.ts`).
Total parsing (the emit option `recovery`) covers indent grammars; see below. An entry rule of several alternatives one of which matches nothing (YAML's
`Stream`) follows the interpreter: zero tokens are an entry node with no children
(`RdRule.emptyAlt`, printed by the shared rule shell).

Total parsing (the emit option `recovery`) covers markup grammars. The recovery table has two
more ops (`REC_S_MK`: the element-name register put back after a container, `REC_S_MKTEST`: its
four tests, a passed `more` leaving its two-token window). There is one rule of its own: the kinds
the markup lexer gives by its state (an element's name, a void element's name, raw text) are never
supplied as `$missing`, because no text put in their place lexes as that token. In a grammar with
a container arm the recovery has three repairs scoped by a tag instead (recovery-family.ts, "Repairs
scoped by a tag"): a tag that does not parse is one `$error` in its element's place (where an attribute
could stand, a run of tokens that fits none is one `$error` inside the tag instead: `<a "x" =y b>` keeps `a`
and `b`. So is a `/` that no `>` follows. A second such run in the tag, `<a "x" b "y">`, is a second
`$error` in it, found by a repair of its own); a container whose
end tag is missing ends at the end of input or at an end tag naming an open ancestor, with its end tag
supplied as ONE `$missing` and one diagnostic `expected '</a>'`; an end tag naming no open element is
an `$error`, never read as an element. `<a>x</b>` gives `Element(<a> x Node($error(</b>)) $missing)`
with `unexpected '<'` at 4-8 and `expected '</a>'` at 8 (it was `$error(<a>x</b>)`, the whole text).
After an attempt's first bar, the last two need no bar of their own, so one attempt makes every such
repair (34 stray end tags: 2 attempts, not 33); on a scope's last attempt (32 bars placed) the first needs
none either, so more than 32 malformed tags still end in a tree (docs/REGIONS.md, Owed). `trivia` needs a skip token, which html has none of.
html recovers one top-level entry at a time (its entry is `many(alt(Element, Comment, Text))`).
Measured on a synthetic page of 5031 tokens with one error near its end (a mismatched end tag, a
deleted end tag, a deleted `>`): 724-1377 interpreted steps over 239-253 attempts (one per
top-level entry, each run natively first), against 23284 interpreted steps for the strict parse
of the corrected page; the native pass over the entries is not counted in either. The total
document has no top-level entry reuse for html (its entries include token branches); an edit relexes a window and
reuses the nested nodes it leaves alone. Emitted size of the recovery module for html: TS
+51,123 B, Go +47,944 B, Rust +72,018 B over the default emission.

Total parsing covers indent grammars (yaml). The indent lexer has a total mode
(`src/ir/indent-family.ts`, `total`): a character no token begins with is a token of no kind, one
character wide, that no rule accepts. For layout it is a token of its line like any other (the line's
content, as in the old JS target's recovering lexer), and lexing goes on after it. Five indent errors stay HARD: a tab in
indentation, a flow line or a quoted continuation under-indented, a block scalar's leading line
over-indented, an undeclared tag handle. A hard error gives no tree and one diagnostic at the
error's own span: `a: 1⏎\tb: 2` gives `Tab character used in indentation at offset 5` at [5, 5).
Before (the old JS target, `jsTarget`, removed since, was the only total parser for yaml) the same text gave a root that was a
zero-width `$error` at 0 and the diagnostic at [0, 0). If a soft error comes before a hard one, the
hard one is not reported: the result is the strict lex's first error, the soft one, with no tree
(`@"a⏎b"` gives `Unexpected character at offset 0: '@'` at [0, 0). The old JS target reported the
under-indented continuation of the quoted scalar there). Which lexer kinds are hard is data
(`hardLexKinds`: the indent errors; a token-stream lexer has none), read by every target's
total entry. A recovery step `REC_S_FLAG` tests a token flag (no comment / no multi-line flow before
the next token), as the strict parse's `sameLine` with a flag does.
Indent mode's layout tokens (Newline, Indent, Dedent) are zero-width, so several tokens can share
the offset of a `$missing`. The `$missing` stays at the start of the token after it, and the tree
can put some of the layout tokens before it and some after it. Read in tree order, the leaf before
the `$missing` is where an editor's "insert here" belongs: at the end of that leaf when it has a width
(`*a :⏎*a ` gives `expected ':'` at 7, the end of the text), else at the `$missing`'s offset.
Two engine rules hold for every grammar and only change trees where a total lex made zero-width
tokens: a zero-width token is never the one extra token a repair takes out (no text can be taken out
for it), and a skip's diagnostic names its first token that has a width.
Some tokens are never supplied, because a repair is a text edit and the edited text has to lex to the
stream the repair claims:
- the kinds the indent stack decides (Newline, Indent, Dedent, the block scalar), as markup's state
  kinds above;
- the key indicator `:` is never supplied after a token whose kind the lexer would change because a `:`
  follows it, and never taken out after a token that a following `:` made a key. The kinds come from
  the token patterns (`IndentPlan.keyKinds`: a pattern ending in a look-ahead that requires the
  indicator, yaml's Key / DQuoteKey / SQuoteKey; `keyBefore`: the kinds tried after one of them that
  can start where it starts, yaml's Plain / Num / BoolNull / DQuote / SQuote). After an alias, an
  anchor, a tag or a flow closer it is supplied;
- a flow opener or closer (`[ ] { }`) changes how everything after it lexes, so it is supplied or
  taken out only where no token with a width follows it: `a: [1` gives `expected ']'` at 5.
Measured on yaml's 9058 recovered inputs of the recovery gate (TS). A fallback here is a tree whose
root holds one `$error` over the whole input.

| form | P10 violations ($missing only) | fallback | keep a missing `]` / `}` |
|---|---|---|---|
| no rule | 192 | 254 (2.8%) | 2262 |
| `:` never, brackets only at the end | 0 | 1095 (12.1%) | 1605 |
| `:` by the kind before it, brackets only at the end (shipped) | 0 | 963 (10.6%) | 1637 |
| `:` and brackets never | 0 | 1517 (16.7%) | 983 |

711 inputs fall back with the shipped rule and did not with no rule; 530 of them had a repair that
passed P10. Their repairs mostly supply or take out a flow bracket or a `:` in the middle of the
text, where the token after it would lex differently. To get those repairs back, the repaired text
would have to be lexed and compared with the stream the repair claimed.

Token patterns: a `lineStart()` anchor and a fixed-width lookbehind (literals and one-character
classes; a negated class only as its leftmost item) have portable scanners. One shape is
refused by name at emit time: a token that reads more than ONE character before its own start,
in a lexer mode whose documents relex a window (after an edit the old tokens past the resync
token are adopted unread, and only a one-character read back is known to stay in unchanged
text). A named token carries a keyword's literal id or none (the interpreter matches a
punctuation literal on a punctuation token alone).

They parse grammars with element regions (`elements`, [docs/REGIONS.md](REGIONS.md)): the
portable lexers carry the region's frame stack (a3fb3a9), so
[`typescriptreact.ts`](../typescriptreact.ts) (TSX), [`javascriptreact.ts`](../javascriptreact.ts)
(JSX), the code-children fixture [`test/fixtures/elementdialect.ts`](../test/fixtures/elementdialect.ts)
and the text dialect fixture [`test/fixtures/textdialect.ts`](../test/fixtures/textdialect.ts)
(text children with a tag start, raw text with a body condition, comments in text, derived
directives) emit to all three. What a region may declare that the portable lexers do not carry yet is
refused when the parser is emitted (`buildIR`), not mis-lexed: `rawText` together with a
type-parameter `signature`, directives together with a `signature` or without the regex context
(a head's depth is the paren-head stack's), a class beyond ASCII where one unit is tested
(`tagStart`, an `after` class, an identifier for the directive word test), a text token that may
begin beyond ASCII, and elements in a newline-mode grammar. The text dialect's stages
(`textDialect(parts)`: without text tokens or directives) are cases of their own in
`test/portable-targets.ts`.

An `identifier` token whose own pattern does not take an ASCII member of IdentifierPart
(`src/grammar/uni-ident.ts`: `$`, also an ASCII digit or letter the pattern leaves out) ends at such a
unit in every lexer: the interpreter extends an identifier the pattern cut short only when it stopped
at a unit beyond ASCII (`LX_UNI_CONT`), as the portable lexers do (`lxExt`), so the token's pattern
decides where an ASCII run ends; an extension, once begun, takes the whole IdentifierPart run
(`na|ïve`, `aé$`). The extension is part of the name's own match, so another token that could begin
at that unit is not asked (fixture `twowords`: `aé` is one name beside a token "anything but a
space"). A root region is the exception in every lexer: its names stand in tags, whose own tokens
take what is beyond ASCII first. The Unicode fallback likewise begins only at a unit beyond ASCII, so such an
ASCII unit starts no token either. Witness: an identifier `[a-z_][a-z0-9_]*` and the text `a$` (every
lexer: `a`, then a lex error at `$`; rows in `test/lexer-verify.ts`). No shipped grammar shows it: every
real identifier pattern takes `$` and all ASCII identifier characters.
The portable side follows the stated contract (the grammar's ASCII pattern decides ASCII; the
Unicode classes extend a token "the ASCII pattern cut short" at a unit beyond ASCII), so the
interpreter's extension is the one to narrow.

### Element dialects: evidence and cost

Parity (`test/portable-targets.ts`, every CI run; the same counts for TypeScript, Go and Rust):

| grammar | accept / reject ≡ interpreter | one-character edits ≡ fresh parse | parity corpus ≡ interpreter (verdict, CST, token stream) |
|---|---|---|---|
| typescriptreact | 35 / 13 | 5,731 | 11,346 (generated, plus tsc's JSX conformance cases) |
| javascriptreact | 19 / 9 | 2,182 | 11,427 |
| elementdialect | 7 / 5 | 4,557 | 2,133 |

Every corpus input also gives the same tree through an incremental `Doc` as through a fresh
parse.

Emitted sizes (`node test/emit-sizes.ts`, recorded by the profile run 45129600578 on master
d326d65):

| grammar | TypeScript | Go | Rust |
|---|--:|--:|--:|
| `typescriptreact.ts` | 309,794 B | 545,370 B | 408,054 B |
| `javascriptreact.ts` | 206,830 B | 350,928 B | 288,389 B |

Speed, from the same run ([MEASUREMENT.md](MEASUREMENT.md#recorded-result-element-dialects-tsx-and-jsx)
has the table): a token of tsc's JSX conformance code costs the Rust lexer 203.7 instructions,
against 142.3 on `checker.ts` and 158.6 on `gen-textmate.ts` through the typescript parser; the
difference is the token mix (text runs, tags and holes). Plain TypeScript through the
typescriptreact parser costs, against the typescript parser, +3.1% Rust lexer, +1.4% Rust parse,
+1.6% Go (direct engine), -0.7% Go (builder engine), +0.06% TS blocks; the Rust lexer's +3.1% is
register moves at the lexer loop's merges, not element work.

## Errors and tokens

- **A text the grammar does not derive** gives one error, whether the lexer or the parser stops at it:
  its place `offset` and its `message`. Each target hands it over as its language does, and no text
  makes a parse or `tokenize` panic:

  ```ts
  try { const cst = parse(src); } catch (e) { if (!(e instanceof SyntaxError)) throw e; /* (e as ParseError).offset, e.message */ }
  ```
  ```go
  root, err := ParseWith(src, b)   // err is a *SyntaxError{Offset, Message}
  if err != nil { … }
  ```
  ```rust
  match parse_with(src, &mut b) { Ok(root) => …, Err(e) => … }   // e: SyntaxError { offset, message }
  ```

  `tokenize` gives the same error for what the lexer alone refuses. A typed AST's `parse_shape` gives
  `Err(ShapeError::Syntax(e))`, and `ShapeError::Missing` where the grammar derives the text but the
  shape leaves out its value (TS: `ShapeMissing` thrown).
- **What `offset` counts:** UTF-16 units in TypeScript (`src[offset]`), bytes in Go (`src[offset]`) and
  Rust (`&src[offset..]`, always a character's first byte). In `é; é é;` the second statement is at 3 in
  TypeScript, at 4 in Go and Rust. The number inside the message is the same one.
- **The largest text:** a tree of the Go and Rust parsers holds 33,554,432 tokens and 2,147,483,647 bytes of text (a leaf names
  its token in 25 bits, an offset has 32). A longer text is an error at the first token or byte too many (`Too many tokens at
  offset …`, `Text too long at offset …`), from every entry: `tokenize`, a parse, a document's `lexError`, and total parsing,
  which gives no root and that one diagnostic. The TypeScript parser has no limit of its own. Where a parse reads a `/` in another
  way than the lexer first did, the tokens it ends with are counted, which `tokenize` alone cannot know. Total parsing counts its
  own, so for a malformed text at the limit it can have a tree where `parse` says there are too many.
- **What it points at:** the first token that no attempt of the parse could take, the same in the interpreter and in
  every target: for `a; b = ;` the last `;`. The text is parsed again to find it, only when it is refused: the
  first parse skips an attempt that the token after the next, or the one behind a closing bracket, rules out, and
  that attempt may have got further (`src/ir/place.algo.ts`). At most three parses in all, and one more for each token past the second that
  alternatives of the grammar are told apart by; in TypeScript and Go most errors need no
  second one, in Rust each needs one. A second parse opens a bracket whose attempt was ruled out, and where it opens brackets it has opened
  before more than 4 times in a row it ends, so that nested ones cost no more than a parse each: past that limit the place could be nearer
  the start of the text than the interpreter's. The 4 is a margin: in 61,800 damaged texts no place needed more than one.
- **Not in every grammar yet:** in one with a regex that a slash literal can also begin, with markup, with an
  operator of two parts whose first operand can take its second part (`? :`), or with a `not()` reached inside another
  (`exactPlace` in `src/grammar/grammar-analysis.ts`; so JavaScript, TypeScript, HTML, XML and Vue), `parse` names where
  it stopped, where the last thing it completed ends: for `a; b = ;` that is `b`. The interpreter
  has the place as the error's `at`, and says it in the message (`[farthest: …]`).
- **Total parsing** (below) names the repairs, whose first is often elsewhere and in other words (`expected …`): on broken
  JavaScript and TypeScript the first repair is mostly later in the text. Its `strict` is in every grammar the error where the
  parse stopped, with the farthest token examined as `related` (the interpreter's `stopped`).
- **One difference to the interpreter:** a tagless template with an escape no string can hold. In ``x = `\x0`;`` the
  interpreter and total parsing's `strict` name the escape (offset 5, `invalid escape sequence in template`), which
  is the better place; `parse` reports where it stopped (offset 0, `unexpected 'x'`). The
  escape is the error only where nothing got past it, and `parse` does not keep how far it got.
- **An incremental `Doc`** exists for any text: a text
  that does not lex, at creation as after an edit, gives a Doc with no tree and no tokens whose
  lexer error is its accessor's value (offset and message, the values `tokenize` reports). While an edited text does not lex, or
  lexes and does not parse, the document keeps the tokens of the last text that did lex and the tree of the last one that did parse,
  without giving them out, and the next edit starts from those; the alignment of an edit after one that did not lex (`oldN`, `prefix`,
  `suffix`) counts against that text. A text the parser refuses has no tree either; ask `parse` for that error.
  In a language with regular expressions the document may stop reading an edited text soon after the edit, where the parser has refused it
  by then: its alignment says `newN` 0, as for a text that does not lex, and the lexer-error accessor reads on when it is asked, at the
  cost of the text up to the error; asked after every key, every key pays that.
  (TypeScript's `validate: true`, the self-check the tests use, runs out of stack on a chain of 100,000 links.)
  - TS: `const d = createDoc(src);` then `d.root() === null`, `d.lexError()` → the error (null when it lexes);
  - Go (`Doc` and `DocWith`, the `Document` interface): `d := NewDoc(src)` then `d.Root() < 0`, `d.LexError()` → `*SyntaxError` (nil when it lexes);
  - Rust: `let d: Doc = Doc::new(src.to_string())` (the type written: `Doc` is `Doc<CstBuilder>`, which Rust does not infer from `new`) then `d.root_handle().is_none()`, `d.lex_error()` → `Option<&SyntaxError>`.
  A recovering emission (`{ recovery: true }`) does not change this for the `Doc`, which parses
  strictly; its `parseTotal` lexes totally (below).
  Inside the portable lexers an error is a returned value, never a throw or panic used for
  control flow.
- Nesting limit: every target refuses input nested deeper than 145 levels (`DEPTH_LIMIT`,
  src/ir/parser-ir.ts) with the diagnostic `unexpected nesting: deeper than 145 levels`, the same
  verdict and position in TS, Go and Rust, strict, total and incremental; the total parse makes the
  over-deep region one `$error`, from where the scope that went too deep begins to the next token,
  past the text already found too deep, where a top-level element parses within the limit; it costs
  about what a parse under the limit costs per token (no text is probed twice). The limit is what keeps a parse inside the native stack, and the
  stack it needs is: TS, node's default stack; Go, its own growing stack; Rust, **2 MB in an
  optimised build** (a spawned thread's default) and **about 8 MB in a debug build** (opt-level
  0, cargo's dev and test profiles: no stack slot is shared, so frames are several times larger).
  8 MB is a Linux main thread's usual stack; a debug build that parses on a spawned thread gives
  it that size (`std::thread::Builder::new().stack_size(8 << 20)`), or lets Cargo optimise the parser alone, which needs no
  larger stack: a package of its own for the emitted file, and in the `Cargo.toml` of the workspace

  ```toml
  [profile.dev.package.my-parser]   # cargo build, cargo test; the name of the parser's package
  opt-level = 1
  ```

  The typed TypeScript and TSX parsers (option `shape`) take at most 0.3 MB with it at 145 levels, over 894 kinds of nest, with debug
  assertions on or off, and up to 4.6 MB without it. It costs compile time: 57 seconds and not
  13 (measured on a CI machine), after each change of the parser and not after a change of your own package. The setting is
  the package's: an emitted file that is a module of your own package is optimised only with the whole package, and so is what a generic
  function of the parser (`parse_with`, with a builder of yours) becomes in yours. **Known limit:** without it, a text inside the nesting limit
  can abort a debug build on a 2 MB thread, which is what a test of `cargo test` runs on. For the typed parser that begins at about 66 levels
  of the costliest nests (calculated from the stack that 145 levels take).
  Measured on CI for every
  shape of the depth table (63 shape and grammar pairs over javascript, typescript,
  typescriptreact, html and vue templates; the 11 flat chains, such as `a && b && …`, are not
  nesting and never rejected; each of the other 52 at one less than its first rejected depth, at
  it, at 4 times it and at 100,000 levels): Rust debug on 8 MB and release on 2 MB give the TS
  target's verdict and diagnostics on every one; Rust debug on a 2 MB thread overflows (the process aborts) on a ladder of binary operators
  (`a || a && … * (` repeated) from 143 levels, below the limit.
- Nests read again: where two alternatives of a rule begin with the same rule (`V = Id | '[' sep(alt(P, V), ',') ']'` with `P = V ':' V`), each nesting level reads
  what is inside it twice, and the work doubled per level. A parser now counts the tokens it goes back over. Past 8 times the text's (and 64 more)
  tokens it keeps what each call that counts for the nesting limit came to, a node or a failure, and takes it from there when the
  same rule is asked at the same place in the same state. The time then grows with the text (`test/portable-work.ts`, rows `pairlist`, `pairops` and `readagain`; at the nesting limit `test/kept-calls.ts`). The generator prints
  this only where a grammar has such a rule (`src/ir/kept-calls.ts`). **Limit:** where an operand is read again up to an earlier `:` (`Led.rebind`) nothing
  is kept. TypeScript has it: conditionals with an arrow function, each nested between the `?` and the `:` of the next (`a ? a ? b : c => d : c => d`), take about 4.5
  times the work per level (38,034 token reads at 6 levels, 788,138 at 8), as before. **Trigger:** such a text a person wrote, 5 levels deep. At most 4,096 results are held; the nodes are let go when the parse ends, and the list of numbers stays with the
  parser for the next one (at most about 180 KB in TypeScript). **Not yet:** the recovering parse, so a text with an
  error still doubles in a parser with `recovery` and in its documents (a text without one is read by the strict parse, which keeps), and a typed
  parser (option `shape`). **Trigger:** the next change to kept calls.
- Total parsing is an emit option: `emitParser(grammar, target, { recovery: true })` appends a
  region to the module, and its lexer takes a `total` flag (the default emission is unchanged; the
  recovery module's strict entries lex as the default module does; the TypeScript module also has
  the helpers and variables only the region reads, which the default one leaves out; without the
  option the entry below does not exist). It adds TS
  `parseTotal(src, builder = cstBuilder) -> { root, errors, strict? }`, Go `ParseTotal(src, b) (h, ok, errs, strict)`, Rust
  `parse_total(src, &mut b) -> (Option<H>, Vec<Diagnostic>, Option<Diagnostic>)`; `strict` is the error `parse` gives, absent for a text it accepts. It never throws or panics on input:
  an accepted text gives `parseWith`'s root and no errors; a text the parser rejects gives a tree
  all the same, with its repairs: zero-width `$missing` nodes where a literal, a token or an
  operand the parse required is absent, `$error` nodes over tokens it skipped, and one diagnostic
  `{ offset, end, message, related? }` per repair, in order. A `$missing` (and its diagnostic)
  sits at the start of the token after it, or at the last token's end when the input ends first.
  The trivia before that token therefore comes before the `$missing`, and a node that ends in a
  `$missing` spans that trivia (`a = // c⏎;`: the missing operand is at the `;`). In a newline-mode
  grammar the line break is a token, so after a line comment the `$missing` sits at the comment's
  end, which is the line break (`x # c⏎`: `expected '='` at the `⏎`). An editor that wants the
  squiggle on the text before the gap puts it at the end of the token before the `$missing`.
  The text is lexed totally
  (src/ir/lex-family.ts `openForm`; TS `tokenizeTotal`): where no token matches, an unterminated
  token is delivered as its kind up to where its declaration ends it (a single-line string before
  the line terminator; a block comment, or a multi-line string, at the end of input) with one
  diagnostic `unterminated <Kind>` over it, and lexing goes on after it; a character no token
  begins with is a token no rule accepts, which the repairs skip. A template piece the input ends
  inside (the whole template, or the tail after a hole) runs to the end of input, and a hole still
  open at the end of input is closed by a zero-width tail there, after the hole's expression: one
  diagnostic `unterminated Template` each. An identifier whose escape spells no IdentifierName is
  delivered as the identifier with one diagnostic `invalid escape in <Kind>`. An unclosed regex
  stays the strict lex's division (`/x//a` is valid and needs it). No lexer error stops a total lex
  of a token-stream grammar (only an indent grammar's hard errors do, above), so every text of
  javascript / typescript gets a tree. An invalid escape in a template is the parser's: a piece of
  a template matched at a `cooked` reference (an untagged template, docs/GRAMMAR.md) that holds a
  backslash beginning no escape fails the match in the strict parse (`Parse error at offset q:
  invalid escape sequence in template`, q the backslash, where no match got past that piece); total
  parsing accepts the piece near a bar and records one diagnostic `invalid escape in Template` at
  [q, q + 1) per such piece (a repair kept in the repair memory, so a dropped attempt drops it).
  Each refused piece costs the scope one attempt, which places a bar at it (riAttempts), and a
  scope places at most `RM_MAX_BARS` (32) bars: one statement with up to 31 such templates gets a
  diagnostic for each; with 32 or more (`[\`\u\`, …]` with
  32 elements) its attempts run out and the statement becomes one `$error` with one `unexpected`
  diagnostic, every escape inside the skipped span (measured on the TS target, javascript: 31 -> 31
  escape diagnostics, 32 and 40 -> one `$error`). Separate statements do not share the cap (40
  statements of one bad template each: 40 diagnostics); 40 such statements in one function body
  give 39 escape diagnostics and one skipped span, as the recovery gate's named inputs record
  (test/portable-recovery.ts). The error of the
  strict parse comes with them (TS `strict`; for a text a total lex found an error in, the
  strict lexer's, or the strict parse's). It is
  the interpreter's `stopped`: the token where the entry rule stopped
  (`unexpected 'x'`, with `after successful parse` when the entry rule consumed tokens and input
  is left over). Its related location is the furthest token the parse examined, when that lies
  past the error. That token is usually the interpreter's `[farthest: …]` token, but not always:
  the interpreter counts the tokens a match advanced past, and the engine also counts a guard's
  read of the next token. Messages come from one formatter (`src/ir/recovery-family.ts`). Go and
  Rust spans are byte offsets. How good the recovered trees are is measured (not gated) on the
  seeded mutation corpus (`test/portable-recovery.ts`: each accepted list input with one token
  deleted, inserted or replaced; the rejected mutants, TS target). DAMAGE: the share whose
  `$error` nodes (all of them) hold more than N tokens. The FALLBACK share: an `$error` child of
  the root (an entry skipped whole). STABILITY: the share whose tree outside the damaged region is
  the original text's (`test/recovery-contract.ts` `damage`). Both trees are parseTotal's default
  CST, which holds every token as a leaf, punctuation included. By hand,
  for `while (a) b;` with `: ` inserted at offset 6, repaired `while $error(:) (a) b;`:
  1. The edit's span is `[6, 8)` in the mutant (the inserted text; a deleted text is the empty
     span at its offset), widened over any mutant token it touches; the REGION is that span widened
     over every `$missing` and `$error` node: `[6, 8]`. In the original it is the same, its end
     moved back by the edit's growth: `[6, 6]`.
  2. From each tree, cut every leaf and node lying inside its region (one of width zero at the
     region's edge too); a node keeps its kind and what is left of its children. The mutant loses
     `$error(:)`; the original loses nothing.
  3. Compare the root's entries left wholly before the region and those left wholly after it, the
     mutant's offsets after the edit moved back by its growth: the same number, and in each the same
     node kinds, the same leaves (kind, offset, width), and between two kept children the same cut
     content: the same unedited tokens, in order, and a `$missing` only where the original has
     edited text. Here the one statement `while ( a ) b ;` (its `(` at 6 in both) survives in both
     and is the same: stable. For `f();` with `f` deleted, repaired `( $missing ) ;`, the original
     holds the call `f ( )` and the mutant a parenthesis: the `$missing` stands between `(` and `)`
     where the original has no edited text: unstable.

  | grammar (rejected mutants) | damage N = 1 | N = 3 | N = 5 | stable | fallback |
  |---|---|---|---|---|---|
  | javascript (781) | 22.0% | 10.8% | 6.3% | 60.8% | 28.4% |
  | typescript (1838) | 27.2% | 13.5% | 8.9% | 58.4% | 28.0% |

  SINGLE, the one number of these that is GATED: of the mutants made by deleting or inserting one
  token (the other tokens unchanged; a replacement's inverse is two repairs, so it is not counted),
  the share whose tree has exactly one diagnostic and no `$error` over more than one token: the
  repair costs no more than the edit, whose inverse always exists. It is computed on every target
  from its own trees and may not drop below its record per grammar (`RECOVERY_SINGLE_RECORD` in
  `test/portable-recovery.ts`). DAMAGE cannot see a wrong repair made only of `$missing` (`for (…;
  i < n i++)` repaired with `=>` and `>`), STABLE cannot see a fallback over a text of one
  statement; SINGLE sees both. On ca4bb906: javascript 315 / 480 (65.6%), typescript 685 / 1112
  (61.6%), yaml 4 / 22 (18.2%), html 22 / 35 (62.9%).

  Earlier versions of this table gave 76 to 80% stable. That measure often compared nothing: it
  skipped every entry that crossed the region (each entry reached to the next one's first leaf, the
  last one to the end of the text), so a text of one statement (as above) was stable whatever the
  repair did; and for an insertion it ended the original's region one character before the edit. Those figures are not comparable with
  these; on the same mutants it gives 79.5% (javascript) and 78.8% (typescript).

  The option also carries the parse plan as one int table (`parser-ir.ts` recoveryTables) and
  ONE interpreter of it (`src/ir/recovery-family.ts`, printed for each target), which later stages
  make repair: TS `parseInterpreted(src, builder, depth)`, Go `ParseInterpreted`, Rust
  `parse_interpreted` parse as `parseWith` does (the same verdict and tree) with `depth` rule
  levels interpreted and the native functions below, and report the steps they interpreted.
- Comments are an emit option: `emitParser(grammar, target, { trivia: true })` appends the trivia
  walk, and the default emission is unchanged. It is refused for a grammar that declares no skip
  token. The lexers keep no skip token. Between two consecutive tokens they read only whitespace and
  skip tokens, so the walk derives the skip tokens of one gap from the text: TS `trivia(src, a, b)`,
  Go `Trivia(src, a, b)` and Rust `trivia(src, a, b)` return flat `(start, end, kind)` triples for
  the gap `[a, b)` (before the first token, between two, or after the last), with `kind` an index
  into TS `TRIVIA_KINDS`, Go `TriviaKinds` or Rust `TRIVIA_KINDS` (the skip tokens' names). Go and
  Rust offsets are bytes. A gap's bounds come from `tokenize` or from the `Builder.leaf` offsets.
  The spans are a function of the text and its tokens, so they stay right after a `Doc` edit
  whenever the Doc's tokens do. The walk is one function in `src/ir/lex-family.ts` (TRIVIA_FN),
  and `test/portable-corpus.ts` checks it on every grammar that has comments.
- The `tsTarget` CST carries spans only: a leaf is located by its `offset`/`end`.
- The default CST of every target (TS `parse` / `cstBuilder`, Go and Rust `CstBuilder`) holds
  every token as a leaf, punctuation included (`$punct`, beside `$keyword`, `$operator` and the
  token kinds), and is the interpreter's tree byte for byte (Go and Rust offsets in bytes). From
  #56 until `land/lossless-cst` the TS, Go and Rust default CST dropped the punctuation leaves;
  code that read a node's children by index then counts them again (`f(1)`'s call node now has
  `(` and `)` among its children). `SlimBuilder` (Go, Rust) is a deliberately smaller tree: it
  keeps rule nodes and token-kind leaves only (no `$punct`, `$keyword` or `$operator` leaf) and
  splices a node of one child into its parent. It is the builder the profile job's `Go builder`
  row parses into, to measure the builder engine.
- Lexers scan every `>` alone (so `>>` closing two type-argument lists is two tokens). At an
  operator site the parser composes `>>`, `>>>`, `>=`, `>>=`, `>>>=` from adjacent `>`, `>`
  and `=` tokens, so an operator leaf at a `>` spans that run of `tokenize(src)` tokens and
  every other leaf is exactly one.
- Go and Rust CST leaves index the token stream, which a `CstBuilder` keeps (Go `Toks`;
  Rust's `cst_json_with` / `slim_json_with` read it from the builder).
- A Go or Rust CST node says which tokens it covers (Go `TokStart`, `TokEnd`), not its offsets: they
  are its first token's start and its last token's end. `SpanOf` (Rust `span_of`) gives both, for a
  node and for a leaf, and `HeadSpan` (`head_span`) those of its first leaf:

  ```go
  root, err := ParseWith(src, b)          // b: a *CstBuilder
  if err != nil { … }
  nd := b.Nodes[root]                     // a node: 20 bytes; its name is RULE_NAMES[nd.RuleId]
  for _, kid := range b.Kids[nd.KidStart : nd.KidStart+nd.KidCount] {
      off, end := b.SpanOf(kid, b.Toks)   // kid: a node, or (below 0) a leaf
      fmt.Println(src[off:end])
  }
  ```

  A node without a child covers no token (an empty file; in total parsing also a missing piece):
  `SpanOf` gives its place twice. A `SlimBuilder`'s node also has `Offset` and `End` of its own,
  because that builder drops the punctuation a node may begin or end with.
- Every other offset (a node, a leaf, a token, an edit, a diagnostic) counts what an error's does:
  UTF-16 units in TypeScript, bytes in Go and Rust. For ASCII text they are the same.

## Documents and total parsing, from outside

A document (`createDoc`, `NewDoc`, `Doc::new`) holds a text and its tree. `edit` takes a list of edits, each a range of
the text and what stands there instead: TypeScript `{ start, end, text }`, Go `Edit{Start, End, Text}`, Rust
`Edit { start, end, text }`. The edits of one call apply in order, each to the text the one before left. A range that is
not inside the text throws (TypeScript) or panics (Go, Rust), before the document changes. The three programs below are
compiled outside the generated file and run by the gate `parser-ir-library`, which also holds this page to them.

A document made with a builder of yours runs it inside `edit`. When the builder throws or panics there and the caller catches it, the
document has the new text and no tree of it. TypeScript and Go parse the text again at the next `root`, `lexError` or `edit`. Rust
differs: `root_handle`, `lex_error` and `builder` borrow the document shared and cannot parse, so they panic until the next `edit`,
as a poisoned `Mutex` does; `edit(&[])` does nothing but parse the text again.

```ts
// A document that is edited, and total parsing. `parser.ts`: emitParser(grammar, tsTarget, { recovery: true }) of a
// grammar with `let x = 1;` statements (test/fixtures/calc.ts). Offsets count UTF-16 units.
import { createDoc, parseTotal, cstBuilder } from './parser.ts';

const doc = createDoc('let a = 1;');
// An edit replaces [start, end) with `text`. The edits of one call apply in order, each to the text the one before left.
doc.edit([{ start: 8, end: 9, text: '2 + b' }, { start: 4, end: 5, text: 'sum' }]);
console.log(doc.text());                                   // let sum = 2 + b;
console.log(doc.root()?.end);                              // 16

doc.edit([{ start: 0, end: 0, text: ')' }]);               // now the text does not parse: no tree
console.log(doc.root(), doc.lexError());                   // null null (`parse` gives the parser's error)

const { root, errors } = parseTotal('let a = ;', cstBuilder);
console.log(root !== null, errors.length, errors[0]?.offset);   // true 1 8
```

```go
// A document that is edited, and total parsing. `parser`: emitParser(grammar, goTarget, { recovery: true }) of a
// grammar with `let x = 1;` statements (test/fixtures/calc.ts), in a package of its own. Offsets count bytes.
package main

import (
	"fmt"

	"consumer/parser"
)

func main() {
	doc := parser.NewDoc("let a = 1;")
	// An edit replaces [Start, End) with Text. The edits of one call apply in order, each to the text the one before left.
	doc.Edit([]parser.Edit{{Start: 8, End: 9, Text: "2 + b"}, {Start: 4, End: 5, Text: "sum"}})
	fmt.Println(doc.Text())        // let sum = 2 + b;
	fmt.Println(doc.Root() >= 0)   // true (the tree as JSON: doc.CstJSON())

	doc.Edit([]parser.Edit{{Start: 0, End: 0, Text: ")"}}) // now the text does not parse: no tree
	fmt.Println(doc.Root(), doc.LexError())                 // -1 <nil> (ParseWith gives the parser's error)

	b := &parser.CstBuilder{}
	root, ok, errs, strict := parser.ParseTotal("let a = ;", b)
	// strict: the error ParseWith gives for this text; nil when it parses
	fmt.Println(root >= 0, ok, len(errs), errs[0].Offset, strict != nil) // true true 1 8 true
}
```

```rust
// A document that is edited, and total parsing. `parser`: emitParser(grammar, rustTarget, { recovery: true }) of a
// grammar with `let x = 1;` statements (test/fixtures/calc.ts), a module or a crate of its own. Offsets count bytes.
use parser::{parse_total, CstBuilder, Doc, Edit};

fn main() {
    // (`Doc` alone is a document with the built-in `CstBuilder`; write the type, Rust does not infer it from `new`)
    let mut doc: Doc = Doc::new("let a = 1;".to_string());
    // An edit replaces [start, end) with `text`. The edits of one call apply in order, each to the text the one before left.
    doc.edit(&[Edit { start: 8, end: 9, text: "2 + b".into() }, Edit { start: 4, end: 5, text: "sum".into() }]);
    println!("{}", doc.text());                  // let sum = 2 + b;
    println!("{}", doc.root_handle().is_some()); // true (the tree as JSON: doc.cst_json())

    doc.edit(&[Edit { start: 0, end: 0, text: ")".into() }]); // now the text does not parse: no tree
    println!("{:?} {:?}", doc.root_handle(), doc.lex_error()); // None None (`parse_with` gives the parser's error)

    let mut b = CstBuilder::new();
    let (root, errors, strict) = parse_total("let a = ;", &mut b);
    // strict: the error `parse_with` gives for this text; None when it parses
    println!("{} {} {} {}", root.is_some(), errors.len(), errors[0].offset, strict.is_some()); // true 1 8 true
}
```

## The builder contract

Accepting or rejecting is the parser's verdict, never the builder's (#178). A builder must keep
a node for the root, the entry rule, of every accepted parse. The built-in builders always do:
`CstBuilder`, and `SlimBuilder`, which keeps the root even with no child. A builder that keeps
nothing for the root is a programming error and fails loudly: Go panics (`errNoRoot`), Rust
panics (`Spanned::root`), TS throws (`runW`). It is never reported as a reject. A rejected input
still gives its error, whatever the builder.

In Go a builder is any type with the methods of `Builder`, in TypeScript an object of the type
`Builder<H>`. In Rust it is a type with the trait `Builder`, in a file of your own beside the generated
one. This one is complete ([`test/fixtures/own-builder.rs`](../test/fixtures/own-builder.rs); the gate
`builder-reuse` compiles it and compares what it lists with the interpreter's tree):

```rust
// A builder of your own: it prints the nodes of a text as an outline.
// `parser` is the generated file: a package of its own, or (with `mod parser;` here) a module.
use parser::{parse_with, Builder, Tok, RULE_NAMES};

#[derive(Default)]
struct Outline {
    nodes: Vec<Item>,
    toks: Vec<Tok>, // filled by the parser: the tokens of the text
}
struct Item { rule: u16, start: u32, end: u32, toks: (u32, u32), kids: Vec<usize> }

/// What the parser holds for a child: its node (none for a leaf), its text, the end of its first leaf, its tokens.
#[derive(Clone, Copy, Default)]
struct Part { node: Option<usize>, start: u32, end: u32, head_end: u32, toks: (u32, u32) }

impl Builder for Outline {
    type H = Part;
    fn leaf(&mut self, stack: &mut Vec<Part>, _kind: u16, tok: u32, start: u32, end: u32) -> bool {
        stack.push(Part { node: None, start, end, head_end: end, toks: (tok, tok + 1) });
        true
    }
    // The node's children are stack[from..]: the node takes their place.
    fn node(&mut self, stack: &mut Vec<Part>, from: usize, rule: u16, start: u32, end: u32, tok_start: u32, tok_end: u32) {
        let head_end = stack.get(from).map_or(end, |first| first.head_end);
        let toks = (tok_start, tok_end);
        let kids = stack.drain(from..).filter_map(|kid| kid.node).collect();
        stack.push(Part { node: Some(self.nodes.len()), start, end, head_end, toks });
        self.nodes.push(Item { rule, start, end, toks, kids });
    }
    fn span_of(&self, part: Part, _: &[Tok]) -> (u32, u32) { (part.start, part.end) }
    fn head_span(&self, part: Part, _: &[Tok]) -> (u32, u32) { (part.start, part.head_end) }
    fn tok_range(&self, part: Part) -> (u32, u32) { part.toks }
    fn dummy_h() -> Part { Part::default() }
    fn toks_mut(&mut self) -> Option<&mut Vec<Tok>> { Some(&mut self.toks) }
}

impl Outline {
    fn print(&self, src: &str, root: usize) {
        // (a list, not a recursion: the tree of `a + b + c + …` is as deep as the sum is long)
        let mut todo = vec![(root, 0)];
        while let Some((node, depth)) = todo.pop() {
            let n = &self.nodes[node];
            print!("{:depth$}{} {:?}", "", RULE_NAMES[n.rule as usize], &src[n.start as usize..n.end as usize]);
            if n.toks.0 < n.toks.1 {
                let first = &self.toks[n.toks.0 as usize];
                print!(" begins with {:?} {:?}", first.kind(), &src[first.offset() as usize..first.end() as usize]);
            }
            println!();
            todo.extend(n.kids.iter().rev().map(|&kid| (kid, depth + 1)));
        }
    }
}

fn main() {
    for path in std::env::args().skip(1) {
        let src = std::fs::read_to_string(path).unwrap();
        let mut outline = Outline::default();
        match parse_with(&src, &mut outline) {
            Ok(root) => outline.print(&src, root.node.unwrap()), // (the root is always a node)
            Err(e) => println!("{e}"),
        }
    }
}
```

Take the tree from the root the parse returns, not from the calls of `node`: the parser tries several readings
of a text, and nodes of a reading that lost can stay in the builder. In `x => 1`, `node` is also called
for `x` as an expression. The optional `checkpoint` and `restore` (Go `Checkpoint`, `Restore`) let a builder drop
most of them, not all.

Where nests are read again and again, a parser keeps what it read of them (below, *Nests read again*). A handle that `node`
returned can then come back as a child of another node, and `restore` can be called with a later state than the last
`checkpoint` gave: each of the two numbers at its largest since then, so that the kept nodes stay. A builder of your own
keeps to this when both numbers only grow as nodes are added, and when it does not change a node it is handed as a child.

`TT_NAMES` and `RULE_NAMES` give the names for the numbers of a leaf and of a node. A `Tok` says its
`offset()`, its `end()` and its `kind()`; its fields are the parser's own. A leaf's text can be longer
than its token (`>>` is two tokens), so take a leaf's place from the call.

To ask only whether a text parses, no target has an entry that builds nothing. The cheapest
existing way:

- Go: `ParseWith(src, cst)` with one `*CstBuilder` kept across calls. It runs the direct
  engine, not the `Builder` interface, and allocates nothing after warm-up. At #180 it was
  182.7M instructions on checker.ts against 212.8M for a kept `SlimBuilder` (profile job, `Go
  Ir reuse` and `Go Ir builder`).
- Rust: `parse_with(src, &mut b)` with one `CstBuilder` kept across calls; it allocates nothing
  after warm-up.
- TS: `parse(src)`, which builds the plain-object CST and throws where the text does not parse.

A builder callback may call back into the parser library only where the target keeps its parser
state per call. Go and Rust do: every public entry (`ParseWith`, `NewDoc`, `Doc.Edit`, `Tokenize`,
...) is reentrant from inside a callback. The TS module keeps its parse state in module-level
variables (what its speed rests on) and parses one text at a time: `parse`, `parseWith`,
`parseTotal`, `parseInterpreted`, `createDoc` and its `edit`, `createTotalDoc`, its
`edit` and `strict` called while another parse of the same module runs (from a builder callback)
throw an `Error` ("… re-entered from a builder callback …") before touching that state, and the
module works normally afterwards; `tokenize` / `tokenizeTotal` touch no parse state and stay
callable. Before, such a call silently corrupted the outer parse (wrong tree, or a valid text
rejected). Deferred: full re-entrancy on TS (save and restore the module's parse state around a
nested entry, estimated at 1.5-2.5 KB per emitted module, not measured), on the trigger that a
user needs nested parsing with one module.

Owed: an `accepts(src)` entry per target that lexes and runs the recognize forms the engine
already has for lookahead. It would keep no node, kid or scratch entry, take no checkpoint,
return `false` on a lexer error, and cost below the direct engine's parse. It is not measured:
the profile job would get it as a row.

## Builder reuse and the cost model

Passing a `CstBuilder` (Rust also `SlimBuilder`) that has parsed before to `ParseWith` /
`parse_with` reuses it. Its token stream, its arena and the engine's transient buffers are
emptied with their capacity kept: the scratch stack, the top-level entry list, the lexer's
bracket and template stacks (Rust: the builder's `Workspace`, which a custom builder can hand
over through `Builder::workspace_mut`).

This holds also after a parse that gave an error. The CST of the earlier parse is
gone: its handles must not be read after the new parse.

**A document and its builder.** In Go a builder given to `NewDocWith` belongs to that document from then on: the document's tree is in
it. `ParseWith`, `ParseTotal` or a second `NewDocWith` on it panics (`the builder belongs to a document, …`), and so does a parse on the
builder that `Doc.Tree` or `TotalDoc.Tree` gives: it would write over the tree of the document. Give the other parse a
builder of its own. The document does not give its builder back. Once you no longer use the document, a new builder can take over the
memory: `&CstBuilder{Nodes: b.Nodes, Kids: b.Kids, Toks: b.Toks}`. A `Builder` of your own is protected only if it has a `Workspace`
(`WorkspaceOwner`); without one, keeping it to one document is up to you. Only Go needs this rule: a Rust document owns its builder, and
a TypeScript builder holds no tree, so one can serve any number of documents.

Cost model:

- Keep the builder across parses and, in Rust and Go, a parse allocates nothing after warm-up
  (once the builder has seen an input at least as large). [ALLOCATIONS.md](ALLOCATIONS.md)
  pins this for Go (0 allocations per parse in reuse mode).
- A fresh builder per parse allocates content-sized buffers each time, and above the
  allocator's large-allocation threshold (glibc: mmap, up to 32 MB) those are faulted in
  again on every parse.
  In Rust and Go a buffer over 1024 elements grows by what the rest of the input needs at the
  density read so far (`src/ir/room.algo.ts`), tokens at most to twice their room and nodes to
  eight times, so what a parse leaves allocated for them is within about a tenth of what they take.
- A TypeScript parser holds its tokens as three 32-bit integers each, in one array. Between two plain
  parses the module keeps an array of at most 1,024 tokens (12 KB); a larger one is let go when the
  parse ends. An open document has an array of its own. The lexer of a language with indentation writes to
  a second array first, which grows with the text and is dropped when the text is read (one of 64 tokens,
  1 KB, is kept). A grammar with more than 1,023 kinds of token or 262,143 literals is refused when the parser is emitted.

The CLI shape `test/portable-targets.ts` runs (stdin → CST JSON) is a *harness* wrapper,
`target.emitRunner()`, written next to the library by the gate; it is not part of the parser.

## How the portable parsers are checked

The real [`javascript.ts`](../javascript.ts) and [`typescript.ts`](../typescript.ts) grammars
emit to TypeScript, Go and Rust. That includes the `[Await]/[Yield]` context (rule forks in
the interpreter, one context word in these parsers), left recursion, the regex/division and
template state machines, arrow functions, and the TS type grammar.

The portable-targets gates ([`test/portable-harness.ts`](../test/portable-harness.ts) and its
classes) compile and run all three on every CI run, for the two real grammars plus focused
fixtures. Every emitted parser must agree with the reference interpreter on accept/reject and,
where both accept, on the default CST byte for byte (every token a leaf, Go and Rust byte offsets
read as UTF-16 units).
The inputs are hand-written accept/reject lists and a corpus derived from each grammar:

- generated inputs, and one-token mutants of them;
- for the ECMAScript grammars, the expressions an operator check refuses;
- each token's edges derived from its pattern: alternatives, repeat bounds, class boundaries,
  escapes, line terminators inside it.

On that corpus every lexer must also give the interpreter lexer's token stream. A token
pattern means what its regex means: the emitted scanners back up out of a choice exactly where
that regex would ([`src/grammar/lex-match-plan.ts`](../src/grammar/lex-match-plan.ts)), and
[`test/lex-family.ts`](../test/lex-family.ts) checks every scanner against its token's regex.

## Checks

`emitParser(grammar, target, { checks })`, with checks written with `defineChecks`
([`javascript.checks.ts`](../javascript.checks.ts): JavaScript's early errors), emits a parser with one more function,
`check`. It reads the finished tree and reports what the grammar's rules cannot say (`let a; let a;`, `1 = x`, an
undeclared `#name`), with the same id, message and places as `checkTree` on the interpreter's tree:

```ts
import grammar from './javascript.ts';
import checks from './javascript.checks.ts';
writeFileSync('parser.ts', emitParser(grammar, tsTarget, { checks }));
```

| target | the call |
| --- | --- |
| `tsTarget` | `check(root, src, { goal: 'module' })`: the diagnostics, offsets in UTF-16 units |
| `goTarget` | `Check(src, b, root, CheckContext{Goal: CheckGoalModule})`, `b` the `CstBuilder` of the parse; offsets in bytes |
| `rustTarget` | `check(src, &b, root, CheckContext { goal: CheckGoal::Module, ..Default::default() })`; offsets in bytes |

Whoever checks many texts keeps the memory the check works in: `check_with(src, &b, root, context, &mut kept)` with a
`CheckWorkspace` in Rust, `CheckWith(src, b, root, ctx, &kept)` in Go. From the second text on it takes 7 to 20 % less time (Go
6 to 19 %), and in Go it allocates nothing. A workspace stays as large as the largest text needed; dropping it
gives the memory back. It can be used again after a check that ended in an error or a panic. TypeScript has no such call: a
JavaScript array that is emptied gives its store back.

The context is what a text does not say of itself: the attributes the spec hands down from the root (JavaScript's
`goal`, `strict`). A parse in a goal and its check are told the goal separately.

- **With `recovery`, a tree with a repair is refused** (TypeScript throws, Go returns an error, Rust an `Err`): what is
  missing in one would make names look undeclared. A text with only a token in error (a wrong escape, a string without
  its end) has a whole tree, and that is checked. Without `recovery` there is no such tree, and Go's and Rust's `check`
  returns the diagnostics alone.
- **Left out:** a check that reads a token as a text of another grammar (`leaf` in the spec). In `javascript.checks.ts`
  that is `regexp-pattern`, one check: a wrong regular expression is found by the interpreter's `checkTree` only. The
  head of the generated file names every check it leaves out.
  The reason is size: a second emitted parser for `regexp.ts` would add more code than all the checks do. A table of that
  grammar with a small matcher would add about 30 kB (estimated, not built) for the last 0.7 % of test262.
- `checks` together with `shape` is refused: a parser that builds a shape has no tree to read.

With the option an emitted parser gets 24,505 of test262's 24,677 tests right (99.30 %: `parse` or `check` reports an
error exactly where the suite expects one); `parse` alone gets 22,399 right (90.77 %).

What it costs, on `typescript.js` (9.1 MB, 930,582 nodes) on one GitHub runner (EPYC 9V45, lane job 51420034155; medians of alternating
rounds). Instructions are counted with callgrind; the memory is an earlier measurement, of a check with memory of its own:

| | parse | `check`, memory kept | the same, memory of its own | `check` / parse, memory kept | code added | memory while it runs |
| --- | --- | --- | --- | --- | --- | --- |
| Rust | 28 ms | 42 ms, 422 M instructions | 48 ms | 1.47 | 101 kB | 20.0 MB at its peak (the tree: 66.3 MB) |
| Go | 39 ms | 49 ms, 563 M instructions | 53 ms | 1.26 | 76 kB | 51.7 MB allocated in all |
| TypeScript | 270 ms | has no such call | 459 ms | 1.70 | 82 kB | not measured |

On `acorn.js` (0.24 MB) `check` takes 0.80 of the parse's time in Rust, 0.64 in Go and 1.18 in TypeScript. A check is asked twice: on the way up
from the leaves whether it can hold on a node at all and in which contexts, on the way down only where it can; of the
930,582 nodes 19,748 are visited then. A text that breaks many rules costs more.

A parser emitted without the option is the same to the byte as before the option existed, and a parse costs nothing more
with it. The evaluator is one shared program ([`src/ir/check.algo.ts`](../src/ir/check.algo.ts)) over a table made from
the spec ([`src/shape/checks-plan.ts`](../src/shape/checks-plan.ts)); its stacks are its own, so a deep tree does not
end it. The names of a text go through a table with a random seed (Rust's own, Go's and JavaScript's maps), so a text written to make
its names collide costs what any other does: 100,000 such names, 42 ms in Rust, 48 in Go, 284 in TypeScript.
Gates: `checks-emit`, `checks-emit/test262`.

## AST shapes

`emitParser(grammar, tsTarget | rustTarget, { shape })`, with a shape written with `defineShape`,
emits a parser that builds the shape's values instead of the CST (TypeScript: plain objects;
Rust: typed data, [`src/targets/rust-shape.ts`](../src/targets/rust-shape.ts)). The Go target
has none. The calculus, what each target builds today and its limits: [SHAPE.md](SHAPE.md).

- **A tree and an AST of one text.** In Rust, emit the grammar twice, with the shape and without it, as two modules: the typed
  module has `parse_shape` and `parse_shape_into`, the other `parse_with`, `Builder`, `CstBuilder`, `SlimBuilder` and `Doc`; the text is
  then parsed twice. In TypeScript the typed module's `createDoc` gives the CST.
- **An edited text.** No target has a document that keeps a typed AST: after an edit the text is parsed again whole
  (Rust: `parse_shape_into` keeps the buffers of the parse before).

Gates: `shape2-oracle`, `shape-typed-rust`, `define-parser-target`.
