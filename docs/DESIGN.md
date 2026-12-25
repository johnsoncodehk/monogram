# Design, and which languages fit

```
grammar (*.ts, src/api.ts)
   │
   ├─ analysis (src/grammar/grammar-analysis.ts) ─▶ interpreter: src/interpreter/interpreter.ts (the reference)
   │
   ├─ IR: parse plan + lexer plans (src/ir/parser-ir.ts, src/ir/lex-family.ts,
   │      src/grammar/lex-match-plan.ts, src/ir/algo-ir.ts)
   │        └─▶ one engine, rendered per target: src/targets/target-ts.ts, target-go.ts, target-rust.ts
   │
   └─ highlighters: src/editor/gen-textmate.ts (TextMate), src/editor/gen-tree-sitter.ts, src/editor/gen-monarch.ts,
                    src/editor/gen-vscode-config.ts (language configuration)
```

The structure is that of compiler infrastructure. A grammar is a **front end**, one per source
language. Analysis and the IR are the **middle**, where optimisations live: done once, every
language and target benefits. A printer is a **back end**, one per target language, and should
only spell IR operations in its language. (The analogy is LLVM's N languages × M targets; its
limit is that these back ends emit source code, so the last optimisation step belongs to each
language's own compiler.)

Today the back ends are still thick: most of each printer's runtime is hand-written per
printer. Making them thin, so that adding a target means writing one renderer, is roadmap
item 1.

**Grammar and AST shape are separate.** The grammar describes syntax and knows no AST. A
consumer supplies a shape (`defineShape`) that maps the CST to its AST ([docs/SHAPE.md](SHAPE.md)).
A shape binds the grammar's stable names, not positions.

**Correctness policy.** JavaScript syntax follows the ECMAScript productions. TypeScript-only
syntax follows what `tsc`'s parser accepts. Static semantics (early errors, valid assignment
targets, checker rules) are a consumer's job, not the parser's ([docs/CORRECTNESS.md](CORRECTNESS.md)).

**The engine knows no language.** Keywords, the identifier token, template delimiters and the
regex-versus-division decision are declared on the grammar's tokens. [`test/agnostic.ts`](../test/agnostic.ts)
runs a grammar with none of them; [`html.ts`](../html.ts) is markup on the same engine.

## What languages it fits

Monogram's parsing model is **recursive descent with ordered choice**: a rule tries its
alternatives, the longest match wins and declaration order breaks a tie, operators are parsed by
precedence climbing, and a small set of declared mechanisms covers what plain alternatives cannot
say (line-break sensitivity, regex versus division, template holes, element regions, a capped or
re-bound operand). It is the model most hand-written parsers of the last twenty years use
(`tsc`, Go, Rust, Swift, C#, `javac`; CPython's grammar has been a PEG since 3.9), so a language
whose reference parser is written that way, and that can be parsed without knowing what its
names mean, is expected to fit.

**Honest status:** every mechanism so far was added for JavaScript and TypeScript. That the
model carries over to an unrelated language is an expectation, not a measurement; Python is the
second language being written to measure it (how many engine changes it needs, and which of them
are general).

What it handles today, and what it does not:

| | status |
|:--|:--|
| JavaScript, TypeScript, JSX, TSX | shipped; checked against tsc, acorn and test262 ([Conformance](RESULTS.md#conformance)) |
| A template dialect with JSX-like elements over a host language | one grammar file ([A dialect with elements](GRAMMAR.md#a-dialect-with-elements)) |
| HTML, XML (markup mode), YAML (indentation) | reference parser and highlighters; the portable TypeScript / Go / Rust parsers have both modes, with total parsing and incremental documents |
| Parameterised productions (module goal, `[Yield]`, `[Await]`, `[Return]`) | not yet: a grammar cannot say "this rule, in this context" |
| Early errors and other static semantics | out of scope for the parser ([docs/CORRECTNESS.md](CORRECTNESS.md)) |

What the model **cannot** express, and a grammar file should not be expected to:

- **Parsing that depends on what a name was declared as.** C's `T * x;` is a declaration or a
  multiplication depending on an earlier `typedef`; C++ is the same problem at scale. This needs
  a symbol table fed back into the parser.
- **A grammar that changes while it is being read.** Operators whose precedence and
  associativity are declared in the source (Haskell, Prolog, Agda), reader macros (Lisp), macro
  systems that introduce syntax, TeX.
- **Input rewritten before or during parsing.** The C preprocessor.
- **Layout rules defined by parse errors.** Haskell's layout rule inserts a closing brace
  "where the parse would otherwise fail". Plain indentation (Python, YAML) is a different,
  finite mechanism and is in reach.
- **Delimiters named by the text itself**, such as a here-document ending at an arbitrary
  earlier identifier (shell, Ruby, Perl): not expressible today; it needs a "remember this
  captured text" mechanism that does not exist.
- **Languages that need every parse.** Ordered choice returns one tree. Where a language is
  truly ambiguous until types are known, there is nothing to choose with.
- **Perl**, whose parsing depends on running the program.

Two properties of the model to know about, because they are costs rather than limits:

- **Ordered choice hides ambiguity.** When two alternatives match the same text, the model
  silently takes one. `--decisions` reports every such tie and every alternative that can never
  win ([Adding a language](GRAMMAR.md#adding-a-language)); a grammar is not finished while it has any.
- **A committed choice is not revisited.** If an inner rule greedily takes a token an outer rule
  needed, plain ordered choice fails where a general parser would succeed. Where a language
  needs it (TypeScript's `T extends infer U extends X ? A : B`), the reference parser has a
  declared, bounded retry, and the portable parsers are gaining the same one (see the known
  disagreements under [What you get](OUTPUTS.md)); the generated parsers' backtracking is
  counted and gated ([Speed](RESULTS.md#speed)).

**The tree-sitter grammar is a rendering into a weaker model.** tree-sitter is GLR with static
and dynamic precedence. It is exact where only one reading parses, and can prefer one reading
where the two trees differ in their productions. Where two readings both parse and differ only
in structure (TypeScript's `-a < c`, where `<` may open type arguments), no precedence can
choose; the upstream tree-sitter grammar for TypeScript has the same class of case and trades
it differently. So the generated tree-sitter grammar aims for: no ERROR on valid code, the
reference parser's tree wherever the model allows it, and every remaining difference recorded
with its reason ([docs/HIGHLIGHTER-EVIDENCE.md](HIGHLIGHTER-EVIDENCE.md)). It is not
equivalent to the reference parser and is not claimed to be.

## Prior art

| Tool | Parser | Highlighting | Single source |
|------|:---:|:---:|:---:|
| TextMate grammars | — | manual regex | — |
| tree-sitter | yes | queries (written separately) | — |
| ANTLR | yes | — | — |
| Langium | yes | Monarch (separate config) | — |
| ungrammar | AST types | — | — |
| **Monogram** | **CST, conformance-proven** | **derived from the parser grammar** | **yes** |

Every tool here has a real parser; none *derives the highlighter from the parser's own grammar as a single source* — the one thing Monogram is for.
